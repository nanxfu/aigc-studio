"""加载器注册表与调度器。

LoaderRegistry 的白名单/keep_set/构建路径、家族分支（flux2 / anima）、调度器配方表。

拆分自 test/daemon-unit.py，运行：python test/worker/test_loaders.py
"""

from __future__ import annotations

import re
import sys
import types
from unittest import mock

from support import (
    DAEMON_PATH,
    DaemonUnitTest,
    d,
    make_spec,
    worker_anima_loader,
    worker_loader_base,
    worker_pipeline_loader,
    worker_registry,
)


class GatedRepoFallbackTest(DaemonUnitTest):
    """受限仓库不参与 variant 回退：第一次 401 就收口，避免被第二次错误覆盖。"""

    def test_gated_repo_stops_retry_and_keeps_reason(self) -> None:
        attempts: list[dict] = []

        class GatedRepoError(RuntimeError):
            pass

        class Factory:
            @staticmethod
            def from_pretrained(source, **kwargs):  # noqa: ANN001
                attempts.append(kwargs)
                raise GatedRepoError(
                    "401 Client Error. Cannot access gated repo for "
                    "url https://huggingface.co/black-forest-labs/FLUX.2-klein-9B"
                )

        with self.assertRaises(d.LoadError) as raised:
            worker_pipeline_loader.from_pretrained_with_variant_fallback(
                Factory,
                "black-forest-labs/FLUX.2-klein-9B",
                {"variant": "fp16"},
                "flux2",
                log=lambda *_: None,
                error_cls=d.LoadError,
            )
        self.assertEqual(len(attempts), 1, "gated 仓库不重试 variant")
        self.assertIn("gated repo", str(raised.exception))
        self.assertIsNotNone(raised.exception.__cause__)

    def test_hf_401_unauthorized_also_stops_retry(self) -> None:
        attempts: list[dict] = []

        class Factory:
            @staticmethod
            def from_pretrained(source, **kwargs):  # noqa: ANN001
                attempts.append(kwargs)
                raise OSError(
                    "401 Client Error: Unauthorized for url: https://huggingface.co/org/model/resolve/main/model_index.json"
                )

        with self.assertRaises(d.LoadError) as raised:
            worker_pipeline_loader.from_pretrained_with_variant_fallback(
                Factory,
                "org/model",
                {"variant": "fp16"},
                "flux2",
                log=lambda *_: None,
                error_cls=d.LoadError,
            )
        self.assertEqual(len(attempts), 1, "HF 401 同样不重试 variant")
        self.assertIn("401 Client Error", str(raised.exception))


