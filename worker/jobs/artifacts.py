"""二进制产物落盘：``result_mode=binary`` 时把 PNG / GLB 从结果里搬到临时目录。

为什么不让 ``/job`` 继续回 base64：大图（2560² PNG 约 7~10 MB）经 JSON + base64
会放大 33%，隧道/代理上还要整体缓冲一次；``/artifact`` 支持 Range 续传与 sha256
校验，视频/3D 时代也不用再改协议。3D 的 ``.glb`` 通常 5–30 MB，内联更不可接受。

生命周期（协议 §3.3）：
1. 任务结束后把每个结果里的 base64 载荷（``image_b64`` / ``glb_b64``）解码写进
   ``<root>/<job_id>/<index>.<ext>``；
2. ``/job`` 的 results 只保留元数据（``index/bytes/sha256/media_type`` + 原有尺寸字段）；
3. ``/artifact?id=&index=`` 读取文件并支持单段 Range；
4. JobStore 淘汰任务时删除对应目录；进程退出时清理整棵根目录。

安全：``<root>`` 只放本轮进程产生的临时文件；读取时二次校验路径必须落在根目录内，
``index`` 必须是已登记的结果序号，``artifact_file`` 只接受单段文件名（不接受分隔符）。
"""

from __future__ import annotations

import base64
import hashlib
import os
import shutil
import tempfile

# 可用环境变量覆盖（Docker 里挂 tmpfs 卷时用）；默认放系统临时目录，容器退出即丢。
ARTIFACT_DIR_ENV = "AIGC_WORKER_ARTIFACT_DIR"
ARTIFACT_ROOT_NAME = "aigc-worker-artifacts"
MEDIA_TYPE_PNG = "image/png"
# 图生 3D（M4.4a）的产物类型：二进制 glTF 容器，扩展名 .glb。
MEDIA_TYPE_GLTF = "model/gltf-binary"
# 自托管开源视频（tool=video）的产物类型：标准 H.264/yuv420p MP4 容器。
MEDIA_TYPE_MP4 = "video/mp4"
# 结果字段 → (扩展名, 媒体类型)：新增二进制产物类型只需在这里登记一行。
PAYLOAD_KINDS = {
    "image_b64": ("png", MEDIA_TYPE_PNG),
    "glb_b64": ("glb", MEDIA_TYPE_GLTF),
    "video_b64": ("mp4", MEDIA_TYPE_MP4),
}
# 原始字节直写字段 → (扩展名, 媒体类型, inline 回退 base64 字段名)：
# 3D (.glb) 与视频 (.mp4) 在 binary 模式下直接写盘，零 base64 内存放大。
RAW_BYTES_KINDS = {
    "glb_bytes": ("glb", MEDIA_TYPE_GLTF, "glb_b64"),
    "video_bytes": ("mp4", MEDIA_TYPE_MP4, "video_b64"),
}
# 与 JobStore 的 TTL 一致：产物只在任务记录存活期间可下载。
ARTIFACT_INDEX_MAX = 32
# 本进程创建过的任务目录：退出清理只删自己建的，避免同一台机器上多个 Worker
# （私有 Worker + 本机 GPU）互相清掉对方的产物。
_CREATED_DIRS: set[str] = set()


def artifact_root() -> str:
    override = str(os.environ.get(ARTIFACT_DIR_ENV) or "").strip()
    return override or os.path.join(tempfile.gettempdir(), ARTIFACT_ROOT_NAME)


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


def materialize_results(job, results: list[dict]) -> list[dict]:  # noqa: ANN001
    """按 job.result_mode 处理结果：binary 落盘并返回元数据，inline 原样返回。

    只在任务收尾时调用一次（部分进度仍是 base64，Host 在 done 之前不读 results）。
    载荷按 ``PAYLOAD_KINDS`` 识别（图片 ``image_b64`` / 网格 ``glb_b64``），扩展名与
    ``media_type`` 随之确定。单张写盘失败不拖垮整批：该张保留原始 base64 并标记
    ``artifactError``，其它张仍按二进制交付；Host 会按「无 sha256」回退成 inline 解码。
    """
    mode = str(getattr(job, "result_mode", "inline") or "inline")
    # 3D 与视频执行器直接交出原始字节：binary 模式零 base64 往返，inline 模式按需编码回退。
    if mode != "binary":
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
    if not results:
        return results
    directory = artifact_dir_of(job)
    output: list[dict] = []
    for index, item in enumerate(results):
        if not isinstance(item, dict):
            output.append(item)
            continue
        field = ""
        encoded = ""
        raw: bytes | bytearray | None = None
        for raw_name in RAW_BYTES_KINDS:
            candidate = item.get(raw_name)
            if isinstance(candidate, (bytes, bytearray)) and candidate:
                field = raw_name
                raw = candidate
                break
        for name in PAYLOAD_KINDS:
            value = item.get(name)
            if not field and isinstance(value, str) and value:
                field, encoded = name, value
                break
        if not field:
            # 已经是元数据（例如重复调用）或异常条目：原样保留，幂等。
            output.append(item)
            continue
        if field in RAW_BYTES_KINDS:
            extension, media_type, fallback_b64_field = RAW_BYTES_KINDS[field]
        else:
            extension, media_type = PAYLOAD_KINDS[field]
            fallback_b64_field = ""
        name = f"{index}.{extension}"
        try:
            data: bytes = (
                bytes(raw)
                if raw is not None
                else base64.b64decode(encoded or "", validate=True)
            )
            _write_bytes(os.path.join(directory, name), data)
        except Exception as exc:  # noqa: BLE001 - 单张失败不影响同批其它张
            fallback = dict(item)
            if raw is not None and fallback_b64_field:
                fallback.pop(field, None)
                fallback[fallback_b64_field] = base64.b64encode(bytes(raw)).decode("ascii")
            fallback["artifactError"] = f"{type(exc).__name__}: {exc}"
            output.append(fallback)
            continue
        meta = {key: value for key, value in item.items() if key != field}
        meta.update(
            {
                "index": index,
                "bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
                "media_type": media_type,
                # 读取端按它拼文件名：不同结果类型的扩展名不同（png / glb）。
                "artifact_file": name,
            }
        )
        output.append(meta)
    job.artifact_dir = directory
    _CREATED_DIRS.add(os.path.realpath(directory))
    return output


def artifact_file(job, index) -> dict | None:  # noqa: ANN001
    """读取一份产物；未启用 binary / 序号越界 / 文件缺失都返回 None（HTTP 层回 404）。"""
    directory = str(getattr(job, "artifact_dir", "") or "")
    if not directory:
        return None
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
    return {
        "path": real,
        "bytes": int(item.get("bytes") or size),
        "sha256": str(item.get("sha256")),
        "media_type": str(item.get("media_type") or MEDIA_TYPE_PNG),
    }


def cleanup_job_artifacts(job) -> None:  # noqa: ANN001
    """删除单个任务的产物目录（淘汰 / 失败清理；best-effort）。"""
    directory = str(getattr(job, "artifact_dir", "") or "")
    if not directory:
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
    """进程退出时只清理本进程创建过的任务目录（best-effort）。

    不整棵删根目录：同一台机器可能同时跑私有 Worker 与本机 GPU，两个进程各有各的
    产物；删根目录会把对方的文件一起带走。
    """
    for directory in list(_CREATED_DIRS):
        shutil.rmtree(directory, ignore_errors=True)
        _CREATED_DIRS.discard(directory)
