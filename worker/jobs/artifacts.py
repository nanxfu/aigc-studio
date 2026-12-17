"""二进制产物池：``result_mode=binary`` 时把 PNG / GLB / MP4 放进进程内存。

为什么不让 ``/job`` 继续回 base64：大图（2560² PNG 约 7~10 MB）经 JSON + base64 会放大
33%，隧道/代理上还要整体缓冲一次；``/artifact`` 支持 Range 续传与 sha256 校验，视频/3D
时代也不用再改协议。

**默认不落盘**（``AIGC_WORKER_ZERO_DISK=1``）：远端算力的临时目录是持久卷或容器可写层，
产物写进去就留下了用户 prompt 的像素级痕迹。内存后端把载荷放在 ``bytearray`` 里，Host
校验 sha256 后调 ``DELETE /artifact`` 释放，远端内存立刻归零。``AIGC_WORKER_ARTIFACT_MAX_MB``
（默认 1024）是硬上限：写入前先让 JobStore 清理过期任务，清理后仍放不下就整单失败
``artifact_memory_exhausted``，不做「悄悄少一张」的降级。

生命周期：
1. 任务结束后把每个结果里的载荷（``image_b64`` / ``glb_bytes`` / ``video_bytes`` …）解码进
   ``_POOL``；``/job`` 的 results 只保留元数据（``index/bytes/sha256/media_type``）；
2. ``/artifact?id=&index=`` 从内存切片，Range / ETag 语义与磁盘后端逐字一致；
3. ``DELETE /artifact`` 释放一份或整个任务；JobStore 淘汰任务时 ``on_evict`` 兜底释放，
   进程退出时 ``cleanup_all_artifacts()`` 全清。

**清零而不是交给 GC**：``bytearray`` 被丢弃后堆页仍在进程里，可能被换出或留在 coredump。
``release`` 在引用计数归零时原地写零，再摘除；正在分片传输的读者会先把计数取走，避免
传到一半被清零后算出错误的 sha256。
"""

from __future__ import annotations

import base64
import hashlib
import os
import shutil
import tempfile
import threading
from dataclasses import dataclass, field

from log_ring import log
from worker.errors import ArtifactMemoryError
from worker.infra.ephemeral import zero_disk_enabled

# 可用环境变量覆盖（Docker 里挂 tmpfs 卷时用）；默认放系统临时目录，容器退出即丢。
ARTIFACT_DIR_ENV = "AIGC_WORKER_ARTIFACT_DIR"
ARTIFACT_MAX_MB_ENV = "AIGC_WORKER_ARTIFACT_MAX_MB"
ARTIFACT_ROOT_NAME = "aigc-worker-artifacts"
DEFAULT_ARTIFACT_MAX_MB = 1024
MEDIA_TYPE_PNG = "image/png"
# 图生 3D（M4.4a）的产物类型：二进制 glTF 容器，扩展名 .glb。
MEDIA_TYPE_GLTF = "model/gltf-binary"
# 单图 3DGS（实验特性）：Niantic SPZ 紧凑高斯容器（.spz）与标准 PLY（.ply）。
MEDIA_TYPE_SPZ = "application/x-spz"
MEDIA_TYPE_PLY = "application/x-ply"
# 自托管开源视频（tool=video）的产物类型：标准 H.264/yuv420p MP4 容器。
MEDIA_TYPE_MP4 = "video/mp4"
# 结果字段 → (扩展名, 媒体类型)：新增二进制产物类型只需在这里登记一行。
PAYLOAD_KINDS = {
    "image_b64": ("png", MEDIA_TYPE_PNG),
    "glb_b64": ("glb", MEDIA_TYPE_GLTF),
    "spz_b64": ("spz", MEDIA_TYPE_SPZ),
    "ply_b64": ("ply", MEDIA_TYPE_PLY),
    "video_b64": ("mp4", MEDIA_TYPE_MP4),
}
# 原始字节直写字段 → (扩展名, 媒体类型, inline 回退 base64 字段名)：
# 3D (.glb/.spz/.ply) 与视频 (.mp4) 在 binary 模式下直接入池，零 base64 内存放大。
RAW_BYTES_KINDS = {
    "glb_bytes": ("glb", MEDIA_TYPE_GLTF, "glb_b64"),
    "spz_bytes": ("spz", MEDIA_TYPE_SPZ, "spz_b64"),
    "ply_bytes": ("ply", MEDIA_TYPE_PLY, "ply_b64"),
    "video_bytes": ("mp4", MEDIA_TYPE_MP4, "video_b64"),
}
# 与 JobStore 的 TTL 一致：产物只在任务记录存活期间可下载。
ARTIFACT_INDEX_MAX = 32
# 本进程创建过的任务目录：退出清理只删自己建的，避免同一台机器上多个 Worker
# （私有 Worker + 本机 GPU）互相清掉对方的产物。磁盘后端专用。
_CREATED_DIRS: set[str] = set()