class LoaderRegistryBoundaryTest(DaemonUnitTest):
    """切片⑥e：loader 分支收进 LOADERS，白名单 / 垫图 / keep_set / 构建共用同一个入口。"""

    def test_registry_is_the_single_owner_of_the_loader_surface(self) -> None:
        self.assertIsInstance(d.LOADERS, worker_registry.LoaderRegistry)
        self.assertIs(
            d.LOADERS,
            worker_registry.default_registry(),
            "daemon 与 pipeline_loader 必须是同一份注册表，否则白名单会出现两个版本",
        )
        # 白名单与垫图 / 局部重绘能力是注册表的只读投影，不是第二份常量。
        self.assertEqual(d.SUPPORTED_LOADERS, d.LOADERS.names())
        self.assertEqual(d.SUPPORTED_IMG2IMG_LOADERS, d.LOADERS.img2img_names())
        self.assertEqual(d.SUPPORTED_INPAINT_LOADERS, d.LOADERS.inpaint_names())
        self.assertEqual(
            d.SUPPORTED_LOADERS,
            ("sdxl", "sdxl-lora", "flux2", "anima", "zimage", "sana-sprint", "qwen-image-2.1", "chroma", "moss_image", "krea2", "flux3"),
        )
        self.assertEqual(d.SUPPORTED_IMG2IMG_LOADERS, ("sdxl", "sdxl-lora", "zimage", "chroma"))
        # 局部重绘对 SDXL 与 Z-Image 开放：与垫图名单独立登记，互不连坐。
        self.assertEqual(d.SUPPORTED_INPAINT_LOADERS, ("sdxl", "sdxl-lora", "zimage", "chroma"))

    def test_daemon_no_longer_branches_on_loader_names(self) -> None:
        source = DAEMON_PATH.read_text(encoding="utf-8")
        for pattern in ('== "anima"', '== "sdxl"', '== "sdxl-lora"', '== "flux2"'):
            self.assertNotIn(pattern, source, f"daemon.py 不应再按 loader 名分支：{pattern}")
        self.assertIsNone(
            re.search(r"(?m)^from pipeline_loader import .*load_diffusers_pipeline", source),
            "构建入口已归注册表，daemon 不再直接引用",
        )
        self.assertIsNone(re.search(r"(?m)^def _from_pretrained\(", source), "死包装已删")

    def test_build_pipeline_delegates_with_the_live_collaborators(self) -> None:
        seen: list[tuple] = []

        def fake_build(spec, ctx):  # noqa: ANN001, ANN202
            seen.append((spec, ctx))
            return object(), f"{spec['loader']}:{spec['base']}"

        with mock.patch.object(d.LOADERS, "build", side_effect=fake_build):
            _pipe, identity = d.build_pipeline({"loader": "sdxl", "base": "org/base"})
        self.assertEqual(identity, "sdxl:org/base")
        spec, ctx = seen[0]
        self.assertEqual(spec["loader"], "sdxl")
        self.assertIsInstance(ctx, worker_loader_base.LoadContext)
        # 上下文必须握同一份活对象：否则单测替换 CACHE / free_cuda_cache 会打在影子对象上。
        self.assertIs(ctx.cache, d.CACHE)
        self.assertIs(ctx.error_cls, d.LoadError)
        self.assertIs(ctx.request_error_cls, d.RequestError)
        self.assertIs(ctx.release_gpu, d.free_cuda_cache)

    def test_unknown_loader_wording_is_shared_by_submit_and_load(self) -> None:
        """行为变更：加载期不再只说"未知 loader：x"，与提交期用同一句（带 repr 与白名单）。"""
        spec = {"loader": "nope", "base": "org/base"}
        with self.assertRaises(d.RequestError) as load_ctx:
            d.build_pipeline(spec)
        with self.assertRaises(d.RequestError) as submit_ctx:
            d.validate_generate_spec(make_spec(pipeline=spec))
        expected = f"未知 loader：'nope'（支持 {', '.join(d.LOADERS.names())}）"
        self.assertEqual(str(load_ctx.exception), expected)
        self.assertEqual(str(submit_ctx.exception), expected)

    def test_diffusers_entry_rejects_anima_with_a_readable_reason(self) -> None:
        """verify payload 的构建入口只处理 diffusers 家族；anima 要指出正确路径。"""
        with self.assertRaises(ValueError) as ctx:
            worker_pipeline_loader.load_diffusers_pipeline({"loader": "anima", "base": "org/anima"})
        self.assertIn("不是 diffusers 加载器", str(ctx.exception))
        self.assertIn("sdxl, sdxl-lora, flux2", str(ctx.exception))
        with self.assertRaises(ValueError) as unknown:
            worker_pipeline_loader.load_diffusers_pipeline({"loader": "nope", "base": "org/x"})
        self.assertIn("未知 loader：'nope'", str(unknown.exception))

    def test_registry_rejects_duplicate_and_nameless_loaders(self) -> None:
        class Dummy(worker_loader_base.ModelLoader):
            name = "dummy"

        registry = worker_registry.LoaderRegistry([Dummy()])
        with self.assertRaises(ValueError):
            registry.register(Dummy())
        # ModelLoader 基类的 name 是空串：注册表必须当场拒绝，而不是塞进白名单里。
        with self.assertRaises(ValueError):
            worker_registry.LoaderRegistry([worker_loader_base.ModelLoader()])
        self.assertEqual(registry.names(), ("dummy",))

    def test_every_registered_loader_keeps_the_generic_scan_as_its_floor(self) -> None:
        """keep_set 只许多不许少：任何 loader 的 required_repos 都不能窄于通用扫描。"""
        spec = {
            "loader": "sdxl",
            "base": "org/base",
            "vae": {"repo": "Qwen/Qwen-Image"},
            "lora": {"repo": "ByteDance/SDXL-Lightning", "weight": "w.safetensors"},
        }
        generic = d.pipeline_repos(spec)
        for name in d.SUPPORTED_LOADERS:
            spec["loader"] = name
            required = d.LOADERS.required_repos(spec)
            self.assertTrue(set(generic).issubset(set(required)), name)

    def test_keep_set_reads_the_registry_not_the_daemon_alias(self) -> None:
        """缓存闸门必须消费注册表的推导结果，否则新 loader 声明的额外仓库会被删掉。"""

        class ExtraRepoLoader(worker_loader_base.ModelLoader):
            name = "extra"
            supports_img2img = False

            def required_repos(self, spec):  # noqa: ANN001, ANN201
                return ["org/base", "org/extra"]

        with mock.patch.dict(d.LOADERS._loaders, {"extra": ExtraRepoLoader()}):
            keep = d.CACHE.cache_keep_repos({"loader": "extra", "base": "org/base"})
        self.assertEqual(keep, {"org/base", "org/extra"})

    def test_failed_load_releases_gpu_except_for_request_errors(self) -> None:
        released: list[bool] = []
        ctx = worker_loader_base.LoadContext(
            cache=d.CACHE,
            log=d.log,
            error_cls=d.LoadError,
            request_error_cls=d.RequestError,
            release_gpu=lambda: released.append(True),
        )
        loader = d.LOADERS.get("sdxl")
        with mock.patch.object(loader, "prepare_base", return_value="/local/base"), mock.patch.object(
            loader, "construct", side_effect=d.LoadError("boom")
        ):
            with self.assertRaises(d.LoadError):
                loader.load({"loader": "sdxl", "base": "org/base"}, ctx)
        self.assertEqual(released, [True])
        # 请求非法发生在加载之前：不清显存，免得掩盖真正的 400 原因。
        with mock.patch.object(loader, "prepare_base", return_value="/local/base"), mock.patch.object(
            loader, "construct", side_effect=d.RequestError("缺 lora")
        ):
            with self.assertRaises(d.RequestError):
                loader.load({"loader": "sdxl", "base": "org/base"}, ctx)
        self.assertEqual(released, [True])

    def test_anima_oom_passes_through_unchanged(self) -> None:
        released: list[bool] = []
        ctx = worker_loader_base.LoadContext(
            cache=d.CACHE,
            log=d.log,
            error_cls=d.LoadError,
            request_error_cls=d.RequestError,
            release_gpu=lambda: released.append(True),
        )
        with mock.patch.object(
            worker_anima_loader, "load_anima_runtime", side_effect=RuntimeError("CUDA out of memory")
        ):
            with self.assertRaises(RuntimeError) as caught:
                d.LOADERS.get("anima").load({"loader": "anima", "base": "org/anima"}, ctx)
        self.assertNotIsInstance(caught.exception, d.LoadError)
        self.assertEqual(released, [True])


