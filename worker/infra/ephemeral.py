"""用户数据零物理落盘：memfd 撑起的临时文件与目录，退出即销毁。

为什么不用 ``tempfile``：远端算力（Vast / Salad / Colab / Kaggle）的系统临时目录是持久卷
或容器可写层，PNG / GLB / MP4 与音视频中间文件落进去就留下了用户 prompt 的像素级产物。
Linux 的 memfd 是匿名的、无文件名的内存页，``/proc/self/fd/N`` 是它唯一可达的路径；
子进程通过 ``pass_fds`` 继承同一个 fd，拿到的是可 seek 的「文件」——ffmpeg 的
``-movflags +faststart`` 因此仍然成立，产物字节与落盘模式完全一致。

为什么不直接把临时目录设成 ``/dev/shm``：Docker 默认只给 64 MB，而本仓库的 compose /
Dockerfile / 各 provider 的启动体都没有（也无法）调大它，一个 30 MB 的 GLB 加 ffmpeg 的
输出缓冲就会撑爆。memfd 只受 cgroup 内存上限约束，而那本来就是这套流程要撞的那堵墙。

**依赖扩展名的库**（PyMeshLab / trimesh 按后缀判断格式）拿不到裸 fd 路径：这类调用点用
``ephemeral_dir``，它在 ``/dev/shm`` 里建一个只放符号链接的目录（每个几字节），
``work / "out.obj"`` 返回指向 ``/proc/self/fd/N`` 的 Path，库按后缀识别、写入的是同一块
匿名内存。库自己产生的副文件（``.mtl`` / 贴图 PNG）是真文件，落在同一目录里并在退出时
整目录删除。

非 Linux（本机 Windows / macOS 开发）没有 memfd：``zero_disk=False`` 或平台不支持时退回
``TemporaryDirectory``，行为与改造前完全一致。
"""

from __future__ import annotations

import os
import shutil
import tempfile
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path

from log_ring import log

# ``os.memfd_create`` / ``os.MFD_CLOEXEC`` 只在 Linux 上存在，而类型检查按 pyproject 的
# 3.11 跨平台口径解析：显式取一次再判空，比在每个调用点写 type: ignore 更诚实地表达
# 「这里真的可能不存在」。
_memfd_create = getattr(os, "memfd_create", None)
# linux/memfd.h：MFD_CLOEXEC = 1。不给值时 ffmpeg 会继承一堆无关的 fd。
_MFD_CLOEXEC = 1

ZERO_DISK_ENV = "AIGC_WORKER_ZERO_DISK"
# 符号链接目录：每个链接只占一个 inode，不占 tmpfs 的容量预算。
SHM_ROOT = "/dev/shm/aigc-ephemeral"
# memfd 建不出来的内核（< 3.17）与容器里被 seccomp 拦掉的情况都落到这条。
_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_VALUES = frozenset({"0", "false", "no", "off"})


def zero_disk_enabled() -> bool:
    """读 ``AIGC_WORKER_ZERO_DISK``；未设置时默认开启。非法值只告警一次并回落默认。"""
    raw = str(os.environ.get(ZERO_DISK_ENV, "") or "").strip().lower()
    if not raw:
        return True
    if raw in _TRUE_VALUES:
        return True
    if raw in _FALSE_VALUES:
        return False
    log(f"[ephemeral] WARN {ZERO_DISK_ENV}={raw!r} 无法识别，按默认值 1（开启）处理")
    return True


def warn_if_swap_enabled() -> None:
    """tmpfs / memfd 的页可能被换出到 swap 文件——一行提示，不阻断启动。

    远端容器里 swap 通常不可控（Vast / Salad 由平台决定，Colab 是宿主机 VM），所以这里
    只声明边界：零落盘的承诺是「不写持久卷与可写层」，不是「永不进入 swap 文件」。
    """
    try:
        with open("/proc/swaps", encoding="utf-8") as handle:
            lines = [line for line in handle.read().splitlines()[1:] if line.strip()]
    except OSError:
        return
    if lines and zero_disk_enabled():
        log(
            "[ephemeral] WARN 检测到 swap：零落盘的产物可能被换出到 swap 文件；"
            "需要严格内存驻留时请关闭容器 swap"
        )


