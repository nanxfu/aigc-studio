"""FLUX.3 Image Klein loader, adapter, and request boundary tests; no downloads or GPU needed."""
import sys
import types
from unittest import mock

from support import CONTRACT_DOC, DaemonUnitTest, d, make_spec, worker_pipeline_loader
from worker.inference.loaders.base import LoadContext
from worker.inference.loaders.diffusers import Flux3Loader


class Flux3Test(DaemonUnitTest):
    def test_flux3_modular_pipeline_bf16_local_only_and_auto_cpu_offload(self):
        raw_pipe = mock.Mock()
        raw_pipe._blocks = types.SimpleNamespace(sub_blocks={"prompt_upsampler": object(), "text_encoder": object()})
        raw_pipe.blocks = types.SimpleNamespace(sub_blocks={"prompt_upsampler": object(), "text_encoder": object()})
        raw_pipe.return_value = ["pil-image"]
        cm_instance = mock.Mock()
        cm_cls = mock.Mock(return_value=cm_instance)
        modular_cls = mock.Mock()
        modular_cls.from_pretrained.return_value = raw_pipe
        diffusers_mod = types.SimpleNamespace(
            ModularPipeline=modular_cls,
            Flux3Transformer2DModel=object,
            ComponentsManager=cm_cls,
        )
        with mock.patch.dict(sys.modules, {
            "torch": types.SimpleNamespace(bfloat16="bf16", float32="fp32"),
            "diffusers": diffusers_mod,
        }):
            adapter = worker_pipeline_loader.load_diffusers_pipeline({
                "loader": "flux3",
                "base": "black-forest-labs/flux-3-image-klein",
                "cpuOffload": True,
                "maintainedPlan": {},
            }, base_source="/verified/flux3")

        modular_cls.from_pretrained.assert_called_once_with(
            "/verified/flux3",
            trust_remote_code=False,
            local_files_only=True,
            components_manager=cm_instance,
        )
        raw_pipe.load_components.assert_called_once_with(
            names=["text_encoder", "tokenizer", "transformer", "vae"],
            pretrained_model_name_or_path="/verified/flux3",
            dtype={"text_encoder": "bf16", "transformer": "bf16", "vae": "fp32"},
            use_safetensors={"text_encoder": True, "transformer": True, "vae": True},
            local_files_only=True,
        )
        self.assertNotIn("prompt_upsampler", raw_pipe._blocks.sub_blocks)
        self.assertIn("text_encoder", raw_pipe._blocks.sub_blocks)
        cm_instance.enable_auto_cpu_offload.assert_called_once_with(device="cuda")
        raw_pipe.to.assert_not_called()

        # Adapter matches Worker pipe contract: signature filters negative_prompt / guidance_scale
        # and returns an object with .images.
        sig = worker_pipeline_loader.pipe_signature_params(adapter)
        filtered = worker_pipeline_loader.filter_call_kwargs(
            {
                "prompt": "a red fox",
                "width": 1024,
                "height": 1024,
                "num_inference_steps": 16,
                "guidance_scale": 1.0,
            },
            sig,
            negative_prompt="blurry",
            cfg=1.0,
        )
        self.assertNotIn("negative_prompt", filtered)
        self.assertNotIn("guidance_scale", filtered)
        out = adapter(**filtered)
        self.assertEqual(out.images, ["pil-image"])
        raw_pipe.assert_called_once_with(
            prompt="a red fox",
            width=1024,
            height=1024,
            num_inference_steps=16,
            output="images",
        )

    def test_flux3_missing_classes_fails_before_download(self):
        loader = Flux3Loader()
        cache = mock.Mock()
        context = LoadContext(cache, lambda *_: None, RuntimeError, ValueError, lambda: None)
        fallback = mock.Mock()
        with mock.patch.dict(sys.modules, {
            "diffusers": types.SimpleNamespace(AutoPipelineForText2Image=fallback),
        }):
            with self.assertRaisesRegex(RuntimeError, "ModularPipeline"):
                loader.load({"loader": "flux3", "base": "black-forest-labs/flux-3-image-klein"}, context)
        cache.ensure_disk_capacity.assert_not_called()
        cache.prefetch_weights.assert_not_called()
        fallback.assert_not_called()

    def test_flux3_preserves_oom_and_gated_errors_without_retry(self):
        for message in ["CUDA out of memory", "401 Client Error: access to gated repo is restricted"]:
            with self.subTest(message=message):
                modular_cls = mock.Mock()
                modular_cls.from_pretrained.side_effect = RuntimeError(message)
                diffusers_mod = types.SimpleNamespace(
                    ModularPipeline=modular_cls,
                    Flux3Transformer2DModel=object,
                    ComponentsManager=mock.Mock(),
                )
                with mock.patch.dict(sys.modules, {
                    "torch": types.SimpleNamespace(bfloat16="bf16"),
                    "diffusers": diffusers_mod,
                }):
                    with self.assertRaisesRegex(RuntimeError, message):
                        worker_pipeline_loader.load_diffusers_pipeline({
                            "loader": "flux3",
                            "base": "black-forest-labs/flux-3-image-klein",
                        })
                self.assertEqual(modular_cls.from_pretrained.call_count, 1)

    def test_flux3_requires_16px_aligned_dimensions(self):
        d.CONFIG.contract = CONTRACT_DOC
        flux3 = {"loader": "flux3", "base": "black-forest-labs/flux-3-image-klein"}
        with self.assertRaisesRegex(d.RequestError, "16"):
            d.validate_generate_spec(make_spec([{"prompt": "studio portrait", "width": 1000, "height": 1024, "steps": 16, "cfg": 0}], flux3))
        tasks = d.validate_generate_spec(make_spec([{"prompt": "studio portrait", "width": 1024, "height": 1024, "steps": 16, "cfg": 0}], flux3))[2]
        self.assertEqual(tasks[0]["width"], 1024)
