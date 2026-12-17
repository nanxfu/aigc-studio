import http.server
import json
import os
import struct
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

from worker.errors import LoadError, RequestError
from worker.inference import video_wan22
from worker.transport.validator import validate_custom_model_url


def _make_safetensors_bytes(meta: dict | None = None) -> bytes:
    header = json.dumps({"__metadata__": meta or {"test": "1"}}).encode("utf-8")
    return struct.pack("<Q", len(header)) + header + b"\x00" * 16


class TestCustomModelUrlValidation(unittest.TestCase):
    def test_allows_safe_whitelisted_urls(self):
        self.assertEqual(
            validate_custom_model_url("https://civitai.com/api/download/models/12345", "pipeline.singleFileUrl"),
            "https://civitai.com/api/download/models/12345",
        )
        self.assertEqual(
            validate_custom_model_url("https://civitai.red/api/download/models/12345", "pipeline.singleFileUrl"),
            "https://civitai.red/api/download/models/12345",
        )
        self.assertEqual(
            validate_custom_model_url(
                "https://huggingface.co/org/repo/resolve/main/model.safetensors",
                "pipeline.singleFileUrl",
            ),
            "https://huggingface.co/org/repo/resolve/main/model.safetensors",
        )
        self.assertEqual(
            validate_custom_model_url(
                "https://hf-mirror.com/org/repo/resolve/main/model.gguf",
                "video.custom_backbone_url",
            ),
            "https://hf-mirror.com/org/repo/resolve/main/model.gguf",
        )

    def test_rejects_untrusted_hosts_and_unsafe_formats(self):
        with self.assertRaises(RequestError):
            validate_custom_model_url("http://civitai.com/api/download/models/1", "pipeline.singleFileUrl")
        with self.assertRaises(RequestError):
            validate_custom_model_url("https://evil.example.com/model.safetensors", "pipeline.singleFileUrl")
        with self.assertRaises(RequestError):
            validate_custom_model_url("https://huggingface.co/org/repo/resolve/main/bad.ckpt", "pipeline.singleFileUrl")
        with self.assertRaises(RequestError):
            validate_custom_model_url("https://huggingface.co/org/repo/resolve/main/bad.pt", "video.custom_backbone_url")


class TestRemoteDownloadHardening(unittest.TestCase):
    def test_auth_headers_strict_hostname(self):
        with mock.patch.dict(os.environ, {"CIVITAI_API_KEY": "ck", "HF_TOKEN": "hk"}, clear=False):
            self.assertEqual(
                video_wan22._auth_headers_for_url("https://" + "civitai.com/api/download/models/1").get("Authorization"),
                "Bearer ck",
            )
            self.assertNotIn(
                "Authorization",
                video_wan22._auth_headers_for_url("https://" + "evil.example.com/?ref=civitai.com"),
            )
            self.assertNotIn(
                "Authorization",
                video_wan22._auth_headers_for_url("http://" + "civitai.com/api/download/models/1"),
            )

    def test_strip_auth_on_cross_host_redirect(self):
        handler = video_wan22._StripAuthOnCrossHostRedirect()
        req = urllib.request.Request("https://" + "civitai.com/api/download/models/1")
        req.add_header("Authorization", "Bearer secret-key")
        req.add_header("Cookie", "sid=abc")
        redirected = handler.redirect_request(
            req,
            None,
            302,
            "Found",
            {},
            "https://" + "pub-xxx.r2.cloudflarestorage.com/model.safetensors?sig=1",
        )
        self.assertIsNotNone(redirected)
        assert redirected is not None
        self.assertFalse(any(k.lower() in ("authorization", "cookie") for k in redirected.headers))
        self.assertFalse(any(k.lower() in ("authorization", "cookie") for k in redirected.unredirected_hdrs))

    def test_chunked_download_rejects_html_and_invalid_safetensors(self):
        payload = _make_safetensors_bytes()
        state = {"mode": "html"}

        class _Handler(http.server.BaseHTTPRequestHandler):
            def do_HEAD(self):
                self.send_response(200)
                if state["mode"] == "html":
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                else:
                    self.send_header("Content-Type", "application/octet-stream")
                self.end_headers()

            def do_GET(self):
                if state["mode"] == "html":
                    body = b"<html>login required</html>"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html")
                elif state["mode"] == "corrupt":
                    body = b"NOT_A_SAFETENSORS_FILE_DATA_BYTES"
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                else:
                    body = payload
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format, *args):
                return

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                url = f"http://127.0.0.1:{srv.server_port}/model.safetensors"
                dest = Path(tmp) / "model.safetensors"

                with self.assertRaises(LoadError):
                    video_wan22.download_file_chunked(url, dest)
                self.assertFalse(dest.exists())
                self.assertFalse(dest.with_suffix(dest.suffix + ".part").exists())

                state["mode"] = "corrupt"
                with self.assertRaises(LoadError):
                    video_wan22.download_file_chunked(url, dest)
                self.assertFalse(dest.exists())

                state["mode"] = "ok"
                out = video_wan22.download_file_chunked(url, dest)
                self.assertEqual(out.read_bytes(), payload)
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
