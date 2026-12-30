"""REST 和 MCP 共用的输入、批次校验与结果模型。此层不依赖 Web 框架和推理引擎。"""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Annotated, Literal

from pydantic import BaseModel, Field

MIB = 1024 * 1024
MAX_FILES = 20
MAX_FILE_BYTES = 25 * MIB
MAX_BATCH_BYTES = 100 * MIB


@dataclass(frozen=True)
class OCRInput:
    """单个待识别文件。取得批次锁后才调用 read 读取上传流或解码 Base64。"""

    filename: str
    read: Callable[[], bytes]


def validate_batch(filenames: list[str], total_bytes: int) -> None:
    """按数量、文件名、重名、总体积的顺序校验，保留多处违规时的首个报错。"""
    if not 1 <= len(filenames) <= MAX_FILES:
        raise ValueError(f"每次请选择 1 至 {MAX_FILES} 个文件。")
    for filename in filenames:
        if (
            not filename.strip()
            or filename in {".", ".."}
            or len(filename) > 255
            or any(character in "/\\" or ord(character) < 32 for character in filename)
        ):
            raise ValueError("文件名须为 1 至 255 个字符，且不能包含目录或控制字符。")
    # 返回结果以原文件名为键。保留原始大小写和空格，仅拒绝完全相同的名字。
    if len(set(filenames)) != len(filenames):
        raise ValueError("同一批次有重名文件，请重命名后再上传。")
    if total_bytes > MAX_BATCH_BYTES:
        raise OverflowError(f"每批文件总大小不能超过 {MAX_BATCH_BYTES // MIB} MiB。")


# 模型的文档字符串会进入 OpenAPI 和 MCP 的公开描述，因此用普通注释解释字段语义。
# 坐标以方向校正后的图片或 PDF 渲染图为基准，单位为像素。
Point = tuple[float, float]


class OCRLine(BaseModel):
    text: str
    box: tuple[Point, Point, Point, Point]
    confidence: float = Field(ge=0, le=1)


class OCRPage(BaseModel):
    # 图片帧号和 PDF 页码均从 1 开始。
    page: int
    width: int
    height: int
    text: str
    lines: list[OCRLine]


class OCRDocument(BaseModel):
    status: Literal["ok"] = "ok"
    type: Literal["image", "pdf"]
    text: str
    pages: list[OCRPage]


class OCRFileError(BaseModel):
    status: Literal["error"] = "error"
    code: str
    message: str


class OCRBatchResult(BaseModel):
    # 同一批次可部分成功，调用方按 status 区分文档与文件错误。
    results: dict[str, Annotated[OCRDocument | OCRFileError, Field(discriminator="status")]]


class OCRFileException(ValueError):
    """可归因于单个文件的异常，由识别服务转换为 OCRFileError。"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class OCRBusy(RuntimeError):
    """已有批次占用识别服务，当前请求不排队。"""
