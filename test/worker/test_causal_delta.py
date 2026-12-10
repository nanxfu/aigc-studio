"""离线回归：潜变量快照（npz）与 CFG 归一化单步因果差分 `Δε`（M5.2）。

只依赖本模块的纯函数与假管线：真实前向需要 GPU 与完整 Diffusers 权重，属于远程 GPU
实验，不在 CI 覆盖范围。凡 import numpy / torch 的用例都同时 gate 全部依赖，缺依赖时
SKIP 而不是 ERROR（仓库 CI 口径，见 AGENTS.md）。
"""

from __future__ import annotations

import base64
import importlib.util
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from worker.attribution.causal_delta import (
    DEGENERATE_EPSILON,
    GRID_SIZE,
    LATENTS_MEMORY_MAX_ENTRIES,
    LATENTS_MAGIC,
    MAX_ABLATED_PROMPTS,
    LatentsUnavailable,
    clear_probe_memory,
    drop_job_memo,
    load_probe_latents,
    load_memoized_probe_latents,
    memoize_probe_latents,
    probe_latent_key,
    probe_latent_path,
    probe_steps,
    prune_probe_latents,
    sanitize_job_id,
    save_probe_latents,
)

HAS_NUMPY = importlib.util.find_spec("numpy") is not None
HAS_TORCH = importlib.util.find_spec("torch") is not None
TENSOR_STACK = HAS_NUMPY and HAS_TORCH


