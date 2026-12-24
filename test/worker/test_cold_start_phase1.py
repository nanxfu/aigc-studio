"""云端 GPU 冷启动优化 Phase 1 专项单测。

覆盖（对应 docs/plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md §5 验收 1）：

- 版本需求解析与 ``spec_satisfies``；
- ``resolve_install_packages``：已满足跳过 / 缺失安装 / 低于基线升级 / 尊重约束；
- ``conflicting_packages_installed``：torchao 存在且低于门限才卸载，新版保留；
- ``optional_dependency_packages``：只有真正声明 gguf 或工坊 / 3D 算子才补装；
- ``pip_install_argv`` / ``pip_uninstall_argv``：uv 优先、默认无 ``-U``、venv 下不带
  ``--system``；``pip_fallback_argv`` 的等价替换；
- ``verify_dependencies``：未改动依赖时只做 metadata 探测（不冷导入），
  改动后主进程校验失败映射为 ``LoadError``（→ ``load_failed``）；
- ``install_dependencies``：全满足时零 pip 调用，并输出结构化 ``[boot-timing]``；
- ``worker.boot_timing``：格式化 / 解析 / 非数字兜底。
"""

from __future__ import annotations

import sys
import unittest
from unittest.mock import patch

from support import DaemonUnitTest, d, worker_pipeline_loader as pipeline_loader

from worker import boot_timing, dependency_plan


def _installed(**overrides):
    """造一个 installed_version 的替身：默认镜像已装齐，按需覆盖单个包。"""
    versions = {
        "torch": "2.6.0+cu124",
        "diffusers": "0.36.0",
        "transformers": "4.50.0",
        "accelerate": "1.2.0",
        "peft": "0.14.0",
    }
    versions.update(overrides)
    return lambda name: versions.get(dependency_plan.normalize_package_name(name))


class RequirementParsingTest(unittest.TestCase):
    def test_parse_and_satisfies_requirement_specs(self):
        self.assertTrue(dependency_plan.spec_satisfies("0.36.0", "diffusers>=0.35.0"))
        self.assertFalse(dependency_plan.spec_satisfies("0.34.9", "diffusers>=0.35.0"))
        self.assertTrue(dependency_plan.spec_satisfies("0.19.0", "gguf==0.19.0"))
        self.assertFalse(dependency_plan.spec_satisfies("0.18.0", "gguf==0.19.0"))
        self.assertFalse(dependency_plan.spec_satisfies("1.0.0", "diffusers @ git+https://example.com/a.git"))

    def test_build_suffix_versions_are_not_treated_as_exact_mismatch(self):
        """``2.6.0+cu124`` 这类本地版本标记必须能命中 ``2.6.0`` 的精确锁。"""
        self.assertTrue(dependency_plan.spec_satisfies("2.6.0+cu124", "torch==2.6.0"))


class ResolveInstallPackagesTest(unittest.TestCase):
    def test_skips_satisfied_and_installs_missing(self):
        fake = _installed()
        with patch.object(dependency_plan, "installed_version", side_effect=fake):
            to_install, retry, skipped = dependency_plan.resolve_install_packages(
                pipeline_loader.PIP_INSTALL_CORE,
            )
            self.assertEqual(to_install, [])
            self.assertEqual(retry, [])
            self.assertEqual(len(skipped), 4)

    def test_upgrades_below_floor_and_honors_constraints(self):
        fake = _installed(diffusers="0.30.0", transformers="4.50.0", accelerate="1.2.0", peft=None)
        with patch.object(dependency_plan, "installed_version", side_effect=fake):
            to_install, _, skipped = dependency_plan.resolve_install_packages(
                pipeline_loader.PIP_INSTALL_CORE,
                constraints=("transformers==4.49.0",),
            )
            self.assertIn("diffusers>=0.35.0", to_install)
            self.assertIn("transformers==4.49.0", to_install)
            self.assertIn("peft", to_install)
            self.assertEqual(skipped, ["accelerate==1.2.0"])

    def test_maintained_plan_exact_pin_is_never_skipped(self):
        """固定执行方案的精确版本门禁不可削弱（规划 §2 第 4 条）。"""
        spec = {
            "loader": "moss_image",
            "dependencyVersions": {"torch": "2.9.1"},
            "maintainedPlan": {"engine": "diffusers", "version": "0.43.0"},
        }
        fake = _installed(torch="2.6.0+cu124", diffusers="0.43.0")
        with patch.object(dependency_plan, "installed_version", side_effect=fake):
            to_install, _, skipped = dependency_plan.resolve_install_packages(
                pipeline_loader.PIP_INSTALL_CORE, spec=spec
            )
        self.assertIn("torch==2.9.1", to_install)
        # 已满足的精确锁不重复安装。
        self.assertIn("diffusers==0.43.0", skipped)
        self.assertNotIn("diffusers==0.43.0", to_install)


