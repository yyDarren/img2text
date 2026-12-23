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
from starlette.datastructures import UploadFile
from starlette.types import ASGIApp, Receive, Scope, Send

from app.ocr import (
    MAX_BATCH_BYTES, MAX_FILE_BYTES, MAX_FILES, OCRBatchResult, OCRBusy, OCRFileException,
    OCRInput, OCRService, validate_batch,
)
from app.settings import ROOT, load_settings

logger = logging.getLogger(__name__)
settings = load_settings()
ocr = OCRService(settings.ocr)
web_root = ROOT / "ui"
OCR_PATH = "/api/v1/ocr"
MCP_PATH = "/mcp"
MAX_FILE_BASE64 = 4 * ((MAX_FILE_BYTES + 2) // 3)
MULTIPART_LIMIT = MAX_BATCH_BYTES + 128 * 1024
MCP_JSON_LIMIT = 4 * ((MAX_BATCH_BYTES + 2) // 3) + 128 * 1024


class RequestSizeLimit:
    def __init__(self, app: ASGIApp):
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

        async def limited_receive():
            nonlocal remaining
            message = await receive()
            remaining -= len(message.get("body", b""))
            if remaining < 0:
                raise HTTPException(status_code=413, detail=detail)
            return message

        await self.app(scope, limited_receive, send)


mcp = FastMCP("OCR 工作台", mask_error_details=True)
mcp_app = mcp.http_app(path="/", transport="streamable-http", stateless_http=True, json_response=True)
app = FastAPI(
    title="OCR 工作台 API", version="1.0.0",
    docs_url=None, redoc_url=None, lifespan=mcp_app.lifespan,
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
            "content": {"multipart/form-data": {"schema": {
                "type": "object",
                "required": ["files"],
                "properties": {"files": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": MAX_FILES,
                    "items": {"type": "string", "format": "binary"},
                }},
            }}},
        },
    },
)
async def upload_ocr(request: Request, response: Response) -> OCRBatchResult:
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media_type != "multipart/form-data":
        raise HTTPException(status_code=415, detail="请使用 multipart/form-data 上传文件。")

    async with request.form(max_files=MAX_FILES, max_fields=0) as form:
        inputs = []
        total_bytes = 0
        for field, upload in form.multi_items():
            if field != "files" or not isinstance(upload, UploadFile):
                raise HTTPException(status_code=422, detail="请使用 files 字段上传文件。")
            inputs.append(OCRInput(upload.filename or "", partial(upload.file.read, MAX_FILE_BYTES + 1)))
            total_bytes += upload.size or 0
        result = await run_in_threadpool(recognize_batch, inputs, total_bytes)
    response.headers["Cache-Control"] = "no-store"
    return result


class EncodedFile(BaseModel):
    filename: str = Field(min_length=1, max_length=255, description="原文件名，批次内唯一")
    content_base64: str = Field(
        max_length=MAX_FILE_BASE64, description="文件二进制内容的标准 Base64 编码",
    )


def decode_base64(value: str) -> bytes:
    try:
        return b64decode(value, validate=True)
    except ValueError as error:
        raise OCRFileException("invalid_base64", "文件内容必须是有效的标准 Base64。") from error


@mcp.tool
async def ocr_files(
    files: Annotated[list[EncodedFile], Field(min_length=1, max_length=MAX_FILES)],
) -> OCRBatchResult:
    """批量识别 Base64 编码的图片和 PDF。按文件名返回文本、页码、像素尺寸、行级四点坐标和置信度。"""
    inputs = [OCRInput(file.filename, partial(decode_base64, file.content_base64)) for file in files]
    total_bytes = sum(
        len(value) // 4 * 3 - min(2, len(value) - len(value.rstrip("=")))
        for value in (file.content_base64 for file in files)
    )
    try:
        return await run_in_threadpool(recognize_batch, inputs, total_bytes)
    except HTTPException as error:
        raise ToolError(str(error.detail)) from error


app.mount(MCP_PATH, mcp_app)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=settings.server.host, port=settings.server.port, limit_concurrency=16)
