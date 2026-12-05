"""云端 GPU 冷启动优化 Phase 1 专项单测。"""

from __future__ import annotations

import sys
import unittest
from unittest.mock import patch

from support import DaemonUnitTest, d

from worker import dependency_plan, pipeline_loader


class ColdStartPhase1Test(DaemonUnitTest):
    def test_parse_and_satisfies_requirement_specs(self):
        self.assertTrue(dependency_plan.spec_satisfies("0.36.0", "diffusers>=0.35.0"))
        self.assertFalse(dependency_plan.spec_satisfies("0.34.9", "diffusers>=0.35.0"))
        self.assertTrue(dependency_plan.spec_satisfies("0.19.0", "gguf==0.19.0"))
        self.assertFalse(dependency_plan.spec_satisfies("0.18.0", "gguf==0.19.0"))
        self.assertFalse(dependency_plan.spec_satisfies("1.0.0", "diffusers @ git+https://example.com/a.git"))

    def test_resolve_install_packages_skips_satisfied_and_installs_missing(self):
        fake_installed = {
            "diffusers": "0.36.0",
            "transformers": "4.50.0",
            "accelerate": "1.2.0",
            "peft": "0.14.0",
        }
        with patch.object(dependency_plan, "installed_version", side_effect=lambda name: fake_installed.get(name)):
            to_install, retry, skipped = dependency_plan.resolve_install_packages(
                pipeline_loader.PIP_INSTALL_CORE,
            )
            self.assertEqual(to_install, [])
            self.assertEqual(retry, [])
            self.assertEqual(len(skipped), 4)

    def test_resolve_install_packages_upgrades_below_floor_and_honors_constraints(self):
        fake_installed = {
            "diffusers": "0.30.0",
            "transformers": "4.50.0",
            "accelerate": "1.2.0",
            "peft": None,
        }
        with patch.object(dependency_plan, "installed_version", side_effect=lambda name: fake_installed.get(name)):
            to_install, _, skipped = dependency_plan.resolve_install_packages(
                pipeline_loader.PIP_INSTALL_CORE,
                constraints=("transformers==4.49.0",),
            )
            self.assertIn("diffusers>=0.35.0", to_install)
            self.assertIn("transformers==4.49.0", to_install)
            self.assertIn("peft", to_install)
            self.assertEqual(skipped, ["accelerate==1.2.0"])

    def test_conflicting_packages_installed_detects_torchao_only_when_present(self):
        with patch.object(dependency_plan, "installed_version", return_value=None):
            self.assertEqual(dependency_plan.conflicting_packages_installed(("torchao",)), [])
        with patch.object(dependency_plan, "installed_version", return_value="0.10.0"):
            self.assertEqual(
                dependency_plan.conflicting_packages_installed(("torchao",)),
                [("torchao", "0.10.0")],
            )

    def test_optional_dependency_packages_only_for_gguf(self):
        self.assertEqual(pipeline_loader.optional_dependency_packages({"loader": "sdxl"}), ())
        self.assertEqual(
            pipeline_loader.optional_dependency_packages({"loader": "sdxl-gguf"}),
            ("gguf==0.19.0",),
        )
        self.assertEqual(
            pipeline_loader.optional_dependency_packages({"quantization": {"scheme": "gguf"}}),
            ("gguf==0.19.0",),
        )

    def test_pip_install_argv_prefers_uv_and_drops_default_upgrade(self):
        with patch.object(pipeline_loader, "detect_uv_bin", return_value="/usr/bin/uv"):
            argv = pipeline_loader.pip_install_argv(packages=["diffusers>=0.35.0"])
            self.assertEqual(
                argv,
                ["/usr/bin/uv", "pip", "install", "--python", sys.executable, "--system", "diffusers>=0.35.0"],
            )
            self.assertNotIn("-U", argv)

        with patch.object(pipeline_loader, "detect_uv_bin", return_value=None):
            argv = pipeline_loader.pip_install_argv(packages=["diffusers>=0.35.0"])
            self.assertEqual(
                argv,
                [sys.executable, "-m", "pip", "install", "--progress-bar", "off", "diffusers>=0.35.0"],
            )
            self.assertNotIn("-U", argv)

    def test_verify_dependencies_metadata_fast_path_when_unchanged_and_preload(self):
        d.CONFIG.preload = {"id": "sdxl-lightning", "loader": "sdxl"}
        fake_installed = {
            "torch": "2.6.0",
            "diffusers": "0.36.0",
            "transformers": "4.50.0",
            "accelerate": "1.2.0",
            "peft": "0.14.0",
        }
        with patch.object(dependency_plan, "installed_version", side_effect=lambda name: fake_installed.get(name)):
            d.verify_dependencies(packages_changed=False, isolated=False)
        self.assertLogContains("跳过子进程重导")
        self.assertLogContains("依赖导入自检通过")

    def test_install_dependencies_skips_all_when_satisfied_and_logs_boot_timing(self):
        d.CONFIG.preload = {"id": "sdxl-lightning", "loader": "sdxl"}
        d.CONFIG.pip_constraints = []
        fake_installed = {
            "torch": "2.6.0",
            "diffusers": "0.36.0",
            "transformers": "4.50.0",
            "accelerate": "1.2.0",
            "peft": "0.14.0",
        }
        stream_calls: list[list[str]] = []
        with (
            patch.object(dependency_plan, "installed_version", side_effect=lambda name: fake_installed.get(name)),
            patch.object(d, "run_streaming", side_effect=lambda argv, *a, **kw: stream_calls.append(argv) or 0),
            patch.object(d, "run_streaming_tail", side_effect=lambda argv, *a, **kw: (0, [])),
            patch.object(d, "verify_dependencies"),
        ):
            d.install_dependencies()
        self.assertEqual(stream_calls, [], "未检测到 torchao 时不应调用卸载")
        self.assertLogContains("未检测到冲突预装包（torchao），跳过卸载")
        self.assertLogContains("[boot-timing]")


if __name__ == "__main__":
    unittest.main()