class ConflictDetectionTest(unittest.TestCase):
    def test_conflicting_packages_only_when_below_version_floor(self):
        with patch.object(dependency_plan, "installed_version", return_value=None):
            self.assertEqual(
                dependency_plan.conflicting_packages_installed(
                    ("torchao",), conflict_below={"torchao": "0.16.0"}
                ),
                [],
            )
        with patch.object(dependency_plan, "installed_version", return_value="0.10.0"):
            self.assertEqual(
                dependency_plan.conflicting_packages_installed(
                    ("torchao",), conflict_below={"torchao": "0.16.0"}
                ),
                [("torchao", "0.10.0")],
            )

    def test_newer_torchao_is_kept_because_video_nvfp4_needs_it(self):
        with patch.object(dependency_plan, "installed_version", return_value="0.16.0"):
            self.assertEqual(
                dependency_plan.conflicting_packages_installed(
                    ("torchao",), conflict_below={"torchao": "0.16.0"}
                ),
                [],
            )
        with patch.object(dependency_plan, "installed_version", return_value="0.17.2"):
            self.assertEqual(
                dependency_plan.conflicting_packages_installed(
                    ("torchao",), conflict_below={"torchao": "0.16.0"}
                ),
                [],
            )

    def test_without_floor_the_old_behavior_is_preserved(self):
        """不传门限时仍是「装了就卸载」（固定镜像 / 旧调用点的口径）。"""
        with patch.object(dependency_plan, "installed_version", return_value="0.17.2"):
            self.assertEqual(
                dependency_plan.conflicting_packages_installed(("torchao",)),
                [("torchao", "0.17.2")],
            )

    def test_daemon_passes_the_torchao_floor(self):
        d.CONFIG.preload = {"loader": "sdxl"}
        d.CONFIG.pip_constraints = []
        seen: list[dict] = []

        def fake_conflicts(packages, **kwargs):
            seen.append({"packages": packages, **kwargs})
            return []

        with (
            patch.object(dependency_plan, "conflicting_packages_installed", side_effect=fake_conflicts),
            patch.object(dependency_plan, "installed_version", side_effect=_installed()),
            patch.object(d, "verify_dependencies"),
        ):
            d.install_dependencies()
        self.assertEqual(seen[0]["packages"], pipeline_loader.PIP_UNINSTALL)
        self.assertEqual(
            seen[0]["conflict_below"], {"torchao": pipeline_loader.TORCHAO_CONFLICT_BELOW}
        )


class OptionalPackageTest(unittest.TestCase):
    def test_only_gguf_is_added_for_gguf_models(self):
        self.assertEqual(pipeline_loader.optional_dependency_packages({"loader": "sdxl"}), ())
        self.assertEqual(
            pipeline_loader.optional_dependency_packages({"loader": "sdxl-gguf"}),
            ("gguf==0.19.0",),
        )
        self.assertEqual(
            pipeline_loader.optional_dependency_packages({"quantization": {"scheme": "gguf"}}),
            ("gguf==0.19.0",),
        )
        self.assertEqual(
            pipeline_loader.optional_dependency_packages({"ggufFile": "x.gguf"}),
            ("gguf==0.19.0",),
        )

    def test_video_loaders_declare_gguf_through_their_assets(self):
        spec = {
            "loader": "video-wan22",
            "videoAssets": {
                "highNoiseTransformer": {"file": "HighNoise/wan-Q4_K_M.gguf"},
                "lowNoiseTransformer": {"file": "LowNoise/wan-Q4_K_M.gguf"},
            },
        }
        self.assertEqual(
            pipeline_loader.optional_dependency_packages(spec), ("gguf==0.19.0",)
        )

    def test_workshop_loaders_add_kornia_and_timm(self):
        for loader in pipeline_loader.WORKSHOP_EXTRA_LOADERS:
            with self.subTest(loader=loader):
                self.assertEqual(
                    pipeline_loader.optional_dependency_packages({"loader": loader}),
                    pipeline_loader.WORKSHOP_EXTRA_PACKAGES,
                )

    def test_workshop_loader_set_matches_the_validator(self):
        """两份常量必须同值：漏一个 loader 就会让那条链路在动态环境缺包。"""
        from worker.transport import validator

        self.assertEqual(
            tuple(pipeline_loader.WORKSHOP_EXTRA_LOADERS),
            (
                validator.WORKSHOP_PIPELINE_LOADER,
                validator.MESH3D_PIPELINE_LOADER,
                validator.MESH3D_PAINT_LOADER,
                validator.SPATIAL3DGS_PIPELINE_LOADER,
            ),
        )


