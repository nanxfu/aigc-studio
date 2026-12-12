"""Offline regression for Union img2img, shared pipeline precision and budgets."""

from __future__ import annotations

import sys
import types
import tempfile
from pathlib import Path
from unittest import mock

from support import DaemonUnitTest, FakePILImage, TASKS, d, fake_torch_module, make_pipeline
from worker.inference.sampling import control_guidance_end, img2img_steps, refinement_strength
from worker.observability.capabilities import capabilities_payload


class SamplingTests(DaemonUnitTest):
    def test_combined_capability_requires_union_pipeline_and_registered_loader(self):
        with tempfile.TemporaryDirectory() as directory:
            package = Path(directory)
            pipeline = package / 'pipelines' / 'controlnet' / 'pipeline_controlnet_union_sd_xl_img2img.py'
            spec = types.SimpleNamespace(origin=str(package / '__init__.py'))
            with mock.patch('importlib.util.find_spec', return_value=spec):
                self.assertFalse(capabilities_payload(control_loaders=['sdxl'], img2img_loaders=['sdxl'], zero_disk=True, artifact_max_mb=1)['control_img2img'])
                pipeline.parent.mkdir(parents=True)
                pipeline.write_text('')
                self.assertTrue(capabilities_payload(control_loaders=['sdxl'], img2img_loaders=['sdxl'], zero_disk=True, artifact_max_mb=1)['control_img2img'])
                self.assertFalse(capabilities_payload(control_loaders=['sdxl'], img2img_loaders=['flux2'], zero_disk=True, artifact_max_mb=1)['control_img2img'])
    def test_budgets_match_floor_for_distilled_and_standard_models(self):
        for steps, expected in ((4, 1), (5, 1), (6, 2), (25, 8), (30, 10)):
            self.assertEqual(img2img_steps(steps, 0.35), expected)
        strength = refinement_strength(4, 0.2)
        self.assertGreaterEqual(strength, 0.25)
        self.assertEqual(img2img_steps(4, strength), 1)
        self.assertEqual(refinement_strength(25, 0.35), 0.35)

    def test_short_control_always_keeps_at_least_one_step(self):
        self.assertEqual(control_guidance_end(0.75, 1), 1)
        self.assertEqual(control_guidance_end(0.2, 2), 0.5)
        self.assertEqual(control_guidance_end(0.85, 10), 0.85)


