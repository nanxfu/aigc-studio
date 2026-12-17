import unittest

from worker.errors import RequestError
from worker.transport.validator import validate_custom_model_url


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


if __name__ == "__main__":
    unittest.main()