class PipArgvTest(unittest.TestCase):
    def test_uv_is_preferred_and_no_default_upgrade(self):
        with (
            patch.object(pipeline_loader, "detect_uv_bin", return_value="/usr/bin/uv"),
            patch.object(pipeline_loader, "uv_needs_system_flag", return_value=True),
        ):
            argv = pipeline_loader.pip_install_argv(packages=["diffusers>=0.35.0"])
            self.assertEqual(
                argv,
                [
                    "/usr/bin/uv",
                    "pip",
                    "install",
                    "--python",
                    sys.executable,
                    "--system",
                    "diffusers>=0.35.0",
                ],
            )
            self.assertNotIn("-U", argv)

        with patch.object(pipeline_loader, "detect_uv_bin", return_value=None):
            argv = pipeline_loader.pip_install_argv(packages=["diffusers>=0.35.0"])
            self.assertEqual(
                argv,
                [sys.executable, "-m", "pip", "install", "--progress-bar", "off", "diffusers>=0.35.0"],
            )
            self.assertNotIn("-U", argv)

    def test_uv_omits_system_flag_inside_virtualenv_or_conda(self):
        with (
            patch.object(pipeline_loader, "detect_uv_bin", return_value="/usr/bin/uv"),
            patch.object(pipeline_loader, "uv_needs_system_flag", return_value=False),
        ):
            argv = pipeline_loader.pip_install_argv(packages=["peft"])
            self.assertEqual(
                argv, ["/usr/bin/uv", "pip", "install", "--python", sys.executable, "peft"]
            )
            self.assertNotIn("--system", argv)

    def test_uv_system_flag_detection_follows_venv_and_conda(self):
        with patch.object(pipeline_loader.sys, "prefix", "/usr"), \
             patch.object(pipeline_loader.sys, "base_prefix", "/usr"), \
             patch.dict("os.environ", {}, clear=True):
            self.assertTrue(pipeline_loader.uv_needs_system_flag())
        with patch.object(pipeline_loader.sys, "prefix", "/env"), \
             patch.object(pipeline_loader.sys, "base_prefix", "/usr"), \
             patch.dict("os.environ", {}, clear=True):
            self.assertFalse(pipeline_loader.uv_needs_system_flag())
        with patch.object(pipeline_loader.sys, "prefix", "/usr"), \
             patch.object(pipeline_loader.sys, "base_prefix", "/usr"), \
             patch.dict("os.environ", {"CONDA_PREFIX": "/opt/conda"}, clear=True):
            self.assertFalse(pipeline_loader.uv_needs_system_flag())

    def test_uninstall_argv_uses_uv_when_available(self):
        with (
            patch.object(pipeline_loader, "detect_uv_bin", return_value="/usr/bin/uv"),
            patch.object(pipeline_loader, "uv_needs_system_flag", return_value=False),
        ):
            self.assertEqual(
                pipeline_loader.pip_uninstall_argv(("torchao",)),
                ["/usr/bin/uv", "pip", "uninstall", "--python", sys.executable, "torchao"],
            )
        with patch.object(pipeline_loader, "detect_uv_bin", return_value=None):
            self.assertEqual(
                pipeline_loader.pip_uninstall_argv(("torchao",)),
                [sys.executable, "-m", "pip", "uninstall", "-y", "-q", "torchao"],
            )

    def test_fallback_argv_drops_uv_only_flags(self):
        uv_argv = [
            "/usr/bin/uv",
            "pip",
            "install",
            "--python",
            "/usr/bin/python3",
            "--system",
            "-c",
            "/tmp/c.txt",
            "diffusers==0.43.0",
        ]
        self.assertEqual(
            pipeline_loader.pip_fallback_argv(uv_argv),
            [
                sys.executable,
                "-m",
                "pip",
                "install",
                "--progress-bar",
                "off",
                "-c",
                "/tmp/c.txt",
                "diffusers==0.43.0",
            ],
        )
        self.assertEqual(
            pipeline_loader.pip_fallback_argv(
                ["/usr/bin/uv", "pip", "uninstall", "--python", "/usr/bin/python3", "torchao"]
            ),
            [sys.executable, "-m", "pip", "uninstall", "-y", "-q", "torchao"],
        )
        # 已经是标准 pip 的 argv 不产生"回退"（否则失败会白跑第二遍）。
        self.assertIsNone(
            pipeline_loader.pip_fallback_argv(
                [sys.executable, "-m", "pip", "install", "--progress-bar", "off", "peft"]
            )
        )
        self.assertIsNone(pipeline_loader.pip_fallback_argv([]))


