"""模型加载策略的公共骨架：加载上下文、预挂载前置与 keep_set 推导。

为什么单独成模块：``LoadContext`` 是 daemon 与策略实现之间的唯一契约。策略只认
``ctx.cache`` / ``ctx.log`` / ``ctx.error_cls`` / ``ctx.request_error_cls`` /
``ctx.release_gpu`` 五个入口，不 import daemon、也不读模块级全局——所以同一份策略能被
两条路径复用：

- daemon 的完整加载（预挂载解析 → 磁盘预检 → 预下载 → 构建）；
- ``pipeline_loader.load_diffusers_pipeline`` 的"权重已下载、只要构建"路径
  （``tools/payload/verify-model.py`` 用，见 ``DiffusersLoader.construct``）。

依赖：仅 ``cache_ops`` 的纯函数与标准库；torch / diffusers 一律在方法内延迟导入，
保证打包后模块顶层不会早引重库（架构规格 §5.1）。
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading

from worker.text import opaque
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from cache_ops import pipeline_repos

HASH_CACHE_ENV = "AIGC_WORKER_HASH_CACHE"
HASH_CACHE_VERSION = 1
HASH_CACHE_MAX_ENTRIES = 4096
DEFAULT_HASH_CACHE_PATH = Path(tempfile.gettempdir()) / "aigc-worker-file-hashes.json"


def _file_identity(path: Path) -> dict:
    """Small, comparable identity record for a regular file.

    ``st_ino`` is not available on every filesystem/Windows shim.  When it is
    missing (or reported as zero) we fall back to path + mtime + size plus
    ctime, which still invalidates on ordinary replacements and rewrites.  A
    file whose metadata is unchanged through an in-place write cannot be
    distinguished by this cache; that is the same contract as the local-gpu
    plan index and is why callers re-stat before/after hashing.
    """
    stat = path.stat()
    inode = getattr(stat, "st_ino", None)
    inode = inode if isinstance(inode, int) and inode != 0 else None
    device = getattr(stat, "st_dev", None)
    device = device if isinstance(device, int) else None
    size = int(stat.st_size)
    mtime_ns = getattr(stat, "st_mtime_ns", None)
    if mtime_ns is None:
        mtime_ns = int(getattr(stat, "st_mtime", 0) * 1_000_000_000)
    record = {
        "path": os.path.abspath(str(path)),
        "size": size,
        "mtime_ns": int(mtime_ns),
        "dev": device,
        "ino": inode,
    }
    if inode is None:
        ctime_ns = getattr(stat, "st_ctime_ns", None)
        if ctime_ns is None:
            ctime_ns = int(getattr(stat, "st_ctime", 0) * 1_000_000_000)
        record["ctime_ns"] = int(ctime_ns)
    return record


class FileHashCache:
    """In-memory + small persisted SHA-256 index keyed by file identity.

    Only digests (not file contents) are stored.  Cache hits require every
    identity field to match, so replacing a file, changing its size, or touching
    its mtime can never return the previous digest.  Persistence is best effort:
    a read-only work dir or corrupt index degrades to an in-memory cache.
    """

    def __init__(
        self,
        path: str | os.PathLike[str] | None = None,
        *,
        max_entries: int = HASH_CACHE_MAX_ENTRIES,
    ) -> None:
        if path is None:
            path = os.environ.get(HASH_CACHE_ENV) or DEFAULT_HASH_CACHE_PATH
        self.path = Path(path).expanduser()
        self.max_entries = max(1, int(max_entries))
        self._entries: dict[str, dict] = {}
        self._lock = threading.RLock()
        self._loaded = False
        self.hits = 0
        self.misses = 0

    @staticmethod
    def _key(path: str) -> str:
        return os.path.abspath(path)

    @staticmethod
    def _matches(entry: dict, current: dict) -> bool:
        return all(entry.get(field) == value for field, value in current.items())

    def _load(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        try:
            document = json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(document, dict) or document.get("version") != HASH_CACHE_VERSION:
            return
        rows = document.get("entries")
        if not isinstance(rows, list):
            return
        for row in rows[-self.max_entries :]:
            if not isinstance(row, dict):
                continue
            path = row.get("path")
            digest = row.get("digest")
            if not isinstance(path, str) or not isinstance(digest, str) or len(digest) != 64:
                continue
            entry = {
                key: row.get(key)
                for key in ("path", "size", "mtime_ns", "dev", "ino", "ctime_ns")
                if key in row
            }
            self._entries[self._key(path)] = {"identity": entry, "digest": digest.lower()}

    def _persist(self) -> None:
        rows = []
        for key, item in self._entries.items():
            row = dict(item["identity"])
            row["path"] = key
            row["digest"] = item["digest"]
            rows.append(row)
        document = {"version": HASH_CACHE_VERSION, "entries": rows[-self.max_entries :]}
        temporary = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.path.with_name(
                f"{self.path.name}.tmp-{os.getpid()}-{threading.get_ident()}"
            )
            temporary.write_text(
                json.dumps(document, ensure_ascii=False, separators=(",", ":")),
                encoding="utf-8",
            )
            os.replace(temporary, self.path)
        except Exception:
            if temporary is not None:
                try:
                    temporary.unlink(missing_ok=True)
                except Exception:
                    pass

    def cached_sha256(self, path: str | os.PathLike[str]) -> str:
        """Return a SHA-256 digest, reusing it only for the exact file identity."""
        absolute = self._key(str(path))
        current = _file_identity(Path(absolute))
        with self._lock:
            self._load()
            cached = self._entries.get(absolute)
            if cached is not None and self._matches(cached["identity"], current):
                self.hits += 1
                return cached["digest"]
            self.misses += 1
        digest = _hash_file_sha256(Path(absolute))
        after = _file_identity(Path(absolute))
        if after != current:
            # The file changed while hashing.  Retry once with the new snapshot;
            # never cache a digest that may describe a mixture of both versions.
            current = after
            digest = _hash_file_sha256(Path(absolute))
            after = _file_identity(Path(absolute))
            if after != current:
                raise RuntimeError(f"文件在计算 SHA-256 时持续变化：{absolute}")
        with self._lock:
            self._entries.pop(absolute, None)
            self._entries[absolute] = {"identity": after, "digest": digest}
            while len(self._entries) > self.max_entries:
                self._entries.pop(next(iter(self._entries)))
            self._persist()
        return digest

    def clear(self, *, persist: bool = False) -> None:
        """Drop the index (tests / diagnostics)."""
        with self._lock:
            self._entries.clear()
            self._loaded = True
            if persist:
                self._persist()


def _hash_file_sha256(path: Path, *, chunk_size: int = 8 * 1024 * 1024) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(chunk_size), b""):
            digest.update(chunk)
    return digest.hexdigest()


_FILE_HASH_CACHE = FileHashCache()


def cached_file_sha256(path: str | os.PathLike[str], *, cache: FileHashCache | None = None) -> str:
    """Module-level SHA-256 helper used by fixed-plan verification."""
    return (cache or _FILE_HASH_CACHE).cached_sha256(path)


@dataclass
class LoadContext:
    """一次加载所需的协作者。

    每次 ``build`` 时现取（不是模块级单例）：``cache`` / ``release_gpu`` 都指向 daemon 的
    模块全局，单测 ``mock.patch.object(d, "free_cuda_cache")`` 之后必须立刻生效。
    """

    cache: Any
    log: Callable[..., object]
    error_cls: type[Exception]
    request_error_cls: type[Exception]
    release_gpu: Callable[[], None]


class ModelLoader:
    """模型家族策略：声明名字 / 垫图与局部重绘能力 / 依赖仓库 / 如何构建管线。

    子类只覆写有差异的部分。``name`` 必须与请求里的 ``pipeline.loader`` 完全一致——它同时
    是白名单文本、img2img / inpaint 判定的键与 ``loaded`` 标识的前缀。
    """

    name = ""
    supports_img2img = False
    # 局部重绘（inpaint）能力：首期只对 SDXL 家族开放。它与 supports_img2img 相互独立
    # （能垫图的家族不一定能局部重绘），提交期各查各的白名单，见 reference_codec。
    supports_inpaint = False
    # 模型原生参考生图能力（阶段十五 Phase C1）：基础管线直接接收 `image=[PIL...]` 条件，
    # 宽高仍由请求决定，没有 strength / 蒙版语义。与 supports_img2img 是两条不同请求形状，
    # 提交期白名单见 reference_codec.parse_reference_images。
    supports_reference = False
    # SDXL ControlNet Union 结构控制（Phase 1）：只有 SDXL 家族开启。
    supports_control = False
    # Whether an inactive full-CUDA base may be parked in CPU RAM by the
    # daemon's one-entry cache.  Non-diffusers runtimes own their own caches.
    supports_base_ram_cache = False

    def apply_accel(self, pipe, spec: dict, *, log=print):  # noqa: ANN001, ANN201
        """应用模型资产 ``pipeline.accel`` 里的推理加速开关；默认无操作。

        只有 diffusers 家族（``DiffusersLoader``）有可切换的 VAE / UNet 组件；
        其它运行时（anima）保持原样。``accel`` 缺省时实现方必须**不做任何事**，
        保证旧资产 / 旧请求的代码路径逐字不变。
        """
        return pipe

    def required_repos(self, spec: dict) -> list[str]:
        """该 spec 依赖的 HF 仓库（切模型 keep_set 用）。

        默认按字段递归扫描；扫描覆盖不到的家族（例如运行时自己拼仓库名的 loader）覆写本方法
        **追加**仓库即可。只增不减是硬约束：漏一个仓库会让清理闸门把还要用的权重删掉。
        """
        return pipeline_repos(spec)

    def load(self, spec: dict, ctx: LoadContext):  # noqa: ANN201 - 返回 diffusers pipe 或 anima 运行时
        raise NotImplementedError(f"{type(self).__name__} 未实现 load()")

    def switch_adapters(self, pipe, spec: dict, ctx: LoadContext) -> bool:  # noqa: ANN001
        """Switch LoRA/style adapters without rebuilding the base (default: no).

        Non-diffusers runtimes report ``False`` so the daemon does a normal
        reload instead of pretending a partial switch succeeded.
        """
        return False

    # ---- 各家族共用的前置 ----

    def prepare_base(self, spec: dict, ctx: LoadContext) -> str:
        """预挂载解析 → 磁盘预检 → 预下载；返回实际加载源（本地目录或 repo id）。

        anima 只借用"预检 + 预下载"的副作用，不使用返回值：它的资产由
        ``ctx.cache.anima_local_assets()`` 按文件逐个解析，base 不是 diffusers 目录。
        """
        from hub_download import active_model_source, hub_snapshot_download

        base = str(spec.get("base") or "")
        if spec.get("maintainedPlan") is not None:
            return self.prepare_maintained_base(spec, ctx)
        local_base = ctx.cache.resolve_local_model(base)
        ctx.cache.ensure_disk_capacity(spec)
        downloaded = None
        if local_base:
            ctx.log(f"[load] 使用预挂载权重加载底座：{base} → {local_base}")
        elif isinstance(spec.get("downloads"), list) and spec.get("downloads"):
            downloaded = ctx.cache.prefetch_spec(spec)
            if active_model_source() == "modelscope" and not (isinstance(downloaded, str) and downloaded):
                base_entry = next((item for item in spec["downloads"] if item.get("repo") == base and item.get("allowPatterns")), None)
                if base_entry:
                    downloaded = hub_snapshot_download(base, allow_patterns=base_entry["allowPatterns"], revision=base_entry.get("revision"), log=ctx.log)
        else:
            downloaded = ctx.cache.prefetch_weights(base, spec.get("allowPatterns"))
        if not local_base and active_model_source() == "modelscope" and isinstance(downloaded, str) and downloaded:
            return downloaded
        return local_base or base

    def prepare_maintained_base(self, spec: dict, ctx: LoadContext) -> str:
        """Resolve the exact snapshot, verify every file, then load locally.

        Pinned execution never falls back to a mutable repo or an unverified
        mounted directory. Legacy loading above remains unchanged.
        """
        import hashlib
        import importlib.metadata
        import re
        from pathlib import Path, PurePosixPath
        from hub_download import hub_snapshot_download

        manifest = spec["maintainedPlan"]
        if not isinstance(manifest, dict) or manifest.get("engine") != "diffusers":
            raise ctx.request_error_cls("无效的固定执行方案")
        actual = importlib.metadata.version("diffusers")
        if actual != manifest.get("version"):
            raise ctx.error_cls(f"执行方案需要 diffusers {manifest.get('version')}，当前 {actual}")
        import torch
        gpu = manifest.get("gpu") or {}
        if not torch.cuda.is_available() or torch.cuda.device_count() < gpu.get("count", 1):
            raise ctx.error_cls("实际 CUDA GPU 数量不满足固定执行方案，未开始下载")
        repo, revision, files = manifest.get("repo"), manifest.get("revision"), manifest.get("files")
        if repo != spec.get("base") or not isinstance(revision, str) or not re.fullmatch(r"[a-f0-9]{40}", revision) or not isinstance(files, list) or not files:
            raise ctx.request_error_cls("固定执行方案缺少仓库版本或文件清单")
        paths = []
        for file in files:
            name = file.get("path", "") if isinstance(file, dict) else ""
            path = PurePosixPath(name)
            if not name or path.is_absolute() or ".." in path.parts or "\\" in name or ":" in name:
                raise ctx.request_error_cls("固定执行方案包含非法文件路径")
            algorithm = file.get("hash", {}).get("algorithm")
            value = file.get("hash", {}).get("value")
            size = file.get("bytes")
            length = 64 if algorithm == "sha256" else 40 if algorithm == "git-sha1" else 0
            if not length or not isinstance(value, str) or not re.fullmatch(rf"[a-f0-9]{{{length}}}", value) or type(size) is not int or size < 0:
                raise ctx.request_error_cls("固定执行方案包含非法文件摘要")
            paths.append(name)
        local = ctx.cache.resolve_local_model(repo)
        if not local:
            ctx.cache.ensure_disk_capacity(spec)
            local = hub_snapshot_download(repo, revision=revision, allow_patterns=paths, log=ctx.log)
        root = Path(local).resolve()
        for file in files:
            # HF snapshot files are symlinks to ../../blobs. Manifest names were
            # checked above; reading those immutable blobs is intentional.
            path = root / file["path"]
            ctx.log(f"[plan] 校验固定文件 {opaque(file['path'])}（{file['bytes']} bytes）")
            if not path.is_file() or path.stat().st_size != file.get("bytes"):
                raise ctx.error_cls(f"固定执行方案文件不完整：{file['path']}")
            algorithm = file.get("hash", {}).get("algorithm")
            if algorithm not in ("sha256", "git-sha1"):
                raise ctx.request_error_cls("固定执行方案包含未知哈希算法")
            if algorithm == "sha256":
                actual = cached_file_sha256(path)
            else:
                digest = hashlib.sha1()
                digest.update(f"blob {file['bytes']}\0".encode())
                with path.open("rb") as stream:
                    for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b""):
                        digest.update(chunk)
                actual = digest.hexdigest()
            if actual != file["hash"].get("value"):
                raise ctx.error_cls(f"固定执行方案文件校验失败：{file['path']}")
        ctx.log(f"[plan] 固定快照校验通过：{repo}@{revision}，{len(files)} 个文件")
        return str(root)

    def local_quantized_weight(self, spec: dict, ctx: LoadContext) -> str | None:
        """预挂载命中时返回 ``pipeline.quantization.transformer`` 的本地文件。"""
        quantization = spec.get("quantization")
        if not isinstance(quantization, dict):
            return None
        components = quantization.get("components")
        transformer = components.get("transformer") if isinstance(components, dict) else None
        if not isinstance(transformer, dict):
            return None
        return ctx.cache.resolve_local_weight(
            str(transformer.get("repo") or ""), str(transformer.get("file") or "")
        )