def artifact_root() -> str:
    override = str(os.environ.get(ARTIFACT_DIR_ENV) or "").strip()
    return override or os.path.join(tempfile.gettempdir(), ARTIFACT_ROOT_NAME)


def artifact_max_bytes() -> int:
    """``AIGC_WORKER_ARTIFACT_MAX_MB`` → 字节；非法值告警并回落默认。"""
    raw = str(os.environ.get(ARTIFACT_MAX_MB_ENV, "") or "").strip()
    if not raw:
        return DEFAULT_ARTIFACT_MAX_MB * 1024 * 1024
    try:
        value = int(float(raw))
    except ValueError:
        log(f"[artifact] WARN {ARTIFACT_MAX_MB_ENV}={raw!r} 不是数字，按 {DEFAULT_ARTIFACT_MAX_MB}MB 处理")
        return DEFAULT_ARTIFACT_MAX_MB * 1024 * 1024
    if value <= 0:
        log(f"[artifact] WARN {ARTIFACT_MAX_MB_ENV}={raw!r} 不是正数，按 {DEFAULT_ARTIFACT_MAX_MB}MB 处理")
        return DEFAULT_ARTIFACT_MAX_MB * 1024 * 1024
    return value * 1024 * 1024


def artifact_backend() -> str:
    """当前生效的产物后端：``memory`` / ``disk``。"""
    return "memory" if zero_disk_enabled() else "disk"


def artifact_dir_of(job) -> str:  # noqa: ANN001
    """单个任务的产物目录（以 job id 命名；job id 已由契约限制为安全字符）。"""
    return os.path.join(artifact_root(), str(getattr(job, "job_id", "") or "unknown"))


def _write_bytes(path: str, data: bytes) -> None:
    """同目录临时文件 + rename，避免 Host 读到半截 PNG。"""
    directory = os.path.dirname(path)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=".artifact-", dir=directory)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp_path, 0o600)
        os.replace(temp_path, path)
    except Exception:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise


# ─────────────────────────────────────────────────────────────────────────────
# 内存后端
#
# 键是 (job_id, index)：job_id 来自契约校验，index 是结果列表下标，两者都不含分隔符。
# ``readers`` 是活跃的 GET 分片循环数量；``release`` 先摘除再等归零，期间新读者拿到 404。
# ``size`` 是入池时的字节数，池占用只在真正清零时扣减——否则下载中的条目会被重复卖出。
# ─────────────────────────────────────────────────────────────────────────────


@dataclass
class _Entry:
    buf: bytearray
    sha256: str
    media_type: str
    size: int
    readers: int = 0
    released: bool = False


@dataclass
class _Pool:
    lock: threading.Lock = field(default_factory=threading.Lock)
    entries: dict[tuple[str, int], _Entry] = field(default_factory=dict)
    # 入池顺序：预算耗尽要回滚整批时按这个顺序倒着清。
    order: list[tuple[str, int]] = field(default_factory=list)
    used_bytes: int = 0


_POOL = _Pool()


def memory_usage_bytes() -> int:
    with _POOL.lock:
        return _POOL.used_bytes


def _clear_entry(entry: _Entry) -> int:
    """原地写零再放行 GC；返回释放的字节数。调用方必须持有 ``_POOL.lock``。"""
    size = entry.size
    if entry.buf:
        entry.buf[:] = b"\x00" * len(entry.buf)
    entry.buf.clear()
    entry.released = True
    return size


