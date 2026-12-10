"""/health 快照。

字段齐全与状态映射、queue_depth 跟随队列、锁顺序（先取样后取队列深度）、依赖版本快照与显存快照。

拆分自 test/daemon-unit.py，运行：python test/worker/test_health.py
"""

from __future__ import annotations

import inspect
import json
import os
import sys
import types
from unittest import mock

from support import CONTRACT_VERSION, DaemonUnitTest, d, make_pipeline, worker_health
from worker.observability import capabilities as worker_capabilities


class HealthPayloadTest(DaemonUnitTest):
    def test_hardware_keeps_each_card_free_memory_separate(self):
        mib = 1024 * 1024
        cuda = types.SimpleNamespace(
            is_available=lambda: True, device_count=lambda: 2,
            get_device_properties=lambda index: types.SimpleNamespace(name="T4", total_memory=16000 * mib),
            mem_get_info=lambda index: ((14000 if index == 0 else 9000) * mib, 16000 * mib),
        )
        torch = types.SimpleNamespace(cuda=cuda, version=types.SimpleNamespace(cuda="13.0"))
        with mock.patch.dict(sys.modules, {"torch": torch}):
            payload = worker_capabilities.hardware_payload()
        self.assertEqual([card["free_mb"] for card in payload["gpus"]], [14000, 9000])
        self.assertEqual(payload["count"], 2)

    def test_resources_bound_host_memory_by_container_headroom(self):
        from pathlib import Path
        texts = {"/proc/meminfo": "MemAvailable: 20480000 kB\n",
                 "/sys/fs/cgroup/memory.max": str(8 * 1024**3),
                 "/sys/fs/cgroup/memory.current": str(2 * 1024**3)}
        def read(path, *args, **kwargs):
            key = str(path).replace("\\", "/")
            if key not in texts:
                raise FileNotFoundError()
            return texts[key]
        with mock.patch.object(Path, "read_text", read), mock.patch("shutil.disk_usage", return_value=types.SimpleNamespace(free=123456)):
            resources = worker_capabilities.resources_payload()
        self.assertEqual(resources, {"ram_free_mb": 6144, "cache_free_bytes": 123456})

    def test_unreadable_resources_stay_unknown(self):
        from pathlib import Path
        with mock.patch.object(Path, "read_text", side_effect=OSError()), mock.patch("shutil.disk_usage", side_effect=OSError()):
            resources = worker_capabilities.resources_payload()
        self.assertEqual(resources, {"ram_free_mb": None, "cache_free_bytes": None})

    REQUIRED_KEYS = {
        "status",
        "phase",
        "version",
        # 阶段 3：E2EE 公钥子块（未启用时为 None）。
        "e2ee",
        "versions",
        "model_id",
        "loaded",
        "device",
        "device_count",
        "idle_seconds",
        "idle_timeout_sec",
        "jobs_done",
        "queue_depth",
        "last_error",
        "last_error_code",
        "detail",
        "uptime_seconds",
        "tunnel_provider",
        "tunnel_state",
        "tunnel_restarts",
        # colab_local：实际监听端口，Host 用它核对 endpoint_file.port。
        "port",
        "gpu_memory",
        # M3.1 协议 v2：协议版本、能力协商与硬件快照。
        "protocol_version",
        "capabilities",
        "hardware",
        "resources",
        # 阶段 0：cpuOffload 压测口径（模式 / 来源 / 当前管线实际值）。
        "cpu_offload",
        "worker_profile",
        "execution_environment",
    }

    def test_fields_are_complete(self) -> None:
        payload = d.health_payload()
        self.assertEqual(set(payload), self.REQUIRED_KEYS)
        self.assertEqual(payload["phase"], "booting")
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["version"], CONTRACT_VERSION)
        self.assertEqual(payload["protocol_version"], CONTRACT_VERSION)
        self.assertEqual(payload["worker_profile"], "runtime")
        self.assertIsInstance(payload["capabilities"], dict)
        self.assertIn("generate", payload["capabilities"]["tools"])
        self.assertIn("inline", payload["capabilities"]["result_modes"])
        self.assertIsInstance(payload["capabilities"]["quantization"], list)
        # 零落盘 + 阅后即焚的能力位：Host 用它做 UI/日志展示（删除调用本身是无条件的）。
        self.assertIs(payload["capabilities"]["artifact_delete"], True)
        self.assertIs(payload["capabilities"]["cancel"], True)
        self.assertIsInstance(payload["capabilities"]["zero_disk"], bool)
        self.assertGreater(payload["capabilities"]["artifact_max_mb"], 0)
        self.assertIsNone(payload["hardware"])
        self.assertEqual(payload["idle_timeout_sec"], 1800)
        self.assertGreaterEqual(payload["idle_seconds"], 0)
        self.assertGreaterEqual(payload["uptime_seconds"], 0)
        self.assertIsInstance(payload["versions"], dict)
        self.assertIsInstance(payload["versions"].get("python"), str)
        # 单测环境没有加载 torch：显存快照必须是 null，不能因此影响 status/phase。
        with mock.patch.dict(sys.modules, {"torch": None}):
            payload = d.health_payload()
        self.assertIsNone(payload["gpu_memory"])
        self.assertEqual(payload["status"], "ok")

    def test_gpu_memory_reports_mib_snapshot(self) -> None:
        """torch 已加载且 CUDA 可用：显存三项按 MiB 取整上报，不影响 status/phase。"""
        mib = 1024 * 1024
        fake_torch = types.ModuleType("torch")
        fake_torch.cuda = types.SimpleNamespace(
            is_available=lambda: True,
            memory_allocated=lambda: 10347 * mib + 123456,
            memory_reserved=lambda: 12000 * mib,
            max_memory_allocated=lambda: 13000 * mib + 999,
        )
        with mock.patch.dict(sys.modules, {"torch": fake_torch}):
            payload = d.health_payload()
        self.assertEqual(
            payload["gpu_memory"],
            {"allocated_mb": 10347, "reserved_mb": 12000, "max_allocated_mb": 13000},
        )
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["phase"], "booting")

    def test_gpu_memory_is_null_without_loaded_torch(self) -> None:
        with mock.patch.dict(sys.modules, {"torch": None}):
            self.assertIsNone(d.health_payload()["gpu_memory"])

    def test_gpu_memory_is_null_when_cuda_unavailable(self) -> None:
        fake_torch = types.ModuleType("torch")
        fake_torch.cuda = types.SimpleNamespace(is_available=lambda: False)
        with mock.patch.dict(sys.modules, {"torch": fake_torch}):
            self.assertIsNone(d.health_payload()["gpu_memory"])

    def test_gpu_memory_is_null_on_cuda_error(self) -> None:
        def boom():  # noqa: ANN202
            raise RuntimeError("CUDA driver 异常")

        fake_torch = types.ModuleType("torch")
        fake_torch.cuda = types.SimpleNamespace(is_available=boom)
        with mock.patch.dict(sys.modules, {"torch": fake_torch}):
            payload = d.health_payload()
        self.assertIsNone(payload["gpu_memory"])
        self.assertEqual(payload["status"], "ok")

    def test_error_phase_flips_status(self) -> None:
        d.record_error("load_failed", "pip 失败")
        d.set_phase("error", "启动失败")
        payload = d.health_payload()
        self.assertEqual(payload["status"], "error")
        self.assertEqual(payload["phase"], "error")
        self.assertEqual(payload["last_error_code"], "load_failed")
        self.assertEqual(payload["last_error"], "load_failed: pip 失败")
        self.assertEqual(payload["detail"], "启动失败")

    def test_queue_depth_follows_job_queue(self) -> None:
        d.STATE.waiting = 3  # 0.4.x 的旧字段不再参与统计
        self.assertEqual(d.health_payload()["queue_depth"], 0)
        d.JOB_STORE.submit(make_pipeline(), "org/base-model", [{"prompt": "x"}])
        self.assertEqual(d.health_payload()["queue_depth"], 1)

    def test_loaded_list_is_a_copy(self) -> None:
        d.STATE.loaded = ["sdxl:org/base"]
        payload = d.health_payload()
        self.assertEqual(payload["loaded"], ["sdxl:org/base"])
        self.assertIsNot(payload["loaded"], d.STATE.loaded)