class SchedulerSpecTest(DaemonUnitTest):
    """sdxl 与 sdxl-lora 对 pipeline.scheduler 的识别与替换。"""

    def _run_build(self, pipeline_spec: dict):
        scheduler_calls = []

        class FakeScheduler:
            def __init__(self, name: str, config: dict, kwargs: dict) -> None:
                self.name = name
                self.config = config
                self.kwargs = kwargs

        def make_scheduler_cls(name: str):
            class _Cls:
                @staticmethod
                def from_config(config, **kwargs):
                    scheduler_calls.append((name, kwargs))
                    return FakeScheduler(name, config, kwargs)

            return _Cls

        class FakePipe:
            def __init__(self) -> None:
                self.scheduler = types.SimpleNamespace(config={"num_train_timesteps": 1000})
                self.lora_loaded = []
                self.device = None

            def to(self, device: str):
                self.device = device
                return self

            def load_lora_weights(self, folder: str, weight_name: str = "") -> None:
                self.lora_loaded.append((folder, weight_name))

        class FakeFactory:
            @staticmethod
            def from_pretrained(source, **_kwargs):
                return FakePipe()

        fake_torch = types.ModuleType("torch")
        fake_torch.float16 = "float16"

        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.AutoPipelineForText2Image = FakeFactory
        fake_diffusers.StableDiffusionXLPipeline = FakeFactory
        fake_diffusers.EulerDiscreteScheduler = make_scheduler_cls("euler")
        fake_diffusers.EulerAncestralDiscreteScheduler = make_scheduler_cls("euler-a")
        fake_diffusers.DPMSolverSinglestepScheduler = make_scheduler_cls("dpmpp-sde")
        fake_diffusers.DPMSolverMultistepScheduler = make_scheduler_cls("dpmpp-2m")

        with (
            mock.patch.dict(sys.modules, {"torch": fake_torch, "diffusers": fake_diffusers}),
            mock.patch.object(d.CACHE, "resolve_local_model", return_value="/local/base"),
            mock.patch.object(d.CACHE, "resolve_local_weight", return_value="/local/lora/w.safetensors"),
            mock.patch.object(d.CACHE, "ensure_disk_capacity"),
        ):
            pipe, loaded = d.build_pipeline(pipeline_spec)
        return pipe, loaded, scheduler_calls

    def test_sdxl_applies_dpmpp_sde_karras(self) -> None:
        pipe, loaded, calls = self._run_build(
            {
                "loader": "sdxl",
                "base": "SG161222/RealVisXL_V5.0",
                "scheduler": {"type": "dpmpp-sde-karras"},
            }
        )
        self.assertEqual(loaded, "sdxl:SG161222/RealVisXL_V5.0")
        self.assertEqual(
            calls,
            [("dpmpp-sde", {"use_karras_sigmas": True, "algorithm_type": "sde-dpmsolver++"})],
        )
        self.assertEqual(pipe.scheduler.name, "dpmpp-sde")

    def test_sdxl_applies_dpmpp_2m_sde_karras(self) -> None:
        pipe, loaded, calls = self._run_build(
            {
                "loader": "sdxl",
                "base": "SG161222/RealVisXL_V5.0",
                "scheduler": {"type": "dpmpp-2m-sde-karras"},
            }
        )
        self.assertEqual(loaded, "sdxl:SG161222/RealVisXL_V5.0")
        self.assertEqual(
            calls,
            [("dpmpp-2m", {"use_karras_sigmas": True, "algorithm_type": "sde-dpmsolver++"})],
        )
        self.assertEqual(pipe.scheduler.name, "dpmpp-2m")

    def test_sdxl_without_scheduler_keeps_base_default(self) -> None:
        pipe, _loaded, calls = self._run_build(
            {
                "loader": "sdxl",
                "base": "stabilityai/sdxl-turbo",
                "scheduler": None,
            }
        )
        self.assertEqual(calls, [])
        self.assertFalse(hasattr(pipe.scheduler, "name"))

    def test_sdxl_lora_defaults_to_euler_trailing(self) -> None:
        pipe, loaded, calls = self._run_build(
            {
                "loader": "sdxl-lora",
                "base": "stabilityai/stable-diffusion-xl-base-1.0",
                "lora": {"repo": "ByteDance/SDXL-Lightning", "weight": "sdxl_lightning_4step_lora.safetensors"},
            }
        )
        self.assertEqual(loaded, "sdxl-lora:stabilityai/stable-diffusion-xl-base-1.0")
        self.assertEqual(calls, [("euler", {"timestep_spacing": "trailing"})])
        self.assertEqual(pipe.scheduler.name, "euler")


