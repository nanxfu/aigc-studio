"""WP2 + WP3 开源视频 Worker 骨架与 Wan 2.2 后端离线单测（零 torch / diffusers 依赖）。"""

from __future__ import annotations

import base64
import hashlib
import http.server
import importlib.util
import io
import socketserver
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from worker.errors import LoadError, RequestError
from worker.inference.video_runner import VideoBackendRegistry, run_video_job
from worker.inference.video_wan22 import (
    Wan22VideoBackend,
    download_file_chunked,
    parse_lora_state_dict,
)
from worker.jobs.artifacts import MEDIA_TYPE_MP4, artifact_file, cleanup_job_artifacts, materialize_results
from worker.transport.validator import (
    VIDEO_TOOL,
    parse_video_reference,
    validate_video_spec,
)

HAS_PIL = importlib.util.find_spec("PIL") is not None


def _video_limits(name: str) -> dict:
    if name == "video":
        return {
            "backends": ["wan22"],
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
    def test_video_bytes_materializes_mp4_in_binary_mode(self) -> None:
        raw_mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x01\x02\x03\x04" * 64
        job = SimpleNamespace(job_id="job-video-bin-1", result_mode="binary", artifact_dir=None, results=[])
        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.dict("os.environ", {"AIGC_WORKER_ARTIFACT_DIR": tmpdir}):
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
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]["width"], 832)

    def test_validate_video_spec_rejects_bad_frames_dims_and_urls(self) -> None:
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


if __name__ == "__main__":
    unittest.main()
