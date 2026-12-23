import sys
from configparser import ConfigParser
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

ROOT = (
    Path(sys.executable).resolve().parent
    if getattr(sys, "frozen", False)
    else Path(__file__).resolve().parents[1]
)


class ServerSettings(BaseModel, extra="forbid"):
    host: str = "127.0.0.1"
    port: int = Field(8000, ge=1, le=65535)
    cors_origins: list[str] = Field(default_factory=list)


class OCRSettings(BaseModel, extra="forbid"):
    model_dir: Path
    device: Literal["auto", "cpu"] = "auto"
    cpu_threads: int = Field(4, ge=1)


class Settings(BaseModel):
    server: ServerSettings
    ocr: OCRSettings


def load_settings() -> Settings:
    config = ConfigParser(interpolation=None)
    with (ROOT / "configs" / "config.ini").open(encoding="utf-8-sig") as file:
        config.read_file(file)

    server = dict(config["server"])
    server["cors_origins"] = [
        origin.strip() for origin in server.get("cors_origins", "").split(",") if origin.strip()
    ]
    ocr = OCRSettings.model_validate(dict(config["ocr"]))
    ocr.model_dir = (ROOT / ocr.model_dir.expanduser()).resolve()
    return Settings(server=ServerSettings.model_validate(server), ocr=ocr)