def memfd_available() -> bool:
    """探测 ``os.memfd_create``；探测结果缓存，避免每个任务都试一次 syscall。"""
    global _MEMFD_SUPPORTED
    if _MEMFD_SUPPORTED is None:
        _MEMFD_SUPPORTED = False
        if _memfd_create is not None:
            try:
                fd = _memfd_create("aigc-probe", _MFD_CLOEXEC)
            except OSError:
                pass
            else:
                os.close(fd)
                _MEMFD_SUPPORTED = True
    return _MEMFD_SUPPORTED


_MEMFD_SUPPORTED: bool | None = None


def _resolve(zero_disk: bool | None) -> bool:
    return zero_disk_enabled() if zero_disk is None else bool(zero_disk)


class EphemeralFile:
    """一块匿名内存 + 它在子进程里可见的路径。

    ``path`` 是 ``/proc/self/fd/<fd>``：只有继承了 ``fd`` 的进程才能打开它，且每次打开都是
    同一块内存。父进程读回前必须 ``seek(0)``（ffmpeg 写完时文件偏移停在末尾）。
    """

    def __init__(self, fd: int) -> None:
        self.fd = int(fd)
        self.path = f"/proc/self/fd/{self.fd}"

    @property
    def size(self) -> int:
        return int(os.fstat(self.fd).st_size)

    def read_bytes(self) -> bytes:
        """从当前位置读回全部内容；调用方负责先把偏移拨回 0。"""
        os.lseek(self.fd, 0, os.SEEK_SET)
        chunks: list[bytes] = []
        while True:
            chunk = os.read(self.fd, 1 << 20)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks)

    def truncate(self) -> None:
        os.ftruncate(self.fd, 0)
        os.lseek(self.fd, 0, os.SEEK_SET)

    def close(self) -> None:
        try:
            os.close(self.fd)
        except OSError:
            pass


def open_ephemeral_file(suffix: str = "") -> EphemeralFile:
    """建一块匿名内存并返回句柄；调用方必须在 ``finally`` 里 ``close()``。

    ``suffix`` 只用于错误消息与排障，不进入任何真实路径（memfd 没有文件名）。
    """
    if not memfd_available():
        raise OSError(f"当前平台没有 memfd_create，无法在 {suffix or '临时文件'} 上零落盘")
    assert _memfd_create is not None
    fd = _memfd_create(f"aigc{suffix}", _MFD_CLOEXEC)
    return EphemeralFile(fd)


@contextmanager
def ephemeral_file(suffix: str = "", *, zero_disk: bool | None = None) -> Generator[EphemeralFile]:
    """``with`` 块内可用，退出时关闭 fd（匿名内存随之回收）。"""
    if not _resolve(zero_disk) or not memfd_available():
        raise RuntimeError("ephemeral_file 只在 zero_disk + memfd 可用时使用；否则走 tempfile")
    handle = open_ephemeral_file(suffix)
    try:
        yield handle
    finally:
        handle.close()


