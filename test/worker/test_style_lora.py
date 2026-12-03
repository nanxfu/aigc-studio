"""Dynamic styles coexist with main adapters and fail loudly on unsupported sources."""

import inspect
import types
from contextlib import ExitStack
from unittest import mock

from support import DaemonUnitTest

from worker.inference.loaders.base import LoadContext
from worker.inference.loaders.diffusers import (
    ACCEL_LORA_ADAPTER,
    FLUX2_LORA_ADAPTER,
    STYLE_LORA_ADAPTER,
    ChromaLoader,
    Flux2Loader,
    Flux3Loader,
    Krea2Loader,
    MossImageLoader,
    QwenImage21Loader,
    SanaSprintLoader,
    SdxlLoader,
    SdxlLoraLoader,
    ZImageLoader,
    mount_style_lora,
)


STYLES = (
    {"repo": "user/style-a", "weight": "a.safetensors", "scale": 0.4},
    {"repo": "user/style-b", "weight": "b.safetensors", "scale": 0.7},
)


def style_spec(count):
    if count == 1:
        return {"styleLora": dict(STYLES[0])}
    return {"styleLoras": [dict(item) for item in STYLES[:count]]}


class FakePipe:
    def __init__(self):
        self.calls = []

    def load_lora_weights(self, source, **kwargs):
        self.calls.append(("load", source, kwargs))

    def set_adapters(self, names, adapter_weights=None):
        self.calls.append(("activate", names, adapter_weights))

    def load_components(self, **_kwargs):
        return None

    def to(self, device):
        self.calls.append(("to", device))
        return self

    def enable_model_cpu_offload(self):
        self.calls.append(("offload",))


class FakeFactory:
    def __init__(self, pipe):
        self.pipe = pipe

    def from_pretrained(self, source, **kwargs):
        return self.pipe


def fake_torch():
    return types.SimpleNamespace(
        bfloat16="bf16",
        float16="fp16",
        float32="fp32",
        cuda=types.SimpleNamespace(device_count=lambda: 1),
    )