class QuantizationCapabilityTest(DaemonUnitTest):
    """能力协商：只有解释器真的能 import gguf 时才声明轻量档可用。"""

    def test_quantization_payload_probes_importability(self) -> None:
        with mock.patch("importlib.util.find_spec", return_value=object()):
            self.assertEqual(worker_capabilities.quantization_payload(), ["gguf"])
        with mock.patch("importlib.util.find_spec", return_value=None):
            self.assertEqual(worker_capabilities.quantization_payload(), [])
        with mock.patch("importlib.util.find_spec", side_effect=RuntimeError("probe failed")):
            self.assertEqual(worker_capabilities.quantization_payload(), [])

    def test_capabilities_payload_passes_quantization_list(self) -> None:
        payload = worker_capabilities.capabilities_payload(
            loaders=["zimage"],
            quantization=["gguf"],
            worker_profile="3d-devel",
            mesh3d={"geometry": True, "pbr": True, "models": [{"id": "hunyuan3d-2.1", "texture": True}]},
        )
        self.assertEqual(payload["quantization"], ["gguf"])
        self.assertEqual(payload["worker_profile"], "3d-devel")
        self.assertTrue(payload["mesh3d"]["pbr"])


class PipelinePeakResetTest(DaemonUnitTest):
    """INFERENCE_ACCELERATION_RESEARCH §4.3.5 复测建议②：加载 / 切换管线后重置显存峰值。

    口径由 daemon.ensure_pipeline 负责：加载成功后调用 ``torch.cuda.reset_peak_memory_stats()``，
    让 ``/health.gpu_memory.max_allocated_mb`` 反映当前管线峰值而不是进程累计值。
    健康快照本身（三项 MiB 取整、字段集合）不变，所以 HealthPayloadTest 的断言无需同步。
    """

    @staticmethod
    def fake_torch(*, available=True, reset_error=None):  # noqa: ANN201
        calls: list[bool] = []

        def reset_peak_memory_stats() -> None:
            calls.append(True)
            if reset_error is not None:
                raise reset_error

        module = types.ModuleType("torch")
        module.cuda = types.SimpleNamespace(
            is_available=lambda: available,
            reset_peak_memory_stats=reset_peak_memory_stats,
        )
        return module, calls

    def load(self, module, spec=None):  # noqa: ANN001, ANN201
        """在假 torch 下走一次 ensure_pipeline（管线构建本身用替身，不碰 diffusers）。"""
        pipe = object()
        with mock.patch.dict(sys.modules, {"torch": module}), mock.patch.object(
            d.CACHE, "ensure_cache_capacity"
        ), mock.patch.object(d, "build_pipeline", return_value=(pipe, "sdxl:org/base")):
            return d.ensure_pipeline(spec or {"loader": "sdxl", "base": "org/base"})

    def test_resets_peak_after_successful_load(self) -> None:
        module, calls = self.fake_torch()
        pipe, elapsed = self.load(module)
        self.assertIs(d.STATE.pipe, pipe)
        self.assertIsInstance(elapsed, float)
        self.assertEqual(d.STATE.phase, "ready")
        self.assertEqual(calls, [True], "加载成功后必须重置进程累计峰值")
        self.assertLogContains("[cuda] 显存峰值统计已重置")

    def test_does_not_reset_when_cuda_unavailable(self) -> None:
        module, calls = self.fake_torch(available=False)
        self.load(module)
        self.assertEqual(calls, [])
        self.assertEqual(d.STATE.phase, "ready")
        self.assertNotIn("[cuda] 显存峰值统计已重置", self.logs())

    def test_does_not_reset_when_torch_not_loaded(self) -> None:
        """测试替身 / 未装 torch 的环境不为了这次重置额外拉起重库。"""
        with mock.patch.dict(sys.modules, {"torch": None}):
            d.reset_peak_memory_stats()
        self.assertNotIn("[cuda]", self.logs())

    def test_reset_failure_does_not_break_load(self) -> None:
        module, calls = self.fake_torch(reset_error=RuntimeError("CUDA 未初始化"))
        self.load(module)
        self.assertEqual(calls, [True])
        self.assertEqual(d.STATE.phase, "ready")
        self.assertLogContains("重置显存峰值失败（已忽略）")
        # /health 不受影响：观测口径修正失败不能把进程打成 error。
        payload = d.health_payload()
        self.assertEqual(payload["status"], "ok")

    def test_cached_pipeline_is_not_loaded_twice(self) -> None:
        module, calls = self.fake_torch()
        spec = {"loader": "sdxl", "base": "org/base"}
        self.load(module, spec)
        self.load(module, spec)
        self.assertEqual(calls, [True], "同配置复用已加载管线时不应再次重置峰值")

    def test_failed_load_does_not_reset(self) -> None:
        module, calls = self.fake_torch()
        with mock.patch.dict(sys.modules, {"torch": module}), mock.patch.object(
            d.CACHE, "ensure_cache_capacity"
        ), mock.patch.object(d, "build_pipeline", side_effect=d.LoadError("boom")), mock.patch.object(
            d, "free_cuda_cache"
        ):
            with self.assertRaises(d.LoadError):
                d.ensure_pipeline({"loader": "sdxl", "base": "org/base"})
        self.assertEqual(calls, [], "加载失败不重置：此时没有「当前管线」可归属")