class VerifyDependenciesTest(DaemonUnitTest):
    def test_metadata_fast_path_skips_cold_import_even_without_preload(self):
        """未改动依赖时不该为了自检白冷导入一遍 torch/diffusers。"""
        d.CONFIG.preload = None
        with patch.object(dependency_plan, "installed_version", side_effect=_installed()):
            d.verify_dependencies(packages_changed=False, isolated=False)
        self.assertLogContains("跳过冷导入")
        self.assertLogContains("首次请求时再导入")
        self.assertLogContains("依赖导入自检通过")

    def test_metadata_fast_path_mentions_preload_when_present(self):
        d.CONFIG.preload = {"loader": "sdxl"}
        with patch.object(dependency_plan, "installed_version", side_effect=_installed()):
            d.verify_dependencies(packages_changed=False, isolated=False)
        self.assertLogContains("跳过冷导入（即将预加载")

    def test_missing_package_in_fast_path_still_fails(self):
        d.CONFIG.preload = None
        with patch.object(
            dependency_plan, "installed_version", side_effect=_installed(diffusers=None)
        ):
            with self.assertRaisesRegex(d.LoadError, "缺少 diffusers"):
                d.verify_dependencies(packages_changed=False, isolated=False)

    def test_import_failure_maps_to_load_error(self):
        with patch.object(
            d,
            "IMPORT_CHECK_MODULES",
            ("diffusers_missing_for_test",),
        ):
            with self.assertRaises(d.LoadError) as ctx:
                d.verify_dependencies(packages_changed=True, isolated=False)
        self.assertIn("依赖导入自检失败", str(ctx.exception))

    def test_isolated_mode_uses_a_subprocess(self):
        with patch.object(d, "run_command_tail", return_value=(0, ["torch==2.6.0"])) as run:
            d.verify_dependencies(isolated=True)
        run.assert_called_once()
        self.assertIn("依赖导入自检通过", self.logs())


class InstallDependenciesTest(DaemonUnitTest):
    def _run(self, *, preload=None, installed=None, verify=None):
        d.CONFIG.preload = preload if preload is not None else {"loader": "sdxl"}
        d.CONFIG.pip_constraints = []
        stream_calls: list[list[str]] = []
        install_calls: list[list[str]] = []
        with (
            patch.object(
                dependency_plan,
                "installed_version",
                side_effect=installed if installed is not None else _installed(),
            ),
            patch.object(
                d,
                "run_streaming",
                side_effect=lambda argv, *a, **kw: stream_calls.append(list(argv)) or 0,
            ),
            patch.object(
                d,
                "run_streaming_tail",
                side_effect=lambda argv, *a, **kw: install_calls.append(list(argv)) or (0, []),
            ),
            patch.object(d, "verify_dependencies", side_effect=verify),
        ):
            d.install_dependencies()
        return stream_calls, install_calls

    def test_all_satisfied_makes_zero_pip_calls_and_logs_boot_timing(self):
        stream_calls, install_calls = self._run()
        self.assertEqual(stream_calls, [], "未检测到 torchao 时不应调用卸载")
        self.assertEqual(install_calls, [], "全部满足时不应发起安装")
        self.assertLogContains("跳过卸载")
        self.assertLogContains("[boot-timing] stage=deps")
        self.assertLogContains("installer=skipped(all_satisfied)")

    def test_conflict_triggers_uninstall_only_when_present(self):
        stream_calls, _ = self._run(installed=_installed(torchao="0.10.0"))
        self.assertEqual(len(stream_calls), 1)
        self.assertIn("uninstall", stream_calls[0])
        self.assertIn("torchao", stream_calls[0])
        self.assertLogContains("检测到冲突预装包（torchao==0.10.0")

    def test_uv_failure_falls_back_to_standard_pip(self):
        d.CONFIG.preload = {"loader": "sdxl"}
        d.CONFIG.pip_constraints = []
        seen: list[list[str]] = []

        def fake_install(argv, *a, **kw):  # noqa: ANN001, ANN202
            seen.append(list(argv))
            return (1, ["uv: No system Python installation found"]) if len(seen) == 1 else (0, [])

        with (
            patch.object(dependency_plan, "installed_version", side_effect=_installed(diffusers="0.30.0")),
            patch.object(d, "run_streaming", return_value=0),
            patch.object(d, "run_streaming_tail", side_effect=fake_install),
            patch.object(d, "verify_dependencies"),
            # 两处都要打桩：daemon 按 `d.detect_uv_bin()` 决定 installer 标签，
            # argv 本身由 `pipeline_loader.pip_install_argv` 内部再探测一次。
            patch.object(d, "detect_uv_bin", return_value="/usr/bin/uv"),
            patch.object(pipeline_loader, "detect_uv_bin", return_value="/usr/bin/uv"),
        ):
            d.install_dependencies()
        self.assertEqual(len(seen), 2)
        self.assertEqual(seen[0][0], "/usr/bin/uv")
        self.assertEqual(seen[1][1:3], ["-m", "pip"])
        self.assertLogContains("回退标准 pip 重试一次")

    def test_optional_packages_are_installed_for_workshop_loaders(self):
        _, install_calls = self._run(
            preload={"loader": "workshop"},
            installed=_installed(diffusers="0.30.0", kornia=None, timm=None),
        )
        # gguf 不在列表里（该 loader 不声明），kornia/timm 在。
        flat = " ".join(" ".join(call) for call in install_calls)
        self.assertIn("kornia", flat)
        self.assertIn("timm", flat)
        self.assertNotIn("gguf", flat)

    def test_plain_text_to_image_never_installs_workshop_extras(self):
        """文生图预加载不该为工坊算子付 kornia/timm 的下载与解包时间。"""
        _, install_calls = self._run(installed=_installed(diffusers="0.30.0"))
        flat = " ".join(" ".join(call) for call in install_calls)
        self.assertNotIn("kornia", flat)
        self.assertNotIn("timm", flat)
        self.assertNotIn("gguf", flat)

    def test_boot_timing_reports_installer_and_counts(self):
        self._run(installed=_installed(torchao="0.10.0", diffusers="0.30.0"))
        line = next(
            (item for item in self.logs().splitlines() if "[boot-timing]" in item), ""
        )
        fields = boot_timing.parse_boot_timing(line)
        self.assertEqual(fields["stage"], "deps")
        self.assertEqual(fields["conflicts"], "1")
        self.assertEqual(fields["changed"], "1")
        self.assertIn("install_ms", fields)
        self.assertIn("verify_ms", fields)
        self.assertIn("probe_ms", fields)


