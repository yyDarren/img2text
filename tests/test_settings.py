"""用临时配置验证路径解析和校验行为，避免读写用户的模型配置。"""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from pydantic import ValidationError

from app import settings


class SettingsTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.config = self.root / "configs" / "config.ini"
        self.config.parent.mkdir()

    def load(self, server="", ocr=""):
        self.config.write_text(
            f"[server]\n{server}\n[ocr]\nmodel_dir = models/100%\n{ocr}\n",
            encoding="utf-8-sig",
        )
        with patch.object(settings, "ROOT", self.root):
            return settings.load_settings()

    def test_defaults_and_relative_path(self):
        config = self.load()
        self.assertEqual(config.server.model_dump(), {"host": "127.0.0.1", "port": 8000, "cors_origins": []})
        self.assertEqual(config.ocr.model_dir, (self.root / "models" / "100%").resolve())
        self.assertEqual((config.ocr.device, config.ocr.cpu_threads), ("auto", 4))

    def test_origins_and_invalid_options(self):
        config = self.load("cors_origins = http://localhost, , https://example.org,")
        self.assertEqual(config.server.cors_origins, ["http://localhost", "https://example.org"])
        for server, ocr in [
            ("port = 0", ""),
            ("unknown = 1", ""),
            ("", "device = cuda"),
            ("", "cpu_threads = 0"),
        ]:
            with self.subTest(server=server, ocr=ocr), self.assertRaises(ValidationError):
                self.load(server, ocr)
