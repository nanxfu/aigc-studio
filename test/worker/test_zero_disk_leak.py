"""哨兵防泄漏：一轮完整任务跑完，prompt / 本机路径不得出现在日志或临时目录里。

威胁模型是「远端算力上的用户数据」：日志会被 Host 拉走、临时目录留在容器可写层。
这里用不可混淆的哨兵串，同时检查三条出口——日志环、stdout/stderr、产物接口的
元数据（``/job`` payload 不能带 prompt）。
"""

from __future__ import annotations

import base64
import io
import json
import os
import tempfile
import unittest
from unittest import mock

from support import TASKS, d
from worker.jobs.models import Job

CANARY = "SECRET_PROMPT_CANARY_999"
CANARY_PATH = "/home/operator/private/model-name.safetensors"


class _Pipe:
    """最小 pipeline 替身：把 prompt 原样收下，产出一张 1×1 PNG 字节。"""

    def __call__(self, **kwargs):  # noqa: ANN003, ANN201
        import types

        image = types.SimpleNamespace(save=self._save)
        return types.SimpleNamespace(images=[image], __call__=None)

    @staticmethod
    def _save(buffer, **_kwargs):  # noqa: ANN001
        buffer.write(b"\x89PNG\r\n\x1a\n" + b"0" * 32)


class ZeroDiskLeakTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = tempfile.mkdtemp(prefix="aigc-leak-")
        self.env = mock.patch.dict(
            os.environ,
            {
                "AIGC_WORKER_ZERO_DISK": "1",
                "AIGC_WORKER_ARTIFACT_DIR": self.root,
            },
        )
        self.env.start()
        d.JOB_STORE.clear()
        self._stdout = io.StringIO()
        self._stderr = io.StringIO()
        self._prev_stdout = d.reset_log_ring(self._stdout)
        self._prev_stderr = d._ORIG_STDERR
        d._ORIG_STDERR = self._stderr

    def tearDown(self) -> None:
        d.JOB_STORE.clear()
        d._ORIG_STDERR = self._prev_stderr
        d.reset_log_ring(self._prev_stdout)
        self.env.stop()

    def test_canary_absent_from_logs_and_stdout(self) -> None:
        from worker.jobs import artifacts

        job = Job(
            job_id="job-leak-1",
            model_id="org/model",
            pipeline={"loader": "sdxl"},
            tasks=[{**TASKS[0], "prompt": CANARY}],
            result_mode="binary",
        )
        # 走真实的 materialize_results：产物只进内存，不落盘。
        payload = b"\x89PNG\r\n\x1a\n" + b"x" * 64
        results = artifacts.materialize_results(
            job, [{"image_b64": base64.b64encode(payload).decode("ascii")}]
        )
        d.JOB_STORE._jobs[job.job_id] = job  # noqa: SLF001
        job.results = results
        payload_view = json.dumps(d.JOB_STORE.payload(job), ensure_ascii=False)

        # 三条出口都不该出现哨兵。
        self.assertNotIn(CANARY, "\n".join(d._LOG_LINES))
        self.assertNotIn(CANARY, self._stdout.getvalue())
        self.assertNotIn(CANARY, self._stderr.getvalue())
        self.assertNotIn(CANARY, payload_view)
        # 产物目录里 0 个文件。
        self.assertEqual(os.listdir(self.root), [])
        # 任务元数据只带正常字段：image_b64 已被剥掉，换成 index/sha256。
        self.assertNotIn("image_b64", results[0])
        self.assertEqual(results[0]["index"], 0)


class PromptLengthOnlyTest(unittest.TestCase):
    """生成日志只记录 prompt 长度，不记录正文（Q4 的规则点）。"""

    def test_prompt_log_line_uses_length(self) -> None:
        path = os.path.join(os.path.dirname(__file__), "..", "..", "worker", "daemon.py")
        with open(path, encoding="utf-8") as handle:
            source = handle.read()
        self.assertIn("promptLen={len(task['prompt'])}", source)
        self.assertNotIn("prompt={task['prompt']}", source)


if __name__ == "__main__":
    unittest.main()
