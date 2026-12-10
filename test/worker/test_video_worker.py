"""WP2 + WP3 开源视频 Worker 骨架与 Wan 2.2 后端离线单测（零 torch / diffusers 依赖）。"""

from __future__ import annotations

import base64
import shutil
import hashlib
import http.server
import importlib.util
import io
import sys
import socketserver
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from worker.errors import LoadError, RequestError
from worker.inference import video_wan22 as video_wan22_module
from worker.inference.video_runner import VideoBackendRegistry, run_video_job
from worker.inference.video_wan22 import (
    DEFAULT_WAN22_ASSETS,
    OFFLOAD_MODES,
    Wan22VideoBackend,
    _enable_magcache,
    _load_fp8_scaled_state_dict,
    _select_wan22_weight_format,
    download_file_chunked,
    encode_frames_to_mp4_bytes,
    parse_lora_state_dict,
)
from worker.inference.video_native import (
    LoraAdapterSpec,
    attach_runtime_lora_hooks,
    detach_runtime_lora_hooks,
)
from worker.inference.quant_accel import VideoAccelPlan
from worker.jobs.artifacts import MEDIA_TYPE_MP4, artifact_file, cleanup_job_artifacts, materialize_results
from worker.transport.validator import (
    VIDEO_TOOL,
    VIDEO_OFFLOAD_MODES,
    parse_video_reference,
    validate_video_spec,
)

HAS_PIL = importlib.util.find_spec("PIL") is not None
HAS_DIFFUSERS = importlib.util.find_spec("diffusers") is not None
HAS_TORCH = importlib.util.find_spec("torch") is not None
HAS_SAFETENSORS = importlib.util.find_spec("safetensors") is not None


class TestVideoContractAlignment(unittest.TestCase):
    """校验器与后端必须对 offload 枚举用同一套值，否则请求会被静默降级。"""

    def test_offload_modes_match_backend(self) -> None:
        self.assertEqual(tuple(VIDEO_OFFLOAD_MODES), tuple(OFFLOAD_MODES))


def _video_limits(name: str) -> dict:
    if name == "video":
        return {
            "backends": ["wan22", "ltx25", "minimax_h3"],
            "modes": ["fast", "balanced", "quality"],
            "defaultMode": "balanced",
            "fps": {"min": 8, "max": 30, "default": 16},
            "numFrames": {"min": 17, "max": 161, "step": 4, "default": 81},
            "maxWidth": 1280,
            "maxHeight": 1280,
            "sizeStep": 16,
            "maxLorasPerStage": 4,
            "firstFrameMaxBytes": 16 * 1024 * 1024,
        }
    if name == "seed":
        return {"max": 2147483647}
    return {}


class TestVideoArtifacts(unittest.TestCase):
    @unittest.skipUnless(shutil.which("ffmpeg"), "需要系统 ffmpeg 才能验证真实封装")
    def test_encode_frames_reports_ffmpeg_error_instead_of_flush_crash(self) -> None:
        """回归：ffmpeg 中途退出时必须报出 ffmpeg 的 stderr，而不是 'flush of closed file'。"""
        from PIL import Image

        good = [Image.new("RGB", (64, 48), color=(10, 20, 30)) for _ in range(3)]
        out = encode_frames_to_mp4_bytes(good, fps=8, ffmpeg_exe=shutil.which("ffmpeg"))
        self.assertGreater(len(out), 100)
        self.assertEqual(out[4:8], b"ftyp")

        # 奇数宽高会让 libx264/yuv420p 拒绝，ffmpeg 会在读完首帧前退出。
        bad = [Image.new("RGB", (65, 49), color=(0, 0, 0)) for _ in range(3)]
        with self.assertRaises(LoadError) as caught:
            encode_frames_to_mp4_bytes(bad, fps=8, ffmpeg_exe=shutil.which("ffmpeg"))
        message = str(caught.exception)
        self.assertIn("ffmpeg", message)
        self.assertNotIn("flush of closed file", message)

    def test_video_bytes_materializes_mp4_in_binary_mode(self) -> None:
        raw_mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x01\x02\x03\x04" * 64
        job = SimpleNamespace(job_id="job-video-bin-1", result_mode="binary", artifact_dir=None, results=[])
        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.dict(
                "os.environ", {"AIGC_WORKER_ARTIFACT_DIR": tmpdir, "AIGC_WORKER_ZERO_DISK": "0"}
            ):
            try:
                out = materialize_results(job, [{"video_bytes": raw_mp4, "width": 832, "height": 480, "fps": 16}])
                self.assertEqual(len(out), 1)
                entry = out[0]
                self.assertNotIn("video_bytes", entry)
                self.assertEqual(entry["media_type"], MEDIA_TYPE_MP4)
                self.assertEqual(entry["artifact_file"], "0.mp4")
                self.assertEqual(entry["bytes"], len(raw_mp4))
                self.assertEqual(entry["sha256"], hashlib.sha256(raw_mp4).hexdigest())

                job.results = out
                info = artifact_file(job, 0)
                self.assertIsNotNone(info)
                assert info is not None
                self.assertEqual(info["media_type"], MEDIA_TYPE_MP4)
                self.assertEqual(Path(info["path"]).read_bytes(), raw_mp4)
            finally:
                cleanup_job_artifacts(job)

    def test_video_bytes_falls_back_to_b64_in_inline_mode(self) -> None:
        raw_mp4 = b"\x00\x00\x00\x18ftypmp42hello"
        job = SimpleNamespace(job_id="job-video-inline-1", result_mode="inline")
        out = materialize_results(job, [{"video_bytes": raw_mp4, "width": 832, "height": 480}])
        self.assertNotIn("video_bytes", out[0])
        self.assertEqual(base64.b64decode(out[0]["video_b64"]), raw_mp4)


class TestVideoValidator(unittest.TestCase):
    def test_validate_video_spec_accepts_dual_expert_loras_and_preencode(self) -> None:
        pipeline, model_id, tasks = validate_video_spec(
            {
                "tool": VIDEO_TOOL,
                "modelId": "wan22-i2v-a14b",
                "prompt": "A woman walking in neon rain, smooth tracking shot",
                "negativePrompt": "blurry, jitter",
                "video": {
                    "backend": "wan22",
                    "mode": "balanced",
                    "width": 832,
                    "height": 480,
                    "fps": 16,
                    "num_frames": 81,
                    "privacy_mode": True,
                    "offload": "none",
                    "loras": {
                        "highNoise": [{"name": "motion_a", "path": "loras/motion_a.safetensors", "scale": 0.9, "nsfw": True}],
                        "lowNoise": [{"name": "detail_b", "url": "https://huggingface.co/foo/bar/resolve/main/detail.safetensors", "scale": 0.6}],
                    },
                    "preencode_prompts": ["second shot prompt"],
                },
            },
            limits_for=_video_limits,
        )
        self.assertEqual(model_id, "wan22-i2v-a14b")
        self.assertEqual(pipeline["loader"], "video")
        self.assertEqual(pipeline["video"]["mode"], "balanced")
        self.assertEqual(len(pipeline["video"]["loras"]["high_noise"]), 1)
        self.assertEqual(len(pipeline["video"]["loras"]["low_noise"]), 1)
        self.assertEqual(len(pipeline["video"]["preencode_prompts"]), 1)
        self.assertEqual(pipeline["video"]["offload"], "none")
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]["width"], 832)

    def test_validate_video_spec_rejects_bad_frames_dims_and_urls(self) -> None:
        with self.assertRaises(RequestError):
            validate_video_spec({"prompt": "hi", "video": {"offload": "turbo"}}, limits_for=_video_limits)
        with self.assertRaises(RequestError):
            validate_video_spec({"prompt": "hi", "video": {"num_frames": 80}}, limits_for=_video_limits)
        with self.assertRaises(RequestError):
            validate_video_spec({"prompt": "hi", "video": {"width": 830, "height": 480}}, limits_for=_video_limits)
        with self.assertRaises(RequestError):
            validate_video_spec(
                {
                    "prompt": "hi",
                    "video": {
                        "loras": [{"url": "https://evil.example.com/bad.safetensors", "scale": 1.0}],
                    },
                },
                limits_for=_video_limits,
            )

    @unittest.skipUnless(HAS_PIL, "需要 PIL 校验首帧图片头")
    def test_parse_video_reference_validates_png_header(self) -> None:
        from PIL import Image

        buf = io.BytesIO()
        Image.new("RGB", (128, 128), color=(10, 20, 30)).save(buf, format="PNG")
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        parsed = parse_video_reference({"image_b64": b64}, limits_for=_video_limits)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual((parsed["width"], parsed["height"]), (128, 128))

        tiny_buf = io.BytesIO()
        Image.new("RGB", (32, 32), color=(0, 0, 0)).save(tiny_buf, format="PNG")
        with self.assertRaises(RequestError):
            parse_video_reference(
                {"image_b64": base64.b64encode(tiny_buf.getvalue()).decode("ascii")},
                limits_for=_video_limits,
            )

        # 首尾帧双图校验：合法尾帧放行，过小尾帧拒绝
        last_buf = io.BytesIO()
        Image.new("RGB", (192, 128), color=(40, 50, 60)).save(last_buf, format="PNG")
        last_b64 = base64.b64encode(last_buf.getvalue()).decode("ascii")
        parsed_flf = parse_video_reference({"image_b64": b64, "last_image_b64": last_b64}, limits_for=_video_limits)
        self.assertIsNotNone(parsed_flf)
        assert parsed_flf is not None
        self.assertEqual((parsed_flf["last_width"], parsed_flf["last_height"]), (192, 128))
        self.assertTrue(parsed_flf["last_image_bytes"])

        with self.assertRaises(RequestError):
            parse_video_reference(
                {"image_b64": b64, "last_image_b64": base64.b64encode(tiny_buf.getvalue()).decode("ascii")},
                limits_for=_video_limits,
            )

    def test_validate_video_spec_accepts_and_guards_custom_checkpoints(self) -> None:
        pipeline, _model_id, _tasks = validate_video_spec(
            {
                "tool": "video",
                "modelId": "wan22-i2v-a14b",
                "prompt": "cinematic motion",
                "video": {
                    "backend": "wan22",
                    "mode": "balanced",
                    "width": 832,
                    "height": 480,
                    "fps": 16,
                    "num_frames": 81,
                    "checkpoints": {
                        "highNoise": {
                            "name": "wan22-nsfw-high",
                            "path": "models/wan22_high_q4.gguf",
                            "nsfw": True,
                        },
                        "low_noise": {
                            "name": "wan22-nsfw-low",
                            "url": "https://huggingface.co/example/wan22-merge/resolve/main/low_fp8.safetensors",
                        },
                    },
                },
            },
            limits_for=_video_limits,
        )
        ckpts = pipeline["video"]["checkpoints"]
        self.assertEqual(ckpts["high_noise"]["path"], "models/wan22_high_q4.gguf")
        self.assertTrue(ckpts["high_noise"]["nsfw"])
        self.assertIn("huggingface.co", ckpts["low_noise"]["url"])

        # 非白名单域名与非法扩展名拦截
        for bad_ckpt in (
            {"high_noise": {"url": "https://evil.example.com/model.gguf"}},
            {"high_noise": {"path": "models/../escape.gguf"}},
            {"high_noise": {"path": "models/model.bin"}},
            {"low_noise": {"repo": "org/repo", "file": "weights.pt"}},
        ):
            with self.assertRaises(RequestError):
                validate_video_spec(
                    {
                        "tool": "video",
                        "prompt": "test",
                        "video": {"checkpoints": bad_ckpt},
                    },
                    limits_for=_video_limits,
                )


