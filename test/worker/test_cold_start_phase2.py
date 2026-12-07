"""云端 GPU 冷启动 Phase 2 专项单测（容器缓存与依赖指纹）。"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from support import ROOT

sys.path.insert(0, str(ROOT / "worker"))
sys.path.insert(0, str(ROOT))

from infra import compile_cache  # noqa: E402
from worker.deploy import deps_fingerprint  # noqa: E402


class CompileCacheTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.env: dict[str, str] = {}

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_configure_creates_fingerprint_scoped_directories(self) -> None:
        report = compile_cache.configure(self.root, self.env, fingerprint="abc123")
        self.assertEqual(report["fingerprint"], "abc123")
        self.assertEqual(
            sorted(report["set"]),
            ["CUDA_CACHE_PATH", "TORCHINDUCTOR_CACHE_DIR", "TRITON_CACHE_DIR"],
        )
        for variable, value in report["set"].items():
            self.assertTrue(Path(value).is_dir(), variable)
            self.assertEqual(Path(value).parent, self.root / "abc123", variable)
            self.assertEqual(self.env[variable], value)

    def test_explicit_values_are_never_overridden(self) -> None:
        self.env["TRITON_CACHE_DIR"] = "/custom/triton"
        self.env["TORCHINDUCTOR_CACHE_DIR"] = "/custom/inductor"
        report = compile_cache.configure(self.root, self.env, fingerprint="k")
        self.assertEqual(self.env["TRITON_CACHE_DIR"], "/custom/triton")
        self.assertEqual(self.env["TORCHINDUCTOR_CACHE_DIR"], "/custom/inductor")
        self.assertEqual(sorted(report["kept"]), ["TORCHINDUCTOR_CACHE_DIR", "TRITON_CACHE_DIR"])
        self.assertIn("CUDA_CACHE_PATH", report["set"])

    def test_disable_switch_is_honored(self) -> None:
        self.env[compile_cache.MODE_ENV] = "off"
        report = compile_cache.configure(self.root, self.env, fingerprint="k")
        self.assertTrue(report["disabled"])
        self.assertEqual(report["set"], {})
        self.assertFalse(any(self.root.iterdir()))

    def test_fingerprint_changes_with_build_id_and_is_stable_without_it(self) -> None:
        first = compile_cache.image_fingerprint({})
        self.assertEqual(first, compile_cache.image_fingerprint({}))
        self.assertEqual(len(first), 16)
        with_build = compile_cache.image_fingerprint({compile_cache.BUILD_ID_ENV: "sha-abc"})
        self.assertNotEqual(first, with_build)

    def test_unwritable_root_degrades_without_raising(self) -> None:
        blocker = self.root / "file"
        blocker.write_text("x", encoding="utf-8")
        report = compile_cache.configure(blocker / "nested", self.env, fingerprint="k")
        self.assertEqual(report["set"], {})
        self.assertEqual(len(report["errors"]), len(compile_cache.CACHE_VARIABLES))

    def test_work_dir_root_defaults_to_compile_cache_subdir(self) -> None:
        self.assertEqual(
            compile_cache.cache_root_for_work_dir("/data", {}), Path("/data/compile-cache")
        )
        self.assertIsNone(compile_cache.cache_root_for_work_dir("", {}))
        self.assertEqual(
            compile_cache.cache_root_for_work_dir(
                "/data", {compile_cache.ROOT_ENV: "/explicit"}
            ),
            Path("/explicit"),
        )

    def test_work_dir_requires_persistent_mount_unless_explicit(self) -> None:
        # 非持久卷（如 Colab/Kaggle 临时盘）默认必须跳过，避免临时盘被缓存写满；
        # 显式 mock 挂载判定，不依赖宿主机（如 Linux CI /tmp 在 ext4 上）的实际挂载表。
        with mock.patch.object(compile_cache, "is_persistent_mount", return_value=False):
            self.assertEqual(
                compile_cache.configure_for_work_dir(str(self.root), {}),
                {"root": str(self.root / "compile-cache"), "skipped": "not-a-persistent-mount"},
            )
            explicit = {compile_cache.ROOT_ENV: str(self.root / "explicit")}
            report = compile_cache.configure_for_work_dir(str(self.root), explicit)
            self.assertTrue(report["set"], "显式 AIGC_COMPILE_CACHE_DIR 应生效")

    def test_mount_persistence_excludes_overlay_and_root(self) -> None:
        volume = self.root / "models"
        workspace = self.root / "workspace"
        scratch = self.root / "tmp"
        for directory in (volume, workspace, scratch):
            directory.mkdir(parents=True)
        points = [
            (str(self.root), "overlay"),
            (str(volume), "ext4"),
            (str(workspace), "fuse"),
            (str(scratch), "tmpfs"),
        ]
        self.assertTrue(compile_cache.is_persistent_mount(volume / "hf", points))
        self.assertTrue(compile_cache.is_persistent_mount(workspace / "cache", points))
        self.assertFalse(compile_cache.is_persistent_mount(scratch / "x", points))
        self.assertFalse(compile_cache.is_persistent_mount(self.root / "other", points))

    def test_cli_writes_shell_sourceable_env(self) -> None:
        target = self.root / "cache.env"
        code = compile_cache._main(
            ["--root", str(self.root / "base"), "--write-env", str(target)]
        )
        self.assertEqual(code, 0)
        lines = [line for line in target.read_text(encoding="utf-8").splitlines() if line.strip()]
        self.assertEqual(len(lines), 3)
        for line in lines:
            self.assertTrue(line.startswith("export "), line)
        text = "\n".join(lines)
        self.assertIn("export TRITON_CACHE_DIR=", text)
        self.assertIn("export TORCHINDUCTOR_CACHE_DIR=", text)
        self.assertIn("export CUDA_CACHE_PATH=", text)


class DepsFingerprintTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.requirements = self.root / "requirements.txt"
        self.requirements.write_text(
            "# comment\n--extra-index-url https://example.invalid/whl\n"
            "torch==2.6.0+cu124\n"
            "diffusers==0.43.0\n"
            "sentencepiece\n",
            encoding="utf-8",
        )
        self.marker = self.root / "deps.json"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_parse_pins_normalizes_names_and_skips_options(self) -> None:
        pins = deps_fingerprint.parse_pins([self.requirements])
        self.assertEqual(
            pins,
            {"torch": "2.6.0+cu124", "diffusers": "0.43.0"},
        )
        self.assertEqual(deps_fingerprint.declared_names([self.requirements]), ["sentencepiece"])

    def test_fingerprint_tracks_file_content_interpreter_and_build_id(self) -> None:
        base = deps_fingerprint.fingerprint([self.requirements], env={})
        self.assertEqual(base, deps_fingerprint.fingerprint([self.requirements], env={}))
        self.assertEqual(len(base), 64)
        with_build = deps_fingerprint.fingerprint(
            [self.requirements], env={deps_fingerprint.BUILD_ID_ENV: "build-1"}
        )
        self.assertNotEqual(base, with_build)
        self.requirements.write_text("diffusers==0.43.0\n", encoding="utf-8")
        self.assertNotEqual(base, deps_fingerprint.fingerprint([self.requirements], env={}))

    def test_verify_reports_missing_and_mismatched(self) -> None:
        problems = deps_fingerprint.verify_pins(
            {"definitely-not-installed-pkg": "1.0.0"}, skip=()
        )
        self.assertEqual(len(problems), 1)
        self.assertIn("未安装", problems[0])
        self.assertEqual(
            deps_fingerprint.verify_pins({"definitely-not-installed-pkg": "1"}, skip=["definitely-not-installed-pkg"]),
            [],
        )

    def test_unpinned_declarations_must_be_present(self) -> None:
        extra = self.root / "unpinned.txt"
        extra.write_text("phase2-unpinned-missing\n", encoding="utf-8")
        problems = deps_fingerprint.verify_installed([extra])
        self.assertIn("phase2-unpinned-missing 未安装", problems)
        self.assertEqual(
            [
                item
                for item in deps_fingerprint.verify_installed(
                    [extra], skip=["phase2-unpinned-missing"]
                )
            ],
            [],
        )

    def test_range_constraints_are_enforced(self) -> None:
        from unittest import mock

        ranged = self.root / "ranged.txt"
        ranged.write_text("jinja2>=3.1.6\nhf-xet>=1.2.0,<2.0.0\n", encoding="utf-8")
        with mock.patch.object(
            deps_fingerprint,
            "_distribution_version",
            side_effect=lambda name: {"jinja2": "3.1.5", "hf-xet": "2.0.0"}.get(name),
        ):
            problems = deps_fingerprint.verify_installed([ranged])
        self.assertEqual(len(problems), 2)
        self.assertTrue(any("jinja2" in p and "3.1.5" in p for p in problems))
        self.assertTrue(any("hf-xet" in p and "2.0.0" in p for p in problems))

        with mock.patch.object(
            deps_fingerprint,
            "_distribution_version",
            side_effect=lambda name: {"jinja2": "3.1.6", "hf-xet": "1.3.0"}.get(name),
        ):
            self.assertEqual(deps_fingerprint.verify_installed([ranged]), [])

    def test_marker_round_trip_and_mismatch(self) -> None:
        key = deps_fingerprint.fingerprint([self.requirements], env={})
        deps_fingerprint.write_marker(self.marker, key, [self.requirements])
        doc = json.loads(self.marker.read_text(encoding="utf-8"))
        self.assertEqual(doc["fingerprint"], key)
        self.assertEqual(doc["version"], deps_fingerprint.FINGERPRINT_VERSION)
        self.assertEqual(
            deps_fingerprint.read_marker(self.marker)["fingerprint"], key
        )
        self.assertIsNone(deps_fingerprint.read_marker(self.root / "missing.json"))
        self.marker.write_text("not json", encoding="utf-8")
        self.assertIsNone(deps_fingerprint.read_marker(self.marker))

    def test_cli_verify_without_marker_or_versions_returns_install(self) -> None:
        code = deps_fingerprint._main(
            ["verify", "--requirements", str(self.requirements), "--marker", str(self.marker)]
        )
        # 本机是 3.12 + 未安装 diffusers 0.43.0：必须要求安装，而不是依赖标记通过。
        self.assertEqual(code, 1)

    def test_cli_fingerprint_is_stable_and_matches_writer(self) -> None:
        code = deps_fingerprint._main(
            ["write", "--requirements", str(self.requirements), "--marker", str(self.marker)]
        )
        self.assertEqual(code, 0)
        written = json.loads(self.marker.read_text(encoding="utf-8"))["fingerprint"]
        self.assertEqual(written, deps_fingerprint.fingerprint([self.requirements], env={}))

    def test_torch_floor_gate_rejects_older_preinstalled_release(self) -> None:
        # 显式 mock 已装 torch 版本，避免在无 GPU 栈的 CI runner 上因缺 torch 误放行。
        newer = self.root / "newer.txt"
        newer.write_text("torch==99.0.0\n", encoding="utf-8")
        with mock.patch.object(
            deps_fingerprint, "_distribution_version", return_value="2.8.0+cu124"
        ):
            self.assertIsNone(deps_fingerprint.torch_floor_problem([self.requirements]))
            self.assertIn("低于锁定版本", deps_fingerprint.torch_floor_problem([newer]) or "")
            # CLI 同样必须拒绝，而不是落进 verify 分支。
            self.assertEqual(
                deps_fingerprint._main(["check-torch", "--requirements", str(newer)]), 1
            )
            self.assertEqual(
                deps_fingerprint._main(["check-torch", "--requirements", str(self.requirements)]),
                0,
            )


class WorkshopDependencyBakedTest(unittest.TestCase):
    """镜像里必须安装工坊依赖；容器内 _ensure_pip_packages 不应再联网。"""

    def test_all_cloud_dockerfiles_install_workshop_requirements(self) -> None:
        deploy = ROOT / "worker" / "deploy"
        for name in ("Dockerfile", "Dockerfile.3d", "Dockerfile.3d-slim", "Dockerfile.trellis2"):
            text = (deploy / name).read_text(encoding="utf-8")
            self.assertIn("requirements-gpu-workshop.txt", text, name)

    def test_workshop_requirements_pin_runtime_imports(self) -> None:
        text = (ROOT / "worker" / "requirements-gpu-workshop.txt").read_text(encoding="utf-8")
        pins = deps_fingerprint.parse_pins([ROOT / "worker" / "requirements-gpu-workshop.txt"])
        for name in ("omegaconf", "opencv-python-headless", "scipy", "vtracer", "imageio", "addict"):
            self.assertIn(name, pins, text)

    def test_game_ops_still_has_dynamic_fallback_for_kaggle(self) -> None:
        text = (ROOT / "worker" / "inference" / "game_ops.py").read_text(encoding="utf-8")
        self.assertIn("_ensure_pip_packages", text)
        self.assertIn("vtracer", text)

    def test_auto_install_can_be_disabled_for_fixed_images(self) -> None:
        import importlib.util
        from unittest import mock

        spec = importlib.util.spec_from_file_location(
            "phase2_game_ops", ROOT / "worker" / "inference" / "game_ops.py"
        )
        game_ops = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(game_ops)
        with mock.patch.dict(os.environ, {"AIGC_WORKSHOP_AUTO_INSTALL": "off"}):
            with mock.patch("subprocess.check_call", side_effect=AssertionError("不应联网安装")):
                with self.assertRaises(game_ops.MissingDependencyError) as raised:
                    game_ops._ensure_pip_packages(
                        [("phase2_missing_module_xyz", "phase2-missing-pkg==1.0.0")],
                        purpose="Phase 2 test",
                    )
        self.assertIn("AIGC_WORKSHOP_AUTO_INSTALL=off", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
