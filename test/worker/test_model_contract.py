"""ADR-5 model-level contract validation: no loader-name special cases."""

from __future__ import annotations

from support import CONTRACT_DOC, DaemonUnitTest, d, make_pipeline, make_spec


def generate_spec(loader, base, **task):
    prompt = task.pop("prompt", "p")
    return make_spec([{"prompt": prompt, **task}], make_pipeline(loader, base))


class ModelContractTest(DaemonUnitTest):
    def setUp(self) -> None:
        super().setUp()
        d.CONFIG.contract = CONTRACT_DOC

    def test_contract_exports_model_constraints(self):
        models = CONTRACT_DOC["limits"]["models"]
        self.assertEqual(models["sdxl-lightning"]["sizeStep"], 8)
        self.assertEqual(models["flux3-klein"]["sizeStep"], 16)
        for model_id in ("flux2-klein-4b", "flux2-klein-9b", "qwen-image-2.1", "z-image-turbo", "chroma1-hd"):
            self.assertEqual(models[model_id]["sizeStep"], 16, model_id)
        self.assertEqual(models["sdxl-lightning"]["sizeRange"]["max"], 1536)
        self.assertEqual(models["qwen-image-2.1"]["sizeRange"]["max"], 2752)
        self.assertEqual(models["qwen-image-2.1"]["sizeRange"]["maxPixels"], 4227072)
        self.assertEqual(models["krea-2"]["sizeRange"]["max"], 1280)
        self.assertEqual(models["moss-image"]["sizeRange"]["max"], 1536)
        self.assertEqual(models["moss-image"]["promptMaxChars"], 16000)
        self.assertEqual(models["krea-2"]["stepsRange"], {"min": 6, "max": 12})
        self.assertEqual(models["moss-image"]["cfgRange"], {"min": 2.5, "max": 6})
        self.assertEqual(
            models["flux2-klein-4b"]["supportedOperations"],
            {
                "control": False,
                "hiresFix": False,
                "img2img": False,
                "inpaint": False,
                "reference": True,
            },
        )

    def test_size_step_is_model_specific(self):
        _, _, tasks, _ = d.validate_generate_spec(
            generate_spec("sdxl-lora", "stabilityai/stable-diffusion-xl-base-1.0", width=1032, height=1032)
        )
        self.assertEqual((tasks[0]["width"], tasks[0]["height"]), (1032, 1032))
        with self.assertRaisesRegex(d.RequestError, "8"):
            d.validate_generate_spec(
                generate_spec("sdxl-lora", "stabilityai/stable-diffusion-xl-base-1.0", width=1030)
            )
        with self.assertRaisesRegex(d.RequestError, "16"):
            d.validate_generate_spec(
                generate_spec("flux3", "black-forest-labs/flux-3-image-klein", width=1032, steps=16, cfg=0)
            )

    def test_model_size_range_and_pixel_budget_are_enforced(self):
        with self.assertRaisesRegex(d.RequestError, "1024"):
            d.validate_generate_spec(
                generate_spec("sana-sprint", "Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers", width=1032, height=1032, steps=2)
            )
        with self.assertRaisesRegex(d.RequestError, "4227072"):
            d.validate_generate_spec(
                generate_spec(
                    "qwen-image-2.1",
                    "Qwen/Qwen-Image-2.1-Turbo",
                    width=2752,
                    height=2048,
                    steps=8,
                    cfg=1,
                )
            )

    def test_hires_fix_uses_final_target_and_model_safe_base(self):
        spec = generate_spec(
            "sdxl-lora",
            "stabilityai/stable-diffusion-xl-base-1.0",
            width=2048,
            height=2048,
            steps=4,
            cfg=0,
        )
        spec["presetId"] = "sdxl-lightning"
        spec["hiresFix"] = {"enabled": True, "scale": 2, "strength": 0.35, "tiled": "auto"}
        _, _, tasks, _ = d.validate_generate_spec(spec)
        self.assertEqual((tasks[0]["width"], tasks[0]["height"]), (2048, 2048))
        self.assertEqual((tasks[0]["hires_fix"]["baseWidth"], tasks[0]["hires_fix"]["baseHeight"]), (1024, 1024))
        self.assertTrue(tasks[0]["hires_fix"]["tiledActive"])

    def test_sdxl_family_declares_hires_fix_from_source_configuration(self):
        models = d._limit_spec("models")
        for model_id in ("biglust-v16", "lustify-endgame-dmd2", "wai-nsfw-illustrious", "realvisxl-lightning"):
            with self.subTest(model=model_id):
                self.assertTrue(models[model_id]["supportedOperations"]["hiresFix"])

    def test_hires_fix_rejects_non_img2img_models_and_image_conditions(self):
        request = generate_spec(
            "flux2",
            "black-forest-labs/FLUX.2-klein-base-4B",
            width=2048,
            height=2048,
            steps=4,
            cfg=1,
        )
        request["presetId"] = "flux2-klein-4b"
        request["hiresFix"] = {"scale": 2}
        with self.assertRaisesRegex(d.RequestError, "Hires Fix"):
            d.validate_generate_spec(request)
        base = generate_spec(
            "sdxl-lora",
            "stabilityai/stable-diffusion-xl-base-1.0",
            width=2048,
            height=2048,
            steps=4,
            cfg=0,
        )
        base["presetId"] = "sdxl-lightning"
        base["hiresFix"] = {"scale": 2}
        base["reference"] = {"image_b64": "AAAA", "mask_b64": "BBBB"}
        with self.assertRaisesRegex(d.RequestError, "蒙版"):
            d.validate_generate_spec(base)

    def test_hires_fix_accepts_one_existing_image_without_mask(self):
        request = generate_spec(
            "sdxl-lora",
            "stabilityai/stable-diffusion-xl-base-1.0",
            width=2048,
            height=2048,
            steps=4,
            cfg=0,
        )
        request["presetId"] = "sdxl-lightning"
        request["hiresFix"] = {"scale": 2, "tiled": "on"}
        request["reference"] = {
            "image_b64": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
            "strength": 0.35,
        }
        _, _, tasks, _ = d.validate_generate_spec(request)
        self.assertTrue(tasks[0]["hires_fix"]["tiledActive"])

    def test_prompt_max_chars_is_model_specific(self):
        long_prompt = "字" * 16000
        _, _, tasks, _ = d.validate_generate_spec(
            make_spec(
                [{"prompt": long_prompt, "steps": 30, "cfg": 3}],
                make_pipeline("moss_image", "OpenMOSS-Team/MOSS-Image-SFT"),
            )
        )
        self.assertEqual(tasks[0]["prompt"], long_prompt)
        with self.assertRaisesRegex(d.RequestError, "16000"):
            d.validate_generate_spec(
                make_spec(
                    [{"prompt": long_prompt + "x", "steps": 30, "cfg": 3}],
                    make_pipeline("moss_image", "OpenMOSS-Team/MOSS-Image-SFT"),
                )
            )
        with self.assertRaisesRegex(d.RequestError, "2000"):
            d.validate_generate_spec(
                generate_spec(
                    "sdxl-lora",
                    "stabilityai/stable-diffusion-xl-base-1.0",
                    prompt="x" * 2001,
                )
            )

    def test_steps_and_cfg_ranges_are_model_specific(self):
        with self.assertRaisesRegex(d.RequestError, "6..12"):
            d.validate_generate_spec(
                generate_spec("krea2", "krea/Krea-2-Turbo", steps=13, cfg=0)
            )
        _, _, tasks, _ = d.validate_generate_spec(
            generate_spec("krea2", "krea/Krea-2-Turbo", steps=12, cfg=0)
        )
        self.assertEqual(tasks[0]["steps"], 12)
        with self.assertRaisesRegex(d.RequestError, "2.5..6"):
            d.validate_generate_spec(
                generate_spec(
                    "moss_image",
                    "OpenMOSS-Team/MOSS-Image-SFT",
                    steps=30,
                    cfg=6.5,
                )
            )

    def test_supported_operations_are_contract_driven(self):
        with self.assertRaisesRegex(d.RequestError, "垫图重绘"):
            d.validate_generate_spec(
                {
                    **generate_spec(
                        "moss_image",
                        "OpenMOSS-Team/MOSS-Image-SFT",
                        steps=30,
                        cfg=3,
                    ),
                    "reference": {"image_b64": "not-decoded-by-validator"},
                }
            )
        with self.assertRaisesRegex(d.RequestError, "原生参考生图"):
            d.validate_generate_spec(
                {
                    **generate_spec(
                        "moss_image",
                        "OpenMOSS-Team/MOSS-Image-SFT",
                        steps=30,
                        cfg=3,
                    ),
                    "referenceImages": [{"image_b64": "not-decoded-by-validator"}],
                }
            )
        _, _, tasks, _ = d.validate_generate_spec(
            {
                **generate_spec(
                    "flux2",
                    "black-forest-labs/FLUX.2-klein-4B",
                    steps=4,
                    cfg=1,
                ),
                "referenceImages": [{"image_b64": "not-decoded-by-validator"}],
            }
        )
        self.assertEqual(tasks[0]["steps"], 4)

    def test_mismatched_preset_label_does_not_relax_pipeline_limits(self):
        spec = generate_spec(
            "sdxl-lora",
            "stabilityai/stable-diffusion-xl-base-1.0",
            prompt="x" * 5000,
        )
        spec["presetId"] = "moss-image"
        spec["modelId"] = "moss-image"
        with self.assertRaisesRegex(d.RequestError, "2000"):
            d.validate_generate_spec(spec)