class LoaderFamilyBuildTest(DaemonUnitTest):
    """切片⑥e 搬迁前的空档：flux2 与 anima 的两条分支此前没有走 build_pipeline 的用例。"""

    def test_flux2_uses_device_map_and_does_not_move_to_cuda(self) -> None:
        seen: dict = {}

        class FakePipe:
            def __init__(self) -> None:
                self.device = None

            def to(self, device: str):
                self.device = device
                return self

        class FakeFactory:
            @staticmethod
            def from_pretrained(source, **kwargs):  # noqa: ANN001
                seen["source"] = source
                seen["kwargs"] = kwargs
                return FakePipe()

        fake_torch = types.ModuleType("torch")
        fake_torch.float16 = "float16"
        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.AutoPipelineForText2Image = FakeFactory

        with (
            mock.patch.dict(sys.modules, {"torch": fake_torch, "diffusers": fake_diffusers}),
            mock.patch.object(d.CACHE, "resolve_local_model", return_value=None),
            mock.patch.object(d.CACHE, "ensure_disk_capacity"),
            mock.patch.object(d.CACHE, "prefetch_weights") as prefetch,
        ):
            pipe, loaded = d.build_pipeline(
                {
                    "loader": "flux2",
                    "base": "black-forest-labs/FLUX.2-dev",
                    "deviceMap": "balanced",
                    "variant": "fp16",
                }
            )

        self.assertEqual(loaded, "flux2:black-forest-labs/FLUX.2-dev")
        self.assertEqual(seen["kwargs"]["device_map"], "balanced")
        self.assertEqual(seen["kwargs"]["variant"], "fp16")
        self.assertTrue(prefetch.called, "未命中预挂载时要按 allowPatterns 预下载")
        self.assertIsNone(pipe.device, "flux2 由 device_map 分层装载，不该再 .to('cuda')")

    def test_flux2_single_gpu_moves_pipe_to_cuda(self) -> None:
        seen: dict = {}

        class FakePipe:
            def __init__(self) -> None:
                self.device = None

            def to(self, device: str):
                self.device = device
                return self

        class FakeFactory:
            @staticmethod
            def from_pretrained(source, **kwargs):  # noqa: ANN001
                seen["kwargs"] = kwargs
                return FakePipe()

        fake_torch = types.ModuleType("torch")
        fake_torch.float16 = "float16"
        fake_torch.cuda = types.SimpleNamespace(device_count=lambda: 1)
        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.AutoPipelineForText2Image = FakeFactory

        with (
            mock.patch.dict(sys.modules, {"torch": fake_torch, "diffusers": fake_diffusers}),
            mock.patch.object(d.CACHE, "resolve_local_model", return_value=None),
            mock.patch.object(d.CACHE, "ensure_disk_capacity"),
            mock.patch.object(d.CACHE, "prefetch_weights"),
        ):
            pipe, _loaded = d.build_pipeline(
                {"loader": "flux2", "base": "black-forest-labs/FLUX.2-klein-4B", "variant": "fp16"}
            )

        self.assertNotIn("device_map", seen["kwargs"], "单卡不该走 device_map 分片")
        self.assertEqual(pipe.device, "cuda", "单卡必须显式搬到 cuda，否则会留在 CPU 上跑")

    def test_anima_dit_mount_skips_disk_capacity(self) -> None:
        with (
            mock.patch.object(d.CACHE, "anima_local_assets", return_value={"dit": "/mnt/anima.safetensors"}),
            mock.patch.object(
                d.CACHE, "ensure_disk_capacity", side_effect=AssertionError("DiT 命中时不应做磁盘预检")
            ),
            mock.patch.object(worker_anima_loader, "load_anima_runtime", return_value=(object(), 0, 0.1)),
        ):
            _pipe, identity = d.build_pipeline({"loader": "anima", "base": "org/anima"})
        self.assertEqual(identity, "anima:org/anima")
        self.assertLogContains("使用预挂载 anima DiT 权重")

    def test_anima_without_dit_runs_capacity_and_prefetch(self) -> None:
        calls: list[str] = []
        with (
            mock.patch.object(d.CACHE, "anima_local_assets", return_value={}),
            mock.patch.object(d.CACHE, "resolve_local_model", return_value=None),
            mock.patch.object(d.CACHE, "ensure_disk_capacity", side_effect=lambda spec: calls.append("capacity")),
            mock.patch.object(d.CACHE, "prefetch_weights", side_effect=lambda base, patterns: calls.append("prefetch")),
            mock.patch.object(worker_anima_loader, "load_anima_runtime", return_value=(object(), 0, 0.1)),
        ):
            d.build_pipeline({"loader": "anima", "base": "org/anima", "allowPatterns": ["*.safetensors"]})
        self.assertEqual(calls, ["capacity", "prefetch"])