class ControlImg2imgTests(DaemonUnitTest):
    def setUp(self):
        super().setUp()
        self.contract_config()

    def test_run_task_uses_both_images_and_effective_cutoff_and_progress(self):
        calls = []
        reference = FakePILImage((768, 512))
        control = FakePILImage((512, 768))

        class Pipe:
            def __call__(self, **kwargs):
                calls.append(kwargs)
                kwargs["callback_on_step_end"](self, 0, 1, {})
                return types.SimpleNamespace(images=[FakePILImage(reference.size)])

        pipe = Pipe()
        d.STATE.control_img2img_sig_params = {
            "prompt", "image", "strength", "control_image", "control_mode", "width", "height",
            "controlnet_conditioning_scale", "control_guidance_start", "control_guidance_end",
            "num_inference_steps", "guidance_scale", "generator", "callback_on_step_end", "negative_prompt",
        }
        events = []
        task = dict(TASKS[0], steps=4, cfg=5, negative_prompt="bad hands")
        with mock.patch.object(d, "ensure_control_pipeline", return_value=pipe) as ensure, mock.patch.dict(sys.modules, {"torch": fake_torch_module()}), mock.patch.object(d, "_encode_png", return_value=b"png"):
            result = d.run_task(pipe, task, reference_image=reference, reference_strength=0.35,
                                control_image=control, control_mode=3, control_strength=0.65, control_end=0.75,
                                on_step=lambda s, t: events.append((s, t)))
        ensure.assert_called_once_with(img2img=True)
        self.assertIs(calls[0]["image"], reference)
        self.assertEqual(calls[0]["control_image"], [control])
        self.assertEqual((calls[0]["width"], calls[0]["height"]), reference.size)
        self.assertEqual(calls[0]["control_mode"], [3])
        self.assertEqual(calls[0]["control_guidance_end"], 1)
        self.assertEqual(calls[0]["negative_prompt"], "bad hands")
        self.assertEqual(events, [(1, 1)])
        self.assertTrue(result["controlImg2img"])
        self.assertEqual(result["controlEndRequested"], 0.75)
        self.assertEqual(result["controlEnd"], 1)
        self.assertEqual(result["effectiveSteps"], 1)

    def test_execute_decodes_both_conditions_once_before_loading(self):
        job, _ = d.JOB_STORE.submit(make_pipeline(), "org/base-model", [dict(TASKS[0])],
                                   reference={"image_bytes": b"ref", "strength": 0.6},
                                   control={"image_bytes": b"control", "mode": "lineart", "mode_index": 3, "strength": 0.7, "end": 0.8})
        reference, control = FakePILImage((512, 512)), FakePILImage((512, 512))
        order = []
        with mock.patch.object(d, "decode_reference_image", side_effect=lambda _x: (order.append("ref"), reference)[1]) as decode_ref, mock.patch.object(
            d, "decode_control_image", side_effect=lambda _x: (order.append("control"), control)[1]
        ) as decode_control, mock.patch.object(d, "ensure_pipeline", side_effect=lambda _x: (order.append("load"), ("pipe", 0))[1]), mock.patch.object(d, "run_tasks", return_value=[]) as run:
            d.execute_job(job)
        self.assertEqual(order, ["ref", "control", "load"])
        self.assertEqual(decode_ref.call_count, 1)
        self.assertEqual(decode_control.call_count, 1)
        self.assertIs(run.call_args.kwargs["reference_image"], reference)
        self.assertIs(run.call_args.kwargs["control_image"], control)
        self.assertIsNone(job.reference)
        self.assertIsNone(job.control)
        self.assertEqual(job.status, d.JOB_STATUS_DONE)

    def test_validator_keeps_mask_native_reference_and_hires_mutually_exclusive(self):
        spec = {"pipeline": make_pipeline(), "tasks": [dict(TASKS[0])], "reference": {"image_b64": "AAAA"}, "control": {"mode": "lineart"}}
        d.validate_generate_spec(spec)
        for extra in ({"reference": {"image_b64": "AAAA", "mask_b64": "AAAA"}}, {"referenceImages": [{"image_b64": "AAAA"}]}, {"hiresFix": {"enabled": True}}):
            with self.subTest(extra=extra), self.assertRaises(d.RequestError):
                d.validate_generate_spec({**spec, **extra})
        with self.assertRaises(d.RequestError):
            d.run_task(None, dict(TASKS[0]), reference_image=FakePILImage((512, 512)), mask_image=FakePILImage((512, 512)), control_image=FakePILImage((512, 512)))

    def test_derived_pipes_share_controlnet_and_keep_component_precision(self):
        class Dtype:
            pass

        low, full = Dtype(), Dtype()

        class Component:
            def __init__(self, dtype):
                self.dtype = dtype
                self.device = types.SimpleNamespace(type="cpu")

            def to(self, *args, **kwargs):
                self.dtype = kwargs.get("dtype", self.dtype)
                return self

        components = {"unet": Component(low), "vae": Component(full), "text_encoder": Component(low)}
        base = types.SimpleNamespace(**components, components=components, config={})
        controlnet = Component(low)
        controlnet.eval = lambda: None
        factories = []

        class Pipe:
            def __init__(self, unet, vae, text_encoder, controlnet):
                factories.append(controlnet)
                self.unet, self.vae, self.text_encoder = unet, vae, text_encoder
                self.controlnet = controlnet

            def __call__(self, image=None, control_image=None):
                return None

        fake = types.ModuleType("diffusers")
        fake.ControlNetUnionModel = types.SimpleNamespace(from_pretrained=mock.Mock(return_value=controlnet))
        fake.StableDiffusionXLControlNetUnionPipeline = Pipe
        fake.StableDiffusionXLControlNetUnionImg2ImgPipeline = Pipe
        torch = fake_torch_module()
        torch.dtype, torch.float16, torch.float32 = Dtype, low, full
        d.STATE.pipe = base
        d.STATE.base_key = "base"
        d.STATE.pipeline_spec = make_pipeline()
        with mock.patch.dict(sys.modules, {"diffusers": fake, "torch": torch}), mock.patch.object(d, "_controlnet_alias_dir", return_value="/weights"):
            normal = d.ensure_control_pipeline()
            edit = d.ensure_control_pipeline(img2img=True)
            self.assertIs(d.ensure_control_pipeline(img2img=True), edit)
        self.assertEqual(len(factories), 2)
        self.assertIs(edit.controlnet, normal.controlnet)
        self.assertIs(edit.unet, base.unet)
        self.assertIs(edit.vae, base.vae)
        self.assertIs(base.unet.dtype, low)
        self.assertIs(base.vae.dtype, full)
        fake.ControlNetUnionModel.from_pretrained.assert_called_once()
        with mock.patch.dict(sys.modules, {"torch": torch}):
            d.release_pipeline()
        self.assertIsNone(d.STATE.control_img2img_pipe)
        self.assertEqual(d.STATE.control_img2img_sig_params, set())

    def test_cached_offloaded_pipes_rebind_hooks_when_switching_operations(self):
        unet = types.SimpleNamespace()
        reference = FakePILImage((512, 512))
        control = FakePILImage((512, 512))

        class Pipe:
            def __init__(self):
                self.unet = unet
                self.offload_calls = 0

            def enable_model_cpu_offload(self):
                self.offload_calls += 1

            def __call__(self, **kwargs):
                return types.SimpleNamespace(images=[FakePILImage((512, 512))])

        base, edit, guided = Pipe(), Pipe(), Pipe()
        d.STATE.cpu_offload_effective = True
        sig = {"prompt", "image", "strength", "control_image", "control_mode", "width", "height", "num_inference_steps", "guidance_scale", "generator"}
        d.STATE.sig_params = d.STATE.img2img_sig_params = d.STATE.control_img2img_sig_params = sig
        task = dict(TASKS[0])
        with mock.patch.dict(sys.modules, {"torch": fake_torch_module()}), mock.patch.object(d, "_encode_png", return_value=b"png"), mock.patch.object(d, "ensure_control_pipeline", return_value=guided), mock.patch.object(d, "ensure_img2img_pipeline", return_value=edit):
            d.run_task(base, task, reference_image=reference, control_image=control)
            d.run_task(base, task, reference_image=reference, control_image=control)
            d.run_task(base, task, reference_image=reference)
            d.run_task(base, task)
            d.run_task(base, task, reference_image=reference, control_image=control)
        self.assertEqual((base.offload_calls, edit.offload_calls, guided.offload_calls), (1, 1, 2))

    def test_cancelled_edit_does_not_enter_either_pipeline(self):
        with mock.patch.dict(sys.modules, {"torch": fake_torch_module()}), mock.patch.object(d, "ensure_control_pipeline") as ensure:
            with self.assertRaises(d.JobCancelled):
                d.run_task(None, dict(TASKS[0]), reference_image=FakePILImage((512, 512)), control_image=FakePILImage((512, 512)), cancel_check=lambda: True)
        ensure.assert_not_called()
