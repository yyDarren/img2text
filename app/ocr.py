import logging
from collections.abc import Callable, Iterator
from contextlib import closing, nullcontext
from dataclasses import dataclass
from io import BytesIO
from math import isfinite
from threading import Lock
from typing import Annotated, Literal

import numpy as np
import onnxruntime as ort
import pypdfium2 as pdfium
from PIL import Image, ImageOps, ImageSequence, UnidentifiedImageError
from pydantic import BaseModel, Field
from rapidocr_onnxruntime import RapidOCR
from rapidocr_onnxruntime.utils.infer_engine import ONNXRuntimeError

from app.settings import OCRSettings

logger = logging.getLogger("uvicorn.error").getChild("ocr")
CUDA_PROVIDER = "CUDAExecutionProvider"

MIB = 1024 * 1024
MAX_FILES = 20
MAX_FILE_BYTES = 25 * MIB
MAX_BATCH_BYTES = 100 * MIB
MAX_PAGES = 50
MAX_IMAGE_PIXELS = 24_000_000
OCR_MAX_SIDE = 2000
OCR_MIN_SIDE = 32
PDF_DPI = 200
PDF_MAX_SIDE = 2400
IMAGE_FORMATS = ("JPEG", "PNG", "WEBP", "BMP", "TIFF")

MODEL_FILES = {
    "det_model_path": "ch_PP-OCRv4_det_infer.onnx",
    "cls_model_path": "ch_ppocr_mobile_v2.0_cls_infer.onnx",
    "rec_model_path": "ch_PP-OCRv4_rec_infer.onnx",
}

Point = tuple[float, float]


class OCRLine(BaseModel):
    text: str
    box: tuple[Point, Point, Point, Point]
    confidence: float = Field(ge=0, le=1)


class OCRPage(BaseModel):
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
    results: dict[str, Annotated[OCRDocument | OCRFileError, Field(discriminator="status")]]