class TestVideoRunnerAndWan22Backend(unittest.TestCase):
    def test_chunked_download_with_range_and_sha256(self) -> None:
        payload = bytes((i % 251 for i in range(4096)))
        expected_sha = hashlib.sha256(payload).hexdigest()

        class _RangeHandler(http.server.BaseHTTPRequestHandler):
            def do_HEAD(self) -> None:  # noqa: N802
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Accept-Ranges", "bytes")
                self.end_headers()

            def do_GET(self) -> None:  # noqa: N802
                rng = self.headers.get("Range")
                if rng and rng.startswith("bytes="):
                    start_s, end_s = rng[6:].split("-", 1)
                    start, end = int(start_s), int(end_s)
                    chunk = payload[start : end + 1]
                    self.send_response(206)
                    self.send_header("Content-Length", str(len(chunk)))
                    self.send_header("Content-Range", f"bytes {start}-{end}/{len(payload)}")
                    self.end_headers()
                    self.wfile.write(chunk)
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, format: str, *args) -> None:  # noqa: A002, ANN002
                return

        with socketserver.TCPServer(("127.0.0.1", 0), _RangeHandler) as httpd:
            port = httpd.server_address[1]
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                with tempfile.TemporaryDirectory() as tmpdir:
                    dest = Path(tmpdir) / "weights.bin"
                    out = download_file_chunked(
                        f"http://127.0.0.1:{port}/weights.bin",
                        dest,
                        sha256=expected_sha,
                        chunk_bytes=1024,
                        max_workers=4,
                    )
                    self.assertEqual(out.read_bytes(), payload)

                    with self.assertRaises(LoadError):
                        download_file_chunked(
                            f"http://127.0.0.1:{port}/weights.bin",
                            Path(tmpdir) / "bad.bin",
                            sha256="0" * 64,
                            chunk_bytes=1024,
                            max_workers=4,
                        )
            finally:
                httpd.shutdown()

    def test_parse_lora_state_dict_supports_kohya_and_diffusers_keys(self) -> None:
        adapters = parse_lora_state_dict(
            {
                "diffusion_model.blocks.0.attn.to_q.lora_down.weight": [[1.0, 0.0]],
                "diffusion_model.blocks.0.attn.to_q.lora_up.weight": [[0.5], [0.5]],
                "diffusion_model.blocks.0.attn.to_q.alpha": 1.0,
                "transformer.blocks.1.ffn.net.0.lora_A.weight": [[0.5, 0.5]],
                "transformer.blocks.1.ffn.net.0.lora_B.weight": [[1.0], [0.0]],
            },
            name="action_lora",
            scale=0.8,
        )
        self.assertIn("blocks.0.attn.to_q", adapters)
        self.assertIn("blocks.1.ffn.net.0", adapters)
        self.assertAlmostEqual(adapters["blocks.0.attn.to_q"][0].effective_scale, 0.8)

    def test_wan22_backend_preencode_cache_and_split_phase_report(self) -> None:
        encode_calls: list[int] = []

        def fake_encoder(missing: list[dict[str, str]], _assets: dict) -> list[bytes]:
            encode_calls.append(len(missing))
            return [f"cond:{item['prompt']}".encode() for item in missing]

        def fake_expert_runner(**kwargs) -> dict:
            split_plan = kwargs["split_plan"]
            self.assertFalse(split_plan.high_noise.use_distill_lora)
            self.assertTrue(split_plan.low_noise.use_distill_lora)
            self.assertEqual((split_plan.high_noise.steps, split_plan.low_noise.steps), (8, 4))
            self.assertFalse(split_plan.high_noise.magcache_enabled)
            self.assertEqual(split_plan.high_noise.magcache_retention_ratio, 0.2)
            return {"video_bytes": b"\x00\x00\x00\x18ftypmp42fake"}

        with tempfile.TemporaryDirectory() as tmpdir:
            backend = Wan22VideoBackend(
                cache_root=tmpdir,
                text_encoder_fn=fake_encoder,
                expert_runner_fn=fake_expert_runner,
            )
            registry = VideoBackendRegistry()
            registry.register("wan22", lambda: backend, model_ids=("wan22-i2v-a14b",))

            pipeline = {
                "loader": "video",
                "base": "video",
                "video": {
                    "model": "wan22-i2v-a14b",
                    "backend": "wan22",
                    "mode": "balanced",
                    "width": 832,
                    "height": 480,
                    "fps": 16,
                    "num_frames": 81,
                    "loras": {
                        "high_noise": [{"name": "act", "path": "loras/act.safetensors", "scale": 1.0, "nsfw": True}],
                        "low_noise": [],
                    },
                    "preencode_prompts": [{"prompt": "second clip", "negative_prompt": "blurry"}],
                },
            }
            job1 = SimpleNamespace(
                job_id="job-w1",
                model_id="wan22-i2v-a14b",
                pipeline=pipeline,
                tasks=[{"prompt": "first clip", "negative_prompt": "blurry", "seed": 42, "width": 832, "height": 480}],
                reference=None,
            )
            released: list[bool] = []
            phases: list[str] = []
            steps_log: list[tuple[int, int]] = []
            store = SimpleNamespace(set_phase=lambda _j, p: phases.append(p), is_cancelled=lambda _id: False)

            out1 = run_video_job(
                job1,
                job_store=store,
                release_pipeline_fn=lambda: released.append(True),
                update_job_step_fn=lambda _j, s, t: steps_log.append((s, t)),
                release_memory_fn=lambda: None,
                registry=registry,
            )
            self.assertEqual(len(released), 1)
            self.assertEqual(encode_calls, [2])
            self.assertFalse(out1[0]["execution_report"]["conditioning_cache_hit"])
            self.assertIn("video:preencode", phases)
            self.assertIn("video:encode_mp4", phases)

            # 同 Prompt 换 Seed 第二次运行应完全命中 ConditioningCache，0 编码调用。
            job2 = SimpleNamespace(
                job_id="job-w2",
                model_id="wan22-i2v-a14b",
                pipeline=pipeline,
                tasks=[{"prompt": "first clip", "negative_prompt": "blurry", "seed": 99, "width": 832, "height": 480}],
                reference=None,
            )
            out2 = run_video_job(
                job2,
                job_store=store,
                release_pipeline_fn=lambda: None,
                update_job_step_fn=lambda _j, s, t: None,
                release_memory_fn=lambda: None,
                registry=registry,
            )
            self.assertEqual(encode_calls, [2])
            self.assertTrue(out2[0]["execution_report"]["conditioning_cache_hit"])


class TestWan22DualExpertSampling(unittest.TestCase):
    """回归：High/Low 必须由 pipeline 的 boundary 单次采样切换，不能二次调用重加噪。"""

    @unittest.skipUnless(HAS_DIFFUSERS, "需要 diffusers 才能走到真实管线路径")
    def test_native_path_builds_one_two_expert_pipeline_call(self) -> None:
        captured: dict = {}

        class _FakePipeline:
            def __init__(self) -> None:
                self.config = SimpleNamespace(boundary_ratio=None)
                self.scheduler = _FakeScheduler()
                self.moves: list[str] = []

            def to(self, device: str):
                self.moves.append(device)
                return self

            def __call__(self, **kwargs):
                captured["kwargs"] = kwargs
                return SimpleNamespace(frames=[[object(), object()]])

        class _FakeExpert:
            def __init__(self) -> None:
                self.offload_kwargs: dict | None = None

            def enable_group_offload(self, **kwargs) -> None:
                self.offload_kwargs = kwargs

        experts: list[_FakeExpert] = []

        class _FakeScheduler:
            class config:  # noqa: N801 - 复刻 diffusers 的 config 对象形态
                num_train_timesteps = 1000

            def set_timesteps(self, steps: int, device=None) -> None:  # noqa: ANN001
                # 与 FlowMatchEuler 默认 schedule 同形：从 1000 线性降到接近 0。
                self.timesteps = [
                    SimpleNamespace(item=lambda value=1000 * (1 - i / steps): value) for i in range(steps)
                ]

        class _FakePipelineFactory:
            @staticmethod
            def from_pretrained(_repo, **kwargs):
                captured["from_pretrained"] = kwargs
                pipe = _FakePipeline()
                captured["pipe"] = pipe
                return pipe

        class _FakeTransformerModel:
            @classmethod
            def from_single_file(cls, *_args, **_kwargs):
                expert = _FakeExpert()
                experts.append(expert)
                return expert

        torch = SimpleNamespace(bfloat16="bf16", Generator=lambda device: SimpleNamespace(manual_seed=lambda seed: seed), device=lambda name: name)
        fake_diffusers = SimpleNamespace(
            GGUFQuantizationConfig=lambda **kwargs: kwargs,
            WanImageToVideoPipeline=_FakePipelineFactory,
            WanTransformer3DModel=_FakeTransformerModel,
        )

        backend = Wan22VideoBackend(cache_root=Path(tempfile.mkdtemp()))
        job = SimpleNamespace(
            pipeline={
                "video": {
                    "model": "wan22-i2v-a14b",
                    "width": 832,
                    "height": 480,
                    "num_frames": 81,
                }
            },
            reference=None,
        )
        with mock.patch.dict(
            sys.modules,
            {
                "torch": torch,
                "diffusers": fake_diffusers,
                "PIL": SimpleNamespace(Image=SimpleNamespace(open=lambda *_a, **_k: None)),
            },
        ), mock.patch.object(video_wan22_module, "_read_cond_bytes", return_value={"prompt_embeds": "embeds"}), \
           mock.patch.object(video_wan22_module, "download_file_chunked", side_effect=lambda _url, dest, **_kw: Path(dest)), \
           mock.patch.object(video_wan22_module, "_free_torch_cuda", lambda: None), \
           mock.patch.object(video_wan22_module, "apply_video_runtime_opts", lambda *_a, **_kw: None):
            plan = video_wan22_module.resolve_wan22_split_phase("balanced")
            accel = VideoAccelPlan(
                quantization="gguf",
                attention="sdpa",
                step_cache="none",
                vae_tiling=True,
                vae_slicing=True,
                t5_cpu_offload=True,
                model_cpu_offload=False,
                reasons=(),
            )
            out = backend._run_native_diffusers_wan22(
                job=job,
                task={"seed": 11},
                video_cfg={"width": 832, "height": 480, "num_frames": 81},
                assets={"diffusersRepo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers"},
                split_plan=plan,
                high_accel=accel,
                low_accel=accel,
                cond_bytes=b"{}",
                progress_cb=None,
                cancel_check=None,
                log=lambda _m: None,
            )
        # 双专家都进了同一个 pipeline，并且只调用一次 __call__。
        self.assertIn("transformer_2", captured["from_pretrained"])
        self.assertIs(captured["from_pretrained"]["transformer"], experts[0])
        self.assertIs(captured["from_pretrained"]["transformer_2"], experts[1])
        # 严格保持 Wan 2.2 I2V 官方 boundary_ratio = 0.9（不按步数反解覆盖）
        self.assertAlmostEqual(captured["pipe"].config.boundary_ratio, 0.9, places=4)
        self.assertIn("cuda", captured["pipe"].moves)
        kwargs = captured["kwargs"]
        self.assertEqual(kwargs["num_inference_steps"], plan.high_noise.steps + plan.low_noise.steps)
        self.assertNotIn("latents", kwargs)
        self.assertEqual(len(out["frames"]), 2)
        self.assertEqual(out["phaseSteps"], {"high_noise": plan.high_noise.steps, "low_noise": plan.low_noise.steps})

    @unittest.skipUnless(HAS_DIFFUSERS, "需要 diffusers 才能构造 MagCacheConfig")
    def test_magcache_is_enabled_with_retention_not_just_attributes(self) -> None:
        calls: list = []

        class _Expert:
            def enable_cache(self, config) -> None:  # noqa: ANN001
                calls.append(config)

        plan = VideoAccelPlan(
            quantization="gguf",
            attention="sdpa",
            step_cache="magcache",
            vae_tiling=True,
            vae_slicing=True,
            t5_cpu_offload=True,
            model_cpu_offload=True,
            reasons=(),
            magcache_retention_ratio=0.2,
            magcache_threshold=0.12,
            magcache_ratios=(1.0, 1.1, 0.9),
        )
        report, config = _enable_magcache(_Expert(), plan, steps=10, mag_ratios=[1.0], log=lambda _m: None)
        self.assertTrue(report["enabled"])
        self.assertEqual(report["mode"], "ratios")
        self.assertEqual(report["retentionRatio"], 0.2)
        self.assertEqual(len(calls), 1)
        self.assertAlmostEqual(config.retention_ratio, 0.2)
        self.assertAlmostEqual(config.threshold, 0.12)

    @unittest.skipUnless(HAS_DIFFUSERS, "需要 diffusers 才能构造 MagCacheConfig")
    def test_magcache_missing_ratios_switches_to_calibration(self) -> None:
        captured: list = []

        class _Expert:
            def enable_cache(self, config) -> None:  # noqa: ANN001
                captured.append(config)

        plan = VideoAccelPlan(
            quantization="gguf",
            attention="sdpa",
            step_cache="magcache",
            vae_tiling=True,
            vae_slicing=True,
            t5_cpu_offload=True,
            model_cpu_offload=True,
            reasons=(),
            magcache_retention_ratio=0.2,
            magcache_threshold=0.12,
        )
        report, config = _enable_magcache(_Expert(), plan, steps=10, mag_ratios=[], log=lambda _m: None)
        self.assertEqual(report["mode"], "calibrate")
        self.assertTrue(config.calibrate)
        self.assertIsNone(config.mag_ratios)