class HealthLockOrderTest(DaemonUnitTest):
    """规格 §5.8：锁顺序唯一方向 JOB_LOCK → STATE_LOCK，/health 不能反着取。"""

    def test_queue_depth_is_read_after_releasing_state_lock(self) -> None:
        events: list[str] = []

        class TrackingLock:
            """记录进出临界区：RLock 可重入，只有换掉锁才能观察到"仍在锁内"。"""

            inside = False
            def __enter__(self):
                self.inside = True
                events.append("enter")
                return self

            def __exit__(self, *exc):
                self.inside = False
                events.append("exit")
                return False

        lock = TrackingLock()

        def fake_queue_depth() -> int:
            events.append("queue")
            assert lock.inside is False, "取队列深度时不能仍持有 STATE_LOCK（会与 _finish_job 反向嵌套）"
            return 3

        with mock.patch.object(d, "STATE_LOCK", lock), mock.patch.object(d.JOB_STORE, "queue_depth", fake_queue_depth):
            payload = d.health_payload()

        self.assertEqual(payload["queue_depth"], 3)
        self.assertEqual(events[:2], ["enter", "exit"], "取样必须整段包在 STATE_LOCK 内")
        self.assertLess(events.index("exit"), events.index("queue"))

    def test_payload_builder_cannot_reach_locks(self) -> None:
        """组装层只接受快照与标量：没有任何参数能把锁或状态对象带进去（结构上无法反序）。"""
        params = inspect.signature(worker_health.build_payload).parameters
        # capabilities / hardware / cpu_offload 是纯数据字典（由 capabilities.py 与
        # inference/policy.py 组装），同样不能是锁或状态对象；组装层依旧拿不到任何可变协作者。
        self.assertEqual(
            set(params),
            {
                "snapshot",
                "version",
                "idle_timeout_sec",
                "queue_depth",
                "now",
                "capabilities",
                "hardware",
                "cpu_offload",
                "worker_profile",
                "execution_environment",
                # 阶段 3：E2EE 公钥 + 签名子块（纯数据字典，未启用时为 None）。
                "e2ee",
            },
        )