class OCRFileException(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class OCRBusy(RuntimeError):
    pass


@dataclass(frozen=True)
class OCRInput:
    filename: str
    read: Callable[[], bytes]


def validate_batch(filenames: list[str], total_bytes: int) -> None:
    if not 1 <= len(filenames) <= MAX_FILES:
        raise ValueError(f"每次请选择 1 至 {MAX_FILES} 个文件。")
    for filename in filenames:
        if (
            not filename.strip() or filename in {".", ".."} or len(filename) > 255
            or any(character in "/\\" or ord(character) < 32 for character in filename)
        ):
            raise ValueError("文件名须为 1 至 255 个字符，且不能包含目录或控制字符。")
    if len(set(filenames)) != len(filenames):
        raise ValueError("同一批次有重名文件，请重命名后再上传。")
    if total_bytes > MAX_BATCH_BYTES:
        raise OverflowError(f"每批文件总大小不能超过 {MAX_BATCH_BYTES // MIB} MiB。")


class OCRService:
    def __init__(self, settings: OCRSettings):
        self.settings = settings
        self._engine: RapidOCR | None = None
        self._device: Literal["cuda", "cpu"] | None = None
        self._lock = Lock()

    def _build_engine(self, paths: dict[str, str], *, use_cuda: bool) -> RapidOCR:
        engine = RapidOCR(
            **paths,
            det_use_cuda=use_cuda, cls_use_cuda=use_cuda, rec_use_cuda=use_cuda,
            max_side_len=OCR_MAX_SIDE,
            intra_op_num_threads=self.settings.cpu_threads,
            inter_op_num_threads=1,
        )
        if use_cuda:
            # RapidOCR 1.4.4 may construct CPU sessions even when CUDA was requested.
            sessions = (
                engine.text_det.infer.session,
                engine.text_cls.infer.session,
                engine.text_rec.session.session,
            )
            providers = [session.get_providers() for session in sessions]
            if not all(stage and stage[0] == CUDA_PROVIDER for stage in providers):
                raise RuntimeError(f"OCR stages did not all initialize CUDA: {providers}")
            for session in sessions:
                session.disable_fallback()
        return engine

    def _get_engine(self) -> RapidOCR:
        if self._engine is not None:
            return self._engine

        paths = {key: self.settings.model_dir / filename for key, filename in MODEL_FILES.items()}
        for path in paths.values():
            if not path.is_file():
                raise FileNotFoundError(path)
        model_paths = {key: str(path) for key, path in paths.items()}

        if self._device is None and self.settings.device == "auto" and CUDA_PROVIDER in ort.get_available_providers():
            try:
                ort.preload_dlls()
                self._engine = self._build_engine(model_paths, use_cuda=True)
            except Exception as error:
                logger.warning("OCR could not initialize CUDA. Switching to CPU. %s", error)
            else:
                self._device = "cuda"
                logger.info("OCR inference is using CUDA.")
                return self._engine

        self._device = "cpu"
        self._engine = self._build_engine(model_paths, use_cuda=False)
        logger.info("OCR inference is using CPU.")
        return self._engine

    def _infer(self, image: np.ndarray):
        options = {"use_det": True, "use_cls": True, "use_rec": True}
        try:
            return self._get_engine()(image, **options)
        except ONNXRuntimeError:
            if self._device != "cuda":
                raise
            logger.warning("CUDA OCR inference failed. Retrying on CPU.", exc_info=True)

        self._device = "cpu"
        self._engine = None
        return self._get_engine()(image, **options)

    def recognize(self, files: list[OCRInput]) -> OCRBatchResult:
        if not self._lock.acquire(blocking=False):
            raise OCRBusy("已有识别任务正在执行，请稍后重试。")
        try:
            results: dict[str, OCRDocument | OCRFileError] = {}
            for file in files:
                try:
                    results[file.filename] = self._read_file(file.read())
                except OCRFileException as error:
                    results[file.filename] = OCRFileError(code=error.code, message=str(error))
            return OCRBatchResult(results=results)
        finally:
            self._lock.release()

    def _read_file(self, data: bytes) -> OCRDocument:
        if not data:
            raise OCRFileException("empty_file", "文件为空。")
        if len(data) > MAX_FILE_BYTES:
            raise OCRFileException("file_too_large", f"单个文件不能超过 {MAX_FILE_BYTES // MIB} MiB。")

        if b"%PDF-" in data[:1024]:
            pages = self._read_pdf(data)
            file_type = "pdf"
        else:
            pages = self._read_image(data)
            file_type = "image"
        return OCRDocument(type=file_type, pages=pages, text="\n\n".join(page.text for page in pages))

    def _read_pdf(self, data: bytes) -> list[OCRPage]:
        try:
            with closing(pdfium.PdfDocument(data)) as document:
                page_count = len(document)
                if page_count == 0:
                    raise OCRFileException("empty_pdf", "PDF 没有可识别的页面。")
                if page_count > MAX_PAGES:
                    raise OCRFileException("too_many_pages", f"单个 PDF 最多支持 {MAX_PAGES} 页。")

                pages = []
                for index in range(page_count):
                    with closing(document[index]) as page:
                        width, height = page.get_size()
                        if not all(isfinite(size) and size > 0 for size in (width, height)):
                            raise OCRFileException("invalid_pdf", f"PDF 第 {index + 1} 页尺寸无效。")
                        scale = min(PDF_DPI / 72, PDF_MAX_SIDE / max(width, height))
                        with closing(page.render(scale=scale, rev_byteorder=True)) as bitmap:
                            with bitmap.to_pil() as image:
                                pages.append(self._recognize_page(image, index + 1))
                return pages
        except pdfium.PdfiumError as error:
            if error.err_code == pdfium.raw.FPDF_ERR_PASSWORD:
                raise OCRFileException("encrypted_pdf", "PDF 已加密，请解密后上传。") from error
            raise OCRFileException("invalid_pdf", "无法打开或渲染 PDF，请检查文件是否完整。") from error

    def _read_image(self, data: bytes) -> list[OCRPage]:
        with closing(self._image_frames(data)) as frames:
            return [self._recognize_page(frame, number) for number, frame in frames]

    def _image_frames(self, data: bytes) -> Iterator[tuple[int, Image.Image]]:
        try:
            with Image.open(BytesIO(data), formats=IMAGE_FORMATS) as image:
                for number, frame in enumerate(ImageSequence.Iterator(image), start=1):
                    if number > MAX_PAGES:
                        raise OCRFileException("too_many_pages", f"单个图片文件最多支持 {MAX_PAGES} 帧。")
                    if frame.width * frame.height > MAX_IMAGE_PIXELS:
                        raise OCRFileException("image_too_large", f"图片每帧不能超过 {MAX_IMAGE_PIXELS:,} 像素。")

                    with ImageOps.exif_transpose(frame) as oriented:
                        yield number, oriented
        except Image.DecompressionBombError as error:
            raise OCRFileException("image_too_large", f"图片每帧不能超过 {MAX_IMAGE_PIXELS:,} 像素。") from error
        except UnidentifiedImageError as error:
            raise OCRFileException("unsupported_file", "无法识别文件，请上传 JPG、PNG、WebP、BMP、TIFF 或 PDF。") from error
        except OCRFileException:
            raise
        except (OSError, SyntaxError, ValueError) as error:
            raise OCRFileException("invalid_image", "无法解码图片，请检查文件是否完整。") from error

    def _recognize_page(self, image: Image.Image, page: int) -> OCRPage:
        width, height = image.size
        scale = min(1.0, OCR_MAX_SIDE / max(width, height))
        sampled_width = max(1, round(width * scale))
        sampled_height = max(1, round(height * scale))
        sampled_size = (sampled_width, sampled_height)
        sampled_image = (
            nullcontext(image) if sampled_size == image.size else image.resize(sampled_size, Image.Resampling.LANCZOS)
        )
        with sampled_image as sampled:
            if sampled.has_transparency_data:
                with sampled.convert("RGBA") as rgba, Image.new("RGB", rgba.size, "white") as background:
                    background.paste(rgba, mask=rgba.getchannel("A"))
                    bgr = np.ascontiguousarray(np.asarray(background)[:, :, ::-1])
            else:
                with sampled.convert("RGB") as rgb:
                    bgr = np.ascontiguousarray(np.asarray(rgb)[:, :, ::-1])

        # Pad the short side so RapidOCR can process narrow images without shifting the origin.
        bottom = max(0, OCR_MIN_SIDE - sampled_height)
        right = max(0, OCR_MIN_SIDE - sampled_width)
        if bottom or right:
            bgr = np.pad(bgr, ((0, bottom), (0, right), (0, 0)), constant_values=255)

        detections, _ = self._infer(bgr)
        x_ratio, y_ratio = width / sampled_width, height / sampled_height
        lines = [
            OCRLine(
                text=text,
                box=[
                    (round(min(float(x) * x_ratio, width), 2), round(min(float(y) * y_ratio, height), 2))
                    for x, y in points
                ],
                confidence=round(float(confidence), 6),
            )
            for points, text, confidence in detections or []
        ]
        return OCRPage(
            page=page, width=image.width, height=image.height, lines=lines,
            text="\n".join(line.text for line in lines),
        )
