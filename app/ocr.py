"""识别主流程。入口层提交一批 OCRInput，服务逐文件、逐页推理并还原文字坐标。"""

import logging
from contextlib import closing
from threading import Lock
from typing import Any, Literal

import numpy as np
import onnxruntime as ort
from PIL import Image
from rapidocr_onnxruntime import RapidOCR
from rapidocr_onnxruntime.utils.infer_engine import ONNXRuntimeError

from app.contracts import (
    MAX_BATCH_BYTES,
    MAX_FILE_BYTES,
    MAX_FILES,
    MIB,
    OCRBatchResult,
    OCRBusy,
    OCRDocument,
    OCRFileError,
    OCRFileException,
    OCRInput,
    OCRLine,
    OCRPage,
    Point,
    validate_batch,
)
from app.pages import (
    IMAGE_FORMATS,
    MAX_IMAGE_PIXELS,
    MAX_PAGES,
    OCR_MAX_SIDE,
    OCR_MIN_SIDE,
    PDF_DPI,
    PDF_MAX_SIDE,
    image_frames,
    pdf_pages,
    prepare_image,
)
from app.settings import OCRSettings

logger = logging.getLogger("uvicorn.error").getChild("ocr")
CUDA_PROVIDER = "CUDAExecutionProvider"
PDF_HEADER_BYTES = 1024
MODEL_FILES = {
    "det_model_path": "ch_PP-OCRv4_det_infer.onnx",
    "cls_model_path": "ch_ppocr_mobile_v2.0_cls_infer.onnx",
    "rec_model_path": "ch_PP-OCRv4_rec_infer.onnx",
}


