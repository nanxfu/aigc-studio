"""MOSS/Krea construction and request boundaries; no downloads or GPU needed."""
import sys
import tempfile
import types
from unittest import mock

from support import CONTRACT_DOC, DaemonUnitTest, d, make_spec, worker_pipeline_loader
from worker.inference.loaders.base import LoadContext
from worker.inference.loaders.diffusers import MossImageLoader


class MossKreaTest(DaemonUnitTest):
    def test_krea_native_factory_bf16_local_only_and_offload(self):
        pipe = mock.Mock()
        factory = mock.Mock()
        factory.from_pretrained.return_value = pipe
        with mock.patch.dict(sys.modules, {
            "torch": types.SimpleNamespace(bfloat16="bf16"),
            "diffusers": types.SimpleNamespace(Krea2Pipeline=factory),
        }):
            result = worker_pipeline_loader.load_diffusers_pipeline({
                "loader": "krea2", "base": "krea/Krea-2-Turbo", "cpuOffload": True,
                "maintainedPlan": {},
            }, base_source="/verified/krea")
        self.assertIs(result, pipe)
        factory.from_pretrained.assert_called_once_with(
            "/verified/krea", torch_dtype="bf16", use_safetensors=True, local_files_only=True,
        )
        pipe.enable_model_cpu_offload.assert_called_once()
        pipe.to.assert_not_called()

    def test_krea_missing_class_fails_without_auto_factory(self):
        fallback = mock.Mock()
        with mock.patch.dict(sys.modules, {"diffusers": types.SimpleNamespace(AutoPipelineForText2Image=fallback)}):
            with self.assertRaisesRegex(RuntimeError, "Krea2Pipeline"):
                worker_pipeline_loader.load_diffusers_pipeline({"loader": "krea2", "base": "krea/Krea-2-Turbo"})
        fallback.assert_not_called()

    def test_new_loaders_do_not_retry_oom_or_gated(self):
        for message in ["CUDA out of memory", "401 Client Error: access to gated repo is restricted"]:
            with self.subTest(message=message):
                factory = mock.Mock()
                failure = RuntimeError(message)
                factory.from_pretrained.side_effect = failure
                with mock.patch.dict(sys.modules, {
                    "torch": types.SimpleNamespace(bfloat16="bf16"),
                    "diffusers": types.SimpleNamespace(Krea2Pipeline=factory),
                }):
                    with self.assertRaisesRegex(RuntimeError, message):
                        worker_pipeline_loader.load_diffusers_pipeline({
                            "loader": "krea2", "base": "krea/Krea-2-Turbo", "variant": "bf16",
                        })
                self.assertEqual(factory.from_pretrained.call_count, 1)

    def test_moss_dependency_failure_is_before_download(self):
        loader = MossImageLoader()
        cache = mock.Mock()
        context = LoadContext(cache, lambda *_: None, RuntimeError, ValueError, lambda: None)
        with mock.patch("importlib.metadata.version", side_effect=lambda name: {"torch": "2.6.0", "transformers": "5.23.0", "diffusers": "0.43.0"}[name]):
            with self.assertRaisesRegex(RuntimeError, "torch>=2.9"):
                loader.load({"loader": "moss_image"}, context)
        cache.ensure_disk_capacity.assert_not_called()
        cache.prefetch_weights.assert_not_called()

    def test_dependency_packages_are_fixed_and_moss_scoped(self):
        self.assertEqual(worker_pipeline_loader.pipeline_dependency_packages({"loader": "krea2"}), ())
        self.assertEqual(worker_pipeline_loader.pipeline_dependency_packages({"dependencyVersions": {
            "torch": "2.9.1", "torchvision": "0.24.1",
        }}), ("torch==2.9.1", "torchvision==0.24.1"))
        with self.assertRaises(ValueError):
            worker_pipeline_loader.pipeline_dependency_packages({"dependencyVersions": {"torch": ">=2.9"}})
        versions = {"torch": "2.9.1+cu128", "transformers": "5.23.0", "torchvision": "0.24.1", "diffusers": "0.43.0"}
        with mock.patch("importlib.metadata.version", side_effect=versions.__getitem__):
            MossImageLoader._check_dependencies(pins={"torch": "2.9.1"})
            with self.assertRaisesRegex(RuntimeError, "固定方案"):
                MossImageLoader._check_dependencies(pins={"torch": "2.9.2"})

    def test_moss_uses_bundled_adapter_and_forwards_slg_shift(self):
        pipe = mock.Mock()
        adapter = mock.Mock(return_value=pipe)
        with mock.patch.dict(sys.modules, {"torch": types.SimpleNamespace(bfloat16="bf16")}), \
             mock.patch.object(MossImageLoader, "_check_dependencies"), \
             mock.patch("worker.inference.moss_image.load_moss_pipeline", adapter):
            result = worker_pipeline_loader.load_diffusers_pipeline({
                "loader": "moss_image", "base": "OpenMOSS-Team/MOSS-Image-SFT", "cpuOffload": True,
                "slg": {"enabled": False, "layer": 22}, "scheduler": {"type": "flow-match-euler", "shift": 5},
            }, base_source="/verified/moss")
        self.assertIs(result, pipe)
        adapter.assert_called_once_with("/verified/moss", dtype="bf16", slg={"enabled": False, "layer": 22},
                                        scheduler_spec={"type": "flow-match-euler", "shift": 5})
        pipe.enable_model_cpu_offload.assert_called_once()

    def test_moss_component_adapter_is_local_only_and_keeps_fp32_vae(self):
        from worker.inference.moss_image import load_moss_pipeline
        transformer, text, vae = mock.Mock(), mock.Mock(), mock.Mock()
        scheduler = mock.Mock()
        scheduler.load_config.return_value = {"shift": 5}
        pipeline = mock.Mock()
        module = types.SimpleNamespace(MOSSImageTransformer=transformer,
                                       MOSSImageScheduler=scheduler, MOSSImagePipeline=pipeline)
        tokenizer = mock.Mock()
        with tempfile.TemporaryDirectory() as source, mock.patch.dict(sys.modules, {
            "torch": types.SimpleNamespace(float32="fp32"),
            "diffusers": types.SimpleNamespace(AutoencoderKLFlux2=vae),
            "transformers": types.SimpleNamespace(AutoModel=text, AutoTokenizer=tokenizer),
            "worker.inference.vendor.moss_image": module,
        }):
            result = load_moss_pipeline(source, dtype="bf16", slg={"enabled": True, "layer": 22},
                                        scheduler_spec={"shift": 6})
        self.assertIs(result, pipeline.return_value)
        for component in (transformer, text, tokenizer, vae):
            self.assertTrue(component.from_pretrained.call_args.kwargs["local_files_only"])
        self.assertFalse(tokenizer.from_pretrained.call_args.kwargs["trust_remote_code"])
        self.assertFalse(text.from_pretrained.call_args.kwargs["trust_remote_code"])
        self.assertEqual(vae.from_pretrained.call_args.kwargs["torch_dtype"], "fp32")
        self.assertTrue(vae.from_pretrained.call_args.kwargs["use_safetensors"])
        scheduler.from_config.assert_called_once_with({"shift": 5}, shift=6)
        self.assertEqual(result.uncond_skip_layers, (22,))

    def test_moss_slg_bad_config_is_request_error_and_oom_is_preserved(self):
        with mock.patch.dict(sys.modules, {"torch": types.SimpleNamespace(bfloat16="bf16")}), \
             mock.patch.object(MossImageLoader, "_check_dependencies"):
            with self.assertRaisesRegex(ValueError, "slg"):
                worker_pipeline_loader.load_diffusers_pipeline({"loader": "moss_image", "slg": {"enabled": True, "layer": 42}})
            error = RuntimeError("CUDA out of memory")
            with mock.patch("worker.inference.moss_image.load_moss_pipeline", side_effect=error):
                with self.assertRaises(RuntimeError) as caught:
                    worker_pipeline_loader.load_diffusers_pipeline({"loader": "moss_image"})
            self.assertIs(caught.exception, error)

    def test_moss_long_prompt_and_dimensions_are_model_scoped(self):
        d.CONFIG.contract = CONTRACT_DOC
        long = "海报布局" * 1000
        moss = {"loader": "moss_image", "base": "OpenMOSS-Team/MOSS-Image-SFT"}
        tasks = d.validate_generate_spec(make_spec([{"prompt": long, "steps": 30, "cfg": 3}], moss))[2]
        self.assertEqual(tasks[0]["prompt"], long)
        for pipeline in [{"loader": "sdxl", "base": "org/model"}, {"loader": "moss_image", "base": "other/model"}]:
            request = make_spec([{"prompt": long}], pipeline)
            request["modelId"] = "moss-image"
            with self.assertRaisesRegex(d.RequestError, "2000"):
                d.validate_generate_spec(request)
        with self.assertRaisesRegex(d.RequestError, "16000"):
            d.validate_generate_spec(make_spec([{"prompt": "x" * 16001, "steps": 30, "cfg": 3}], moss))
        with self.assertRaisesRegex(d.RequestError, "16"):
            d.validate_generate_spec(make_spec([{"prompt": "x", "width": 1032, "steps": 30, "cfg": 3}], moss))

    def test_guidance_signature_filter_keeps_zero_and_moss_negative(self):
        sig = {"prompt", "guidance_scale", "negative_prompt", "generator"}
        self.assertEqual(worker_pipeline_loader.filter_call_kwargs(
            {"prompt": "cat", "guidance_scale": 0, "image": "unsupported"}, sig,
            negative_prompt="ignored", cfg=0,
        ), {"prompt": "cat", "guidance_scale": 0})
        self.assertEqual(worker_pipeline_loader.filter_call_kwargs(
            {"prompt": "海报", "guidance_scale": 3}, sig, negative_prompt="blur", cfg=3,
        )["negative_prompt"], "blur")


    def test_moss_distill_lora_downloads_with_revision_fuses_and_disables_hotswap(self):
        pipe = mock.Mock()
        pipe.transformer = mock.Mock()
        adapter = mock.Mock(return_value=pipe)
        apply_lora = mock.Mock(return_value=42)
        download = mock.Mock(return_value="/cache/moss_sft_4step_rank_64_lora.safetensors")
        seen = []
        spec = {
            "loader": "moss_image",
            "base": "OpenMOSS-Team/MOSS-Image-SFT",
            "cpuOffload": True,
            "slg": {"enabled": False, "layer": 22},
            "lora": {
                "repo": "lvladikov/MOSS-SFT-Distill-4step-LoRA",
                "revision": "a4d7d0e0fdb301ff373ef5db0dc3a51294d6a18c",
                "weight": "moss_sft_4step_rank_64_lora.safetensors",
                "scale": 1.0,
            },
        }
        with mock.patch.dict(sys.modules, {"torch": types.SimpleNamespace(bfloat16="bf16")}), \
             mock.patch.object(MossImageLoader, "_check_dependencies"), \
             mock.patch("worker.inference.moss_image.load_moss_pipeline", adapter), \
             mock.patch("worker.inference.moss_image.apply_moss_lora", apply_lora), \
             mock.patch("hub_download.hub_file_download", download):
            result = worker_pipeline_loader.load_diffusers_pipeline(
                spec, base_source="/verified/moss", on_lora_download=seen.append,
            )
        self.assertIs(result, pipe)
        download.assert_called_once_with(
            "lvladikov/MOSS-SFT-Distill-4step-LoRA",
            "moss_sft_4step_rank_64_lora.safetensors",
            revision="a4d7d0e0fdb301ff373ef5db0dc3a51294d6a18c",
            log=mock.ANY,
        )
        self.assertEqual(seen, ["/cache/moss_sft_4step_rank_64_lora.safetensors"])
        apply_lora.assert_called_once_with(
            pipe.transformer, "/cache/moss_sft_4step_rank_64_lora.safetensors", scale=1.0, log=mock.ANY,
        )
        self.assertFalse(MossImageLoader().switch_adapters(pipe, spec, mock.Mock()))


if __name__ == "__main__":
    import unittest
    unittest.main()
