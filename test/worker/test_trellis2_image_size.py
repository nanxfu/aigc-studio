"""Independent checks for registry layer measurements and size gate failure evidence."""
import contextlib
import importlib.util
import io
import json
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).resolve().parents[2] / "worker/deploy/check-trellis2-image-size.py"
spec = importlib.util.spec_from_file_location("trellis2_image_size", SCRIPT)
size = importlib.util.module_from_spec(spec)
spec.loader.exec_module(size)


class ImageSizeTests(unittest.TestCase):
    def measure(self, *, published=True, uncompressed=9_000_000_000, layers=(2_000_000_000, 500_000_000),
                image="ghcr.io/test/worker:slim"):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "report.json"
            args = [str(SCRIPT), image, "--output", str(target)]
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
                 patch.object(size, "measure_uncompressed", return_value=uncompressed), \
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
        self.assertIn("docker export", report["uncompressedMethod"])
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

    def test_registry_digest_is_not_misparsed_as_a_tag(self):
        _, status, calls = self.measure(image="ghcr.io/test/worker@sha256:fixed")
        self.assertEqual(status, 0)
        self.assertTrue(calls[1].args[0].endswith("/test/worker/manifests/sha256:fixed"))

    def test_uncompressed_export_counts_stream_and_removes_only_created_container(self):
        process = Mock(stdout=io.BytesIO(b"uncompressed-rootfs-tar"))
        process.wait.return_value = 0
        with patch.object(size.subprocess, "check_output", return_value="task-container\n"), \
             patch.object(size.subprocess, "Popen", return_value=process) as launch, \
             patch.object(size.subprocess, "run") as cleanup:
            self.assertEqual(size.measure_uncompressed("image"), len(b"uncompressed-rootfs-tar"))
        self.assertEqual(launch.call_args.args[0], ["docker", "export", "task-container"])
        self.assertEqual(cleanup.call_args.args[0], ["docker", "rm", "task-container"])

    def test_export_failure_still_removes_created_container(self):
        process = Mock(stdout=io.BytesIO(b"partial-tar"))
        process.wait.return_value = 1
        with patch.object(size.subprocess, "check_output", return_value="task-container\n"), \
             patch.object(size.subprocess, "Popen", return_value=process), \
             patch.object(size.subprocess, "run") as cleanup:
            with self.assertRaisesRegex(RuntimeError, "export failed"):
                size.measure_uncompressed("image")
        self.assertEqual(cleanup.call_args.args[0], ["docker", "rm", "task-container"])


if __name__ == "__main__":
    unittest.main()
