"""用可预测的推理结果检验解码、坐标还原、批次隔离和设备切换。"""

import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import Mock, call, patch

import numpy as np
from PIL import Image
from rapidocr_onnxruntime.utils.infer_engine import ONNXRuntimeError

from app.ocr import MAX_BATCH_BYTES, OCRInput, OCRService, validate_batch
from app.settings import OCRSettings


class OCRTests(unittest.TestCase):
    def setUp(self):
        self.service = OCRService(OCRSettings(model_dir=Path("unused")))

    def test_batch_limits_and_names(self):
        validate_batch([str(i) for i in range(20)], MAX_BATCH_BYTES)
        with self.assertRaises(OverflowError):
            validate_batch(["a"], MAX_BATCH_BYTES + 1)
        for names in ([], ["a", "a"], ["  "], ["."], [".."], ["a/b"], ["a\\b"], ["\t"], ["a" * 256]):
            with self.subTest(names=names), self.assertRaises(ValueError):
                validate_batch(names, 0)

    def test_lock_is_released_after_unexpected_error(self):
        with self.assertRaises(RuntimeError):
            self.service.recognize([OCRInput("a", Mock(side_effect=RuntimeError))])
        result = self.service.recognize([OCRInput("b", lambda: b"bad image")])
        self.assertEqual(result.results["b"].code, "unsupported_file")

    def test_pdf_and_tiff_pages(self):
        for fmt in ("PDF", "TIFF"):
            with self.subTest(fmt=fmt):
                buffer = BytesIO()
                first = Image.new("RGB", (144, 72))
                second = Image.new("RGB", (72, 144))
                first.save(buffer, fmt, save_all=True, append_images=[second], resolution=72)
                line = ([[0, 0], [12, 0], [12, 10], [0, 10]], "行", 0.8)
                with patch.object(self.service, "_infer", return_value=([line, line], None)):
                    doc = self.service._read_file(buffer.getvalue())
                self.assertEqual(doc.text, "行\n行\n\n行\n行")
                self.assertEqual([p.page for p in doc.pages], [1, 2])
                side = 200 if fmt == "PDF" else 72
                self.assertEqual(
                    [(p.width, p.height) for p in doc.pages], [(2 * side, side), (side, 2 * side)]
                )

    def test_sampling_padding_and_box_coordinates(self):
        # 4000×30 缩至 2000×15，再在底部补白。坐标必须按 15 而非 32 还原。
        image = Image.new("RGBA", (4000, 30), (10, 20, 30, 255))
        detection = ([[0, 0], [2001, 0], [2001, 17], [0, 10.123]], "文字", 0.12345678)
        with patch.object(self.service, "_infer", return_value=([detection], None)) as infer:
            page = self.service._recognize_page(image, 1)
        pixels = infer.call_args.args[0]
        self.assertEqual(pixels.shape, (32, 2000, 3))
        self.assertEqual(pixels[0, 0].tolist(), [30, 20, 10])
        self.assertTrue((pixels[15:] == 255).all())
        self.assertEqual(page.lines[0].box, ((0, 0), (4000, 0), (4000, 30), (0, 20.25)))
        self.assertEqual(page.lines[0].confidence, 0.123457)

    def test_transparent_background_and_exif_orientation(self):
        buffer = BytesIO()
        exif = Image.Exif()
        exif[274] = 6
        Image.new("RGBA", (80, 40), (0, 0, 0, 0)).save(buffer, "PNG", exif=exif)
        with patch.object(self.service, "_infer", return_value=(None, None)) as infer:
            page = self.service._read_file(buffer.getvalue()).pages[0]
        self.assertEqual((page.width, page.height), (40, 80))
        self.assertTrue((infer.call_args.args[0] == 255).all())

    def test_cuda_initialization_failure_uses_cpu(self):
        cpu = Mock()
        with (
            patch.object(Path, "is_file", return_value=True),
            patch("app.ocr.ort.get_available_providers", return_value=["CUDAExecutionProvider"]),
            patch("app.ocr.ort.preload_dlls"),
            patch.object(self.service, "_build_engine", side_effect=[RuntimeError, cpu]) as build,
            self.assertLogs("uvicorn.error.ocr", "WARNING"),
        ):
            self.assertIs(self.service._get_engine(), cpu)
            self.assertIs(self.service._get_engine(), cpu)
        self.assertEqual([c.kwargs["use_cuda"] for c in build.call_args_list], [True, False])
        self.assertEqual(self.service._device, "cpu")

    def test_cuda_failure_retries_once_and_reuses_cpu(self):
        pixels = np.zeros((32, 32, 3), dtype=np.uint8)
        gpu = Mock(side_effect=ONNXRuntimeError("GPU"))
        cpu = Mock(return_value=(None, None))
        self.service._device = "cuda"
        self.service._engine = gpu
        with (
            patch.object(Path, "is_file", return_value=True),
            patch.object(self.service, "_build_engine", return_value=cpu) as build,
            self.assertLogs("uvicorn.error.ocr", "WARNING"),
        ):
            for _ in range(2):
                self.service._infer(pixels)
        gpu.assert_called_once()
        build.assert_called_once()
        self.assertFalse(build.call_args.kwargs["use_cuda"])
        self.assertEqual(cpu.call_args_list, [call(pixels, use_det=True, use_cls=True, use_rec=True)] * 2)