class HealthVersionsTest(DaemonUnitTest):
    """M4.2：/health.versions 依赖快照只含纯版本号，不含 token / 路径。"""

    def test_versions_are_pure_version_strings(self) -> None:
        payload = d.health_payload()
        versions = payload["versions"]
        self.assertIsInstance(versions, dict)
        self.assertIn("python", versions)
        for key, value in versions.items():
            self.assertIsInstance(value, str, key)
            self.assertRegex(value, r"^[0-9][0-9A-Za-z.+!_-]*$", key)
            self.assertNotIn(os.sep, value)
            self.assertNotIn("/", value)

    def test_token_values_never_leak_into_versions(self) -> None:
        secret = "hf_SECRET_never_in_versions"
        d.CONFIG.hf_token = secret
        with mock.patch.dict(
            os.environ, {"HF_TOKEN": secret, "HUGGING_FACE_HUB_TOKEN": secret}, clear=False
        ):
            versions = d.health_payload()["versions"]
        self.assertNotIn(secret, json.dumps(versions, ensure_ascii=False))

    def test_invalid_versions_are_dropped_without_raising(self) -> None:
        # 同时放一条合法版本：否则"weird 不在结果里"在打桩失效时也会成立（假绿）。
        bad = types.SimpleNamespace(__version__="/home/kaggle/secret/path")
        good = types.SimpleNamespace(__version__="2.4.0")
        with mock.patch.dict(sys.modules, {"fake_weird_module": bad, "fake_good_module": good}):
            with mock.patch.object(
                worker_health,
                "HEALTH_VERSION_MODULES",
                (
                    ("weird", "fake_weird_module", "nonexistent-dist-xyz"),
                    ("good", "fake_good_module", "nonexistent-dist-xyz"),
                ),
            ):
                versions = d.dependency_versions()
        self.assertIn("python", versions)
        self.assertEqual(versions.get("good"), "2.4.0", "打桩的版本表必须真的被读到")
        self.assertNotIn("weird", versions)
        self.assertNotIn("secret", json.dumps(versions, ensure_ascii=False))

    def test_missing_packages_are_omitted(self) -> None:
        present = types.SimpleNamespace(__version__="1.2.3")
        with mock.patch.dict(sys.modules, {"fake_present_module": present}):
            with mock.patch.object(
                worker_health,
                "HEALTH_VERSION_MODULES",
                (
                    ("present", "fake_present_module", "nonexistent-dist-xyz"),
                    ("missing", "definitely_missing_module_xyz", "definitely-missing-dist-xyz"),
                ),
            ):
                versions = d.dependency_versions()
        self.assertEqual(versions.get("present"), "1.2.3", "打桩的版本表必须真的被读到")
        self.assertIsInstance(versions, dict)
        self.assertNotIn("missing", versions)
        self.assertIsInstance(d.health_payload()["versions"], dict)


if __name__ == "__main__":
    import unittest

    unittest.main()