def _purge_locked(key: tuple[str, int]) -> int:
    """摘除并清零一条；仍有活跃读者时只摘除，归零时由读者自己收尾。"""
    entry = _POOL.entries.pop(key, None)
    if entry is None:
        return 0
    try:
        _POOL.order.remove(key)
    except ValueError:
        pass
    if entry.readers > 0:
        entry.released = True
        return 0
    freed = _clear_entry(entry)
    _POOL.used_bytes -= freed
    return freed


def release_artifact(job_id: str, index: int) -> bool:
    """释放单份产物；不存在或已释放返回 False（HTTP 层据此回 ``released: false``）。"""
    key = (str(job_id), int(index))
    with _POOL.lock:
        if key not in _POOL.entries:
            return False
        _purge_locked(key)
        return True


def release_job_artifacts(job_id: str) -> int:
    """释放整个任务的全部产物，返回释放份数（``DELETE /artifact?id=`` 用）。"""
    prefix = str(job_id)
    with _POOL.lock:
        keys = [key for key in _POOL.entries if key[0] == prefix]
        for key in keys:
            _purge_locked(key)
        return len(keys)


@dataclass
class _EntryReader:
    """一次 GET 的读句柄：离开 ``with`` 时把读者计数交还，必要时补做清零。"""

    entry: _Entry

    def __enter__(self) -> _EntryReader:
        return self

    def __exit__(self, *exc_info) -> None:  # noqa: ANN002
        with _POOL.lock:
            self.entry.readers -= 1
            if self.entry.released and self.entry.readers == 0:
                freed = _clear_entry(self.entry)
                _POOL.used_bytes -= freed


def acquire_artifact(job_id: str, index: int) -> tuple[_ReaderView, _EntryReader] | None:
    """取一份内存产物的只读视图并把读者计数 +1；未命中返回 None。"""
    key = (str(job_id), int(index))
    with _POOL.lock:
        entry = _POOL.entries.get(key)
        if entry is None or entry.released:
            return None
        entry.readers += 1
    view = _ReaderView(entry.buf, entry.sha256, entry.media_type, entry.size)
    return view, _EntryReader(entry)


@dataclass(frozen=True)
class _ReaderView:
    buf: bytearray
    sha256: str
    media_type: str
    size: int


def materialize_results(job, results: list[dict], *, prune=None) -> list[dict]:  # noqa: ANN001, ANN003
    """按 job.result_mode 处理结果：binary 入池并返回元数据，inline 原样返回。

    ``prune`` 是 JobStore 的过期清理回调（``lambda: JOB_STORE.prune()``）。预算不足时先调用
    一次：已过 TTL 的任务会释放它们占着的内存，往往正好腾出这次要的位置。清完仍不够才
    失败——整单失败而不是降级 inline，因为 inline 比原始字节大 33%，在内存紧张时是加重。
    """
    mode = str(getattr(job, "result_mode", "inline") or "inline")
    if mode != "binary":
        return _inline_results(results)
    if not results:
        return results
    backend = artifact_backend()
    directory = artifact_dir_of(job) if backend == "disk" else ""
    output: list[dict] = []
    written: list[tuple[str, int]] = []
    job_id = str(getattr(job, "job_id", "") or "unknown")
    for index, item in enumerate(results):
        if not isinstance(item, dict):
            output.append(item)
            continue
        field, data = _decode_payload(item)
        if field is None:
            # 已经是元数据（例如重复调用）或异常条目：原样保留，幂等。
            output.append(item)
            continue
        extension, media_type = _kind_of(field)
        name = f"{index}.{extension}"
        if backend == "memory":
            try:
                _put_memory(job_id, index, data, media_type, prune=prune)
            except ArtifactMemoryError:
                _rollback(written)
                raise
            written.append((job_id, index))
        else:
            _write_bytes(os.path.join(directory, name), data)
        meta = {key: value for key, value in item.items() if key != field}
        meta.update(
            {
                "index": index,
                "bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
                "media_type": media_type,
                # 读取端按它拼文件名：不同结果类型的扩展名不同（png / glb / mp4）。
                "artifact_file": name,
            }
        )
        output.append(meta)
    if backend == "disk":
        job.artifact_dir = directory
        _CREATED_DIRS.add(os.path.realpath(directory))
    return output