class TestProbeLatentPaths(unittest.TestCase):
    """路径校验是真边界：job id 来自请求体，会直接拼进文件名。"""

    def test_sanitize_replaces_hostile_characters(self) -> None:
        self.assertEqual(sanitize_job_id("../../etc/passwd"), "______etc_passwd")
        self.assertEqual(sanitize_job_id("a b/c"), "a_b_c")
        # 空值兜底成稳定名字，避免退化成 `-0.latents.npz` 这种无主路径。
        self.assertEqual(sanitize_job_id(""), "unknown")
        self.assertEqual(sanitize_job_id(None), "unknown")
        self.assertEqual(sanitize_job_id("   "), "unknown")
        # 合法字符原样保留。
        self.assertEqual(sanitize_job_id("job-2026_ab-9"), "job-2026_ab-9")

    def test_probe_latent_path_stays_inside_cache_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp).resolve()
            for hostile in ("../../etc/passwd", "a b/c", "..\\..\\windows\\system32", "/abs/path"):
                path = probe_latent_path(cache, hostile, 0)
                resolved = path.resolve()
                self.assertEqual(
                    resolved.parent,
                    cache,
                    f"越界路径逃出了缓存目录：{hostile} → {resolved}",
                )
                # 必须真的是缓存目录的子路径，而不是"看起来像"。
                self.assertIn(str(cache), str(resolved))

    def test_probe_latent_path_is_deterministic(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            first = probe_latent_path(tmp, "job-1", 2)
            again = probe_latent_path(tmp, "job-1", 2)
            other = probe_latent_path(tmp, "job-1", 3)
            self.assertEqual(first, again)
            self.assertNotEqual(first, other)
            self.assertEqual(first.name, "job-1-2.latents.npz")

    def test_probe_steps_are_deduped_and_clamped(self) -> None:
        self.assertEqual(probe_steps(25), [6, 13])
        self.assertEqual(probe_steps(4), [1, 2])
        self.assertEqual(probe_steps(1), [0])
        # 0 步（没有采样）不产生目标步。
        self.assertEqual(probe_steps(0), [])
        # 比例在边界外也必须落在合法范围内。
        steps = probe_steps(10, (0.0, 1.0))
        self.assertTrue(all(0 <= step <= 9 for step in steps))
        self.assertEqual(sorted(set(steps)), steps)


@unittest.skipUnless(HAS_NUMPY, "需要 NumPy")
class TestProbeLatentStorage(unittest.TestCase):
    def test_round_trip_preserves_step_sigma_and_shape(self) -> None:
        import numpy as np

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "snap.latents.npz"
            records = [
                {"step": 6, "sigma": 0.75, "tensor": np.full((1, 4, 8, 8), 0.5, np.float32)},
                {"step": 13, "sigma": 0.25, "tensor": np.full((1, 4, 8, 8), -0.25, np.float32)},
            ]
            save_probe_latents(path, records)
            self.assertTrue(path.is_file())

            loaded = load_probe_latents(path)
            self.assertEqual(len(loaded), 2)
            self.assertEqual([item["step"] for item in loaded], [6, 13])
            self.assertAlmostEqual(loaded[0]["sigma"], 0.75, places=5)
            self.assertAlmostEqual(loaded[1]["sigma"], 0.25, places=5)
            self.assertEqual(tuple(loaded[0]["tensor"].shape), (1, 4, 8, 8))
            # float16 存储：数值允许极小误差，但符号与量级必须正确。
            self.assertAlmostEqual(float(loaded[1]["tensor"].ravel()[0]), -0.25, places=3)

    def test_saved_file_is_not_pickle(self) -> None:
        """npz + 无 pickle：宿主与排障脚本读取时不必打开反序列化执行面。"""
        import numpy as np

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "snap.latents.npz"
            save_probe_latents(
                path, [{"step": 0, "sigma": 1.0, "tensor": np.zeros((1, 4, 2, 2), np.float32)}]
            )
            # allow_pickle=False 能读通，说明文件里没有对象数组。
            with np.load(path, allow_pickle=False) as archive:
                self.assertEqual(str(archive["magic"].item()), LATENTS_MAGIC)

    def test_load_rejects_foreign_file(self) -> None:
        import numpy as np

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "other.npz"
            np.savez(path, hello=np.zeros(4))
            with self.assertRaises(ValueError):
                load_probe_latents(path)

    def test_save_writes_no_partial_file_on_failure(self) -> None:
        """落盘失败要清掉临时文件：缓存目录里不能留下半截 npz。"""
        import numpy as np

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "snap.latents.npz"
            with self.assertRaises(ValueError):
                save_probe_latents(path, [{"step": 0, "tensor": np.zeros((1, 4, 2, 2))}] * 99)
            leftovers = [item.name for item in Path(tmp).iterdir()]
            self.assertEqual(leftovers, [])


@unittest.skipUnless(HAS_NUMPY, "需要 NumPy")
class TestPruneProbeLatents(unittest.TestCase):
    def _touch(self, directory: Path, name: str, age_seconds: float) -> Path:
        path = directory / name
        path.write_bytes(b"x")
        stamp = time.time() - age_seconds
        os.utime(path, (stamp, stamp))
        return path

    def test_removes_only_files_past_ttl(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            fresh = self._touch(directory, "fresh.latents.npz", 10)
            stale = self._touch(directory, "stale.latents.npz", 7200)
            unrelated = self._touch(directory, "keep-me.npz", 7200)

            removed = prune_probe_latents(directory, max_age_seconds=3600, max_files=64)

            self.assertEqual(removed, 1)
            self.assertTrue(fresh.is_file())
            self.assertFalse(stale.exists())
            # 只处理 *.latents.npz：同目录下宿主的其它文件必须保留。
            self.assertTrue(unrelated.is_file())

    def test_enforces_file_cap_by_oldest_first(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            newest = self._touch(directory, "newest.latents.npz", 10)
            middle = self._touch(directory, "middle.latents.npz", 100)
            oldest = self._touch(directory, "oldest.latents.npz", 1000)

            removed = prune_probe_latents(directory, max_age_seconds=86400, max_files=1)

            self.assertEqual(removed, 2)
            self.assertTrue(newest.is_file())
            self.assertFalse(middle.exists())
            self.assertFalse(oldest.exists())

    def test_missing_directory_is_not_an_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(prune_probe_latents(Path(tmp) / "nope"), 0)


class _FakeOutput:
    def __init__(self, sample) -> None:  # noqa: ANN001
        self.sample = sample


class _FakePipe:
    """假 UNet 管线：`encode_prompt` 把文本映射成一个标量条件，UNet 把该标量铺满潜变量。

    这样 `eps(x_t, P)` 的每个像素都等于条件值，任意两条提示词的差值范数可以手算：
    `||eps_P - eps_Q|| = |c_P - c_Q| * sqrt(C*H*W)`，比值里 sqrt 项直接约掉。
    """

    def __init__(self, mapping: dict[str, float]) -> None:
        self.mapping = mapping

    def encode_prompt(self, text, **kwargs):  # noqa: ANN001, ANN003
        value = float(self.mapping.get(text, 0.0))
        import torch

        return (torch.tensor([[[value, value]]]), None)

    def unet(self, latent, timestep, encoder_hidden_states=None):  # noqa: ANN001
        import torch

        value = float(encoder_hidden_states[0, 0, 0])
        return _FakeOutput(torch.full_like(latent, value))


@unittest.skipUnless(TENSOR_STACK, "需要 torch 与 numpy")
class TestComputeCausalDelta(unittest.TestCase):
    def _snapshot(self, value: float = 0.0):  # noqa: ANN202
        import numpy as np

        return {"step": 0, "sigma": 10.0, "tensor": np.full((1, 4, 8, 8), value, np.float16)}

    def test_cfg_normalised_ratio_is_hand_computable(self) -> None:
        from worker.attribution.causal_delta import compute_causal_delta

        # P = 1.0，∅ = 0.0 → 分母 = 1.0；P\\c = 0.25 → 分子 = 0.75。
        pipe = _FakePipe({"full": 1.0, "": 0.0, "ablated": 0.25})
        result = compute_causal_delta(
            pipe=pipe,
            snapshots=[self._snapshot()],
            prompt="full",
            negative_prompt="",
            ablated_prompts=["ablated"],
            cfg_scale=7.0,
        )
        self.assertEqual(result["grid"], GRID_SIZE)
        self.assertFalse(result["degenerate"])
        entry = result["results"][0]
        self.assertEqual(entry["index"], 0)
        self.assertAlmostEqual(entry["causal_score"], 0.75, places=6)
        # 只有一个快照时 early / mid 都等于该快照的分值。
        self.assertAlmostEqual(entry["early_score"], 0.75, places=6)
        self.assertAlmostEqual(entry["mid_score"], 0.75, places=6)
        self.assertEqual(len(base64.b64decode(entry["map_b64"])), GRID_SIZE * GRID_SIZE)

    def test_multiple_clauses_are_scored_independently(self) -> None:
        from worker.attribution.causal_delta import compute_causal_delta

        pipe = _FakePipe({"p": 1.0, "": 0.0, "a": 0.5, "b": 0.0})
        result = compute_causal_delta(
            pipe=pipe,
            snapshots=[self._snapshot()],
            prompt="p",
            negative_prompt="",
            ablated_prompts=["a", "b"],
            cfg_scale=7.0,
        )
        scores = [item["causal_score"] for item in result["results"]]
        self.assertAlmostEqual(scores[0], 0.5, places=6)
        self.assertAlmostEqual(scores[1], 1.0, places=6)
        self.assertEqual([item["index"] for item in result["results"]], [0, 1])

    def test_zero_denominator_is_degenerate_not_nan(self) -> None:
        from worker.attribution.causal_delta import compute_causal_delta

        # 条件与无条件完全一致（cfg=0 / 已收敛）：分母为 0，比值无意义。
        pipe = _FakePipe({"p": 0.0, "": 0.0, "a": 0.0})
        result = compute_causal_delta(
            pipe=pipe,
            snapshots=[self._snapshot()],
            prompt="p",
            negative_prompt="",
            ablated_prompts=["a", "b"],
            cfg_scale=0.0,
        )
        self.assertTrue(result["degenerate"])
        for entry in result["results"]:
            self.assertEqual(entry["causal_score"], 0.0)
            self.assertEqual(entry["early_score"], 0.0)
            self.assertEqual(entry["mid_score"], 0.0)
            self.assertEqual(len(base64.b64decode(entry["map_b64"])), GRID_SIZE * GRID_SIZE)

    def test_early_and_mid_scores_come_from_their_own_snapshots(self) -> None:
        from worker.attribution.causal_delta import compute_causal_delta

        pipe = _FakePipe({"p": 1.0, "": 0.0, "a": 0.5})
        snapshots = [self._snapshot(0.0), self._snapshot(0.0)]
        # 用不同的 sigma 区分早段 / 晚段快照（前向结果只依赖条件值，所以分数相同；
        # 这里验证的是两个快照都被消费、且 early/mid 分别取自对应位置）。
        snapshots[0]["sigma"] = 10.0
        snapshots[1]["sigma"] = 5.0
        result = compute_causal_delta(
            pipe=pipe,
            snapshots=snapshots,
            prompt="p",
            negative_prompt="",
            ablated_prompts=["a"],
            cfg_scale=7.0,
        )
        entry = result["results"][0]
        self.assertAlmostEqual(entry["early_score"], 0.5, places=6)
        self.assertAlmostEqual(entry["mid_score"], 0.5, places=6)
        self.assertAlmostEqual(entry["causal_score"], 0.5, places=6)

    def test_ablation_cap_is_enforced(self) -> None:
        from worker.attribution.causal_delta import compute_causal_delta

        pipe = _FakePipe({"p": 1.0, "": 0.0})
        with self.assertRaises(ValueError):
            compute_causal_delta(
                pipe=pipe,
                snapshots=[self._snapshot()],
                prompt="p",
                negative_prompt="",
                ablated_prompts=[f"c{i}" for i in range(MAX_ABLATED_PROMPTS + 1)],
                cfg_scale=7.0,
            )

    def test_no_snapshots_is_an_error(self) -> None:
        from worker.attribution.causal_delta import compute_causal_delta

        with self.assertRaises(RuntimeError):
            compute_causal_delta(
                pipe=_FakePipe({}),
                snapshots=[],
                prompt="p",
                negative_prompt="",
                ablated_prompts=["a"],
                cfg_scale=7.0,
            )

    def test_scores_are_finite_json_safe(self) -> None:
        from worker.attribution.causal_delta import compute_causal_delta

        pipe = _FakePipe({"p": 1.0, "": 0.0, "a": 0.5})
        result = compute_causal_delta(
            pipe=pipe,
            snapshots=[self._snapshot()],
            prompt="p",
            negative_prompt="",
            ablated_prompts=["a"],
            cfg_scale=1.0,
        )
        for value in result["results"][0].values():
            if isinstance(value, float):
                self.assertTrue(value == value)
                self.assertNotIn(value, (float("inf"), float("-inf")))
        # degenerate 必须是真布尔值而不是 numpy 标量，否则 JSON 序列化会失败。
        self.assertIsInstance(result["degenerate"], bool)


class TestLatentsUnavailable(unittest.TestCase):
    def test_is_lookup_error_so_route_maps_to_404(self) -> None:
        # 路由层按这个类型回 404 latents_not_found；改成 Exception 会让宿主误判成 500。
        self.assertTrue(issubclass(LatentsUnavailable, LookupError))

    def test_degenerate_epsilon_is_small_but_nonzero(self) -> None:
        self.assertGreater(DEGENERATE_EPSILON, 0.0)
        self.assertLess(DEGENERATE_EPSILON, 1e-3)


@unittest.skipUnless(TENSOR_STACK, "需要 torch 与 numpy")
class TestLatentProbeCapture(unittest.TestCase):
    """生图期抓取：磁盘模式下 `probeLatents=true` 时目标步必须真的落盘。

    零落盘（默认）走内存 LRU，由 ``TestLatentProbeMemory`` 覆盖；这里固定磁盘模式，
    继续验证 npz 落盘这条老路径没有回归。
    """

    def setUp(self) -> None:
        import sys

        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import support

        self.d = support.d
        self._tmp = tempfile.TemporaryDirectory()
        self.d.CONFIG.work_dir = self._tmp.name
        self._env = mock.patch.dict("os.environ", {"AIGC_WORKER_ZERO_DISK": "0"})
        self._env.start()
        # run_task 按 STATE.sig_params 过滤 kwargs：不给签名就挂不上回调。
        self._prev_sig = set(self.d.STATE.sig_params)
        self.d.STATE.sig_params = {
            "callback_on_step_end",
            "prompt",
            "num_inference_steps",
            "guidance_scale",
            "width",
            "height",
            "generator",
            "negative_prompt",
        }

    def tearDown(self) -> None:
        self.d.STATE.sig_params = self._prev_sig
        self.d.CONFIG.work_dir = ""
        self._tmp.cleanup()
        self._env.stop()

    def _pipe(self):  # noqa: ANN202
        import types

        import torch

        class _Latents:
            def __init__(self, value: float) -> None:
                self.value = value

            def detach(self):  # noqa: ANN201
                return self

            def to(self, _device):  # noqa: ANN001, ANN201
                return self

            def clone(self):  # noqa: ANN201
                return torch.full((1, 4, 4, 4), float(self.value))

        class _Timestep:
            def __init__(self, value: float) -> None:
                self.value = value

            def item(self) -> float:
                return self.value

        class _Image:
            size = (64, 64)

            def save(self, buffer, format):  # noqa: A002, ANN001
                buffer.write(b"png")

            def close(self) -> None:
                pass

        class _Pipe:
            unet = None
            transformer = None
            _execution_device = "cpu"

            def __init__(self, steps: int) -> None:
                self.steps = steps

            def __call__(self, **kwargs):  # noqa: ANN003
                callback = kwargs.get("callback_on_step_end")
                for index in range(self.steps):
                    if callback is not None:
                        callback(self, index, _Timestep(10.0 - index), {"latents": _Latents(index)})
                return types.SimpleNamespace(images=[_Image()])

        return _Pipe(4)

    def _task(self, probe: bool) -> dict:
        return {
            "name": "01",
            "prompt": "1girl",
            "negative_prompt": "",
            "seed": 1,
            "width": 512,
            "height": 512,
            "steps": 4,
            "cfg": 1.0,
            "probe_latents": probe,
            "job_id": "job-probe-1",
            "task_index": 0,
        }

    def test_probe_latents_true_writes_snapshots_at_target_steps(self) -> None:
        result = self.d.run_task(self._pipe(), self._task(True))
        self.assertIn("latentsPath", result)
        self.assertEqual(result["latentsSteps"], probe_steps(4))
        records = load_probe_latents(result["latentsPath"])
        self.assertEqual([item["step"] for item in records], probe_steps(4))
        # sigma 必须是调度器当步给出的时刻，不能是步号反推的假值。
        self.assertAlmostEqual(records[0]["sigma"], 9.0, places=5)
        # 快照落在 work_dir 下的固定缓存目录里，宿主不必猜路径。
        self.assertIn("attribution-latents", result["latentsPath"])

    def test_probe_latents_false_writes_nothing(self) -> None:
        result = self.d.run_task(self._pipe(), self._task(False))
        self.assertNotIn("latentsPath", result)
        self.assertNotIn("latentsSteps", result)
        cache_dir = Path(self._tmp.name) / "attribution-latents"
        self.assertFalse(cache_dir.exists() and any(cache_dir.iterdir()))

    def test_save_failure_does_not_fail_generation(self) -> None:
        """快照是诊断产物：写盘失败必须只记日志，不能把已出的图丢掉。"""
        original = self.d._latent_cache_dir
        try:
            # 指向一个不可能创建成功的路径（父级是文件）。
            blocker = Path(self._tmp.name) / "blocker"
            blocker.write_bytes(b"x")
            self.d._latent_cache_dir = lambda: str(blocker / "nested")
            result = self.d.run_task(self._pipe(), self._task(True))
        finally:
            self.d._latent_cache_dir = original
        self.assertIn("image_b64", result)
        self.assertNotIn("latentsPath", result)


@unittest.skipUnless(TENSOR_STACK, "需要 torch 与 numpy")
class TestAttributionDeltaAction(unittest.TestCase):
    """`POST /attribution_delta` 的服务端入口：参数校验 + 快照定位 + 降级路径。"""

    def setUp(self) -> None:
        import sys

        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import support

        self.d = support.d
        self._tmp = tempfile.TemporaryDirectory()
        self.d.CONFIG.work_dir = self._tmp.name
        self.cache_dir = Path(self.d._latent_cache_dir())
        self.d.JOB_STORE.clear()
        self._env = mock.patch.dict("os.environ", {"AIGC_WORKER_ZERO_DISK": "0"})
        self._env.start()

    def tearDown(self) -> None:
        self.d.JOB_STORE.clear()
        self.d.CONFIG.work_dir = ""
        self._tmp.cleanup()
        self._env.stop()

    def _write_snapshot(self, job_id: str = "job-delta", index: int = 0) -> Path:
        import numpy as np

        path = probe_latent_path(self.cache_dir, job_id, index)
        save_probe_latents(
            path,
            [{"step": 1, "sigma": 5.0, "tensor": np.zeros((1, 4, 4, 4), np.float16)}],
        )
        return path

    def _request(self, **overrides) -> dict:
        payload = {
            "jobId": "job-delta",
            "taskIndex": 0,
            "prompt": "p",
            "negativePrompt": "",
            "ablatedPrompts": ["a"],
            "cfgScale": 7.0,
        }
        payload.update(overrides)
        return payload

    def test_missing_latents_raises_404_shaped_error(self) -> None:
        # 没有快照也没有 job 记录：必须回 LatentsUnavailable，而不是 KeyError / 崩溃。
        with self.assertRaises(LatentsUnavailable):
            self.d.attribution_delta(self._request())

    def test_expired_snapshot_is_rejected(self) -> None:
        path = self._write_snapshot()
        stale = time.time() - (86400 * 2)
        os.utime(path, (stale, stale))
        with self.assertRaises(LatentsUnavailable):
            self.d.attribution_delta(self._request())

    def test_invalid_payloads_raise_request_error(self) -> None:
        from worker.errors import RequestError

        cases = [
            {"jobId": ""},
            {"ablatedPrompts": []},
            {"ablatedPrompts": ["a"] * (MAX_ABLATED_PROMPTS + 1)},
            {"ablatedPrompts": [123]},
            {"prompt": ""},
            {"taskIndex": -1},
            {"taskIndex": "abc"},
            {"cfgScale": -1.0},
            {"cfgScale": "abc"},
            {"negativePrompt": 5},
        ]
        for override in cases:
            with self.subTest(override=override), self.assertRaises(RequestError):
                self.d.attribution_delta(self._request(**override))

    def test_snapshot_path_outside_cache_is_rejected(self) -> None:
        """结果里登记的路径也必须是缓存目录内的文件，不信任外部输入。"""
        outside = Path(self._tmp.name) / "outside.latents.npz"
        outside.write_bytes(b"x")
        self.assertIsNone(self.d._attr_latents_path("job-x", 0, str(outside)))

    def test_resolves_registered_path(self) -> None:
        path = self._write_snapshot()
        self.assertEqual(self.d._attr_latents_path("job-delta", 0, str(path)), str(path.resolve()))

    def test_falls_back_to_conventional_path(self) -> None:
        path = self._write_snapshot("job-fallback", 2)
        resolved = self.d._attr_latents_path("job-fallback", 2, None)
        self.assertEqual(resolved, str(path.resolve()))

    def test_hostile_job_id_cannot_escape_cache_dir(self) -> None:
        self.assertIsNone(self.d._attr_latents_path("../../etc/passwd", 0, None))


@unittest.skipUnless(TENSOR_STACK, "需要 torch 与 numpy")
class TestLatentProbeMemory(unittest.TestCase):
    """零落盘：快照进进程内 LRU，结果只带 ``latentsKey``，缓存目录 0 个新文件。"""

    def setUp(self) -> None:
        import sys

        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import support

        self.d = support.d
        self._tmp = tempfile.TemporaryDirectory()
        self.d.CONFIG.work_dir = self._tmp.name
        self.d.JOB_STORE.clear()
        clear_probe_memory()
        self._env = mock.patch.dict("os.environ", {"AIGC_WORKER_ZERO_DISK": "1"})
        self._env.start()

    def tearDown(self) -> None:
        self.d.JOB_STORE.clear()
        self.d.CONFIG.work_dir = ""
        clear_probe_memory()
        self._tmp.cleanup()
        self._env.stop()

    def test_snapshot_stays_in_memory(self) -> None:
        import numpy as np

        records = [{"step": 1, "sigma": 5.0, "tensor": np.zeros((1, 4, 4, 4), np.float16)}]
        key = memoize_probe_latents(probe_latent_key("job-mem", 0), records)
        self.assertEqual(key, "job-mem-0")
        loaded = load_memoized_probe_latents(key)
        self.assertIsNotNone(loaded)
        self.assertEqual(loaded[0]["step"], 1)
        # 缓存目录（磁盘落点）从头到尾没有出现任何 npz。
        cache_dir = Path(self.d._latent_cache_dir())
        self.assertFalse(cache_dir.exists() and any(cache_dir.iterdir()))

    def test_ttl_and_lru_eviction(self) -> None:
        import numpy as np

        record = [{"step": 1, "sigma": 1.0, "tensor": np.zeros((1, 2, 2, 2), np.float16)}]
        for index in range(LATENTS_MEMORY_MAX_ENTRIES + 1):
            memoize_probe_latents(probe_latent_key("job-lru", index), record)
        # 最老的一份被挤掉。
        self.assertIsNone(load_memoized_probe_latents("job-lru-0"))
        self.assertIsNotNone(
            load_memoized_probe_latents(f"job-lru-{LATENTS_MEMORY_MAX_ENTRIES}")
        )

    def test_expired_entry_is_dropped(self) -> None:
        import numpy as np

        key = memoize_probe_latents(
            probe_latent_key("job-ttl", 0),
            [{"step": 0, "sigma": 0.0, "tensor": np.zeros((1, 1, 1, 1), np.float16)}],
            ttl_seconds=-1,
        )
        self.assertIsNone(load_memoized_probe_latents(key))

    def test_drop_job_memo_clears_all_indexes(self) -> None:
        import numpy as np

        record = [{"step": 0, "sigma": 0.0, "tensor": np.zeros((1, 1, 1, 1), np.float16)}]
        for index in range(3):
            memoize_probe_latents(probe_latent_key("job-drop", index), record)
        self.assertEqual(drop_job_memo("job-drop"), 3)
        self.assertIsNone(load_memoized_probe_latents("job-drop-0"))


@unittest.skipUnless(TENSOR_STACK, "需要 torch 与 numpy")
class TestAttributionDeltaMemory(unittest.TestCase):
    """内存模式：结果带 ``latentsKey``，``/attribution_delta`` 按 key 取快照。"""

    def setUp(self) -> None:
        import sys

        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import support

        self.d = support.d
        self._tmp = tempfile.TemporaryDirectory()
        self.d.CONFIG.work_dir = self._tmp.name
        self.d.JOB_STORE.clear()
        clear_probe_memory()
        self._env = mock.patch.dict("os.environ", {"AIGC_WORKER_ZERO_DISK": "1"})
        self._env.start()

    def tearDown(self) -> None:
        self.d.JOB_STORE.clear()
        self.d.CONFIG.work_dir = ""
        clear_probe_memory()
        self._tmp.cleanup()
        self._env.stop()

    def _job_with_key(self, key: str | None, index: int = 0):  # noqa: ANN202
        from worker.jobs.models import Job

        job = Job(
            job_id="job-delta-mem",
            model_id="org/m",
            pipeline={"loader": "sdxl"},
            tasks=[{"name": "01"}],
            result_mode="binary",
        )
        entry: dict = {"index": index, "sha256": "x", "bytes": 1}
        if key is not None:
            entry["latentsKey"] = key
        job.results = [entry]
        self.d.JOB_STORE._jobs[job.job_id] = job  # noqa: SLF001 - 单测直接注入
        return job

    def test_missing_key_still_raises_404_shaped_error(self) -> None:
        self._job_with_key(None)
        with self.assertRaises(LatentsUnavailable):
            self.d.attribution_delta(self._request())

    def test_unknown_key_raises_latents_unavailable(self) -> None:
        self._job_with_key("job-delta-mem-0")
        with self.assertRaises(LatentsUnavailable):
            self.d.attribution_delta(self._request())

    def _request(self, **overrides) -> dict:
        payload = {
            "jobId": "job-delta-mem",
            "taskIndex": 0,
            "prompt": "p",
            "negativePrompt": "",
            "ablatedPrompts": ["a"],
            "cfgScale": 7.0,
        }
        payload.update(overrides)
        return payload


if __name__ == "__main__":
    unittest.main()