class OCRService:
    """按批次串行处理文件，复用一套延迟初始化的 RapidOCR 引擎。"""

    def __init__(self, settings: OCRSettings) -> None:
        self.settings = settings
        self._engine: RapidOCR | None = None
        self._device: Literal["cuda", "cpu"] | None = None
        self._lock = Lock()

    def recognize(self, files: list[OCRInput]) -> OCRBatchResult:
        """识别已校验的批次。已有批次执行时立即抛出 OCRBusy。"""
        # 锁覆盖读取、解码、推理和设备切换，避免多个批次并行占用内存和同一引擎。
        if not self._lock.acquire(blocking=False):
            raise OCRBusy("已有识别任务正在执行，请稍后重试。")
        try:
            results: dict[str, OCRDocument | OCRFileError] = {}
            for file in files:
                try:
                    results[file.filename] = self._read_file(file.read())
                except OCRFileException as error:
                    # 只隔离已知的文件错误，模型或系统异常交由入口层统一处理。
                    results[file.filename] = OCRFileError(code=error.code, message=str(error))
            return OCRBatchResult(results=results)
        finally:
            self._lock.release()

    def _read_file(self, data: bytes) -> OCRDocument:
        """按文件内容选择解码器，按顺序识别每页，再用空行分隔各页全文。"""
        if not data:
            raise OCRFileException("empty_file", "文件为空。")
        if len(data) > MAX_FILE_BYTES:
            raise OCRFileException("file_too_large", f"单个文件不能超过 {MAX_FILE_BYTES // MIB} MiB。")

        # 沿用文件头探测，文件扩展名不参与服务端的格式判断。
        is_pdf = b"%PDF-" in data[:PDF_HEADER_BYTES]
        source = pdf_pages(data) if is_pdf else image_frames(data)
        # 推理中断时也要立即退出迭代器内部的上下文，释放当前位图和文档。
        with closing(source):
            pages = [self._recognize_page(image, number) for number, image in source]

        return OCRDocument(
            type="pdf" if is_pdf else "image",
            pages=pages,
            text="\n\n".join(page.text for page in pages),
        )

    def _recognize_page(self, image: Image.Image, page: int) -> OCRPage:
        """将页面转为模型输入，再将检测框还原到网页预览使用的页面坐标。"""
        width, height = image.size
        bgr, (sampled_width, sampled_height) = prepare_image(image)
        detections, _ = self._infer(bgr)

        # 缩放后宽高分别取整，两个比例可能略有不同。落入补白区的坐标截到页面边缘。
        x_ratio = width / sampled_width
        y_ratio = height / sampled_height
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
            page=page,
            width=width,
            height=height,
            lines=lines,
            text="\n".join(line.text for line in lines),
        )

    def _infer(self, image: np.ndarray) -> tuple[list[list[Any]] | None, list[float] | None]:
        """返回 RapidOCR 的检测结果和耗时。仅在 CUDA 推理异常时切换设备。"""
        options = {"use_det": True, "use_cls": True, "use_rec": True}
        try:
            return self._get_engine()(image, **options)
        except ONNXRuntimeError:
            if self._device != "cuda":
                raise
            logger.warning("CUDA OCR inference failed. Retrying on CPU.", exc_info=True)

        # 先标记设备再丢弃实例，确保重试和后续页面均使用新建的 CPU 引擎。
        self._device = "cpu"
        self._engine = None
        return self._get_engine()(image, **options)

    def _get_engine(self) -> RapidOCR:
        """首次推理才加载权重。设备已定为 CPU 后，本进程不会再次探测 CUDA。"""
        if self._engine is not None:
            return self._engine

        paths = {key: self.settings.model_dir / filename for key, filename in MODEL_FILES.items()}
        for path in paths.values():
            if not path.is_file():
                raise FileNotFoundError(path)
        model_paths = {key: str(path) for key, path in paths.items()}

        try_cuda = (
            self._device is None
            and self.settings.device == "auto"
            and CUDA_PROVIDER in ort.get_available_providers()
        )
        if try_cuda:
            # DLL 加载、会话创建和提供器检查的异常类型不同，任一步失败都应尝试 CPU。
            try:
                ort.preload_dlls()
                self._engine = self._build_engine(model_paths, use_cuda=True)
            except Exception as error:  # noqa: BLE001
                logger.warning("OCR could not initialize CUDA. Switching to CPU. %s", error)
            else:
                self._device = "cuda"
                logger.info("OCR inference is using CUDA.")
                return self._engine

        self._device = "cpu"
        self._engine = self._build_engine(model_paths, use_cuda=False)
        logger.info("OCR inference is using CPU.")
        return self._engine

    def _build_engine(self, paths: dict[str, str], *, use_cuda: bool) -> RapidOCR:
        """三个阶段统一使用同一设备，避免某个阶段静默退回 CPU。"""
        engine = RapidOCR(
            **paths,
            det_use_cuda=use_cuda,
            cls_use_cuda=use_cuda,
            rec_use_cuda=use_cuda,
            max_side_len=OCR_MAX_SIDE,
            intra_op_num_threads=self.settings.cpu_threads,
            inter_op_num_threads=1,
        )
        if use_cuda:
            # RapidOCR 1.4.4 即使收到 CUDA 参数也可能建立 CPU 会话，需核对实际提供器。
            sessions = (
                engine.text_det.infer.session,
                engine.text_cls.infer.session,
                engine.text_rec.session.session,
            )
            providers = [session.get_providers() for session in sessions]
            if not all(stage and stage[0] == CUDA_PROVIDER for stage in providers):
                raise RuntimeError(f"OCR stages did not all initialize CUDA: {providers}")
            # 禁用会话自身的回退，由 _infer 对整页执行一次统一的 CPU 重试。
            for session in sessions:
                session.disable_fallback()
        return engine


# 旧调用方仍可从 app.ocr 导入原有的模型、校验函数和限制常量。
__all__ = [
    "CUDA_PROVIDER",
    "IMAGE_FORMATS",
    "MAX_BATCH_BYTES",
    "MAX_FILES",
    "MAX_FILE_BYTES",
    "MAX_IMAGE_PIXELS",
    "MAX_PAGES",
    "MIB",
    "MODEL_FILES",
    "OCR_MAX_SIDE",
    "OCR_MIN_SIDE",
    "PDF_DPI",
    "PDF_MAX_SIDE",
    "OCRBatchResult",
    "OCRBusy",
    "OCRDocument",
    "OCRFileError",
    "OCRFileException",
    "OCRInput",
    "OCRLine",
    "OCRPage",
    "OCRService",
    "OCRSettings",
    "Point",
    "validate_batch",
]