class NativeInpaintLoaderTest(DaemonUnitTest):
    """sdxl loader 的 nativeInpaint 分支：用 AutoPipelineForInpainting 加载专用权重。"""

    def _build(self, pipeline_spec: dict):  # noqa: ANN202
        used_factories: list[str] = []

        class FakePipe:
            def __init__(self) -> None:
                self.scheduler = types.SimpleNamespace(config={"num_train_timesteps": 1000})
                self.device = None

            def to(self, device: str):
                self.device = device
                return self

        def factory(name: str):
            class FakeFactory:
                @staticmethod
                def from_pretrained(source, **_kwargs):
                    used_factories.append(name)
                    return FakePipe()

            return FakeFactory

        fake_torch = types.ModuleType("torch")
        fake_torch.float16 = "float16"
        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.AutoPipelineForText2Image = factory("text2img")
        fake_diffusers.AutoPipelineForInpainting = factory("inpaint")

        with (
            mock.patch.dict(sys.modules, {"torch": fake_torch, "diffusers": fake_diffusers}),
            mock.patch.object(d.CACHE, "resolve_local_model", return_value=None),
            mock.patch.object(d.CACHE, "ensure_disk_capacity"),
            mock.patch.object(d.CACHE, "prefetch_weights"),
        ):
            pipe, loaded = d.build_pipeline(pipeline_spec)
        return pipe, loaded, used_factories

    def test_native_inpaint_uses_inpainting_factory(self) -> None:
        pipe, loaded, factories = self._build(
            {
                "loader": "sdxl",
                "base": "diffusers/stable-diffusion-xl-1.0-inpainting-0.1",
                "nativeInpaint": True,
            }
        )
        self.assertEqual(factories, ["inpaint"], "nativeInpaint 必须用 AutoPipelineForInpainting")
        self.assertEqual(loaded, "sdxl:diffusers/stable-diffusion-xl-1.0-inpainting-0.1")
        self.assertEqual(pipe.device, "cuda")

    def test_regular_sdxl_still_uses_text2img_factory(self) -> None:
        _pipe, _loaded, factories = self._build(
            {"loader": "sdxl", "base": "stabilityai/stable-diffusion-xl-base-1.0"}
        )
        self.assertEqual(factories, ["text2img"], "普通 sdxl 底座仍走文生图工厂")