class TestWan22PathAOptimization(unittest.TestCase):
    """路径 A：sm_89+ 选 FP8、fp8_scaled 反缩放、layerwise + LoRA 合成与专家内存缓存。"""

    def test_weight_format_selection_prefers_fp8_on_sm89_24gb(self) -> None:
        caps_4090 = {
            "vram_mb": 24564,
            "hardware": {"fp8_tensor_core": True},
        }
        self.assertEqual(_select_wan22_weight_format(DEFAULT_WAN22_ASSETS, caps_4090), "fp8")

        caps_3090 = {
            "vram_mb": 24576,
            "hardware": {"fp8_tensor_core": False},
        }
        self.assertEqual(_select_wan22_weight_format(DEFAULT_WAN22_ASSETS, caps_3090), "gguf")

        caps_16gb = {
            "vram_mb": 16384,
            "hardware": {"fp8_tensor_core": True},
        }
        self.assertEqual(_select_wan22_weight_format(DEFAULT_WAN22_ASSETS, caps_16gb), "gguf")
        self.assertEqual(
            _select_wan22_weight_format(DEFAULT_WAN22_ASSETS, caps_4090, {"quantization": "gguf"}),
            "gguf",
        )

    def test_rapid_quant_tier_follows_vram_and_explicit_override(self) -> None:
        from worker.inference.video_wan22 import resolve_wan22_quant_tier

        assets = {
            "quantTiers": [
                {
                    "id": "q4_k_s",
                    "minVramMb": 0,
                    "repo": "desirel/WAN2.2-14B-Rapid-AllInOne-GGUF-NSFW-v10",
                    "file": "wan2.2-i2v-rapid-aio-v10-nsfw-Q4_K_S.gguf",
                    "sha256": "5e2d1506fcf581ec8ce0ef884d89340acc322b9a1644e17c74f6eac6c12a9b49",
                },
                {
                    "id": "q6_k",
                    "minVramMb": 22528,
                    "repo": "desirel/WAN2.2-14B-Rapid-AllInOne-GGUF-NSFW-v10",
                    "file": "wan2.2-i2v-rapid-aio-v10-nsfw-Q6_K.gguf",
                    "sha256": "0b0180e2fb46e8ded9af200c7670fedc5eacf5ad679d9b63e177bc56fab8d880",
                },
            ]
        }
        tier_16g = resolve_wan22_quant_tier(assets, {"vram_mb": 16384})
        self.assertIsNotNone(tier_16g)
        assert tier_16g is not None
        self.assertEqual(tier_16g["id"], "q4_k_s")
        self.assertTrue(tier_16g["file"].endswith("Q4_K_S.gguf"))

        for vram in (22528, 24564, 32607):
            tier = resolve_wan22_quant_tier(assets, {"vram_mb": vram})
            self.assertIsNotNone(tier)
            assert tier is not None
            self.assertEqual(tier["id"], "q6_k", f"vram={vram}MB 应走 Q6_K")
            self.assertEqual(
                tier["sha256"],
                "0b0180e2fb46e8ded9af200c7670fedc5eacf5ad679d9b63e177bc56fab8d880",
            )

        # 显式降档允许在 24GB 卡上做 Q4 对照；显式升档不被显存限制。
        self.assertEqual(resolve_wan22_quant_tier(assets, {"vram_mb": 24564}, {"quant_tier": "q4_k_s"})["id"], "q4_k_s")
        self.assertEqual(resolve_wan22_quant_tier(assets, {"vram_mb": 16384}, {"quant_tier": "q6_k"})["id"], "q6_k")
        self.assertEqual(resolve_wan22_quant_tier(assets, {"vram_mb": 16384}, {"quantization": "auto"})["id"], "q4_k_s")

        with self.assertRaises(RequestError) as caught:
            resolve_wan22_quant_tier(assets, {"vram_mb": 24564}, {"quant_tier": "q8_0"})
        self.assertIn("q8_0", str(caught.exception))

        # 没有 quantTiers（双专家 Wan 2.2）时不介入权重选择。
        self.assertIsNone(resolve_wan22_quant_tier(DEFAULT_WAN22_ASSETS, {"vram_mb": 24564}))

    def test_rapid_single_transformer_uses_direct_cuda_and_offloads_to_cpu_after_run(self) -> None:
        """单主干 Rapid 绕开 diffusers 0.43 enable_model_cpu_offload 漏挂缺陷：整管上卡并在 finally 卸回 CPU。"""
        import sys
        import types
        from typing import Any
        from unittest.mock import patch

        from worker.inference import video_wan22 as mod

        to_calls: list[str] = []
        offload_calls: list[bool] = []
        tiling_calls: list[bool] = []
        embed_devices: list[str] = []

        class _FakeTensor:
            def __init__(self, device: str = "cpu") -> None:
                self.device = device

            def to(self, device: str) -> "_FakeTensor":
                return _FakeTensor(device)

        class _FakeVae:
            def enable_tiling(self) -> None:
                tiling_calls.append(True)

        class _FakePipe:
            def __init__(self) -> None:
                self.vae = _FakeVae()

            def enable_model_cpu_offload(self) -> None:
                offload_calls.append(True)

            def to(self, device: str) -> "_FakePipe":
                to_calls.append(device)
                return self

            def __call__(self, **kwargs: Any) -> Any:
                pe = kwargs.get("prompt_embeds")
                embed_devices.append(getattr(pe, "device", "unknown"))
                return types.SimpleNamespace(frames=[["frame0", "frame1"]])

        fake_pipe = _FakePipe()

        class _FakeGenerator:
            def __init__(self, device: str = "cpu") -> None:
                self.device = device

            def manual_seed(self, seed: int) -> "_FakeGenerator":
                self.seed = seed
                return self

        fake_torch = types.ModuleType("torch")
        fake_torch.bfloat16 = "bfloat16"  # type: ignore[attr-defined]
        fake_torch.cuda = types.SimpleNamespace(is_available=lambda: True)  # type: ignore[attr-defined]
        fake_torch.Generator = _FakeGenerator  # type: ignore[attr-defined]

        class _FakeGGUFConfig:
            def __init__(self, compute_dtype: Any = None) -> None:
                self.compute_dtype = compute_dtype

        class _FakeTransformer:
            @classmethod
            def from_single_file(cls, *args: Any, **kwargs: Any) -> object:
                return object()

        class _FakePipelineCls:
            @classmethod
            def from_pretrained(cls, *args: Any, **kwargs: Any) -> _FakePipe:
                return fake_pipe

        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.GGUFQuantizationConfig = _FakeGGUFConfig  # type: ignore[attr-defined]
        fake_diffusers.WanImageToVideoPipeline = _FakePipelineCls  # type: ignore[attr-defined]
        fake_diffusers.WanTransformer3DModel = _FakeTransformer  # type: ignore[attr-defined]

        fake_pil = types.ModuleType("PIL")
        fake_pil.Image = types.SimpleNamespace()  # type: ignore[attr-defined]

        with tempfile.TemporaryDirectory() as tmp:
            ckpt = Path(tmp) / "wan2.2-i2v-rapid-aio-v10-nsfw-Q6_K.gguf"
            ckpt.write_bytes(b"gguf")
            backend = mod.Wan22VideoBackend(cache_root=tmp)
            job = types.SimpleNamespace(reference=None)
            task = {"seed": 42}
            video_cfg = {"width": 832, "height": 480, "num_frames": 49, "mode": "fast"}
            assets = {"singleTransformer": True, "rapidCfg": 1.0}

            with (
                patch.dict(
                    sys.modules,
                    {"torch": fake_torch, "diffusers": fake_diffusers, "PIL": fake_pil},
                ),
                patch.object(mod, "_read_cond_bytes", return_value={"prompt_embeds": _FakeTensor("cpu")}),
                patch.object(mod, "probe_accel_capabilities", return_value={"vram_mb": 24126}),
                patch.object(mod, "download_file_chunked", return_value=ckpt),
                patch.object(backend, "_detect_gguf_has_img_emb", return_value=True),
                patch.object(mod, "_free_torch_cuda"),
            ):
                # 首次冷载
                out1 = backend._run_native_single_transformer_rapid(
                    job=job,
                    task=task,
                    video_cfg=video_cfg,
                    assets=assets,
                    cond_bytes=b"cond",
                    progress_cb=None,
                    cancel_check=None,
                    log=lambda _msg: None,
                )
                self.assertEqual(len(out1["frames"]), 2)
                self.assertEqual(offload_calls, [])
                self.assertEqual(tiling_calls, [True])
                self.assertEqual(embed_devices, ["cuda"])
                self.assertEqual(to_calls, ["cuda", "cpu"])

                # 第二次命中缓存：重新上卡，跑完再次卸回 CPU
                out2 = backend._run_native_single_transformer_rapid(
                    job=job,
                    task=task,
                    video_cfg=video_cfg,
                    assets=assets,
                    cond_bytes=b"cond",
                    progress_cb=None,
                    cancel_check=None,
                    log=lambda _msg: None,
                )
                self.assertTrue(out2["expertsCacheHit"])
                self.assertEqual(embed_devices, ["cuda", "cuda"])
                self.assertEqual(to_calls, ["cuda", "cpu", "cuda", "cpu"])

                # release_vram 也会确保 direct_cuda 缓存停在 CPU 上
                backend.release_vram()
                self.assertEqual(to_calls[-1], "cpu")

    @unittest.skipUnless(HAS_TORCH and HAS_SAFETENSORS, "需要 torch 与 safetensors")
    def test_load_fp8_scaled_state_dict_dequantizes_and_strips_scales(self) -> None:
        import torch
        from safetensors.torch import save_file

        with tempfile.TemporaryDirectory() as tmp:
            fp8_path = Path(tmp) / "tiny_fp8_scaled.safetensors"
            raw_w = torch.tensor([[2.0, -4.0], [1.0, 0.5]], dtype=torch.float8_e4m3fn)
            save_file(
                {
                    "scaled_fp8": torch.tensor([], dtype=torch.float8_e4m3fn),
                    "blocks.0.self_attn.q.weight": raw_w,
                    "blocks.0.self_attn.q.scale_weight": torch.tensor(0.25, dtype=torch.float32),
                    "blocks.0.self_attn.q.scale_input": torch.tensor(0.5, dtype=torch.float32),
                    "blocks.0.norm1.weight": torch.tensor([1.0, 2.0], dtype=torch.float32),
                },
                str(fp8_path),
            )
            sd = _load_fp8_scaled_state_dict(fp8_path, compute_dtype=torch.bfloat16)
            self.assertNotIn("scaled_fp8", sd)
            self.assertNotIn("blocks.0.self_attn.q.scale_weight", sd)
            self.assertNotIn("blocks.0.self_attn.q.scale_input", sd)
            self.assertEqual(sd["blocks.0.self_attn.q.weight"].dtype, torch.bfloat16)
            self.assertEqual(sd["blocks.0.norm1.weight"].dtype, torch.bfloat16)
            expected = (raw_w.to(torch.float32) * 0.25).to(torch.bfloat16)
            self.assertTrue(torch.allclose(sd["blocks.0.self_attn.q.weight"], expected))

    @unittest.skipUnless(HAS_TORCH and HAS_DIFFUSERS, "需要 torch 与 diffusers")
    def test_layerwise_fp8_composes_cleanly_with_runtime_lora_hook(self) -> None:
        import torch
        import torch.nn as nn
        from diffusers.hooks.layerwise_casting import apply_layerwise_casting

        class _TinyBlock(nn.Module):
            def __init__(self) -> None:
                super().__init__()
                self.proj = nn.Linear(8, 8, bias=False)

            def forward(self, x: torch.Tensor) -> torch.Tensor:
                return self.proj(x)

        block = _TinyBlock().to(dtype=torch.bfloat16)
        apply_layerwise_casting(
            block,
            storage_dtype=torch.float8_e4m3fn,
            compute_dtype=torch.bfloat16,
        )
        self.assertEqual(block.proj.weight.dtype, torch.float8_e4m3fn)

        x = torch.arange(8, dtype=torch.bfloat16).unsqueeze(0) + 1.0
        baseline = block(x)
        spec = LoraAdapterSpec(
            name="motion",
            scale=0.5,
            lora_down=torch.ones((2, 8), dtype=torch.bfloat16),
            lora_up=torch.ones((8, 2), dtype=torch.bfloat16),
        )
        handles = attach_runtime_lora_hooks(block, {"proj": [spec]})
        with_lora = block(x)
        self.assertGreater((with_lora - baseline).abs().max().item(), 1.0)
        self.assertEqual(block.proj.weight.dtype, torch.float8_e4m3fn)

        detach_runtime_lora_hooks(handles)
        after_detach = block(x)
        self.assertTrue(torch.equal(after_detach, baseline))

    @unittest.skipUnless(HAS_DIFFUSERS, "需要 diffusers")
    def test_fp8_model_offload_and_expert_ram_cache_reuse(self) -> None:
        load_calls: list[str] = []
        offload_calls: list[str] = []
        remove_hook_calls: list[str] = []

        class _FakeExpert:
            def __init__(self, tag: str) -> None:
                self.tag = tag
                self.layerwise_args: dict | None = None

            def enable_layerwise_casting(self, **kwargs) -> None:
                self.layerwise_args = kwargs

        class _FakeScheduler:
            class config:  # noqa: N801
                num_train_timesteps = 1000

            def set_timesteps(self, steps: int, device=None) -> None:  # noqa: ANN001
                self.timesteps = [
                    SimpleNamespace(item=lambda value=1000 * (1 - i / steps): value) for i in range(steps)
                ]

        class _FakePipeline:
            def __init__(self) -> None:
                self.config = SimpleNamespace(boundary_ratio=None)
                self.scheduler = _FakeScheduler()
                self.moves: list[str] = []

            def to(self, device: str):
                self.moves.append(device)
                return self

            def remove_all_hooks(self) -> None:
                remove_hook_calls.append("removed")

            def __call__(self, **_kwargs):
                return SimpleNamespace(frames=[[object()]])

        class _FakePipelineFactory:
            @staticmethod
            def from_pretrained(_repo, **kwargs):
                return _FakePipeline()

        class _FakeTransformerModel:
            @classmethod
            def from_single_file(cls, *_args, **_kwargs):
                load_calls.append("loaded")
                return _FakeExpert(f"e{len(load_calls)}")

        torch_stub = SimpleNamespace(
            bfloat16="bf16",
            float8_e4m3fn="fp8",
            Generator=lambda device: SimpleNamespace(manual_seed=lambda seed: seed),
            device=lambda name: name,
        )
        fake_diffusers = SimpleNamespace(
            GGUFQuantizationConfig=lambda **kwargs: kwargs,
            WanImageToVideoPipeline=_FakePipelineFactory,
            WanTransformer3DModel=_FakeTransformerModel,
        )

        def _fake_apply_opts(_pipe, _plan, *, offload=True, log=None):  # noqa: ANN001
            offload_calls.append(f"offload={offload}")

        backend = Wan22VideoBackend(cache_root=Path(tempfile.mkdtemp()))
        job = SimpleNamespace(
            pipeline={"video": {"model": "wan22-i2v-a14b", "width": 832, "height": 480, "num_frames": 17}},
            reference=None,
        )
        plan = video_wan22_module.resolve_wan22_split_phase("fast")
        fp8_accel = VideoAccelPlan(
            quantization="none",
            attention="sage",
            step_cache="none",
            vae_tiling=True,
            vae_slicing=True,
            t5_cpu_offload=True,
            model_cpu_offload=True,
            reasons=(),
        )
        with mock.patch.dict(
            sys.modules,
            {
                "torch": torch_stub,
                "diffusers": fake_diffusers,
                "PIL": SimpleNamespace(Image=SimpleNamespace(open=lambda *_a, **_k: None)),
            },
        ), mock.patch.object(video_wan22_module, "_read_cond_bytes", return_value={"prompt_embeds": "embeds"}), \
           mock.patch.object(video_wan22_module, "download_file_chunked", side_effect=lambda _url, dest, **_kw: Path(dest)), \
           mock.patch.object(video_wan22_module, "load_lora_adapters_from_safetensors", return_value={}), \
           mock.patch.object(video_wan22_module, "_load_fp8_scaled_state_dict", return_value={"k": "v"}), \
           mock.patch.object(video_wan22_module, "_free_torch_cuda", lambda: None), \
           mock.patch.object(video_wan22_module, "apply_video_runtime_opts", _fake_apply_opts):
            out1 = backend._run_native_diffusers_wan22(
                job=job,
                task={"seed": 1},
                video_cfg={"width": 832, "height": 480, "num_frames": 17},
                assets=dict(DEFAULT_WAN22_ASSETS),
                split_plan=plan,
                high_accel=fp8_accel,
                low_accel=fp8_accel,
                cond_bytes=b"{}",
                progress_cb=None,
                cancel_check=None,
                log=lambda _m: None,
            )
            out2 = backend._run_native_diffusers_wan22(
                job=job,
                task={"seed": 2},
                video_cfg={"width": 832, "height": 480, "num_frames": 17},
                assets=dict(DEFAULT_WAN22_ASSETS),
                split_plan=plan,
                high_accel=fp8_accel,
                low_accel=fp8_accel,
                cond_bytes=b"{}",
                progress_cb=None,
                cancel_check=None,
                log=lambda _m: None,
            )
        self.assertEqual(len(load_calls), 2)
        self.assertEqual(offload_calls, ["offload=True", "offload=True"])
        self.assertEqual(len(remove_hook_calls), 2)
        self.assertFalse(out1["expertsCacheHit"])
        self.assertTrue(out2["expertsCacheHit"])
        self.assertEqual(out1["weightFormat"], "fp8")
        self.assertEqual(out1["offload"]["mode"], "model")
        backend.release_vram()
        self.assertEqual(len(backend._expert_cache), 1)
        backend.unload()
        self.assertEqual(len(backend._expert_cache), 0)

    def test_parse_lora_state_dict_translates_lightx2v_and_kohya_wan_keys(self) -> None:
        sd = {
            "diffusion_model.blocks.0.self_attn.q.lora_down.weight": [[1.0, 0.0]],
            "diffusion_model.blocks.0.self_attn.q.lora_up.weight": [[0.5], [0.5]],
            "diffusion_model.blocks.0.self_attn.q.alpha": 1.0,
            "diffusion_model.blocks.0.cross_attn.o.lora_down.weight": [[1.0, 0.0]],
            "diffusion_model.blocks.0.cross_attn.o.lora_up.weight": [[0.5], [0.5]],
            "diffusion_model.blocks.0.cross_attn.k_img.lora_down.weight": [[1.0, 0.0]],
            "diffusion_model.blocks.0.cross_attn.k_img.lora_up.weight": [[0.5], [0.5]],
            "diffusion_model.blocks.0.ffn.0.lora_down.weight": [[1.0, 0.0]],
            "diffusion_model.blocks.0.ffn.0.lora_up.weight": [[0.5], [0.5]],
            "diffusion_model.blocks.0.ffn.2.lora_down.weight": [[1.0, 0.0]],
            "diffusion_model.blocks.0.ffn.2.lora_up.weight": [[0.5], [0.5]],
            "lora_unet_blocks_1_cross_attn_v.lora_down.weight": [[1.0, 0.0]],
            "lora_unet_blocks_1_cross_attn_v.lora_up.weight": [[0.5], [0.5]],
        }
        parsed = parse_lora_state_dict(sd, name="lightx2v", scale=1.0)
        self.assertIn("blocks.0.attn1.to_q", parsed)
        self.assertIn("blocks.0.attn2.to_out.0", parsed)
        self.assertIn("blocks.0.attn2.add_k_proj", parsed)
        self.assertIn("blocks.0.ffn.net.0.proj", parsed)
        self.assertIn("blocks.0.ffn.net.2", parsed)
        self.assertIn("blocks.1.attn2.to_v", parsed)

    @unittest.skipUnless(HAS_TORCH, "需要 torch")
    def test_fp8_scaled_linear_cpu_fallback_and_non_divisible_padding(self) -> None:
        import torch
        from worker.inference.video_wan22 import _build_fp8_scaled_linear

        w = torch.tensor([[2.0, -4.0, 1.0, 0.5], [0.5, 1.0, -2.0, 4.0]], dtype=torch.float8_e4m3fn)
        scale = torch.tensor([0.25], dtype=torch.float32)
        bias = torch.tensor([0.1, -0.2], dtype=torch.bfloat16)
        layer = _build_fp8_scaled_linear(w, scale, bias, compute_dtype=torch.bfloat16)
        x = torch.ones((1, 5, 4), dtype=torch.bfloat16)
        out = layer(x)
        expected = torch.nn.functional.linear(x, w.to(torch.bfloat16) * 0.25, bias)
        self.assertEqual(out.shape, (1, 5, 2))
        self.assertTrue(torch.allclose(out, expected, atol=1e-2))

    @unittest.skipUnless(HAS_TORCH, "需要 torch")
    def test_fp8_scaled_linear_cuda_sm_capability_gating(self) -> None:
        from unittest import mock
        import torch
        from worker.inference.video_wan22 import _build_fp8_scaled_linear, _supports_fp8_scaled_mm

        w = torch.ones((16, 16), dtype=torch.float8_e4m3fn)
        scale = torch.tensor([0.5], dtype=torch.float32)
        layer = _build_fp8_scaled_linear(w, scale, None, compute_dtype=torch.bfloat16)

        with mock.patch("torch.cuda.get_device_capability", return_value=(8, 6)):
            self.assertFalse(_supports_fp8_scaled_mm(torch.device("cuda", 0)))
        with mock.patch("torch.cuda.get_device_capability", return_value=(8, 9)):
            self.assertTrue(_supports_fp8_scaled_mm(torch.device("cuda", 0)))

        class _FakeCudaInput:
            is_cuda = True
            dtype = torch.bfloat16
            device = torch.device("cuda", 0)

        fake_x = _FakeCudaInput()
        with mock.patch("torch.cuda.get_device_capability", return_value=(8, 0)):
            self.assertFalse(layer._can_use_scaled_mm(fake_x))

        layer2 = _build_fp8_scaled_linear(w, scale, None, compute_dtype=torch.bfloat16)
        with mock.patch("torch.cuda.get_device_capability", return_value=(8, 9)):
            self.assertTrue(layer2._can_use_scaled_mm(fake_x))

    @unittest.skipUnless(HAS_TORCH and HAS_DIFFUSERS, "需要 torch 与 diffusers")
    def test_collect_magcache_calibration_scans_submodules(self) -> None:
        import torch.nn as nn
        from diffusers.hooks import HookRegistry
        from diffusers.hooks.hooks import ModelHook, StateManager
        from worker.inference.video_wan22 import _collect_magcache_calibration

        class _CalState:
            def __init__(self) -> None:
                self.calibration_ratios = [1.0, 0.95410123]

        class _FakeHook(ModelHook):
            def __init__(self, manager) -> None:  # noqa: ANN001
                super().__init__()
                self.state_manager = manager

        class _ToyModel(nn.Module):
            def __init__(self) -> None:
                super().__init__()
                self.blocks = nn.ModuleList([nn.Linear(4, 4), nn.Linear(4, 4)])

        model = _ToyModel()
        manager = StateManager(_CalState)
        manager.set_context("cond")
        manager.get_state()
        reg = HookRegistry.check_if_exists_or_initialize(model.blocks[-1])
        reg.register_hook(_FakeHook(manager), "mag_cache_block_hook")

        class _Cfg:
            calibrate = True

        ratios = _collect_magcache_calibration(model, _Cfg())
        self.assertEqual(ratios, [1.0, 0.954101])

    @unittest.skipUnless(HAS_TORCH, "需要 torch")
    def test_runtime_lora_hook_fast_f_linear_matches_exact_delta(self) -> None:
        import torch
        from worker.inference.video_native import LoraAdapterSpec, RuntimeLoraHook

        x = torch.tensor([[[1.0, 2.0, -1.0]]], dtype=torch.bfloat16)
        down = torch.tensor([[1.0, 0.5, 0.0], [0.0, 1.0, -1.0]], dtype=torch.float32)
        up = torch.tensor([[2.0, -1.0], [0.5, 1.5]], dtype=torch.float32)
        spec = LoraAdapterSpec(name="test", scale=0.5, lora_down=down, lora_up=up, alpha=2.0)
        hook = RuntimeLoraHook([spec])
        base = torch.tensor([[[10.0, -4.0]]], dtype=torch.bfloat16)
        out1 = hook(None, (x,), base)
        out2 = hook(None, (x,), base)
        expected = base + torch.nn.functional.linear(
            torch.nn.functional.linear(x, down.to(torch.bfloat16)),
            (up.to(torch.bfloat16) * spec.effective_scale),
        )
        self.assertTrue(torch.allclose(out1, expected, atol=1e-2))
        self.assertTrue(torch.allclose(out2, expected, atol=1e-2))

    def test_vae_tiling_skipped_for_480p_on_24gb_and_enabled_for_720p_or_16gb(self) -> None:
        from worker.inference.video_native import resolve_wan22_split_phase
        from worker.inference.video_wan22 import Wan22VideoBackend

        backend = Wan22VideoBackend()
        split = resolve_wan22_split_phase("balanced")
        caps_24g = {"vram_mb": 24564, "hardware": {"fp8_tensor_core": True, "bf16": True, "sm": 89}}
        caps_16g = {"vram_mb": 16384, "hardware": {"fp8_tensor_core": True, "bf16": True, "sm": 89}}

        plan_480_24g = backend._build_stage_accel_plan(
            split.high_noise,
            negative_prompt="",
            has_action_or_nsfw_lora=False,
            capabilities=caps_24g,
            weight_format="fp8",
            offload_mode="model",
            width=832,
            height=480,
        )
        plan_720_24g = backend._build_stage_accel_plan(
            split.high_noise,
            negative_prompt="",
            has_action_or_nsfw_lora=False,
            capabilities=caps_24g,
            weight_format="fp8",
            offload_mode="model",
            width=1280,
            height=720,
        )
        plan_480_16g = backend._build_stage_accel_plan(
            split.high_noise,
            negative_prompt="",
            has_action_or_nsfw_lora=False,
            capabilities=caps_16g,
            weight_format="fp8",
            offload_mode="model",
            width=832,
            height=480,
        )
        self.assertFalse(plan_480_24g.vae_tiling)
        self.assertTrue(plan_720_24g.vae_tiling)
        self.assertTrue(plan_480_16g.vae_tiling)

    def test_clean_baseline_flags_disable_all_risky_accelerations(self) -> None:
        from worker.inference.video_wan22 import _resolve_wan22_runtime_flags

        normal = _resolve_wan22_runtime_flags({}, {})
        self.assertFalse(normal["clean_baseline"])
        self.assertEqual(normal["attention"], "auto")
        self.assertTrue(normal["use_scaled_mm"])
        self.assertTrue(normal["use_magcache"])
        self.assertTrue(normal["low_cfg_skip_uncond"])
        self.assertTrue(normal["piecewise_sigmas"])
        self.assertEqual(normal["piecewise_scheduler"], "euler")

        clean = _resolve_wan22_runtime_flags({"clean_baseline": True}, {})
        self.assertTrue(clean["clean_baseline"])
        self.assertEqual(clean["attention"], "sdpa")
        self.assertFalse(clean["use_scaled_mm"])
        self.assertFalse(clean["use_magcache"])
        self.assertFalse(clean["low_cfg_skip_uncond"])
        self.assertFalse(clean["piecewise_sigmas"])

        # 允许在 clean_baseline 基础上单独打开某一项做二分对照
        ab = _resolve_wan22_runtime_flags({"clean_baseline": True, "use_scaled_mm": True}, {})
        self.assertTrue(ab["use_scaled_mm"])
        self.assertEqual(ab["attention"], "sdpa")
        self.assertFalse(ab["use_magcache"])

    @unittest.skipUnless(HAS_TORCH, "需要 torch")
    def test_t5_encode_zeros_padding_and_cleans_prompt(self) -> None:
        import torch
        from worker.inference.video_wan22 import _clean_wan_prompt, _encode_single_t5_embed

        self.assertEqual(_clean_wan_prompt("  A &amp; B\n\t C  "), "A & B C")

        class _FakeTok:
            def __call__(self, texts, **_kwargs):
                self.last_texts = texts
                input_ids = torch.tensor([[10, 20, 30, 1, 0, 0, 0, 0]], dtype=torch.long)
                mask = torch.tensor([[1, 1, 1, 1, 0, 0, 0, 0]], dtype=torch.long)
                return SimpleNamespace(input_ids=input_ids, attention_mask=mask)

        class _FakeEnc:
            def __call__(self, input_ids, mask):
                # 模拟 UMT5 对 <pad> 位仍输出非零垃圾向量
                hidden = torch.ones((1, input_ids.shape[1], 6), dtype=torch.float32) * 3.5
                return SimpleNamespace(last_hidden_state=hidden)

        tok = _FakeTok()
        out = _encode_single_t5_embed(
            tok,
            _FakeEnc(),
            "hello   &amp; world",
            device="cpu",
            dtype=torch.bfloat16,
            max_length=8,
        )
        self.assertEqual(tok.last_texts, ["hello & world"])
        self.assertEqual(tuple(out.shape), (1, 8, 6))
        self.assertEqual(out.dtype, torch.bfloat16)
        self.assertTrue(torch.allclose(out[0, :4], torch.full((4, 6), 3.5, dtype=torch.bfloat16)))
        self.assertTrue(torch.equal(out[0, 4:], torch.zeros((4, 6), dtype=torch.bfloat16)))

    def test_conditioning_cache_key_version_invalidates_v1(self) -> None:
        import hashlib
        import json
        from worker.inference.video_native import ConditioningCache

        self.assertGreaterEqual(ConditioningCache.KEY_VERSION, 2)
        v2_key = ConditioningCache.key_for(model_id="wan22-i2v-a14b", prompt="hello", negative_prompt="bad")
        v1_payload = json.dumps(
            {"model_id": "wan22-i2v-a14b", "prompt": "hello", "negative_prompt": "bad", "offline": True},
            ensure_ascii=False,
            sort_keys=True,
        )
        v1_key = hashlib.sha256(v1_payload.encode("utf-8")).hexdigest()[:24]
        self.assertNotEqual(v2_key, v1_key)

    def test_piecewise_wan22_sigmas_monotonic_and_exact_boundary_split(self) -> None:
        from worker.inference.video_wan22 import _build_piecewise_wan22_sigmas

        for hi, lo in ((8, 4), (10, 4), (6, 4), (1, 1)):
            sigmas = _build_piecewise_wan22_sigmas(hi, lo, boundary=0.9, flow_shift=5.0)
            self.assertEqual(len(sigmas), hi + lo)
            self.assertAlmostEqual(sigmas[0], 1.0, places=6)
            # 严格单调递减且全部 > 0
            for idx in range(1, len(sigmas)):
                self.assertLess(sigmas[idx], sigmas[idx - 1])
            self.assertGreater(sigmas[-1], 0.0)
            # 前 hi 点严格 >= 0.9，后 lo 点严格 < 0.9
            high_part = sigmas[:hi]
            low_part = sigmas[hi:]
            self.assertTrue(all(s >= 0.9 for s in high_part))
            self.assertTrue(all(0.0 < s < 0.9 for s in low_part))
            # 高噪末点贴近 0.9 上方，低噪起点贴近 0.9 下方
            if hi >= 8:
                self.assertLess(high_part[-1], 0.93)
            self.assertGreater(low_part[0], 0.895)

    def test_piecewise_split_phase_plan_and_scheduler_injection(self) -> None:
        from worker.inference.video_native import resolve_wan22_split_phase
        from worker.inference.video_wan22 import (
            _build_piecewise_wan22_sigmas,
            _configure_piecewise_wan22_scheduler,
            _reset_multistep_scheduler_state,
            _resolve_wan22_runtime_flags,
        )

        # 默认 balanced 已切换为分段 sigmas（High 8 步原版 CFG=3.5 + Low 4 步蒸馏 CFG=1.0）
        pw_plan = resolve_wan22_split_phase("balanced")
        self.assertEqual((pw_plan.high_noise.steps, pw_plan.low_noise.steps), (8, 4))
        self.assertFalse(pw_plan.high_noise.use_distill_lora)
        self.assertEqual(pw_plan.high_noise.cfg, 3.5)
        self.assertTrue(pw_plan.low_noise.use_distill_lora)
        self.assertEqual(pw_plan.low_noise.cfg, 1.0)
        self.assertFalse(pw_plan.high_noise.magcache_enabled)
        self.assertFalse(pw_plan.low_noise.magcache_enabled)

        # 关闭 piecewise_sigmas 可一键回退 24 步双原生基线
        base_plan = resolve_wan22_split_phase("balanced", piecewise_sigmas=False)
        self.assertEqual((base_plan.high_noise.steps, base_plan.low_noise.steps), (12, 12))
        self.assertFalse(base_plan.high_noise.use_distill_lora)
        self.assertFalse(base_plan.low_noise.use_distill_lora)
        self.assertEqual(base_plan.low_noise.cfg, 3.5)

        flags = _resolve_wan22_runtime_flags(
            {},
            {"piecewiseSigmas": True, "piecewiseHighSteps": 10, "piecewiseLowSteps": 4, "piecewiseScheduler": "unipc_reset"},
        )
        self.assertTrue(flags["piecewise_sigmas"])
        self.assertEqual(flags["piecewise_high_steps"], 10)
        self.assertEqual(flags["piecewise_low_steps"], 4)
        self.assertEqual(flags["piecewise_scheduler"], "unipc_reset")

        # 调度器注入：euler 模式使用 shift=1.0 并透传完整 sigmas
        captured: dict[str, object] = {}

        class _FakeEuler:
            def __init__(self, *, num_train_timesteps: int, shift: float, use_dynamic_shifting: bool) -> None:
                self.config = SimpleNamespace(
                    num_train_timesteps=num_train_timesteps,
                    shift=shift,
                    use_dynamic_shifting=use_dynamic_shifting,
                )

            def set_timesteps(self, num_inference_steps=None, device=None, sigmas=None, **_kwargs):
                captured["euler_sigmas"] = [float(x) for x in sigmas]
                captured["euler_device"] = device
                self.timesteps = [float(x) * 1000.0 for x in sigmas]

        class _FakeUniPC:
            def __init__(self, flow_shift: float = 5.0) -> None:
                self.config = SimpleNamespace(num_train_timesteps=1000, flow_shift=flow_shift)
                self.lower_order_nums = 2
                self.model_outputs: list[object] = ["a", "b"]
                self.timestep_list: list[object] = [950.0, 920.0]
                self.last_sample: object = "prev"

            @classmethod
            def from_config(cls, _cfg, *, flow_shift: float = 1.0):
                return cls(flow_shift=flow_shift)

            def set_timesteps(self, num_inference_steps=None, device=None, sigmas=None, **_kwargs):
                captured["unipc_sigmas"] = [float(x) for x in sigmas]
                self.timesteps = [float(x) * 1000.0 for x in sigmas]

        sigmas = _build_piecewise_wan22_sigmas(8, 4, boundary=0.9, flow_shift=5.0)
        orig_sched = _FakeUniPC(flow_shift=5.0)
        fake_pipe = SimpleNamespace(scheduler=orig_sched)
        fake_diffusers = SimpleNamespace(FlowMatchEulerDiscreteScheduler=_FakeEuler)

        returned_orig, mode = _configure_piecewise_wan22_scheduler(
            fake_pipe,
            sigmas=sigmas,
            scheduler_mode="euler",
            diffusers_mod=fake_diffusers,
            log=lambda _m: None,
        )
        self.assertIs(returned_orig, orig_sched)
        self.assertEqual(mode, "euler")
        self.assertEqual(fake_pipe.scheduler.config.shift, 1.0)
        fake_pipe.scheduler.set_timesteps(12, device="cpu")
        self.assertEqual(len(captured["euler_sigmas"]), 12)
        self.assertAlmostEqual(captured["euler_sigmas"][0], 1.0, places=5)
        self.assertEqual(sum(1 for t in fake_pipe.scheduler.timesteps if t >= 900.0), 8)
        self.assertEqual(sum(1 for t in fake_pipe.scheduler.timesteps if t < 900.0), 4)

        # unipc_reset 模式：flow_shift=1.0 且边界状态重置
        fake_pipe.scheduler = orig_sched
        _, mode2 = _configure_piecewise_wan22_scheduler(
            fake_pipe,
            sigmas=sigmas,
            scheduler_mode="unipc_reset",
            diffusers_mod=fake_diffusers,
            log=lambda _m: None,
        )
        self.assertEqual(mode2, "unipc_reset")
        self.assertEqual(fake_pipe.scheduler.config.flow_shift, 1.0)
        fake_pipe.scheduler.set_timesteps(12, device="cpu")
        self.assertEqual(len(captured["unipc_sigmas"]), 12)
        self.assertTrue(_reset_multistep_scheduler_state(fake_pipe.scheduler))
        self.assertEqual(fake_pipe.scheduler.lower_order_nums, 0)
        self.assertEqual(fake_pipe.scheduler.model_outputs, [None, None])
        self.assertEqual(fake_pipe.scheduler.timestep_list, [None, None])
        self.assertIsNone(fake_pipe.scheduler.last_sample)

    def test_custom_checkpoint_path_and_cache_id_isolation(self) -> None:
        from worker.inference.video_wan22 import _checkpoint_cache_id, resolve_custom_checkpoint_path

        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp)
            ckpt_dir = cache_dir / "custom_checkpoints"
            ckpt_dir.mkdir(parents=True, exist_ok=True)
            local_gguf = ckpt_dir / "wan22_custom_high.gguf"
            local_gguf.write_bytes(b"GGUF-DUMMY")

            resolved = resolve_custom_checkpoint_path(
                {"path": "models/wan22_custom_high.gguf"},
                cache_dir=cache_dir,
                log=lambda _m: None,
            )
            self.assertEqual(resolved, local_gguf)
            self.assertEqual(
                _checkpoint_cache_id({"path": "models/wan22_custom_high.gguf"}),
                "custom:path:models/wan22_custom_high.gguf",
            )
            self.assertNotEqual(
                _checkpoint_cache_id({"path": "models/wan22_custom_high.gguf"}),
                _checkpoint_cache_id({"url": "https://huggingface.co/a/b/resolve/main/c.safetensors"}),
            )

    def test_ltx25_backend_registration_privacy_route_and_custom_checkpoint(self) -> None:
        from worker.inference.video_ltx25 import Ltx25VideoBackend
        from worker.inference.video_runner import VIDEO_BACKENDS

        self.assertIn("ltx25", VIDEO_BACKENDS.list_backends())
        self.assertIn("ltx-2.5", VIDEO_BACKENDS.list_models())

        # validate_video_spec 放行 ltx25 后端
        pipeline, model_id, _tasks = validate_video_spec(
            {
                "tool": "video",
                "modelId": "ltx-2.5",
                "prompt": "ocean waves at sunset with gentle wind audio",
                "video": {
                    "backend": "ltx25",
                    "mode": "fast",
                    "width": 768,
                    "height": 512,
                    "fps": 24,
                    "num_frames": 81,
                    "privacy_mode": False,
                    "checkpoints": {
                        "high_noise": {
                            "name": "ltx25-nsfw-merge",
                            "path": "models/ltx25_merge_q4.gguf",
                            "nsfw": True,
                        }
                    },
                },
            },
            limits_for=_video_limits,
        )
        self.assertEqual(model_id, "ltx-2.5")
        self.assertEqual(pipeline["video"]["backend"], "ltx25")

        encode_calls: list[dict] = []
        runner_calls: list[dict] = []

        def _fake_te(entries: list[dict[str, str]], assets: dict) -> list[bytes]:
            encode_calls.append({"count": len(entries), "route": assets["routeInfo"]})
            return [b"COND-LTX25" for _ in entries]

        def _fake_runner(**kwargs) -> dict:
            runner_calls.append(kwargs)
            return {"frames": ["f1", "f2"], "customCheckpoint": bool(kwargs.get("custom_ckpt"))}

        with tempfile.TemporaryDirectory() as tmp:
            backend = Ltx25VideoBackend(
                cache_root=tmp,
                text_encoder_fn=_fake_te,
                pipeline_runner_fn=_fake_runner,
                mp4_encoder_fn=lambda _frames, **_kw: b"\x00\x00\x00\x18ftypmp42",
            )
            fake_job = SimpleNamespace(
                job_id="job-ltx-1",
                pipeline=pipeline,
                tasks=[{"prompt": "ocean waves at sunset", "negative_prompt": "", "seed": 42}],
                reference=None,
            )
            out1 = backend.generate(fake_job)
            self.assertEqual(len(out1), 1)
            self.assertEqual(out1[0]["backend"], "ltx25")
            # 即使 privacy_mode=False，只要自定义底模标记 nsfw=True 就必须强制走 offline_gguf
            self.assertEqual(out1[0]["text_encoder_route"]["route"], "offline_gguf")
            self.assertFalse(out1[0]["text_encoder_route"]["cloud_api_allowed"])
            self.assertIn("nsfw_model", out1[0]["text_encoder_route"]["reasons"])
            self.assertEqual(len(encode_calls), 1)
            self.assertEqual(runner_calls[0]["custom_ckpt"]["path"], "models/ltx25_merge_q4.gguf")

            # 二次同 Prompt 命中 ConditioningCache，不重复调用文本编码器
            out2 = backend.generate(fake_job)
            self.assertEqual(len(out2), 1)
            self.assertEqual(len(encode_calls), 1)

    def test_ltx25_weight_plan_tiers_and_audio_mux(self) -> None:
        from worker.inference.video_ltx25 import (
            DEFAULT_LTX25_ASSETS,
            Ltx25VideoBackend,
            resolve_ltx25_weight_plan,
        )

        # 文本编码器容器仓已切到 ungated 的 unsloth 仓：官方 Lightricks 仓是 gated:auto，
        # 无 HF 授权的云端实例下不来 22.28 GiB 的 text_encoder 分片。
        self.assertEqual(DEFAULT_LTX25_ASSETS["diffusersRepo"], "unsloth/LTX-2.5-FP8")
        self.assertEqual(DEFAULT_LTX25_ASSETS["gatedRepo"], "Lightricks/LTX-2.5-Diffusers")
        # diffusers 的 pipeline 只走 transformers.from_pretrained，不收 GGUF；
        # 编码器必须按容器仓子目录的 safetensors 分片加载。
        self.assertEqual(DEFAULT_LTX25_ASSETS["textEncoder"]["mode"], "repo")
        self.assertEqual(DEFAULT_LTX25_ASSETS["textEncoder"]["subfolder"], "text_encoder")

        # 24GB RTX 4090 自动走 UD-Q4_K_XL 甜点档
        plan_24g = resolve_ltx25_weight_plan(
            DEFAULT_LTX25_ASSETS,
            caps={"nvfp4_ready": False, "vram_gb": 24.0},
            mode="fast",
        )
        self.assertEqual(plan_24g["weightFormat"], "ud_q4_k_xl")
        self.assertIn("UD-Q4_K_XL.gguf", plan_24g["source"]["file"])

        # 32GB+ 非 Blackwell 卡自动走 Q8_0 高保真档
        plan_32g = resolve_ltx25_weight_plan(
            DEFAULT_LTX25_ASSETS,
            caps={"nvfp4_ready": False, "vram_gb": 32.0},
            mode="balanced",
        )
        self.assertEqual(plan_32g["weightFormat"], "q8_0")
        self.assertIn("Q8_0.gguf", plan_32g["source"]["file"])

        # RTX 5090 Blackwell (nvfp4_ready=True + torchao_ready=True) 自动命中 NVFP4 极速档
        plan_5090 = resolve_ltx25_weight_plan(
            DEFAULT_LTX25_ASSETS,
            caps={"nvfp4_ready": True, "torchao_ready": True, "vram_gb": 32.0},
            mode="fast",
        )
        self.assertEqual(plan_5090["weightFormat"], "nvfp4")
        self.assertIn("nvfp4", plan_5090["source"]["file"].lower())

        # RTX 5090 镜像未装 torchao 时，auto 安全回落 Q8_0 而非误撞 NVFP4 报错
        plan_5090_no_ao = resolve_ltx25_weight_plan(
            DEFAULT_LTX25_ASSETS,
            caps={"nvfp4_ready": True, "torchao_ready": False, "vram_gb": 32.0},
            mode="fast",
        )
        self.assertEqual(plan_5090_no_ao["weightFormat"], "q8_0")

        # 显式 quant_tier 覆盖（如 5090 手动指定 Q8_0 保画质）
        plan_override = resolve_ltx25_weight_plan(
            DEFAULT_LTX25_ASSETS,
            caps={"nvfp4_ready": True, "vram_gb": 32.0},
            mode="quality",
            quant_tier="q8_0",
        )
        self.assertEqual(plan_override["weightFormat"], "q8_0")

        # 返回 audio 时应走音画封装并把 weight_plan 写入结果（且不把裸 audio 张量塞进 report）
        pipeline, _, _ = validate_video_spec(
            {
                "tool": "video",
                "modelId": "ltx-2.5",
                "prompt": "rain on a tin roof with thunder",
                "video": {"backend": "ltx25", "mode": "fast", "width": 768, "height": 512, "fps": 24, "num_frames": 81},
            },
            limits_for=_video_limits,
        )
        mux_calls: list[dict] = []

        def _fake_mux(frames: list, audio: object, *, fps: int, sample_rate: int = 24000) -> bytes:
            mux_calls.append({"frames": len(frames), "audio": audio, "fps": fps, "sample_rate": sample_rate})
            return b"\x00\x00\x00\x18ftypmp42-av"

        with tempfile.TemporaryDirectory() as tmp:
            backend = Ltx25VideoBackend(
                cache_root=tmp,
                text_encoder_fn=lambda entries, _assets: [b"COND" for _ in entries],
                pipeline_runner_fn=lambda **_kw: {
                    "frames": ["f1", "f2"],
                    "audio": [[0.1, -0.1]],
                    "sampling_rate": 24000,
                },
            )
            fake_job = SimpleNamespace(
                job_id="job-ltx-av",
                pipeline=pipeline,
                tasks=[{"prompt": "rain on a tin roof", "negative_prompt": "", "seed": 7}],
                reference=None,
            )
            with mock.patch(
                "worker.inference.video_ltx25.encode_frames_and_audio_to_mp4_bytes",
                side_effect=_fake_mux,
            ):
                out = backend.generate(fake_job)
            self.assertEqual(len(mux_calls), 1)
            self.assertEqual(mux_calls[0]["sample_rate"], 24000)
            self.assertEqual(out[0]["video_bytes"], b"\x00\x00\x00\x18ftypmp42-av")
            self.assertIn("weight_plan", out[0])
            self.assertNotIn("audio", out[0]["report"])

    def test_ltx25_nsfw_routes_and_last_frame_rejection(self) -> None:
        """NSFW 双路线与尾帧拒绝：路线决定权重/步数，尾帧在管线层就要给出明确错误。"""
        from worker.inference.video_ltx25 import (
            DEFAULT_LTX25_ASSETS,
            LTX25_UNCENSORED_FILE,
            LTX25_UNCENSORED_REPO,
            Ltx25VideoBackend,
            resolve_ltx25_weight_plan,
        )
        from worker.inference.video_runner import VIDEO_BACKENDS

        # 新卡片已注册到同一后端
        self.assertIn("ltx-2.5-nsfw", VIDEO_BACKENDS.list_models())

        # Route B1（lora_on_base）：主干走档位权重，步数取 mode 默认、CFG 保持
        plan_b1 = resolve_ltx25_weight_plan(
            DEFAULT_LTX25_ASSETS,
            caps={"nvfp4_ready": False, "vram_gb": 24.0},
            mode="fast",
            nsfw_route="lora_on_base",
        )
        self.assertEqual(plan_b1["weightFormat"], "ud_q4_k_xl")
        self.assertEqual(plan_b1["steps"], 8)
        self.assertFalse(plan_b1["bakedTurbo"])
        self.assertFalse(plan_b1["skipDistillLora"])
        self.assertEqual(plan_b1["nsfwRoute"], "lora_on_base")

        # Route B2（fp8_scaled_turbo）：锁定预融合一体化底模 + 4/8 步 + CFG=1.0，跳过外部蒸馏 LoRA
        plan_b2 = resolve_ltx25_weight_plan(
            DEFAULT_LTX25_ASSETS,
            caps={"nvfp4_ready": False, "vram_gb": 24.0},
            mode="fast",
            nsfw_route="fp8_scaled_turbo",
        )
        self.assertEqual(plan_b2["weightFormat"], "fp8_scaled")
        self.assertEqual(plan_b2["source"]["repo"], LTX25_UNCENSORED_REPO)
        self.assertEqual(plan_b2["source"]["file"], LTX25_UNCENSORED_FILE)
        self.assertEqual(plan_b2["steps"], 4)
        self.assertEqual(plan_b2["cfg"], 1.0)
        self.assertTrue(plan_b2["bakedTurbo"])
        self.assertTrue(plan_b2["skipDistillLora"])

        plan_b2_balanced = resolve_ltx25_weight_plan(
            DEFAULT_LTX25_ASSETS,
            caps={"nvfp4_ready": False, "vram_gb": 24.0},
            mode="balanced",
            nsfw_route="fp8_scaled_turbo",
        )
        self.assertEqual(plan_b2_balanced["steps"], 8)

        # 自定义底模带内嵌步数时同样锁定 Turbo 配方
        plan_custom = resolve_ltx25_weight_plan(
            DEFAULT_LTX25_ASSETS,
            caps={"nvfp4_ready": False, "vram_gb": 24.0},
            mode="quality",
            custom_ckpt={"path": "models/ltx25_redgraft_int8.safetensors", "bakedTurboSteps": 6},
        )
        self.assertEqual(plan_custom["weightFormat"], "custom")
        self.assertEqual(plan_custom["steps"], 6)
        self.assertEqual(plan_custom["cfg"], 1.0)
        self.assertTrue(plan_custom["skipDistillLora"])

        # LTX-2.5 单文件 prompt_adaln_single 键名兼容补丁（diffusers#14145）
        from worker.inference.video_ltx25 import _normalize_ltx25_prompt_adaln_keys

        raw_sd = {
            "prompt_adaln_single.linear.weight": "w1",
            "audio_prompt_adaln_single.emb.timestep_embedder.linear_1.bias": "b1",
            "proj_in.weight": "w2",
        }
        fixed_sd = _normalize_ltx25_prompt_adaln_keys(raw_sd)
        self.assertEqual(fixed_sd["prompt_adaln.linear.weight"], "w1")
        self.assertEqual(fixed_sd["audio_prompt_adaln.emb.timestep_embedder.linear_1.bias"], "b1")
        self.assertEqual(fixed_sd["proj_in.weight"], "w2")
        self.assertNotIn("prompt_adaln_single.linear.weight", fixed_sd)
        # 幂等性：再次执行不变
        self.assertEqual(_normalize_ltx25_prompt_adaln_keys(fixed_sd), fixed_sd)

        # 尾帧必须在管线层被明确拒绝：LTX2Pipeline 没有 last_image 参数。
        # 期望的错误在 import torch/diffusers 之前就以 LoadError 抛出，因此这里不需要 GPU 依赖。
        backend = Ltx25VideoBackend(
            cache_root=tempfile.mkdtemp(),
            text_encoder_fn=lambda entries, _a: [b"COND" for _ in entries],
        )
        with mock.patch.dict("sys.modules", {"torch": None, "diffusers": None}):
            with self.assertRaises(LoadError) as ctx:
                backend._run_native_pipeline(
                    job=SimpleNamespace(reference={"image_bytes": b"x", "last_image_bytes": b"y"}),
                    task={"seed": 1},
                    video_cfg={"width": 768, "height": 512, "num_frames": 81, "fps": 24},
                    assets=DEFAULT_LTX25_ASSETS,
                    cond_bytes=b"",
                    mode_cfg={"steps": 8, "cfg": 1.0},
                    weight_plan={"steps": 8, "cfg": 1.0, "source": {}},
                    loras=[],
                    custom_ckpt=None,
                    progress_cb=None,
                    cancel_check=None,
                    log=lambda _m: None,
                )
        self.assertIn("LTX-2.5 原生推理缺少", str(ctx.exception))

    def test_ltx25_native_pipeline_cache_hit_inspects_pipe_signature(self) -> None:
        """第二次生成命中常驻管线缓存时，不应因局部 import inspect 抛 UnboundLocalError。"""
        import types

        from worker.inference.video_ltx25 import DEFAULT_LTX25_ASSETS, Ltx25VideoBackend

        captured_kwargs: dict[str, object] = {}

        class _FakePipe:
            transformer = object()
            vocoder = SimpleNamespace(config=SimpleNamespace(output_sampling_rate=24000))

            def __call__(self, *, audio_guidance_scale: float = 3.0, **kwargs: object) -> SimpleNamespace:
                captured_kwargs["audio_guidance_scale"] = audio_guidance_scale
                captured_kwargs.update(kwargs)
                return SimpleNamespace(frames=[["frame-0", "frame-1"]], audio=None)

        class _FakeGenerator:
            def __init__(self, device: str = "cpu") -> None:
                self.device = device

            def manual_seed(self, seed: int) -> int:
                return seed

        fake_torch = types.ModuleType("torch")
        fake_torch.bfloat16 = "bf16"  # type: ignore[attr-defined]
        fake_torch.Generator = _FakeGenerator  # type: ignore[attr-defined]
        fake_torch.load = lambda *_a, **_kw: {  # type: ignore[attr-defined]
            "prompt_embeds": "pe",
            "negative_prompt_embeds": "npe",
        }

        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.LTX2Pipeline = object  # type: ignore[attr-defined]
        fake_diffusers.LTX2ImageToVideoPipeline = object  # type: ignore[attr-defined]
        fake_diffusers.LTX2VideoTransformer3DModel = object  # type: ignore[attr-defined]
        fake_diffusers.GGUFQuantizationConfig = object  # type: ignore[attr-defined]

        fake_pil = types.ModuleType("PIL")
        fake_pil.Image = object()  # type: ignore[attr-defined]

        backend = Ltx25VideoBackend(cache_root=tempfile.mkdtemp())
        weight_plan = {
            "weightFormat": "fp8_scaled",
            "steps": 8,
            "cfg": 1.0,
            "bakedTurbo": True,
            "source": {"repo": "owner/repo", "file": "model.safetensors"},
        }
        cache_key = ("unsloth/LTX-2.5-FP8", "t2v", "fp8_scaled", "owner/repo/model.safetensors")
        backend._pipe_cache[cache_key] = _FakePipe()

        with (
            mock.patch.dict(
                "sys.modules",
                {"torch": fake_torch, "diffusers": fake_diffusers, "PIL": fake_pil},
            ),
            mock.patch(
                "worker.inference.video_ltx25.probe_accel_capabilities",
                return_value={"nvfp4_ready": False, "vram_gb": 24.0},
            ),
            mock.patch("worker.inference.video_ltx25.apply_video_runtime_opts"),
            mock.patch("worker.inference.video_ltx25.enable_high_resolution_vae_guard"),
        ):
            report = backend._run_native_pipeline(
                job=SimpleNamespace(reference=None),
                task={"seed": 42},
                video_cfg={"width": 864, "height": 480, "num_frames": 25, "fps": 24},
                assets=DEFAULT_LTX25_ASSETS,
                cond_bytes=b"stub",
                mode_cfg={"steps": 8, "cfg": 1.0},
                weight_plan=weight_plan,
                loras=[],
                custom_ckpt=None,
                progress_cb=None,
                cancel_check=None,
                log=lambda _m: None,
            )

        self.assertTrue(report["cacheHit"])
        self.assertEqual(report["frames"], ["frame-0", "frame-1"])
        self.assertEqual(captured_kwargs.get("audio_guidance_scale"), 1.0)

    def test_ltx25_offline_text_encode_releases_bnb_te_before_freeing_cuda(self) -> None:
        """离线文本编码退出前必须释放 te_override 局部引用并回落常驻管线，避免第 2 条视频 OOM。"""
        import types
        import weakref

        from worker.inference.video_ltx25 import DEFAULT_LTX25_ASSETS, Ltx25VideoBackend

        events: list[str] = []

        class _FakeTensor:
            def detach(self) -> "_FakeTensor":
                return self

            def cpu(self) -> "_FakeTensor":
                return self

        class _FakeModule:
            def __init__(self, name: str, *, is_4bit: bool = False) -> None:
                self.name = name
                self.is_loaded_in_4bit = is_4bit
                self.devices: list[str] = []

            def to(self, device: str) -> "_FakeModule":
                self.devices.append(device)
                events.append(f"{self.name}.to({device})")
                return self

        class _FakeCachedPipe:
            def __init__(self) -> None:
                self.transformer = _FakeModule("cached_transformer")

            def maybe_free_model_hooks(self) -> None:
                events.append("cached.maybe_free_model_hooks")

        class _FakeEncodePipe:
            def __init__(self, text_encoder: object = None, **_kwargs: object) -> None:
                self.text_encoder = text_encoder
                self.connectors = _FakeModule("connectors")

            @classmethod
            def from_pretrained(cls, *_args: object, **kwargs: object) -> "_FakeEncodePipe":
                return cls(text_encoder=kwargs.get("text_encoder"))

            def encode_prompt(self, **_kwargs: object) -> tuple[_FakeTensor, _FakeTensor, _FakeTensor, _FakeTensor]:
                return (_FakeTensor(), _FakeTensor(), _FakeTensor(), _FakeTensor())

            def remove_all_hooks(self) -> None:
                events.append("encode_pipe.remove_all_hooks")

        te_ref_holder: list[weakref.ReferenceType[_FakeModule]] = []

        def _fake_load_te(*_args: object, **_kwargs: object) -> tuple[_FakeModule, str]:
            te = _FakeModule("gemma4_bnb4", is_4bit=True)
            te_ref_holder.append(weakref.ref(te))
            return te, "loaded fake bnb4 te"

        te_alive_during_free: list[bool] = []

        def _spy_free_cuda() -> None:
            events.append("free_cuda")
            if te_ref_holder:
                te_alive_during_free.append(te_ref_holder[0]() is not None)

        fake_torch = types.ModuleType("torch")
        fake_torch.bfloat16 = "bf16"  # type: ignore[attr-defined]
        fake_torch.cuda = SimpleNamespace(is_available=lambda: True)  # type: ignore[attr-defined]
        fake_torch.inference_mode = mock.MagicMock()  # type: ignore[attr-defined]
        fake_torch.save = lambda _obj, buf: buf.write(b"cond")  # type: ignore[attr-defined]

        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.LTX2Pipeline = _FakeEncodePipe  # type: ignore[attr-defined]

        backend = Ltx25VideoBackend(cache_root=tempfile.mkdtemp())
        cached_pipe = _FakeCachedPipe()
        backend._pipe_cache[("repo", "i2v", "fp8_scaled", "ckpt")] = cached_pipe

        with (
            mock.patch.dict("sys.modules", {"torch": fake_torch, "diffusers": fake_diffusers}),
            mock.patch.object(backend, "_load_gguf_text_encoder", side_effect=_fake_load_te),
            mock.patch("worker.inference.video_ltx25._free_torch_cuda", side_effect=_spy_free_cuda),
        ):
            encoded = backend._encode_prompts_offline(
                [{"prompt": "a cat", "negative_prompt": ""}],
                DEFAULT_LTX25_ASSETS,
                route_info={"route": "offline_gguf"},
                log=lambda _m: None,
            )

        self.assertEqual(encoded, [b"cond"])
        # 编码前必须先把常驻缓存管线归位 CPU
        self.assertIn("cached.maybe_free_model_hooks", events)
        self.assertIn("cached_transformer.to(cpu)", events)
        # 编码结束后 connectors 必须回落 CPU，且 _free_torch_cuda 调用时 te_override 已被释放
        self.assertIn("connectors.to(cpu)", events)
        self.assertEqual(te_alive_during_free, [False])

    def test_ltx25_cached_pipeline_offloads_to_cpu_on_oom_and_release_vram(self) -> None:
        """管线执行中途 OOM 时必须把常驻 transformer 归位 CPU，防止后续任务级联 OOM。"""
        import types

        from worker.inference.video_ltx25 import DEFAULT_LTX25_ASSETS, Ltx25VideoBackend

        events: list[str] = []

        class _FakeModule:
            def __init__(self, name: str) -> None:
                self.name = name

            def to(self, device: str) -> "_FakeModule":
                events.append(f"{self.name}.to({device})")
                return self

        class _OomPipe:
            def __init__(self) -> None:
                self.transformer = _FakeModule("transformer")
                self.vae = _FakeModule("vae")
                self.vocoder = SimpleNamespace(config=SimpleNamespace(output_sampling_rate=24000))

            def maybe_free_model_hooks(self) -> None:
                events.append("maybe_free_model_hooks")

            def __call__(self, **_kwargs: object) -> object:
                raise RuntimeError("CUDA out of memory")

        class _FakeGenerator:
            def __init__(self, device: str = "cpu") -> None:
                self.device = device

            def manual_seed(self, seed: int) -> int:
                return seed

        fake_torch = types.ModuleType("torch")
        fake_torch.bfloat16 = "bf16"  # type: ignore[attr-defined]
        fake_torch.Generator = _FakeGenerator  # type: ignore[attr-defined]
        fake_torch.load = lambda *_a, **_kw: {  # type: ignore[attr-defined]
            "prompt_embeds": "pe",
            "negative_prompt_embeds": "npe",
        }

        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.LTX2Pipeline = object  # type: ignore[attr-defined]
        fake_diffusers.LTX2ImageToVideoPipeline = object  # type: ignore[attr-defined]
        fake_diffusers.LTX2VideoTransformer3DModel = object  # type: ignore[attr-defined]
        fake_diffusers.GGUFQuantizationConfig = object  # type: ignore[attr-defined]

        fake_pil = types.ModuleType("PIL")
        fake_pil.Image = object()  # type: ignore[attr-defined]

        backend = Ltx25VideoBackend(cache_root=tempfile.mkdtemp())
        weight_plan = {
            "weightFormat": "fp8_scaled",
            "steps": 4,
            "cfg": 1.0,
            "bakedTurbo": True,
            "source": {"repo": "owner/repo", "file": "model.safetensors"},
        }
        cache_key = ("unsloth/LTX-2.5-FP8", "t2v", "fp8_scaled", "owner/repo/model.safetensors")
        backend._pipe_cache[cache_key] = _OomPipe()

        with (
            mock.patch.dict(
                "sys.modules",
                {"torch": fake_torch, "diffusers": fake_diffusers, "PIL": fake_pil},
            ),
            mock.patch(
                "worker.inference.video_ltx25.probe_accel_capabilities",
                return_value={"nvfp4_ready": False, "vram_gb": 24.0},
            ),
            mock.patch("worker.inference.video_ltx25.apply_video_runtime_opts") as mock_apply_opts,
            mock.patch("worker.inference.video_ltx25.enable_high_resolution_vae_guard"),
            mock.patch("worker.inference.video_ltx25._free_torch_cuda") as mock_free_cuda,
        ):
            with self.assertRaisesRegex(RuntimeError, "CUDA out of memory"):
                backend._run_native_pipeline(
                    job=SimpleNamespace(reference=None),
                    task={"seed": 42},
                    video_cfg={"width": 864, "height": 480, "num_frames": 25, "fps": 24},
                    assets=DEFAULT_LTX25_ASSETS,
                    cond_bytes=b"stub",
                    mode_cfg={"steps": 4, "cfg": 1.0},
                    weight_plan=weight_plan,
                    loras=[],
                    custom_ckpt=None,
                    progress_cb=None,
                    cancel_check=None,
                    log=lambda _m: None,
                )

            self.assertFalse(mock_apply_opts.call_args.kwargs.get("offload", True))
            self.assertIn("maybe_free_model_hooks", events)
            self.assertIn("transformer.to(cpu)", events)
            self.assertIn("vae.to(cpu)", events)
            self.assertGreaterEqual(mock_free_cuda.call_count, 1)

            events.clear()
            backend.release_vram()
            self.assertIn("maybe_free_model_hooks", events)
            self.assertIn("transformer.to(cpu)", events)

    @unittest.skipUnless(HAS_TORCH and HAS_DIFFUSERS, "需要 torch 与 diffusers")
    def test_ltx25_nvfp4_requires_blackwell(self) -> None:
        """NVFP4 在非 Blackwell 上必须给出可执行的报错，而不是让 diffusers 抛 dtype 错误。"""
        import torch
        from diffusers import GGUFQuantizationConfig

        from worker.inference.video_ltx25 import Ltx25VideoBackend

        backend = Ltx25VideoBackend(cache_root=tempfile.mkdtemp())
        with tempfile.NamedTemporaryFile(suffix=".safetensors") as tmp:
            path = Path(tmp.name)
            with mock.patch(
                "worker.inference.video_ltx25.probe_accel_capabilities",
                return_value={"nvfp4_ready": False, "gpu_cc": [8, 9]},
            ):
                with self.assertRaises(LoadError) as ctx:
                    backend._load_transformer(
                        object,  # 不应被调用到
                        path,
                        weight_plan={"weightFormat": "nvfp4"},
                        diffusers_repo="unsloth/LTX-2.5-FP8",
                        torch=torch,
                        gguf_cfg_cls=GGUFQuantizationConfig,
                        log=lambda _m: None,
                    )
        message = str(ctx.exception)
        self.assertIn("Blackwell", message)
        self.assertIn("q8_0", message)

    def test_minimax_h3_nvfp4_5090_and_10eros_baked_turbo_plan(self) -> None:
        from worker.inference.video_minimax_h3 import (
            DEFAULT_MINIMAX_H3_ASSETS,
            MiniMaxH3VideoBackend,
            resolve_minimax_h3_weight_plan,
        )
        from worker.inference.video_runner import VIDEO_BACKENDS

        self.assertIn("minimax_h3", VIDEO_BACKENDS.list_backends())
        self.assertIn("minimax-h3-turbo", VIDEO_BACKENDS.list_models())
        self.assertIn("minimax-h3-10eros-nsfw", VIDEO_BACKENDS.list_models())

        # RTX 5090 (nvfp4_ready=True) 自动选 NVFP4 + 2 步 pi-H3 极速档
        plan_5090 = resolve_minimax_h3_weight_plan(
            DEFAULT_MINIMAX_H3_ASSETS,
            caps={"nvfp4_ready": True},
            mode="fast",
        )
        self.assertEqual(plan_5090["weightFormat"], "nvfp4")
        self.assertEqual(plan_5090["steps"], 2)
        self.assertEqual(plan_5090["distillAdapter"]["name"], "pi-h3-2step")
        self.assertTrue(plan_5090["useLightVae"])

        # 10Eros-Max 内置 8 步 Turbo：跳过外部加速 LoRA 防冲突
        eros_assets = {
            **DEFAULT_MINIMAX_H3_ASSETS,
            "quantFormat": "hybrid-int8",
            "bakedTurboSteps": {"fast": 6, "balanced": 8, "quality": 12},
            "transformer": {
                "int8Repo": "TenStrip/10Eros-Max",
                "int8File": "10Eros_Max_8stepTurbo_v1.0_hybrid-int8_HQ.safetensors",
            },
            "distillAdapters": {},
        }
        plan_eros = resolve_minimax_h3_weight_plan(eros_assets, caps={"nvfp4_ready": True}, mode="balanced")
        self.assertEqual(plan_eros["weightFormat"], "hybrid-int8")
        self.assertEqual(plan_eros["steps"], 8)
        self.assertIsNone(plan_eros["distillAdapter"])
        self.assertTrue(plan_eros["bakedTurbo"])

        pipeline, model_id, _tasks = validate_video_spec(
            {
                "tool": "video",
                "modelId": "minimax-h3-10eros-nsfw",
                "prompt": "cinematic night scene with rain audio",
                "video": {
                    "backend": "minimax_h3",
                    "mode": "balanced",
                    "width": 864,
                    "height": 480,
                    "fps": 24,
                    "num_frames": 81,
                },
            },
            limits_for=_video_limits,
        )
        self.assertEqual(model_id, "minimax-h3-10eros-nsfw")
        with tempfile.TemporaryDirectory() as tmp:
            backend = MiniMaxH3VideoBackend(
                cache_root=tmp,
                text_encoder_fn=lambda entries, _a: [b"COND-H3" for _ in entries],
                pipeline_runner_fn=lambda **_kw: {"frames": ["f1", "f2"]},
                mp4_encoder_fn=lambda _frames, **_kw: b"\x00\x00\x00\x18ftypmp42",
            )
            fake_job = SimpleNamespace(
                job_id="job-h3-1",
                pipeline=pipeline,
                tasks=[{"prompt": "cinematic night scene with rain audio", "negative_prompt": "", "seed": 7}],
                reference=None,
            )
            out = backend.generate(fake_job)
            self.assertEqual(len(out), 1)
            self.assertEqual(out[0]["backend"], "minimax_h3")


