"""解码 PDF 和多帧图片，为 OCRService 提供逐页图像及模型需要的 BGR 像素。"""

from collections.abc import Generator
from contextlib import closing, nullcontext
from io import BytesIO
from math import isfinite

import numpy as np
import pypdfium2 as pdfium
from PIL import Image, ImageOps, ImageSequence, UnidentifiedImageError

from app.contracts import OCRFileException

MAX_PAGES = 50
MAX_IMAGE_PIXELS = 24_000_000
IMAGE_SIZE_ERROR = f"图片每帧不能超过 {MAX_IMAGE_PIXELS:,} 像素。"
IMAGE_FORMATS = ("JPEG", "PNG", "WEBP", "BMP", "TIFF")
PDF_DPI = 200
PDF_MAX_SIDE = 2400
OCR_MAX_SIDE = 2000
OCR_MIN_SIDE = 32


def pdf_pages(data: bytes) -> Generator[tuple[int, Image.Image], None, None]:
    """按页渲染 PDF，返回从 1 开始的页码及该页图像，区分加密与损坏的文件。"""
    try:
        with closing(pdfium.PdfDocument(data)) as document:
            page_count = len(document)
            if page_count == 0:
                raise OCRFileException("empty_pdf", "PDF 没有可识别的页面。")
            if page_count > MAX_PAGES:
                raise OCRFileException("too_many_pages", f"单个 PDF 最多支持 {MAX_PAGES} 页。")

            for index in range(page_count):
                with closing(document[index]) as page:
                    width, height = page.get_size()
                    if not all(isfinite(size) and size > 0 for size in (width, height)):
                        raise OCRFileException("invalid_pdf", f"PDF 第 {index + 1} 页尺寸无效。")

                    # PDF 默认每英寸 72 个点。先按目标 DPI 换算，再限制长边以控制内存。
                    scale = min(PDF_DPI / 72, PDF_MAX_SIDE / max(width, height))
                    # PIL 图像可能与 PDFium 位图共享内存，消费完当前页后才能关闭位图。
                    with (
                        closing(page.render(scale=scale, rev_byteorder=True)) as bitmap,
                        bitmap.to_pil() as image,
                    ):
                        yield index + 1, image
    except pdfium.PdfiumError as error:
        if error.err_code == pdfium.raw.FPDF_ERR_PASSWORD:
            raise OCRFileException("encrypted_pdf", "PDF 已加密，请解密后上传。") from error
        raise OCRFileException("invalid_pdf", "无法打开或渲染 PDF，请检查文件是否完整。") from error


def image_frames(data: bytes) -> Generator[tuple[int, Image.Image], None, None]:
    """逐帧校正 EXIF 方向。帧只在当前迭代中有效，避免同时保留多张大图。"""
    try:
        with Image.open(BytesIO(data), formats=IMAGE_FORMATS) as image:
            for number, frame in enumerate(ImageSequence.Iterator(image), start=1):
                if number > MAX_PAGES:
                    raise OCRFileException("too_many_pages", f"单个图片文件最多支持 {MAX_PAGES} 帧。")
                if frame.width * frame.height > MAX_IMAGE_PIXELS:
                    raise OCRFileException("image_too_large", IMAGE_SIZE_ERROR)

                with ImageOps.exif_transpose(frame) as oriented:
                    yield number, oriented
    except Image.DecompressionBombError as error:
        raise OCRFileException("image_too_large", IMAGE_SIZE_ERROR) from error
    except UnidentifiedImageError as error:
        raise OCRFileException(
            "unsupported_file", "无法识别文件，请上传 JPG、PNG、WebP、BMP、TIFF 或 PDF。"
        ) from error
    except OCRFileException:
        raise
    except (OSError, SyntaxError, ValueError) as error:
        raise OCRFileException("invalid_image", "无法解码图片，请检查文件是否完整。") from error


def _to_bgr(image: Image.Image) -> np.ndarray:
    """在白底上合成透明像素，再将 PIL 的 RGB 转为推理引擎要求的连续 BGR 数组。"""
    if image.has_transparency_data:
        with image.convert("RGBA") as rgba, Image.new("RGB", rgba.size, "white") as background:
            background.paste(rgba, mask=rgba.getchannel("A"))
            return np.ascontiguousarray(np.asarray(background)[:, :, ::-1])
    with image.convert("RGB") as rgb:
        return np.ascontiguousarray(np.asarray(rgb)[:, :, ::-1])


def prepare_image(image: Image.Image) -> tuple[np.ndarray, tuple[int, int]]:
    """返回推理像素和补白前的采样尺寸，后者用于把检测框映射回页面。"""
    width, height = image.size
    scale = min(1.0, OCR_MAX_SIDE / max(width, height))
    sampled_width = max(1, round(width * scale))
    sampled_height = max(1, round(height * scale))
    sampled_size = (sampled_width, sampled_height)

    # 尺寸不变时借用原图，由提供页面的迭代器负责关闭。
    sampled_image = (
        nullcontext(image)
        if sampled_size == image.size
        else image.resize(sampled_size, Image.Resampling.LANCZOS)
    )
    with sampled_image as sampled:
        bgr = _to_bgr(sampled)

    # 窄图只向右、向下补白，满足最小边长要求的同时保持左上角原点不变。
    bottom = max(0, OCR_MIN_SIDE - sampled_height)
    right = max(0, OCR_MIN_SIDE - sampled_width)
    if bottom or right:
        bgr = np.pad(bgr, ((0, bottom), (0, right), (0, 0)), constant_values=255)
    return bgr, sampled_size