class ModernDitLoaderTest(DaemonUnitTest):
    """zimage / sana-sprint loader 及通用 dtype / cpuOffload 能力。"""

    def _run_modern_build(self, pipeline_spec: dict, *, device_count: int = 1, has_specific_class: bool = True):
        seen: dict = {}

        class FakePipe:
            def __init__(self) -> None:
                self.device = None
                self.offloaded = False
                self.scheduler = types.SimpleNamespace(config={})

            def to(self, device: str):
                self.device = device
                return self

            def enable_model_cpu_offload(self) -> None:
                self.offloaded = True

        def make_factory(tag: str):
            class FakeFactory:
                @staticmethod
                def from_pretrained(source, **kwargs):  # noqa: ANN001
                    seen["factory"] = tag
                    seen["source"] = source
                    seen["kwargs"] = kwargs
                    return FakePipe()

            return FakeFactory

        fake_torch = types.ModuleType("torch")
        fake_torch.float16 = "float16"
        fake_torch.bfloat16 = "bfloat16"
        fake_torch.float32 = "float32"
        fake_torch.cuda = types.SimpleNamespace(device_count=lambda: device_count)

        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.AutoPipelineForText2Image = make_factory("auto")
        if has_specific_class:
            fake_diffusers.ZImagePipeline = make_factory("zimage_cls")
            fake_diffusers.SanaSprintPipeline = make_factory("sana_cls")
            fake_diffusers.QwenImage21Pipeline = make_factory("qwen21_cls")

        with (
            mock.patch.dict(sys.modules, {"torch": fake_torch, "diffusers": fake_diffusers}),
            mock.patch.object(d.CACHE, "resolve_local_model", return_value=None),
            mock.patch.object(d.CACHE, "ensure_disk_capacity"),
            mock.patch.object(d.CACHE, "prefetch_weights"),
        ):
            pipe, identity = d.build_pipeline(pipeline_spec)
        return pipe, identity, seen

    def test_zimage_defaults_to_bf16_and_supports_cpu_offload(self) -> None:
        pipe, identity, seen = self._run_modern_build(
            {"loader": "zimage", "base": "Tongyi-MAI/Z-Image-Turbo", "cpuOffload": True}
        )
        self.assertEqual(identity, "zimage:Tongyi-MAI/Z-Image-Turbo")
        self.assertEqual(seen["factory"], "zimage_cls")
        self.assertEqual(seen["kwargs"]["torch_dtype"], "bfloat16")
        self.assertNotIn("device_map", seen["kwargs"])
        self.assertTrue(pipe.offloaded)
        self.assertIsNone(pipe.device)

    def test_sana_sprint_loads_with_bf16_and_moves_to_cuda(self) -> None:
        pipe, identity, seen = self._run_modern_build(
            {"loader": "sana-sprint", "base": "Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers"}
        )
        self.assertEqual(identity, "sana-sprint:Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers")
        self.assertEqual(seen["factory"], "sana_cls")
        self.assertEqual(seen["kwargs"]["torch_dtype"], "bfloat16")
        self.assertEqual(pipe.device, "cuda")
        self.assertFalse(pipe.offloaded)

    def test_sana_sprint_upcasts_vae_to_fp32_without_native_bf16(self) -> None:
        class FakeLatent:
            def __init__(self, dtype: str) -> None:
                self.dtype = dtype

            def to(self, *, dtype: str):
                return FakeLatent(dtype)

        class FakeVae:
            def __init__(self) -> None:
                self.dtype = "bfloat16"
                self.decoded_dtypes: list[str] = []

            def to(self, *, dtype: str):
                self.dtype = dtype
                return self

            def decode(self, z):
                self.decoded_dtypes.append(z.dtype)
                return z

        class FakeSanaPipe:
            def __init__(self) -> None:
                self.device = None
                self.vae = FakeVae()

            def to(self, device: str):
                self.device = device
                return self

        fake_torch = types.ModuleType("torch")
        fake_torch.float16 = "float16"
        fake_torch.bfloat16 = "bfloat16"
        fake_torch.float32 = "float32"
        fake_torch.cuda = types.SimpleNamespace(
            device_count=lambda: 1,
            is_available=lambda: True,
            get_device_capability=lambda _idx: (7, 5),
        )
        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.AutoPipelineForText2Image = object()
        fake_diffusers.SanaSprintPipeline = types.SimpleNamespace(from_pretrained=lambda *_a, **_kw: FakeSanaPipe())

        with (
            mock.patch.dict(sys.modules, {"torch": fake_torch, "diffusers": fake_diffusers}),
            mock.patch.object(d.CACHE, "resolve_local_model", return_value=None),
            mock.patch.object(d.CACHE, "ensure_disk_capacity"),
            mock.patch.object(d.CACHE, "prefetch_weights"),
        ):
            pipe, _identity = d.build_pipeline(
                {"loader": "sana-sprint", "base": "Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers"}
            )
        self.assertEqual(pipe.vae.dtype, "float32")
        pipe.vae.decode(FakeLatent("bfloat16"))
        self.assertEqual(pipe.vae.decoded_dtypes, ["float32"])

    def test_flux2_cpu_offload_skips_device_map_and_enables_offload(self) -> None:
        pipe, _identity, seen = self._run_modern_build(
            {
                "loader": "flux2",
                "base": "black-forest-labs/FLUX.2-klein-9B",
                "dtype": "bf16",
                "cpuOffload": True,
                "deviceMap": "balanced",
            },
            device_count=2,
        )
        self.assertEqual(seen["kwargs"]["torch_dtype"], "bfloat16")
        self.assertNotIn("device_map", seen["kwargs"])
        self.assertTrue(pipe.offloaded)
        self.assertIsNone(pipe.device)

    def test_invalid_dtype_raises_request_error_without_releasing_gpu(self) -> None:
        released: list[bool] = []
        ctx = worker_loader_base.LoadContext(
            cache=d.CACHE,
            log=d.log,
            error_cls=d.LoadError,
            request_error_cls=d.RequestError,
            release_gpu=lambda: released.append(True),
        )
        loader = d.LOADERS.get("zimage")
        fake_torch = types.ModuleType("torch")
        fake_torch.float16 = "float16"
        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.AutoPipelineForText2Image = object()
        with (
            mock.patch.dict(sys.modules, {"torch": fake_torch, "diffusers": fake_diffusers}),
            mock.patch.object(loader, "prepare_base", return_value="/local/zimage"),
        ):
            with self.assertRaises(d.RequestError):
                loader.load({"loader": "zimage", "base": "Tongyi-MAI/Z-Image-Turbo", "dtype": "int4"}, ctx)
        self.assertEqual(released, [])

    def test_qwen_image_21_defaults_to_bf16_and_supports_cpu_offload(self) -> None:
        pipe, identity, seen = self._run_modern_build(
            {"loader": "qwen-image-2.1", "base": "Qwen/Qwen-Image-2.1-Turbo", "cpuOffload": True}
        )
        self.assertEqual(identity, "qwen-image-2.1:Qwen/Qwen-Image-2.1-Turbo")
        self.assertEqual(seen["factory"], "qwen21_cls")
        self.assertEqual(seen["kwargs"]["torch_dtype"], "bfloat16")
        self.assertNotIn("device_map", seen["kwargs"])
        self.assertTrue(pipe.offloaded)
        self.assertIsNone(pipe.device)

    def test_filter_call_kwargs_maps_true_cfg_scale(self) -> None:
        sig = {"prompt", "image", "negative_prompt", "true_cfg_scale", "width", "height", "num_inference_steps", "generator"}
        turbo_filtered = worker_pipeline_loader.filter_call_kwargs(
            {"prompt": "cat", "guidance_scale": 1.0, "width": 1024, "height": 1024},
            sig,
            negative_prompt="blurry",
            cfg=1.0,
        )
        self.assertNotIn("guidance_scale", turbo_filtered)
        self.assertEqual(turbo_filtered["true_cfg_scale"], 1.0)
        self.assertNotIn("negative_prompt", turbo_filtered)

        cfg_filtered = worker_pipeline_loader.filter_call_kwargs(
            {"prompt": "cat", "guidance_scale": 4.0, "width": 1024, "height": 1024},
            sig,
            negative_prompt="blurry",
            cfg=4.0,
        )
        self.assertEqual(cfg_filtered["true_cfg_scale"], 4.0)
        self.assertEqual(cfg_filtered["negative_prompt"], "blurry")


