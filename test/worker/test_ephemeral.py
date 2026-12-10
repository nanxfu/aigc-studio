"""``worker/infra/ephemeral.py``：memfd 句柄、符号链接目录、非 Linux 回退。

只在支持 memfd 的平台上断言真内存路径；其它平台验证回退分支不产生「假装零落盘」的结果。
"""

from __future__ import annotations

import os
import shutil
import sys
import unittest
from pathlib import Path
from unittest import mock

import support  # noqa: F401 - 建立 sys.path（worker/ 与仓库根），再导入被测模块

from worker.infra import ephemeral


class ZeroDiskFlagTest(unittest.TestCase):
    """开关解析：未设置默认开；显式 0 才关；乱码回落默认并告警。"""

    def test_default_is_enabled(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(ephemeral.ZERO_DISK_ENV, None)
            self.assertTrue(ephemeral.zero_disk_enabled())

    def test_explicit_values(self) -> None:
        for raw, expected in (("1", True), ("true", True), ("0", False), ("off", False), ("NO", False)):
            with self.subTest(raw=raw), mock.patch.dict(
                os.environ, {ephemeral.ZERO_DISK_ENV: raw}
            ):
                self.assertIs(ephemeral.zero_disk_enabled(), expected)

    def test_garbage_falls_back_to_enabled(self) -> None:
        with mock.patch.dict(os.environ, {ephemeral.ZERO_DISK_ENV: "maybe"}):
            self.assertTrue(ephemeral.zero_disk_enabled())


class EphemeralFileTest(unittest.TestCase):
    """memfd 句柄：写、seek 回读、截断。"""

    def setUp(self) -> None:
        if not ephemeral.memfd_available():
            self.skipTest("当前平台没有 memfd_create")
        self.handle = ephemeral.open_ephemeral_file(".bin")
        self.addCleanup(self.handle.close)

    def test_write_then_read_back(self) -> None:
        payload = b"\x00\x01\x02hello"
        os.write(self.handle.fd, payload)
        # ffmpeg 写完时偏移在末尾：read_bytes 自己 seek(0)。
        self.assertEqual(self.handle.read_bytes(), payload)
        self.assertEqual(self.handle.size, len(payload))

    def test_truncate_resets_contents(self) -> None:
        os.write(self.handle.fd, b"x" * 32)
        self.handle.truncate()
        self.assertEqual(self.handle.size, 0)
        self.assertEqual(self.handle.read_bytes(), b"")

    def test_path_is_an_fd_link(self) -> None:
        self.assertTrue(self.handle.path.startswith("/proc/self/fd/"))
        os.write(self.handle.fd, b"abc")
        self.assertEqual(Path(self.handle.path).read_bytes(), b"abc")


class EphemeralDirTest(unittest.TestCase):
    """带扩展名的临时路径：链接指向 memfd，副文件真写；退出后目录消失。"""

    def setUp(self) -> None:
        if not ephemeral.memfd_available():
            self.skipTest("当前平台没有 memfd_create")

    def test_symlink_carries_extension_and_writes_memory(self) -> None:
        with ephemeral.ephemeral_dir("aigc-test-") as work:
            root = work.root
            target = work.path("shape.glb")
            self.assertEqual(target.suffix, ".glb")
            self.assertTrue(target.is_symlink())
            self.assertIn("/proc/self/fd/", os.readlink(target))
            Path(target).write_bytes(b"glTF-bytes")
            self.assertEqual(Path(target).read_bytes(), b"glTF-bytes")
            self.assertEqual(work.read_bytes("shape.glb"), b"glTF-bytes")
            self.assertTrue(root.is_dir())
        self.assertFalse(root.exists())

    def test_repeated_path_returns_same_link(self) -> None:
        with ephemeral.ephemeral_dir("aigc-test-") as work:
            first = work.path("out.obj")
            Path(first).write_bytes(b"v 0 0 0")
            second = work.path("out.obj")
            self.assertEqual(first, second)
            self.assertEqual(Path(second).read_bytes(), b"v 0 0 0")

    def test_path_traversal_is_rejected(self) -> None:
        with ephemeral.ephemeral_dir("aigc-test-") as work:
            for name in ("../escape.obj", "a/b.obj", "", ".."):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    work.path(name)

    def test_zero_disk_off_falls_back_to_real_tempdir(self) -> None:
        with ephemeral.ephemeral_dir("aigc-test-", zero_disk=False) as work:
            root = work.root
            self.assertTrue(root.is_dir())
            (root / "plain.txt").write_text("x", encoding="utf-8")
            self.assertFalse((root / "plain.txt").is_symlink())
        self.assertFalse(root.exists())

    def test_insufficient_space_raises_instead_of_falling_back(self) -> None:
        with self.assertRaises(OSError):
            with ephemeral.ephemeral_dir("aigc-test-", min_free_bytes=1 << 60):
                pass  # pragma: no cover - 不应进入


class SubprocessFdTest(unittest.TestCase):
    """``pass_fds`` + ``/proc/self/fd/N``：子进程写到的是父进程那块内存。

    这条是 ffmpeg ``+faststart`` 能继续工作的前提：子进程必须能按路径打开同一块内存，
    并且父进程 seek 回 0 后能读回它写完的全部字节。
    """

    def setUp(self) -> None:
        if not ephemeral.memfd_available():
            self.skipTest("当前平台没有 memfd_create")

    def test_child_writes_into_parent_memory(self) -> None:
        import subprocess

        handle = ephemeral.open_ephemeral_file(".mp4")
        self.addCleanup(handle.close)
        # 子进程用 O_WRONLY|O_TRUNC 打开 fd 路径（ffmpeg 的做法），写入固定字节。
        code = (
            "import os,sys\n"
            "fd = os.open(sys.argv[1], os.O_WRONLY | os.O_TRUNC)\n"
            "os.write(fd, b'ftyp-moov-mdat')\n"
            "os.close(fd)\n"
        )
        subprocess.run(
            [sys.executable, "-c", code, handle.path],
            check=True,
            pass_fds=(handle.fd,),
        )
        self.assertEqual(handle.read_bytes(), b"ftyp-moov-mdat")

    def test_child_sees_same_inode_not_a_copy(self) -> None:
        import subprocess

        handle = ephemeral.open_ephemeral_file(".bin")
        self.addCleanup(handle.close)
        os.write(handle.fd, b"parent")
        code = (
            "import os,sys\n"
            "fd = os.open(sys.argv[1], os.O_WRONLY | os.O_APPEND)\n"
            "os.write(fd, b'+child')\n"
            "os.close(fd)\n"
        )
        subprocess.run(
            [sys.executable, "-c", code, handle.path], check=True, pass_fds=(handle.fd,)
        )
        self.assertEqual(handle.read_bytes(), b"parent+child")


class FfmpegMemfdFaststartTest(unittest.TestCase):
    """``ffmpeg -f mp4 -movflags +faststart`` 写 memfd：moov 必须能回写。

    ``+faststart`` 要把 moov 搬到文件头，只能在可 seek 的输出上做。memfd 是匿名内存但
    仍是可 seek 的普通 inode，这条测试证明「零落盘」没有牺牲容器形态。
    """

    def setUp(self) -> None:
        if not ephemeral.memfd_available():
            self.skipTest("当前平台没有 memfd_create")
        import shutil

        self.ffmpeg = shutil.which("ffmpeg")
        if not self.ffmpeg:
            self.skipTest("当前环境没有 ffmpeg")

    def test_encode_frames_into_memfd_keeps_moov_first(self) -> None:
        import numpy as np

        from worker.inference import video_wan22

        frames = [np.full((64, 64, 3), x, dtype=np.uint8) for x in (10, 40, 200, 90)]
        data = video_wan22.encode_frames_to_mp4_bytes(frames, fps=4, crf=30)
        self.assertGreater(len(data), 100)
        # ftyp 在最前，moov 必须在 mdat 之前（faststart 的标志）。
        self.assertEqual(data[4:8], b"ftyp")
        self.assertLess(data.find(b"moov"), data.find(b"mdat"))

    def test_audio_mux_into_memfd(self) -> None:
        import subprocess
        import tempfile

        import numpy as np

        from worker.inference import video_wan22

        samples = np.zeros((2, 8000), dtype=np.float32)
        frames = [np.full((64, 64, 3), 120, dtype=np.uint8) for _ in range(8)]
        data = video_wan22.encode_frames_and_audio_to_mp4_bytes(
            frames, samples, fps=8, sample_rate=32000, crf=30
        )
        self.assertEqual(data[4:8], b"ftyp")
        self.assertLess(data.find(b"moov"), data.find(b"mdat"))
        # 不要断言裸串 ``aac``：AudioSampleEntry 在 stsd 里带 8 字节保留字段，
        # 编码器写不写 FourCC 取决于 muxer 版本（CI 的 5.x 就不写），裸串断言会
        # 把「音频轨存在」这件事实误判成失败。用 ffprobe 读真实轨道。
        ffprobe = shutil.which("ffprobe")
        if not ffprobe:
            self.skipTest("当前环境没有 ffprobe（ffmpeg 安装不含探测工具）")
        # delete=False + 显式关闭：Windows 上 NamedTemporaryFile 持有独占句柄，
        # ffprobe 会拿不到读权限；Linux 不受影响，但用例不该只在 CI 平台成立。
        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as probe_file:
            probe_file.write(data)
            probe_path = probe_file.name
        try:
            result = subprocess.run(
                [
                    ffprobe,
                    "-v",
                    "error",
                    "-select_streams",
                    "a",
                    "-show_entries",
                    "stream=codec_type",
                    "-of",
                    "csv=p=0",
                    probe_path,
                ],
                capture_output=True,
                text=True,
                check=False,
            )
        finally:
            os.unlink(probe_path)
        self.assertEqual(result.stdout.strip(), "audio", result.stderr)


class FfmpegTempFileFaststartTest(unittest.TestCase):
    """``zero_disk=0`` 的回退分支：同样的 argv（``-f mp4`` / ``-movflags +faststart``）。

    与 memfd 用例成对：这条在 Windows 开发机上也能跑，验证封装参数本身没被改坏，
    memfd 用例负责证明同一套 argv 换成 fd 路径仍然成立。
    """

    def setUp(self) -> None:
        import shutil

        if not shutil.which("ffmpeg"):
            self.skipTest("当前环境没有 ffmpeg")
        self.env = mock.patch.dict(os.environ, {ephemeral.ZERO_DISK_ENV: "0"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_encode_to_temp_file_keeps_moov_first(self) -> None:
        import numpy as np

        from worker.inference import video_wan22

        frames = [np.full((64, 64, 3), x, dtype=np.uint8) for x in (10, 40, 200, 90)]
        data = video_wan22.encode_frames_to_mp4_bytes(frames, fps=4, crf=30)
        self.assertEqual(data[4:8], b"ftyp")
        self.assertLess(data.find(b"moov"), data.find(b"mdat"))

    def test_audio_mux_to_temp_file(self) -> None:
        import numpy as np

        from worker.inference import video_wan22

        # 接口吃原始采样（(2, samples) float32），不是 WAV 字节。
        samples = np.zeros((2, 8000), dtype=np.float32)
        frames = [np.full((64, 64, 3), 120, dtype=np.uint8) for _ in range(8)]
        data = video_wan22.encode_frames_and_audio_to_mp4_bytes(
            frames, samples, fps=8, sample_rate=32000, crf=30
        )
        self.assertEqual(data[4:8], b"ftyp")
        self.assertLess(data.find(b"moov"), data.find(b"mdat"))


if __name__ == "__main__":
    unittest.main()