def _rollback(written: list[tuple[str, int]]) -> None:
    """整单失败时把本批已入池的产物一并清零，避免半个 job 占着预算。"""
    with _POOL.lock:
        for key in reversed(written):
            _purge_locked(key)


def _put_memory(job_id: str, index: int, data: bytes, media_type: str, *, prune=None) -> None:  # noqa: ANN001
    key = (job_id, int(index))
    size = len(data)
    budget = artifact_max_bytes()
    if size > budget:
        raise ArtifactMemoryError(
            f"单份产物 {size // 1048576}MB 超过池上限 {budget // 1048576}MB（{ARTIFACT_MAX_MB_ENV}）"
        )
    if not _try_reserve(key, size, budget):
        # prune 会拿 JOB_LOCK，而 on_evict 的回调又要拿 _POOL.lock：必须先放锁再清理，
        # 否则与 JOB_LOCK → _POOL.lock 的唯一方向相反。
        if prune is None:
            raise ArtifactMemoryError(_budget_message(size, budget))
        try:
            prune()
        except Exception as exc:  # noqa: BLE001 - 清理失败不该掩盖真正的写入
            log(f"[artifact] WARN 过期任务清理失败：{type(exc).__name__}")
        if not _try_reserve(key, size, budget):
            raise ArtifactMemoryError(_budget_message(size, budget))
    entry = _Entry(
        buf=bytearray(data),
        sha256=hashlib.sha256(data).hexdigest(),
        media_type=media_type,
        size=size,
    )
    with _POOL.lock:
        _POOL.entries[key] = entry
        _POOL.order.append(key)


def _try_reserve(key: tuple[str, int], size: int, budget: int) -> bool:
    """放得下就占额度并返回 True；放不下返回 False（不抛异常，让调用方去 prune）。

    同键重写（幂等重入）按「先扣旧、再加新」核算，但只有确认放得下才真的摘除旧条目：
    放不下时保留旧数据，避免一次失败的写入把已好的产物弄丢。
    """
    with _POOL.lock:
        existing = _POOL.entries.get(key)
        reclaimed = int(existing.size) if existing is not None else 0
        if _POOL.used_bytes - reclaimed + size > budget:
            return False
        if existing is not None:
            _purge_locked(key)
        _POOL.used_bytes += size
        return True


def _budget_message(size: int, budget: int) -> str:
    with _POOL.lock:
        used = _POOL.used_bytes
    return (
        f"产物池已用 {used // 1048576}MB，再加 {size // 1048576}MB 超过上限 "
        f"{budget // 1048576}MB（{ARTIFACT_MAX_MB_ENV}）"
    )


def _kind_of(field: str) -> tuple[str, str]:
    if field in RAW_BYTES_KINDS:
        extension, media_type, _ = RAW_BYTES_KINDS[field]
        return extension, media_type
    return PAYLOAD_KINDS[field]


def _decode_payload(item: dict) -> tuple[str | None, bytes]:
    """从结果条目里取出载荷：原始字节优先，其次 base64。"""
    for raw_name in RAW_BYTES_KINDS:
        candidate = item.get(raw_name)
        if isinstance(candidate, (bytes, bytearray)) and candidate:
            return raw_name, bytes(candidate)
    for name in PAYLOAD_KINDS:
        value = item.get(name)
        if isinstance(value, str) and value:
            return name, base64.b64decode(value, validate=True)
    return None, b""