class EphemeralDir:
    """带扩展名的临时路径：目录只放符号链接，内容都在 memfd 里。

    ``work / "shape.glb"`` 首次访问时创建一个 memfd 与指向它的符号链接；同一个名字重复访问
    返回同一个 Path（已写入的内容不会丢）。

    ``memory=False`` 时退回普通文件（非 Linux / 显式关掉零落盘）：调用点的代码不用分叉，
    只是文件真的落在磁盘上。
    """

    def __init__(self, root: Path, *, memory: bool = True) -> None:
        self.root = root
        self.memory = memory
        self._files: dict[str, EphemeralFile] = {}

    def __truediv__(self, name: str) -> Path:
        return self.path(name)

    def path(self, name: str) -> Path:
        clean = str(name).lstrip("/")
        if not clean or clean in (".", "..") or "/" in clean or "\\" in clean:
            raise ValueError(f"临时文件名非法：{name!r}")
        target = self.root / clean
        if not self.memory:
            return target
        if clean not in self._files:
            handle = open_ephemeral_file(Path(clean).suffix)
            try:
                os.symlink(handle.path, target)
            except OSError:
                handle.close()
                raise
            self._files[clean] = handle
        return target

    def write_bytes(self, name: str, data: bytes) -> Path:
        """小副文件（``.mtl`` / 配置）直接写在目录里；它们本来就只有几 KB。"""
        target = self.root / str(name).lstrip("/")
        target.write_bytes(data)
        return target

    def read_bytes(self, name: str) -> bytes:
        handle = self._files.get(str(name).lstrip("/"))
        if handle is not None:
            return handle.read_bytes()
        return (self.root / str(name).lstrip("/")).read_bytes()

    def fds(self) -> tuple[int, ...]:
        return tuple(handle.fd for handle in self._files.values())

    def close(self) -> None:
        for handle in self._files.values():
            handle.close()
        self._files.clear()
        shutil.rmtree(self.root, ignore_errors=True)


def _shm_parent() -> Path:
    """符号链接目录的父目录：优先 tmpfs，退到系统临时目录（只放链接，仍是零数据）。"""
    candidate = Path(SHM_ROOT)
    try:
        candidate.mkdir(parents=True, exist_ok=True, mode=0o700)
    except OSError:
        fallback = Path(tempfile.gettempdir()) / "aigc-ephemeral"
        fallback.mkdir(parents=True, exist_ok=True, mode=0o700)
        return fallback
    return candidate


_WARNED_PLATFORM_FALLBACK = False


def warn_platform_fallback() -> None:
    """非 Linux / 无 memfd 时回退真实临时目录：只提示一次，不静默。

    威胁模型是远端 Linux 容器。Windows / macOS 开发机上没有 memfd，此时临时文件落在本机
    磁盘——这是开发者自己的机器，不是租来的算力；但用户必须能在日志里看见这条边界。
    """
    global _WARNED_PLATFORM_FALLBACK
    if _WARNED_PLATFORM_FALLBACK:
        return
    _WARNED_PLATFORM_FALLBACK = True
    log(
        f"[ephemeral] WARN {ZERO_DISK_ENV} 开启但当前平台没有 memfd_create："
        "临时文件回退到系统临时目录（仅限本机开发，勿用于远端算力）"
    )


@contextmanager
def ephemeral_dir(
    prefix: str,
    *,
    zero_disk: bool | None = None,
    min_free_bytes: int = 0,
) -> Generator[EphemeralDir]:
    """``with ephemeral_dir("aigc-mesh3d-pbr-") as work:`` 得到带扩展名的临时路径。

    ``min_free_bytes`` 只对真文件（库自己写的副文件）有意义：memfd 的内容不占 tmpfs 配额，
    但贴图 PNG 会落在同一个目录里。空间不足时抛出带可执行提示的错误，绝不静默回退到
    物理盘——那样等于把「零落盘」悄悄关掉。
    """
    if not _resolve(zero_disk):
        with tempfile.TemporaryDirectory(prefix=prefix) as fallback:
            yield EphemeralDir(Path(fallback), memory=False)
        return
    if not memfd_available():
        warn_platform_fallback()
        with tempfile.TemporaryDirectory(prefix=prefix) as fallback:
            yield EphemeralDir(Path(fallback), memory=False)
        return
    parent = _shm_parent()
    if min_free_bytes > 0:
        try:
            free = shutil.disk_usage(str(parent)).free
        except OSError:
            free = 0
        if free < int(min_free_bytes):
            raise OSError(
                f"{parent} 可用空间不足（{free // 1048576} MB < {int(min_free_bytes) // 1048576} MB）："
                "容器需要调大 --shm-size，或显式设置 AIGC_WORKER_ZERO_DISK=0"
            )
    root = Path(tempfile.mkdtemp(prefix=prefix, dir=str(parent)))
    directory = EphemeralDir(root)
    try:
        yield directory
    finally:
        directory.close()
