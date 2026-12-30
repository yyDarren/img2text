"""通过 HTTP 覆盖 REST 和 MCP 共用的批次约束，不依赖本地模型。"""

import unittest
from base64 import b64encode
from contextlib import ExitStack
from io import BytesIO
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from app import main


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        stack = ExitStack()
        cls.addClassCleanup(stack.close)
        cls.client = stack.enter_context(TestClient(main.app))

    def upload(self, *files):
        return self.client.post("/api/v1/ocr", files=[("files", pair) for pair in files])

    def mcp_call(self, files):
        response = self.client.post(
            "/mcp/",
            headers={"Accept": "application/json, text/event-stream"},
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "ocr_files", "arguments": {"files": files}},
            },
        )
        self.assertEqual(response.status_code, 200)
        return response.json()["result"]

    def test_public_routes_and_upload_schema(self):
        home = self.client.get("/")
        self.assertEqual(home.headers["cache-control"], "no-cache")
        self.assertIn("/ui/app.js", home.text)
        self.assertIn("/ui/swagger/swagger-ui-bundle.js", self.client.get("/docs").text)
        self.assertEqual(self.client.get("/healthz").json(), {"status": "ok"})
        paths = self.client.get("/openapi.json").json()["paths"]
        self.assertEqual(set(paths), {"/healthz", "/api/v1/ocr"})
        content = paths["/api/v1/ocr"]["post"]["requestBody"]["content"]
        schema = content["multipart/form-data"]["schema"]
        self.assertEqual(schema["required"], ["files"])
        self.assertEqual(schema["properties"]["files"]["maxItems"], 20)

    def test_invalid_requests_are_rejected_before_inference(self):
        path = "/api/v1/ocr"
        self.assertEqual(self.client.post(path, json={}).status_code, 415)
        self.assertEqual(self.client.post(path, files={"file": ("a", b"x")}).status_code, 422)
        self.assertEqual(self.upload(*[(str(i), b"x") for i in range(21)]).status_code, 400)
        duplicate = self.upload(("a.png", b"x"), ("a.png", b"y"))
        self.assertEqual(duplicate.status_code, 422)
        self.assertEqual(duplicate.json(), {"detail": "同一批次有重名文件，请重命名后再上传。"})
        for endpoint, limit in [("/mcp/", main.MCP_JSON_LIMIT), (path, main.MULTIPART_LIMIT)]:
            with self.subTest(endpoint=endpoint):
                response = self.client.post(endpoint, headers={"Content-Length": str(limit + 1)})
                self.assertEqual(response.status_code, 413)
                self.assertEqual(response.json(), {"detail": "请求体超出大小限制。"})

    def test_busy_and_unavailable(self):
        with main.ocr._lock:
            busy = self.upload(("a", b"x"))
        self.assertEqual(busy.status_code, 429)
        self.assertEqual(busy.headers["retry-after"], "3")
        with (
            patch.object(main.ocr, "recognize", side_effect=RuntimeError),
            self.assertLogs(main.logger, "ERROR"),
        ):
            unavailable = self.upload(("a", b"x"))
        self.assertEqual(unavailable.status_code, 503)
        self.assertEqual(unavailable.json()["detail"], "OCR 处理失败，请检查本地模型配置和服务日志。")

    def test_chunked_request_without_content_length(self):
        # 将预算缩小，避免为了覆盖传输层上限而为测试分配上百 MiB。
        with patch.object(main, "MULTIPART_LIMIT", 32):
            response = self.client.post(
                "/api/v1/ocr",
                content=iter([b"--test\r\n", b"Content-Disposition: form-data; name=files\r\n"]),
                headers={"Content-Type": "multipart/form-data; boundary=test"},
            )
        self.assertNotIn("content-length", response.request.headers)
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.json()["detail"], "请求体超出大小限制。")

    def test_rest_and_mcp_return_the_same_mixed_batch(self):
        image = BytesIO()
        Image.new("RGB", (60, 40)).save(image, "PNG")
        files = [("空.png", b""), ("page.png", image.getvalue())]
        with patch.object(main.ocr, "_infer", return_value=(None, None)):
            response = self.upload(*files)
            tool = self.mcp_call(
                [
                    {"filename": name, "content_base64": b64encode(data).decode("ascii")}
                    for name, data in files
                ]
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertFalse(tool["isError"])
        self.assertEqual(tool["structuredContent"], response.json())
        results = response.json()["results"]
        self.assertEqual(list(results), ["空.png", "page.png"])
        self.assertEqual(
            results["空.png"], {"status": "error", "code": "empty_file", "message": "文件为空。"}
        )
        self.assertEqual(
            results["page.png"],
            {
                "status": "ok",
                "type": "image",
                "text": "",
                "pages": [{"page": 1, "width": 60, "height": 40, "text": "", "lines": []}],
            },
        )

    def test_mcp_file_error_and_tool_error_are_distinct(self):
        entry = {"filename": "a.png", "content_base64": "%%%"}
        single = self.mcp_call([entry])
        self.assertEqual(single["structuredContent"]["results"]["a.png"]["code"], "invalid_base64")
        self.assertTrue(self.mcp_call([entry, entry])["isError"])

    def test_mcp_counts_decoded_bytes_before_reading(self):
        files = [
            {"filename": str(n), "content_base64": b64encode(b"x" * n).decode("ascii")} for n in (1, 2, 3)
        ]
        with patch.object(main, "validate_batch", wraps=main.validate_batch) as validate:
            self.mcp_call(files)
        validate.assert_called_once_with(["1", "2", "3"], 6)