def _inline_results(results: list[dict]) -> list[dict]:
    """非 binary 模式：只把原始字节编码回 base64，其余原样。"""
    converted: list[dict] = []
    for item in results:
        if not isinstance(item, dict):
            converted.append(item)
            continue
        raw_field = next(
            (name for name in RAW_BYTES_KINDS if isinstance(item.get(name), (bytes, bytearray))),
            None,
        )
        if raw_field is None:
            converted.append(item)
            continue
        _, _, b64_field = RAW_BYTES_KINDS[raw_field]
        entry = {key: value for key, value in item.items() if key != raw_field}
        entry[b64_field] = base64.b64encode(bytes(item[raw_field])).decode("ascii")
        converted.append(entry)
    return converted


@dataclass
class ArtifactFile:
    """``artifact_file()`` 的统一返回：内存后端带 ``data``，磁盘后端带 ``path``。"""

    bytes: int
    sha256: str
    media_type: str
    path: str | None = None
    view: _ReaderView | None = None
    reader: _EntryReader | None = None

    def __getitem__(self, key: str):
        return getattr(self, key)

    def get(self, key: str, default=None):  # noqa: ANN001, ANN201
        return getattr(self, key, default)


def artifact_file(job, index) -> ArtifactFile | None:  # noqa: ANN001
    """取一份产物；未启用 binary / 序号越界 / 已释放都返回 None（HTTP 层回 404）。"""
    try:
        position = int(index)
    except (TypeError, ValueError):
        return None
    results = list(getattr(job, "results", []) or [])
    if position < 0 or position >= len(results) or position >= ARTIFACT_INDEX_MAX:
        return None
    item = results[position]
    if not isinstance(item, dict) or not item.get("sha256"):
        return None
    job_id = str(getattr(job, "job_id", "") or "")
    if artifact_backend() == "memory":
        acquired = acquire_artifact(job_id, position)
        if acquired is None:
            return None
        view, reader = acquired
        return ArtifactFile(
            bytes=view.size,
            sha256=view.sha256,
            media_type=view.media_type,
            view=view,
            reader=reader,
        )
    directory = str(getattr(job, "artifact_dir", "") or "")
    if not directory:
        return None
    name = str(item.get("artifact_file") or f"{position}.png")
    # 只接受单段文件名：meta 来自本进程，但读取端仍不拼任何可穿越的路径。
    if name != os.path.basename(name) or name in ("", ".", ".."):
        return None
    path = os.path.join(directory, name)
    root = os.path.realpath(artifact_root())
    real = os.path.realpath(path)
    if not (real == root or real.startswith(root + os.sep)):
        return None
    try:
        size = os.path.getsize(real)
    except OSError:
        return None
    return ArtifactFile(
        path=real,
        bytes=int(item.get("bytes") or size),
        sha256=str(item.get("sha256")),
        media_type=str(item.get("media_type") or MEDIA_TYPE_PNG),
    )


def cleanup_job_artifacts(job) -> None:  # noqa: ANN001
    """淘汰 / 失败清理：内存后端释放整个任务，磁盘后端删除目录（best-effort）。"""
    job_id = str(getattr(job, "job_id", "") or "")
    if job_id and artifact_backend() == "memory":
        released = release_job_artifacts(job_id)
        if released:
            log(f"[artifact] {job_id} 释放 {released} 份内存产物")
    directory = str(getattr(job, "artifact_dir", "") or "")
    if not directory:
        if artifact_backend() == "memory":
            return
        directory = artifact_dir_of(job) if getattr(job, "job_id", None) else ""
    if not directory:
        return
    root = os.path.realpath(artifact_root())
    real = os.path.realpath(directory)
    if not (real == root or real.startswith(root + os.sep)):
        return
    shutil.rmtree(real, ignore_errors=True)
    _CREATED_DIRS.discard(real)


def cleanup_all_artifacts() -> None:
    """进程退出时清空内存池，并只清理本进程创建过的磁盘目录（best-effort）。

    不整棵删磁盘根目录：同一台机器可能同时跑私有 Worker 与本机 GPU，两个进程各有各的
    产物；删根目录会把对方的文件一起带走。
    """
    with _POOL.lock:
        for key in list(_POOL.entries):
            _purge_locked(key)
        _POOL.order.clear()
        _POOL.used_bytes = 0
    for directory in list(_CREATED_DIRS):
        shutil.rmtree(directory, ignore_errors=True)
        _CREATED_DIRS.discard(directory)
