"""服务入口。注册工作台、REST 与 MCP，将两种上传协议适配为同一批 OCRInput。"""

import logging
from base64 import b64decode
from functools import partial
from typing import Annotated

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.openapi.docs import get_swagger_ui_html
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import FormData, UploadFile
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.contracts import (
    MAX_BATCH_BYTES,
    MAX_FILE_BYTES,
    MAX_FILES,
    OCRBatchResult,
    OCRBusy,
    OCRFileException,
    OCRInput,
    validate_batch,
)
from app.ocr import OCRService
from app.settings import ROOT, load_settings

logger = logging.getLogger(__name__)
OCR_PATH = "/api/v1/ocr"
MCP_PATH = "/mcp"

# 批次上限按文件字节数计算，传输层另为表单边界或 JSON 字段预留空间。
REQUEST_OVERHEAD = 128 * 1024
MAX_FILE_BASE64 = 4 * ((MAX_FILE_BYTES + 2) // 3)
MULTIPART_LIMIT = MAX_BATCH_BYTES + REQUEST_OVERHEAD
MCP_JSON_LIMIT = 4 * ((MAX_BATCH_BYTES + 2) // 3) + REQUEST_OVERHEAD


class RequestSizeLimit:
    """在解析 multipart 或 JSON 前限制请求体，同时兼容没有声明长度的分块上传。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] != "POST":
            await self.app(scope, receive, send)
            return

        path = scope["path"].rstrip("/")
        if path not in {OCR_PATH, MCP_PATH}:
            await self.app(scope, receive, send)
            return

        remaining = MULTIPART_LIMIT if path == OCR_PATH else MCP_JSON_LIMIT
        detail = "请求体超出大小限制。"
        content_length = dict(scope["headers"]).get(b"content-length", b"")
        if content_length.isdigit() and int(content_length) > remaining:
            await JSONResponse({"detail": detail}, status_code=413)(scope, receive, send)
            return

        # Content-Length 仅用于及早拒绝，实际预算仍按 ASGI 交付的每个数据块扣减。
        async def limited_receive() -> Message:
            nonlocal remaining
            message = await receive()
            remaining -= len(message.get("body", b""))
            if remaining < 0:
                raise HTTPException(status_code=413, detail=detail)
            return message

        await self.app(scope, limited_receive, send)


# 一个进程内两种协议共用服务和批次锁。FastAPI 的生命周期同时管理 MCP 会话。
settings = load_settings()
ocr = OCRService(settings.ocr)
web_root = ROOT / "ui"
mcp = FastMCP("OCR 工作台", mask_error_details=True)
mcp_app = mcp.http_app(path="/", transport="streamable-http", stateless_http=True, json_response=True)
app = FastAPI(
    title="OCR 工作台 API",
    version="1.0.0",
    docs_url=None,
    redoc_url=None,
    lifespan=mcp_app.lifespan,
)
app.add_middleware(RequestSizeLimit)
if settings.server.cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.server.cors_origins,
        allow_methods=["GET", "POST", "DELETE"],
        allow_headers=["*"],
        expose_headers=["Retry-After", "Mcp-Session-Id"],
    )
app.mount("/ui", StaticFiles(directory=web_root), name="ui")


@app.get("/", include_in_schema=False)
def homepage() -> FileResponse:
    return FileResponse(web_root / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/docs", include_in_schema=False)
def swagger(request: Request) -> HTMLResponse:
    # 文档页面引用随工程部署的资源，离线时也可使用。
    return get_swagger_ui_html(
        title=app.title,
        openapi_url=str(request.url_for("openapi")),
        swagger_js_url=str(request.url_for("ui", path="swagger/swagger-ui-bundle.js")),
        swagger_css_url=str(request.url_for("ui", path="swagger/swagger-ui.css")),
        swagger_favicon_url=str(request.url_for("ui", path="swagger/favicon-32x32.png")),
        swagger_ui_parameters={"validatorUrl": None},
    )


@app.get("/healthz", summary="服务存活检查")
def health() -> dict[str, str]:
    return {"status": "ok"}


def recognize_batch(files: list[OCRInput], total_bytes: int) -> OCRBatchResult:
    """在工作线程中先校验整批输入，再执行识别，统一映射批次级错误。"""
    try:
        validate_batch([file.filename for file in files], total_bytes)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except OverflowError as error:
        raise HTTPException(status_code=413, detail=str(error)) from error

    try:
        return ocr.recognize(files)
    except OCRBusy as error:
        raise HTTPException(status_code=429, detail=str(error), headers={"Retry-After": "3"}) from error
    except Exception as error:
        logger.exception("OCR processing failed")
        raise HTTPException(status_code=503, detail="OCR 处理失败，请检查本地模型配置和服务日志。") from error


# 手动解析表单以限制文件数和字段名，需显式告诉 Swagger 多个文件使用同一字段。
UPLOAD_SCHEMA = {
    "type": "object",
    "required": ["files"],
    "properties": {
        "files": {
            "type": "array",
            "minItems": 1,
            "maxItems": MAX_FILES,
            "items": {"type": "string", "format": "binary"},
        },
    },
}


def _upload_inputs(form: FormData) -> tuple[list[OCRInput], int]:
    """按上传顺序保留每一个 files 字段及其读取函数，返回输入列表和总字节数。"""
    inputs = []
    total_bytes = 0
    for field, upload in form.multi_items():
        if field != "files" or not isinstance(upload, UploadFile):
            raise HTTPException(status_code=422, detail="请使用 files 字段上传文件。")
        # 至多多读一个字节，既能区分恰好达限与超限，也无需把超大文件全部载入内存。
        read = partial(upload.file.read, MAX_FILE_BYTES + 1)
        inputs.append(OCRInput(upload.filename or "", read))
        total_bytes += upload.size or 0
    return inputs, total_bytes


@app.post(
    OCR_PATH,
    summary="批量识别图片和 PDF",
    description="重复使用 multipart 字段 files 上传文件。响应按文件名索引，包含逐页文本和行级像素坐标。",
    responses={
        400: {"description": "上传表单无效或文件数量超限"},
        413: {"description": "请求体或文件批次大小超限"},
        415: {"description": "请求类型须为 multipart/form-data"},
        422: {"description": "文件名无效、文件重名或缺少文件"},
        429: {"description": "模型正忙"},
        503: {"description": "OCR 服务暂时无法处理请求"},
    },
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"multipart/form-data": {"schema": UPLOAD_SCHEMA}},
        },
    },
)
async def upload_ocr(request: Request, response: Response) -> OCRBatchResult:
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media_type != "multipart/form-data":
        raise HTTPException(status_code=415, detail="请使用 multipart/form-data 上传文件。")

    # 退出表单上下文会关闭上传流，必须在其内部等待工作线程完成读取和识别。
    async with request.form(max_files=MAX_FILES, max_fields=0) as form:
        inputs, total_bytes = _upload_inputs(form)
        result = await run_in_threadpool(recognize_batch, inputs, total_bytes)
    response.headers["Cache-Control"] = "no-store"
    return result


class EncodedFile(BaseModel):
    filename: str = Field(min_length=1, max_length=255, description="原文件名，批次内唯一")
    content_base64: str = Field(
        max_length=MAX_FILE_BASE64,
        description="文件二进制内容的标准 Base64 编码",
    )


def decode_base64(value: str) -> bytes:
    """严格解码单个文件，格式错误只影响该文件的结果。"""
    try:
        return b64decode(value, validate=True)
    except ValueError as error:
        raise OCRFileException("invalid_base64", "文件内容必须是有效的标准 Base64。") from error


def _decoded_size(value: str) -> int:
    """按每四个字符三个字节估算大小，扣除末尾最多两个填充位。"""
    padding = min(2, len(value) - len(value.rstrip("=")))
    return len(value) // 4 * 3 - padding


@mcp.tool
async def ocr_files(
    files: Annotated[list[EncodedFile], Field(min_length=1, max_length=MAX_FILES)],
) -> OCRBatchResult:
    """批量识别 Base64 编码的图片和 PDF。按文件名返回文本、页码、像素尺寸、行级四点坐标和置信度。"""
    inputs = [OCRInput(file.filename, partial(decode_base64, file.content_base64)) for file in files]
    # 预检只估算体积。与上传流一样，逐文件读取时再解码，保留单文件错误隔离。
    total_bytes = sum(_decoded_size(file.content_base64) for file in files)
    try:
        return await run_in_threadpool(recognize_batch, inputs, total_bytes)
    except HTTPException as error:
        # MCP 调用者接收工具错误，HTTP 状态码和响应头仅用于 REST。
        raise ToolError(str(error.detail)) from error


app.mount(MCP_PATH, mcp_app)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=settings.server.host, port=settings.server.port, limit_concurrency=16)
