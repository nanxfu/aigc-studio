"""Independent checks for registry layer measurements and size gate failure evidence."""
import contextlib
import importlib.util
import io
import json
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[2] / "worker/deploy/check-trellis2-image-size.py"
spec = importlib.util.spec_from_file_location("trellis2_image_size", SCRIPT)
size = importlib.util.module_from_spec(spec)
spec.loader.exec_module(size)


class ImageSizeTests(unittest.TestCase):
    def measure(self, *, published=True, uncompressed=9_000_000_000, layers=(2_000_000_000, 500_000_000)):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "report.json"
            args = [str(SCRIPT), "ghcr.io/test/worker:slim", "--output", str(target)]
            if published:
                args.append("--published")
            index = {"manifests": [
                {"digest": "arm", "platform": {"os": "linux", "architecture": "arm64"}},
                {"digest": "amd", "platform": {"os": "linux", "architecture": "amd64"}},
            ]}
            manifest = {"config": {"digest": "config"}, "layers": [
                {"digest": f"layer-{i}", "size": count} for i, count in enumerate(layers)]}
            config = {"history": [{"created_by": "ENV runtime", "empty_layer": True}] + [
                {"created_by": f"COPY layer-{i}"} for i in range(len(layers))]}
            responses = [(dict(token="anonymous-pull"), None), (index, None),
                         (manifest, "sha256:measured"), (config, None)]
            exit_code = 0
            with patch.object(sys, "argv", args), \
                 patch.object(size.subprocess, "check_output", return_value=json.dumps([{"Size": uncompressed}])), \
                 patch.object(size, "get", side_effect=responses) as requests, contextlib.redirect_stdout(io.StringIO()):
                try:
                    size.main()
                except SystemExit as error:
                    exit_code = error.code
            return json.loads(target.read_text()), exit_code, requests.call_args_list

    def test_measures_amd64_compressed_layers_and_skips_empty_history(self):
        report, status, calls = self.measure()
        self.assertEqual(status, 0)
        self.assertEqual(report["compressedBytes"], 2_500_000_000)
        self.assertEqual(report["uncompressedBytes"], 9_000_000_000)
        self.assertEqual(report["sizeGate"], "pass")
        self.assertEqual(report["layers"][0]["command"], "COPY layer-0")
        self.assertTrue(calls[2].args[0].endswith("/manifests/amd"))

    def test_compressed_regression_fails_but_preserves_measurement(self):
        report, status, _ = self.measure(layers=(7_000_000_000,))
        self.assertEqual(status, 1)
        self.assertEqual(report["sizeGate"], "fail")
        self.assertEqual(report["compressedBytes"], 7_000_000_000)
        self.assertIn("20%", report["failures"][0])

    def test_uncompressed_over_budget_fails_independently(self):
        report, status, _ = self.measure(uncompressed=14_000_000_001)
        self.assertEqual(status, 1)
        self.assertEqual(len(report["failures"]), 1)
        self.assertIn("uncompressed", report["failures"][0])

    def test_unpublished_result_never_claims_compressed_gate_passed(self):
        report, status, calls = self.measure(published=False)
        self.assertEqual(status, 0)
        self.assertEqual(calls, [])
        self.assertNotIn("compressedBytes", report)
        self.assertEqual(report["sizeGate"], "uncompressed-only")


if __name__ == "__main__":
    unittest.main()