class ZImageGgufLoaderTest(DaemonUnitTest):
    """Z-Image 轻量档：GGUF 主干 + 原仓 TE/VAE/tokenizer 组装。"""

    GGUF_REPO = "unsloth/Z-Image-Turbo-GGUF"
    GGUF_FILE = "z-image-turbo-Q4_K_M.gguf"

    def _spec(self) -> dict:
        return {
            "loader": "zimage",
            "base": "Tongyi-MAI/Z-Image-Turbo",
            "dtype": "bf16",
            "cpuOffload": False,
            "downloads": [
                {
                    "repo": "Tongyi-MAI/Z-Image-Turbo",
                    "revision": "f332072aa78be7aecdf3ee76d5c247082da564a6",
                    "allowPatterns": ["model_index.json", "text_encoder/**", "vae/**"],
                },
                {
                    "repo": self.GGUF_REPO,
                    "revision": "b40f712c569ecfff42f2307dcc43399ae1d71318",
                    "files": [self.GGUF_FILE],
                },
            ],
            "quantization": {
                "scheme": "gguf",
                "computeDtype": "bf16",
                "components": {
                    "transformer": {
                        "repo": self.GGUF_REPO,
                        "file": self.GGUF_FILE,
                        "modelClass": "ZImageTransformer2DModel",
                        "configRepo": "Tongyi-MAI/Z-Image-Turbo",
                        "configSubfolder": "transformer",
                    },
                },
            },
        }

    def test_gguf_uses_preloaded_file_and_fills_pipeline_components(self) -> None:
        seen: dict = {}

        class FakeQuantizationConfig:
            def __init__(self, compute_dtype=None) -> None:
                self.compute_dtype = compute_dtype
                seen["quantization"] = self

        class FakeTransformer:
            @staticmethod
            def from_single_file(path, *, dtype=None, config=None, subfolder=None, quantization_config=None):
                transformer = object()
                seen["single_file"] = {
                    "path": path,
                    "dtype": dtype,
                    "config": config,
                    "subfolder": subfolder,
                    "quantization_config": quantization_config,
                    "transformer": transformer,
                }
                return transformer

        class FakePipe:
            def __init__(self) -> None:
                self.device = None

            def to(self, device: str):
                self.device = device
                return self

        class FakePipeline:
            @staticmethod
            def from_pretrained(source, **kwargs):  # noqa: ANN001
                seen["pipeline"] = {"source": source, "kwargs": kwargs}
                return FakePipe()

        fake_torch = types.ModuleType("torch")
        fake_torch.float16 = "float16"
        fake_torch.bfloat16 = "bfloat16"
        fake_torch.float32 = "float32"
        fake_torch.cuda = types.SimpleNamespace(device_count=lambda: 1)

        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.ZImageTransformer2DModel = FakeTransformer
        fake_diffusers.GGUFQuantizationConfig = FakeQuantizationConfig
        fake_diffusers.ZImagePipeline = FakePipeline

        with (
            mock.patch.dict(sys.modules, {"torch": fake_torch, "diffusers": fake_diffusers}),
            mock.patch.object(d.CACHE, "resolve_local_model", return_value=None),
            mock.patch.object(d.CACHE, "ensure_disk_capacity"),
            mock.patch.object(d.CACHE, "prefetch_spec") as prefetch_spec,
            mock.patch.object(d.CACHE, "prefetch_weights") as prefetch_weights,
            mock.patch.object(
                d.CACHE,
                "resolve_local_weight",
                side_effect=lambda repo, name: (
                    f"/mnt/gguf/{name}" if repo == self.GGUF_REPO and name == self.GGUF_FILE else None
                ),
            ),
        ):
            pipe, identity = d.build_pipeline(self._spec())

        self.assertEqual(identity, "zimage:Tongyi-MAI/Z-Image-Turbo")
        prefetch_spec.assert_called_once()
        prefetch_weights.assert_not_called()
        self.assertEqual(seen["single_file"]["path"], f"/mnt/gguf/{self.GGUF_FILE}")
        self.assertEqual(seen["single_file"]["dtype"], "bfloat16")
        self.assertEqual(seen["single_file"]["config"], "Tongyi-MAI/Z-Image-Turbo")
        self.assertEqual(seen["single_file"]["subfolder"], "transformer")
        self.assertEqual(seen["quantization"].compute_dtype, "bfloat16")
        self.assertIs(seen["pipeline"]["kwargs"]["transformer"], seen["single_file"]["transformer"])
        self.assertEqual(seen["pipeline"]["source"], "Tongyi-MAI/Z-Image-Turbo")
        self.assertEqual(seen["pipeline"]["kwargs"]["torch_dtype"], "bfloat16")
        self.assertTrue(seen["pipeline"]["kwargs"]["use_safetensors"])
        self.assertEqual(pipe.device, "cuda")
        self.assertIn("[load] 使用预挂载 GGUF 主干", self.logs())

    def test_gguf_downloads_file_when_local_mount_misses(self) -> None:
        seen: dict = {}

        class FakeQuantizationConfig:
            def __init__(self, compute_dtype=None) -> None:
                self.compute_dtype = compute_dtype

        class FakeTransformer:
            @staticmethod
            def from_single_file(path, *, dtype=None, config=None, subfolder=None, quantization_config=None):
                seen["path"] = path
                return object()

        class FakePipe:
            def to(self, device: str):
                return self

        class FakePipeline:
            @staticmethod
            def from_pretrained(source, **kwargs):  # noqa: ANN001
                return FakePipe()

        fake_hub = types.ModuleType("huggingface_hub")

        def fake_hf_hub_download(repo_id, filename, revision=None):
            seen["download"] = {"repo": repo_id, "file": filename, "revision": revision}
            return f"/hub/{filename}"

        fake_hub.hf_hub_download = fake_hf_hub_download
        fake_torch = types.ModuleType("torch")
        fake_torch.float16 = "float16"
        fake_torch.bfloat16 = "bfloat16"
        fake_torch.float32 = "float32"
        fake_torch.cuda = types.SimpleNamespace(device_count=lambda: 1)
        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.ZImageTransformer2DModel = FakeTransformer
        fake_diffusers.GGUFQuantizationConfig = FakeQuantizationConfig
        fake_diffusers.ZImagePipeline = FakePipeline

        with (
            mock.patch.dict(
                sys.modules,
                {"torch": fake_torch, "diffusers": fake_diffusers, "huggingface_hub": fake_hub},
            ),
            mock.patch.object(d.CACHE, "resolve_local_model", return_value=None),
            mock.patch.object(d.CACHE, "ensure_disk_capacity"),
            mock.patch.object(d.CACHE, "prefetch_spec"),
            mock.patch.object(d.CACHE, "resolve_local_weight", return_value=None),
        ):
            d.build_pipeline(self._spec())

        self.assertEqual(seen["path"], f"/hub/{self.GGUF_FILE}")
        self.assertEqual(
            seen["download"],
            {
                "repo": self.GGUF_REPO,
                "file": self.GGUF_FILE,
                "revision": "b40f712c569ecfff42f2307dcc43399ae1d71318",
            },
        )


if __name__ == "__main__":
    import unittest

    unittest.main()