class VideoAudioV2ATest(unittest.TestCase):
    """验证 MMAudio 离线配音校验、自定义权重解析与 run_video_job 后处理挂钩。"""

    def test_nsfw_mm_preset_binds_large_44k_and_default_negative(self) -> None:
        from worker.inference.video_audio_v2a import (
            V2A_AUDIO_PRESETS,
            resolve_v2a_audio_config,
            resolve_v2a_checkpoint_path,
        )

        preset = V2A_AUDIO_PRESETS["nsfw_mm"]
        self.assertEqual(preset["variant"], "large_44k")
        self.assertEqual(preset["negative_prompt"], "singing, music, talking")
        self.assertEqual(preset["checkpoint"]["repo"], "GiorgioV/NSFW_MM")
        self.assertEqual(
            preset["checkpoint"]["sha256"],
            "f30ab5d3aa0add25fa6c5894a00fa72bad28673125a1618e1c082b70ed7b573a",
        )

        resolved = resolve_v2a_audio_config(
            {
                "preset": "nsfw_mm",
                # 请求里带了错误 variant 也必须被预设纠正到 large_44k
                "variant": "large_44k_v2",
                "checkpoint": {"path": "/weights/wrong_arch.safetensors"},
            }
        )
        self.assertEqual(resolved["variant"], "large_44k")
        self.assertEqual(resolved["negative_prompt"], "singing, music, talking")
        self.assertEqual(resolved["checkpoint"]["repo"], "GiorgioV/NSFW_MM")
        self.assertNotIn("path", resolved["checkpoint"])

        # 用户手填负面词优先于预设默认值
        custom_negative = resolve_v2a_audio_config(
            {"preset": "nsfw_mm", "negative_prompt": "singing"}
        )
        self.assertEqual(custom_negative["negative_prompt"], "singing")

        generic = resolve_v2a_audio_config({"enabled": True})
        self.assertEqual(generic["preset"], "generic")
        self.assertEqual(generic["variant"], "large_44k_v2")
        self.assertIsNone(generic["checkpoint"])

        custom = resolve_v2a_audio_config(
            {"checkpoint": {"url": "https://huggingface.co/a/b/resolve/main/c.safetensors"}}
        )
        self.assertEqual(custom["preset"], "custom")
        self.assertEqual(custom["checkpoint"]["url"], "https://huggingface.co/a/b/resolve/main/c.safetensors")

        # SHA256 校验用真实哈希路径：错误哈希必须拒绝，空文件不通过。
        with tempfile.TemporaryDirectory() as tmp:
            weight = Path(tmp) / "nsfw_mm.safetensors"
            weight.write_bytes(b"not-the-real-weights")
            with self.assertRaises(RequestError) as caught:
                resolve_v2a_checkpoint_path(
                    {"path": str(weight), "sha256": preset["checkpoint"]["sha256"]},
                    log=lambda _m: None,
                )
            self.assertIn("sha256", str(caught.exception))
            self.assertEqual(
                resolve_v2a_checkpoint_path({"path": str(weight)}, log=lambda _m: None),
                weight,
            )

    def test_validator_normalizes_video_audio_and_rejects_bad_checkpoint_ext(self) -> None:
        pipeline, _model_id, _tasks = validate_video_spec(
            {
                "tool": "video",
                "modelId": "wan22-rapid-aio-nsfw",
                "prompt": "gentle ocean breeze at dusk",
                "video": {
                    "backend": "wan22",
                    "mode": "fast",
                    "width": 832,
                    "height": 480,
                    "fps": 16,
                    "num_frames": 49,
                    "audio": {
                        "enabled": True,
                        "backend": "mmaudio",
                        "variant": "large_44k_v2",
                        "prompt": "soft ocean waves and breeze",
                        "steps": 20,
                        "cfg_strength": 4.5,
                        "checkpoint": {
                            "url": "https://huggingface.co/org/mmaudio-nsfw/resolve/main/custom.safetensors",
                            "nsfw": True,
                        },
                    },
                },
            },
            limits_for=_video_limits,
        )
        audio_cfg = pipeline["video"]["audio"]
        self.assertTrue(audio_cfg["enabled"])
        self.assertEqual(audio_cfg["backend"], "mmaudio")
        self.assertEqual(audio_cfg["variant"], "large_44k_v2")
        self.assertEqual(audio_cfg["steps"], 20)
        self.assertTrue(audio_cfg["checkpoint"]["nsfw"])

        with self.assertRaises(RequestError):
            validate_video_spec(
                {
                    "tool": "video",
                    "modelId": "wan22-rapid-aio-nsfw",
                    "prompt": "test",
                    "video": {
                        "backend": "wan22",
                        "audio": {
                            "enabled": True,
                            "checkpoint": {"path": "/tmp/not-a-weight.exe"},
                        },
                    },
                },
                limits_for=_video_limits,
            )

    def test_validator_accepts_nsfw_mm_preset_and_rejects_variant_mismatch(self) -> None:
        # UI 只发 preset、不带 variant：校验器必须把默认的 large_44k_v2 纠正回 large_44k，
        # 否则 NSFW_MM 权重会以错误架构加载。
        implicit_variant, _m, _t = validate_video_spec(
            {
                "tool": "video",
                "modelId": "wan22-rapid-aio-nsfw",
                "prompt": "close-up portrait",
                "video": {"backend": "wan22", "audio": {"enabled": True, "preset": "nsfw_mm"}},
            },
            limits_for=_video_limits,
        )
        self.assertEqual(implicit_variant["video"]["audio"]["variant"], "large_44k")

        pipeline, _model_id, _tasks = validate_video_spec(
            {
                "tool": "video",
                "modelId": "wan22-rapid-aio-nsfw",
                "prompt": "close-up portrait, slow movement",
                "video": {
                    "backend": "wan22",
                    "mode": "fast",
                    "width": 832,
                    "height": 480,
                    "fps": 16,
                    "num_frames": 49,
                    "audio": {
                        "enabled": True,
                        "preset": "nsfw_mm",
                        "variant": "large_44k",
                        "negative_prompt": "singing, music, talking",
                        "seed": 1234,
                    },
                },
            },
            limits_for=_video_limits,
        )
        audio = pipeline["video"]["audio"]
        self.assertEqual(audio["preset"], "nsfw_mm")
        self.assertEqual(audio["variant"], "large_44k")
        self.assertEqual(audio["seed"], 1234)

        with self.assertRaises(RequestError):
            validate_video_spec(
                {
                    "tool": "video",
                    "modelId": "wan22-rapid-aio-nsfw",
                    "prompt": "test",
                    "video": {
                        "backend": "wan22",
                        "audio": {"enabled": True, "preset": "nsfw_mm", "variant": "large_44k_v2"},
                    },
                },
                limits_for=_video_limits,
            )

        with self.assertRaises(RequestError):
            validate_video_spec(
                {
                    "tool": "video",
                    "modelId": "wan22-rapid-aio-nsfw",
                    "prompt": "test",
                    "video": {"backend": "wan22", "audio": {"enabled": True, "preset": "nope"}},
                },
                limits_for=_video_limits,
            )

    def test_validator_passes_quant_tier_through_to_pipeline(self) -> None:
        pipeline, _model_id, _tasks = validate_video_spec(
            {
                "tool": "video",
                "modelId": "wan22-rapid-aio-nsfw",
                "prompt": "portrait, slow push-in",
                "video": {
                    "backend": "wan22",
                    "mode": "fast",
                    "width": 832,
                    "height": 480,
                    "num_frames": 49,
                    "quant_tier": "Q4_K_S",
                },
            },
            limits_for=_video_limits,
        )
        self.assertEqual(pipeline["video"]["quant_tier"], "q4_k_s")

        defaulted, _m, _t = validate_video_spec(
            {
                "tool": "video",
                "modelId": "wan22-rapid-aio-nsfw",
                "prompt": "portrait",
                "video": {"backend": "wan22", "num_frames": 49},
            },
            limits_for=_video_limits,
        )
        self.assertNotIn("quant_tier", defaulted["video"])

    def test_run_video_job_invokes_v2a_foley_after_vram_release(self) -> None:
        from worker.inference.video_runner import VideoBackendRegistry, run_video_job

        events: list[str] = []

        class _StubVideoBackend:
            name = "wan22"
            model_ids = ("wan22-rapid-aio-nsfw",)

            def preencode_batch(self, *_a, **_kw):  # noqa: ANN002, ANN003, ANN201
                return []

            def generate(self, _job, **_kw):  # noqa: ANN001, ANN003, ANN201
                events.append("video_generate")
                return [
                    {
                        "video_bytes": b"RAW_MP4_SILENT",
                        "mime": "video/mp4",
                        "seed": 42,
                        "fps": 16,
                        "num_frames": 49,
                        "report": {},
                    }
                ]

            def release_vram(self) -> None:
                events.append("video_release_vram")

            def unload(self) -> None:
                events.append("video_unload")

        class _StubV2ABackend:
            def synthesize_wav_bytes(self, mp4_bytes: bytes, **kwargs):  # noqa: ANN003, ANN201
                events.append(f"v2a_synth:{kwargs.get('variant')}:{kwargs.get('prompt')}")
                self.last_ckpt = kwargs.get("checkpoint")
                return b"RIFF_FAKE_WAV", 44100

            def unload(self) -> None:
                events.append("v2a_unload")

        reg = VideoBackendRegistry()
        reg.register("wan22", _StubVideoBackend, model_ids=("wan22-rapid-aio-nsfw",))
        v2a_stub = _StubV2ABackend()

        job = SimpleNamespace(
            job_id="job-v2a-1",
            pipeline={
                "video": {
                    "backend": "wan22",
                    "fps": 16,
                    "num_frames": 49,
                    "audio": {
                        "enabled": True,
                        "backend": "mmaudio",
                        "variant": "large_44k_v2",
                        "prompt": "soft breathing",
                        "checkpoint": {"path": "/weights/uncensored_v2a.safetensors"},
                    },
                }
            },
            tasks=[{"prompt": "portrait", "seed": 42}],
        )

        out = run_video_job(
            job,
            job_store=SimpleNamespace(is_cancelled=lambda _jid: False),
            release_pipeline_fn=lambda: events.append("release_img_pipe"),
            update_job_step_fn=lambda *_a: None,
            release_memory_fn=lambda: events.append("release_mem"),
            log_fn=lambda _msg: None,
            registry=reg,
            v2a_backend=v2a_stub,
            v2a_mux_fn=lambda mp4, wav: mp4 + b"+" + wav,
        )

        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["video_bytes"], b"RAW_MP4_SILENT+RIFF_FAKE_WAV")
        self.assertTrue(out[0]["has_audio"])
        self.assertEqual(out[0]["audio_backend"], "mmaudio")
        self.assertEqual(out[0]["audio_sample_rate"], 44100)
        self.assertTrue(out[0]["report"]["v2a"]["custom_checkpoint"])
        self.assertEqual(
            events,
            [
                "release_img_pipe",
                "video_generate",
                "video_release_vram",
                "release_mem",
                "v2a_synth:large_44k_v2:soft breathing",
                "v2a_unload",
                "release_mem",
            ],
        )


if __name__ == "__main__":
    unittest.main()
