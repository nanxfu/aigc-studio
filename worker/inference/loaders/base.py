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

from dataclasses import dataclass
from typing import Callable

from cache_ops import pipeline_repos


@dataclass
class LoadContext:
    """一次加载所需的协作者。

    每次 ``build`` 时现取（不是模块级单例）：``cache`` / ``release_gpu`` 都指向 daemon 的
    模块全局，单测 ``mock.patch.object(d, "free_cuda_cache")`` 之后必须立刻生效。
    """

    cache: object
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
            ctx.log(f"[plan] 校验固定文件 {file['path']}（{file['bytes']} bytes）")
            if not path.is_file() or path.stat().st_size != file.get("bytes"):
                raise ctx.error_cls(f"固定执行方案文件不完整：{file['path']}")
            algorithm = file.get("hash", {}).get("algorithm")
            if algorithm not in ("sha256", "git-sha1"):
                raise ctx.request_error_cls("固定执行方案包含未知哈希算法")
            digest = hashlib.sha256() if algorithm == "sha256" else hashlib.sha1()
            if algorithm == "git-sha1":
                digest.update(f"blob {file['bytes']}\0".encode())
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b""):
                    digest.update(chunk)
            if digest.hexdigest() != file["hash"].get("value"):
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
