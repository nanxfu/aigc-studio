"""Boot reporting and bounded dependency execution without a GPU or network."""
from __future__ import annotations

import base64
import importlib.util
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from support import ROOT, DaemonUnitTest, d
from worker.infra import process


class StartupObservabilityTest(DaemonUnitTest):
    def test_launcher_import_crash_publishes_to_both_rendezvous_channels(self) -> None:
        spec = importlib.util.spec_from_file_location("test_launcher", ROOT / "worker" / "_entry.py")
        assert spec is not None and spec.loader is not None
        launcher = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(launcher)
        with tempfile.TemporaryDirectory() as directory:
            endpoint = Path(directory) / "endpoint.json"
            config = {"endpoint_file": str(endpoint), "ntfy_topic": "anonymous-test"}
            launcher.EMBEDDED_CONFIG_B64 = base64.b64encode(json.dumps(config).encode()).decode()
            with mock.patch.object(launcher, "urlopen") as publish:
                launcher.report_launcher_failure(ImportError("sensitive-local-path"))
            payload = json.loads(endpoint.read_text())
            self.assertEqual(payload["code"], "remote_start_failed")
            self.assertNotIn("sensitive-local-path", json.dumps(payload))
            request = publish.call_args.args[0]
            self.assertEqual(json.loads(request.data), payload)
            self.assertEqual(publish.call_args.kwargs["timeout"], 5)

    def test_streaming_dependency_command_cannot_wait_forever_without_output(self) -> None:
        started = time.monotonic()
        code, tail = process.stream_process([sys.executable, "-c", "import time; time.sleep(30)"], "[test]", 2, timeout_sec=0.1)
        self.assertEqual(code, -1)
        self.assertIn("timed out", tail[-1])
        self.assertLess(time.monotonic() - started, 5)

    def test_import_check_has_a_separate_shorter_timeout(self) -> None:
        with mock.patch.object(process.subprocess, "run", return_value=mock.Mock(stdout="ok", returncode=0)) as run:
            process.run_command_tail(["python", "-c", "pass"], "[test]")
        self.assertEqual(run.call_args.kwargs["timeout"], 120)

    def test_dependency_failures_publish_install_stage_codes(self) -> None:
        torch = mock.Mock()
        torch.cuda.is_available.return_value = True
        torch.cuda.device_count.return_value = 1
        torch.cuda.get_device_name.return_value = "T4"
        for message, code in [("package conflict", "dependency_install_failed"), ("dependency command timed out after 240s", "dependency_install_timeout")]:
            with mock.patch.dict(sys.modules, {"torch": torch}), mock.patch.object(d, "install_dependencies", side_effect=RuntimeError(message)):
                d.runtime_boot()
            self.assertEqual(d.STATE.last_error_code, code)


if __name__ == "__main__":
    unittest.main()
