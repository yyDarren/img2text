"""读取工作台与 OCR 配置，统一源码运行和打包运行时的资源路径。"""

import sys
from configparser import ConfigParser
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

# 路径不能依赖调用者的工作目录。打包后配置和网页与可执行文件同级。
ROOT = (
    Path(sys.executable).resolve().parent
    if getattr(sys, "frozen", False)
    else Path(__file__).resolve().parents[1]
)


# 监听地址、端口以及可选的跨域来源白名单。
class ServerSettings(BaseModel, extra="forbid"):
    host: str = "127.0.0.1"
    port: int = Field(8000, ge=1, le=65535)
    cors_origins: list[str] = Field(default_factory=list)


# 约束模型位置、设备选择和 ONNX 算子内部的 CPU 线程数。
class OCRSettings(BaseModel, extra="forbid"):
    model_dir: Path
    device: Literal["auto", "cpu"] = "auto"
    cpu_threads: int = Field(4, ge=1)


class Settings(BaseModel):
    server: ServerSettings
    ocr: OCRSettings


def load_settings() -> Settings:
    """加载两个必需的 INI 分区，配置缺失或字段无效时让服务在启动阶段报错。"""
    # 禁用百分号插值，按原文读取路径。utf-8-sig 同时兼容带 BOM 的配置。
    config = ConfigParser(interpolation=None)
    with (ROOT / "configs" / "config.ini").open(encoding="utf-8-sig") as file:
        config.read_file(file)

    server_options = dict(config["server"])
    origins = server_options.get("cors_origins", "")
    allowed_origins = [origin.strip() for origin in origins.split(",") if origin.strip()]
    ocr = OCRSettings.model_validate(dict(config["ocr"]))
    ocr.model_dir = (ROOT / ocr.model_dir.expanduser()).resolve()
    server = ServerSettings.model_validate({**server_options, "cors_origins": allowed_origins})
    return Settings(server=server, ocr=ocr)