class StyleLoraTest(DaemonUnitTest):
    def test_all_diffusers_constructors_accept_both_style_parameters(self):
        for loader in (
            SdxlLoader(),
            SdxlLoraLoader(),
            Flux2Loader(),
            ZImageLoader(),
            SanaSprintLoader(),
            QwenImage21Loader(),
            Krea2Loader(),
            Flux3Loader(),
            MossImageLoader(),
            ChromaLoader(),
        ):
            params = inspect.signature(loader.construct).parameters
            self.assertIn("local_style_weight", params, type(loader).__name__)
            self.assertIn("local_style_weights", params, type(loader).__name__)
        gguf_params = inspect.signature(ZImageLoader._construct_gguf).parameters
        self.assertIn("local_style_weight", gguf_params)
        self.assertIn("local_style_weights", gguf_params)

    def test_load_forwards_single_and_multiple_styles_consistently(self):
        class Cache:
            @staticmethod
            def resolve_local_weight(_repo, weight):
                return f"/cache/{weight}"

        ctx = LoadContext(
            cache=Cache(),
            log=lambda *_args: None,
            error_cls=RuntimeError,
            request_error_cls=ValueError,
            release_gpu=lambda: None,
        )
        for loader in (
            SanaSprintLoader(),
            QwenImage21Loader(),
            Krea2Loader(),
            Flux3Loader(),
            MossImageLoader(),
        ):
            for count in (1, 2):
                with self.subTest(loader=type(loader).__name__, count=count):
                    pipe = object()
                    with mock.patch.object(loader, "prepare_base", return_value="base"), mock.patch.object(
                        loader, "construct", return_value=pipe
                    ) as construct, self._load_preflight(loader):
                        self.assertIs(loader.load(style_spec(count), ctx), pipe)
                    kwargs = construct.call_args.kwargs
                    expected = [f"/cache/{item['weight']}" for item in STYLES[:count]]
                    self.assertEqual(kwargs["local_style_weights"], expected)
                    self.assertEqual(
                        kwargs["local_style_weight"],
                        expected[0] if count == 1 else None,
                    )

    def _load_preflight(self, loader):
        stack = ExitStack()
        if isinstance(loader, Flux3Loader):
            stack.enter_context(mock.patch.object(loader, "_resolve_classes", return_value=(object, None)))
        elif isinstance(loader, MossImageLoader):
            stack.enter_context(mock.patch.object(loader, "_check_dependencies"))
        return stack

    def test_five_loaders_mount_one_and_two_styles_before_placement(self):
        for loader in (
            SanaSprintLoader(),
            QwenImage21Loader(),
            Krea2Loader(),
            Flux3Loader(),
            MossImageLoader(),
        ):
            for count in (1, 2):
                with self.subTest(loader=type(loader).__name__, count=count):
                    pipe = FakePipe()
                    expected = [f"/cache/{item['weight']}" for item in STYLES[:count]]
                    with self._construct_env(loader, pipe):
                        loader.construct(
                            style_spec(count),
                            source="base",
                            local_style_weight=expected[0] if count == 1 else None,
                            local_style_weights=expected,
                        )
                    self._assert_style_mount(pipe, count)

    def _construct_env(self, loader, pipe):
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(
            mock.patch.object(
                loader,
                "_place_pipe",
                side_effect=lambda value, *_args, **_kwargs: pipe.calls.append(("place",)) or value,
            )
        )
        if isinstance(loader, Flux3Loader):
            modular = mock.Mock()
            modular.from_pretrained.return_value = pipe
            stack.enter_context(mock.patch.object(loader, "_resolve_classes", return_value=(modular, None)))
            stack.enter_context(mock.patch.dict("sys.modules", {"torch": fake_torch()}))
            return stack
        if isinstance(loader, MossImageLoader):
            stack.enter_context(mock.patch.object(loader, "_check_dependencies"))
            stack.enter_context(
                mock.patch("worker.inference.moss_image.load_moss_pipeline", return_value=pipe)
            )
            stack.enter_context(mock.patch.dict("sys.modules", {"torch": fake_torch()}))
            return stack

        factories = {
            SanaSprintLoader: "SanaSprintPipeline",
            QwenImage21Loader: "QwenImage21Pipeline",
            Krea2Loader: "Krea2Pipeline",
        }
        factory_name = factories[type(loader)]
        stack.enter_context(
            mock.patch.dict(
                "sys.modules",
                {
                    "diffusers": types.SimpleNamespace(**{factory_name: FakeFactory(pipe)}),
                    "torch": fake_torch(),
                },
            )
        )
        stack.enter_context(mock.patch.object(loader, "_base_kwargs", return_value={}))
        if not isinstance(loader, Krea2Loader):
            stack.enter_context(
                mock.patch.object(loader, "_apply_device_map_kwarg", return_value=(False, 1))
            )
        return stack

    def _assert_style_mount(self, pipe, count):
        loads = [call for call in pipe.calls if call[0] == "load"]
        activations = [call for call in pipe.calls if call[0] == "activate"]
        expected_names = (
            [STYLE_LORA_ADAPTER]
            if count == 1
            else [f"{STYLE_LORA_ADAPTER}-0", f"{STYLE_LORA_ADAPTER}-1"]
        )
        self.assertEqual([call[2]["adapter_name"] for call in loads], expected_names)
        self.assertEqual(
            [call[2]["weight_name"] for call in loads],
            [item["weight"] for item in STYLES[:count]],
        )
        self.assertEqual(activations, [("activate", expected_names, [item["scale"] for item in STYLES[:count]])])
        self.assertEqual(pipe.calls[-1], ("place",))

    def test_acceleration_and_style_are_both_active_before_placement(self):
        calls = []
        pipe = types.SimpleNamespace(
            load_lora_weights=lambda *args, **kwargs: calls.append(("load", args, kwargs)),
            set_adapters=lambda *args, **kwargs: calls.append(("activate", args, kwargs)),
        )
        loader = SdxlLoraLoader()
        with mock.patch(
            "worker.inference.loaders.diffusers.from_pretrained_with_variant_fallback",
            return_value=pipe,
        ), mock.patch.object(loader, "_base_kwargs", return_value={}), mock.patch(
            "worker.inference.loaders.diffusers.apply_scheduler"
        ), mock.patch.object(
            loader,
            "_place_pipe",
            side_effect=lambda value, *_args, **_kwargs: calls.append(("place",)) or value,
        ), mock.patch.dict(
            "sys.modules",
            {"diffusers": types.SimpleNamespace(StableDiffusionXLPipeline=object)},
        ):
            loader.construct(
                {
                    "lora": {"repo": "accel/model", "weight": "a.safetensors"},
                    "styleLora": dict(STYLES[0]),
                },
                source="base",
                local_lora_weight="/cache/a.safetensors",
                local_style_weight="/cache/s.safetensors",
                local_style_weights=["/cache/s.safetensors"],
            )
        self.assertEqual(calls[0][2]["adapter_name"], ACCEL_LORA_ADAPTER)
        self.assertEqual(calls[1][2]["adapter_name"], STYLE_LORA_ADAPTER)
        self.assertEqual(calls[2][1][0], [ACCEL_LORA_ADAPTER, STYLE_LORA_ADAPTER])
        self.assertEqual(calls[2][2]["adapter_weights"], [1.0, STYLES[0]["scale"]])
        self.assertEqual(calls[-1], ("place",))

    def test_flux2_mounts_main_lora_then_style_with_both_weights(self):
        pipe = FakePipe()
        loader = Flux2Loader()
        spec = {
            "lora": {"repo": "main/lora", "weight": "main.safetensors", "scale": 0.45},
            "styleLora": dict(STYLES[0]),
        }
        with mock.patch(
            "worker.inference.loaders.diffusers.from_pretrained_with_variant_fallback",
            return_value=pipe,
        ), mock.patch.object(loader, "_base_kwargs", return_value={}), mock.patch.object(
            loader, "_apply_device_map_kwarg", return_value=(False, 1)
        ), mock.patch.object(
            loader,
            "_place_pipe",
            side_effect=lambda value, *_args, **_kwargs: pipe.calls.append(("place",)) or value,
        ), mock.patch.dict(
            "sys.modules",
            {"diffusers": types.SimpleNamespace(AutoPipelineForText2Image=FakeFactory(pipe))},
        ):
            loader.construct(
                spec,
                source="base",
                local_lora_weight="/cache/main.safetensors",
                local_style_weight="/unused/single.safetensors",
                local_style_weights=["/cache/style.safetensors"],
            )
        self.assertEqual(
            pipe.calls,
            [
                (
                    "load",
                    "/cache",
                    {"weight_name": "main.safetensors", "adapter_name": FLUX2_LORA_ADAPTER},
                ),
                ("activate", FLUX2_LORA_ADAPTER, 0.45),
                (
                    "load",
                    "/cache",
                    {"weight_name": "style.safetensors", "adapter_name": STYLE_LORA_ADAPTER},
                ),
                (
                    "activate",
                    [FLUX2_LORA_ADAPTER, STYLE_LORA_ADAPTER],
                    [0.45, STYLES[0]["scale"]],
                ),
                ("place",),
            ],
        )

    def test_zimage_gguf_forwards_both_style_parameters(self):
        loader = ZImageLoader()
        with mock.patch.dict("sys.modules", {"diffusers": types.SimpleNamespace()}), mock.patch.object(
            loader, "_construct_gguf", return_value="pipe"
        ) as build:
            self.assertEqual(
                loader.construct(
                    {"quantization": {"scheme": "gguf"}},
                    source="base",
                    local_style_weight="/cache/style",
                    local_style_weights=["/cache/style"],
                ),
                "pipe",
            )
        self.assertEqual(build.call_args.kwargs["local_style_weight"], "/cache/style")
        self.assertEqual(build.call_args.kwargs["local_style_weights"], ["/cache/style"])

    def test_local_assets_never_fall_back_to_hf_on_remote(self):
        with self.assertRaisesRegex(RuntimeError, "local-gpu"):
            mount_style_lora(object(), {"styleLora": {"source": "local", "assetId": "a" * 64}})

    def test_mount_failure_is_not_silently_ignored(self):
        with self.assertRaisesRegex(RuntimeError, "挂载失败"):
            mount_style_lora(
                object(),
                {"styleLora": {"repo": "user/style", "weight": "s.safetensors"}},
                local_weight="/cache/style",
            )