class BootTimingFormatTest(unittest.TestCase):
    def test_format_and_parse_round_trip(self):
        line = boot_timing.format_boot_timing(
            "runtime", probe_ms=1200, install_ms=0, load_ms=450, total_ms=1650
        )
        self.assertEqual(
            line,
            "[boot-timing] stage=runtime probe_ms=1200 install_ms=0 load_ms=450 total_ms=1650",
        )
        fields = boot_timing.parse_boot_timing(line)
        self.assertEqual(fields["stage"], "runtime")
        self.assertEqual(fields["load_ms"], "450")

    def test_none_fields_are_omitted(self):
        line = boot_timing.format_boot_timing("model", load_ms=None, cold=1)
        self.assertEqual(line, "[boot-timing] stage=model cold=1")

    def test_whitespace_in_values_never_breaks_the_single_line_schema(self):
        line = boot_timing.format_boot_timing("deps", installer="skipped (all satisfied)")
        self.assertEqual(len(line.splitlines()), 1)
        self.assertNotIn(" ", boot_timing.parse_boot_timing(line)["installer"])
        self.assertEqual(boot_timing.parse_boot_timing(line)["installer"], "skipped_(all_satisfied)")

    def test_to_ms_rounds_and_never_returns_negative(self):
        self.assertEqual(boot_timing.to_ms(1.2345), 1234)
        self.assertEqual(boot_timing.to_ms(0), 0)
        self.assertEqual(boot_timing.to_ms(-3), 0)
        self.assertEqual(boot_timing.to_ms(None), None)
        self.assertEqual(boot_timing.to_ms(float("nan")), 0)
        self.assertEqual(boot_timing.to_ms("bogus"), 0)

    def test_parse_ignores_non_boot_timing_lines(self):
        self.assertEqual(boot_timing.parse_boot_timing("[pip] 已满足版本要求"), {})
        self.assertEqual(boot_timing.parse_boot_timing(""), {})

    def test_parse_tolerates_the_log_ring_time_prefix(self):
        """真机日志行前面有 ``[   10.4s] `` 前缀，解析必须能跳过它。"""
        fields = boot_timing.parse_boot_timing(
            "[    10.4s] [boot-timing] stage=deps install_ms=0 verify_ms=3"
        )
        self.assertEqual(fields["stage"], "deps")
        self.assertEqual(fields["verify_ms"], "3")


if __name__ == "__main__":
    unittest.main()
