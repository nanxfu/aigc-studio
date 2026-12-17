"""Diffusers 家族加载策略：``sdxl`` / ``sdxl-lora`` / ``flux2`` / ``zimage`` / ``sana-sprint``。

分支体从 ``pipeline_loader.load_diffusers_pipeline`` 的 if/elif 原样搬来（工厂选择、调度器
默认值、LoRA 挂载顺序、``device_map`` 口径都没动），只是把"用哪个工厂 / 要不要 LoRA / 要不要
device_map"变成子类差异。新增一个 diffusers 家族模型 = 新增一个子类 + 注册一行，不再动
if/elif。

``construct()`` 与 ``load()`` 分开是有原因的：``construct`` 只负责"给定已解析的 source 构建
管线"，``tools/payload/verify-model.py`` 自己下载完权重后直接调它（经
``pipeline_loader.load_diffusers_pipeline`` 这个兼容入口）；``load`` 才是 daemon 的完整路径
（预挂载解析 → 磁盘预检 → 预下载 → 构建），错误分类与显存回收也只在这一层。

阶段十六 Phase C 遗留收口及现代模型扩展能力（都不改旧资产路径）：

- ``flux2`` 支持可选 ``pipeline.lora``：预挂载优先 → ``hf_hub_download`` → ``load_lora_weights``，
  可选 ``scale`` 经 ``set_adapters`` 生效（见 :class:`Flux2Loader`）；
- ``pipeline.accel.cache`` 实验性 firstBlock 缓存探针：只对 ``pipe.transformer`` 生效，
  不支持时 WARN 跳过、不阻断出图（见 :func:`_apply_experimental_cache`）；
- 通用 ``pipeline.dtype``（``fp16`` / ``bf16`` / ``fp32``，缺省按家族默认值）与
  ``pipeline.cpuOffload``（``enable_model_cpu_offload()``），适配 Z-Image / Sana-Sprint /
  大显存 FLUX.2 等现代 DiT 架构。

依赖：``pipeline_loader`` 的工厂与调度器实现（扁平导入，与 daemon 共用同一份模块实例）。
"""

from __future__ import annotations

import functools
import gc
import hashlib
import inspect
import math
import os
import struct
import tempfile
import urllib.parse
import urllib.request

from pipeline_loader import apply_scheduler, from_pretrained_with_variant_fallback
from worker.inference.loaders.base import LoadContext, ModelLoader
from worker.inference.policy import gpu_vram_mb, select_offload_strategy
from worker.text import opaque, short

# 推理加速开关的远端镜像（阶段十五 Phase C1 脚手架）：键名必须与 shared/contract.js 的
# PIPELINE_ACCEL_KEYS 一致（daemon 无法 import JS，由 test/check-contract.mjs 校验两边同名）。
# 缺省 / 省略 = 全部关闭，代码路径与改造前逐字一致；只有真机 A/B 数据确认后才写进模型资产。
ACCEL_FLAGS = ("vaeTiling", "vaeSlicing", "channelsLast", "fuseQkv")

# 实验性缓存开关（pipeline.accel.cache）只是真机 A/B 探针：不进 PIPELINE_ACCEL_KEYS，也不写进
# 模型资产（MODEL_ASSET_SPEC §2.4 只登记上面四个稳定开关），失败一律 WARN + 跳过、不阻断出图。
CACHE_TYPES = ("firstBlock",)

# flux2 LoRA 的适配器名固定，便于按名字应用 lora.scale 与排障（PEFT 不传时默认 default_0）。
FLUX2_LORA_ADAPTER = "imagen-flux2-lora"
STYLE_LORA_ADAPTER = "imagen-style"
ACCEL_LORA_ADAPTER = "imagen-acceleration"


def derive_shared_pipeline(factory, base_pipe, **overrides):
    """Reuse components without generic from_pipe's whole-pipeline dtype cast.

    A base can contain an FP32 VAE beside an FP16/BF16 UNet. Casting and then
    restoring the VAE loses precision and allocates temporary tensors. Build
    the same pipeline from its constructor's declared components and config
    instead; constructors register those objects without copying weights.
    """
    components = base_pipe.components
    config = dict(base_pipe.config)
    parameters = inspect.signature(factory.__init__).parameters
    values = {
        name: overrides[name] if name in overrides else components[name] if name in components else config[name]
        for name in parameters
        if name != "self" and (name in overrides or name in components or name in config)
    }
    pipe = factory(**values)
    name = config.get("_name_or_path")
    if name is not None:
        pipe.register_to_config(_name_or_path=name)
    return pipe
ADAPTER_STATE_ATTR = "_imagen_adapter_state"

_REMOTE_LORA_PREFIX = "url:"
_ALLOWED_LORA_HOSTS = (
    "civitai.com",
    "civitai.red",
    "huggingface.co",
    "hf-mirror.com",
    "modelscope.cn",
)


def _is_allowed_lora_url(url: str) -> bool:
    """只放行白名单托管站点的 HTTPS 直链，避免任意 URL SSRF。"""
    try:
        parsed = urllib.parse.urlparse(str(url or "").strip())
        if parsed.scheme != "https" or not parsed.hostname:
            return False
        host = parsed.hostname.lower()
        return any(host == allowed or host.endswith(f".{allowed}") for allowed in _ALLOWED_LORA_HOSTS)
    except Exception:
        return False


_CIVITAI_HOSTS = frozenset({"civitai.com", "www.civitai.com", "civitai.red", "www.civitai.red"})
_HF_HOSTS = frozenset({"huggingface.co", "hf-mirror.com"})
_MAX_SAFETENSORS_HEADER_BYTES = 64 * 1024 * 1024
_REJECTED_CONTENT_TYPES = ("text/html", "application/json", "text/plain")


def _same_auth_family(origin_host: str, target_host: str) -> bool:
    if not origin_host or not target_host:
        return False
    if origin_host in _CIVITAI_HOSTS:
        return target_host in _CIVITAI_HOSTS
    if origin_host in _HF_HOSTS:
        return target_host in _HF_HOSTS
    return origin_host == target_host


class _StripAuthOnCrossHostRedirect(urllib.request.HTTPRedirectHandler):
    """重定向到 R2 / S3 / CDN 等第三方域时剥离 Authorization / Cookie，防止预签名失效与凭据泄漏。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        origin_host = (urllib.parse.urlsplit(req.full_url).hostname or "").lower()
        target_parts = urllib.parse.urlsplit(newurl)
        target_host = (target_parts.hostname or "").lower()
        if target_parts.scheme != "https" or not _same_auth_family(origin_host, target_host):
            for store in (new_req.headers, new_req.unredirected_hdrs):
                for key in list(store.keys()):
                    if key.lower() in ("authorization", "cookie"):
                        del store[key]
        return new_req


def _assert_weight_file_valid(path: str, filename_hint: str = "") -> None:
    size = os.path.getsize(path)
    if size < 16:
        raise RuntimeError(f"远端权重文件过小（{size} 字节），可能被拦截或链接已失效")
    lower = (filename_hint or path).lower()
    with open(path, "rb") as handle:
        head = handle.read(16)
    if lower.endswith(".gguf"):
        if len(head) < 8 or head[:4] != b"GGUF":
            raise RuntimeError("下载内容不是有效的 GGUF 权重文件")
        version = struct.unpack("<I", head[4:8])[0]
        if version < 1 or version > 10:
            raise RuntimeError(f"GGUF 文件版本号异常（{version}）")
        return
    if lower.endswith(".safetensors"):
        if len(head) < 9:
            raise RuntimeError("SafeTensors 文件头不完整")
        header_len = struct.unpack("<Q", head[:8])[0]
        if header_len < 2 or header_len > _MAX_SAFETENSORS_HEADER_BYTES or 8 + header_len > size:
            raise RuntimeError("SafeTensors 文件头长度异常，疑似 HTML 页面或损坏文件")
        if head[8:9] != b"{":
            raise RuntimeError("SafeTensors 元数据头部不是 JSON 对象")


def _reject_unsupported_single_file(spec: dict, loader_name: str, request_error_cls) -> None:  # noqa: ANN001
    if str(spec.get("singleFileUrl") or "").strip():
        raise request_error_cls(
            f"云端 {loader_name} Loader 暂不支持 singleFileUrl 自定义单文件底模，请切换本机 GPU 运行"
        )


def _download_remote_lora_url(
    url: str,
    weight_hint: str = "lora.safetensors",
    *,
    log=print,
    timeout: int = 300,
    max_bytes: int = 64 * 1024 * 1024 * 1024,
) -> str:
    """将白名单远端权重（Civitai / ModelScope / HF 直链）流式下载到 Worker 缓存目录并复用。"""
    clean_url = str(url or "").strip()
    if not _is_allowed_lora_url(clean_url):
        raise RuntimeError("远端权重仅支持 Civitai、HuggingFace 或 ModelScope 的 HTTPS 直链")
    cache_root = os.environ.get("AIGC_LORA_CACHE_DIR") or os.path.join(
        os.environ.get("HF_HOME") or tempfile.gettempdir(),
        "aigc-remote-loras",
    )
    os.makedirs(cache_root, exist_ok=True)
    digest = hashlib.sha256(clean_url.encode("utf-8")).hexdigest()[:24]
    safe_base = os.path.basename(str(weight_hint or "lora.safetensors").strip()) or "lora.safetensors"
    if not safe_base.lower().endswith((".safetensors", ".gguf")):
        safe_base = f"{safe_base}.safetensors"
    dest = os.path.join(cache_root, f"{digest}_{safe_base}")
    if os.path.isfile(dest):
        try:
            _assert_weight_file_valid(dest, safe_base)
            log(f"[load] 复用已缓存远端权重：{opaque(dest)}")
            return dest
        except Exception:
            log(f"[load] WARN 已缓存远端权重校验失败，清理并重下：{opaque(dest)}")
            try:
                os.remove(dest)
            except OSError:
                pass
    part = f"{dest}.part"
    parsed = urllib.parse.urlsplit(clean_url)
    host = (parsed.hostname or "").lower()
    req = urllib.request.Request(clean_url, headers={"User-Agent": "aigc-studio-worker/1.0"})
    hf_token = (os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN") or "").strip()
    civitai_key = (os.environ.get("CIVITAI_API_KEY") or "").strip()
    if parsed.scheme == "https" and hf_token and host in _HF_HOSTS:
        req.add_unredirected_header("Authorization", f"Bearer {hf_token}")
    elif parsed.scheme == "https" and civitai_key and host in _CIVITAI_HOSTS:
        req.add_unredirected_header("Authorization", f"Bearer {civitai_key}")
    opener = urllib.request.build_opener(_StripAuthOnCrossHostRedirect())
    log(f"[load] 下载远端权重：{opaque(clean_url)} -> {opaque(dest)}")
    try:
        with opener.open(req, timeout=timeout) as resp:
            ctype = str(resp.headers.get("Content-Type") or "").lower()
            if any(bad in ctype for bad in _REJECTED_CONTENT_TYPES):
                raise RuntimeError(
                    f"远端返回非权重页面（Content-Type: {ctype}），请检查 API Key 或链接有效性"
                )
            total = 0
            with open(part, "wb") as out:
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise RuntimeError("远端权重体积超过上限")
                    out.write(chunk)
        _assert_weight_file_valid(part, safe_base)
        os.replace(part, dest)
        return dest
    except Exception:
        if os.path.exists(part):
            try:
                os.remove(part)
            except OSError:
                pass
        raise


def _style_lora_entries(spec: dict, error_cls) -> list[tuple[str, str, float]]:  # noqa: ANN001
    """解析 ``pipeline.styleLora``（单对象）与 ``pipeline.styleLoras``（对象数组）。"""
    raw_list = []
    if spec.get("styleLora") is not None:
        raw_list.append(spec["styleLora"])
    extra = spec.get("styleLoras")
    if extra is not None:
        if not isinstance(extra, list):
            raise error_cls("pipeline.styleLoras 必须是对象数组")
        raw_list.extend(extra)
    entries: list[tuple[str, str, float]] = []
    for raw in raw_list:
        if not isinstance(raw, dict) or raw.get("source") == "local":
            raise error_cls("本地文件 LoRA 仅支持 local-gpu；远端请使用 HF LoRA")
        cfg = _lora_config({"lora": raw}, error_cls)
        if cfg is not None:
            entries.append(cfg)
    return entries


def _has_style_lora(spec: dict) -> bool:
    return spec.get("styleLora") is not None or bool(spec.get("styleLoras"))


def mount_style_lora(pipe, spec, *, local_weight=None, local_weights=None, existing_adapters=None, log=print, error_cls=RuntimeError):
    """Mount one or more style LoRAs separately from existing adapters, before offload.

    ``existing_adapters`` accepts adapter names or ``(name, weight)`` pairs (or a mapping)
    so the final ``set_adapters`` call keeps main adapters active with their own weights.
    """
    entries = _style_lora_entries(spec, error_cls)
    if not entries:
        return
    if isinstance(local_weights, (list, tuple)):
        resolved_locals = list(local_weights)
    elif local_weights:
        resolved_locals = [local_weights]
    else:
        resolved_locals = []
    if not resolved_locals and local_weight:
        resolved_locals = [local_weight]
    try:
        from hub_download import hub_file_download

        style_names = []
        style_scales = []
        for idx, (repo, weight, scale) in enumerate(entries):
            adapter_name = STYLE_LORA_ADAPTER if len(entries) == 1 else f"{STYLE_LORA_ADAPTER}-{idx}"
            local_path = resolved_locals[idx] if idx < len(resolved_locals) else None
            if local_path:
                path = local_path
            elif repo.startswith(_REMOTE_LORA_PREFIX):
                path = _download_remote_lora_url(repo[len(_REMOTE_LORA_PREFIX) :], weight, log=log)
            else:
                path = hub_file_download(repo, weight, log=log)
            pipe.load_lora_weights(
                os.path.dirname(path) or ".",
                weight_name=os.path.basename(path),
                adapter_name=adapter_name,
            )
            style_names.append(adapter_name)
            style_scales.append(scale)
            log(f"[load] 风格 LoRA 已挂载：{repo}/{weight} adapter={adapter_name} scale={scale}")
        base_names = []
        base_weights = []
        existing = existing_adapters.items() if isinstance(existing_adapters, dict) else (existing_adapters or [])
        for item in existing:
            if isinstance(item, (list, tuple)) and len(item) == 2:
                name, weight = item
            else:
                name, weight = item, 1.0
            base_names.append(name)
            base_weights.append(float(weight))
        names = base_names + style_names
        weights = base_weights + style_scales
        pipe.set_adapters(names, adapter_weights=weights)
    except Exception as exc:
        raise error_cls(f"风格 LoRA 挂载失败：{short(exc)}") from exc

# firstBlock cache 的应用标记挂在 transformer 自身：``from_pipe`` 派生管线共享同一 transformer
# 时据此跳过重复应用（重复 apply 会叠加 hook），不依赖任何 daemon 全局状态。
FIRST_BLOCK_CACHE_ATTR = "_imagen_first_block_cache"


def _local_lora_weight(spec: dict, ctx: LoadContext) -> str | None:
    """命中预挂载的 LoRA 权重文件；配置缺失或不是对象时返回 None（报错留给 construct 分类）。"""
    lora = spec.get("lora")
    if not isinstance(lora, dict):
        return None
    repo = str(lora.get("repo") or "").strip()
    weight = str(lora.get("weight") or "").strip()
    if not repo or not weight:
        return None
    return ctx.cache.resolve_local_weight(repo, weight)


def _lora_config(
    spec: dict, request_error_cls, *, label: str = "flux2"
) -> tuple[str, str, float] | None:  # noqa: ANN001
    """解析 ``pipeline.lora``：缺省返回 None；存在但字段/类型非法 → request_error。

    ``scale`` 是可选权重系数，缺省 1.0（不调用 ``set_adapters``）；只接受有限数字，
    非数字 / NaN / 布尔值都按请求错误处理——静默按 1.0 跑会让 LoRA 效果与请求不符。
    """
    raw = spec.get("lora")
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise request_error_cls(f"{label} 的 lora 配置必须是对象")
    repo = str(raw.get("repo") or "").strip()
    weight = str(raw.get("weight") or "").strip()
    download_url = str(raw.get("downloadUrl") or "").strip()
    if (not repo or not weight) and (raw.get("source") == "url" or download_url):
        if not _is_allowed_lora_url(download_url):
            raise request_error_cls(f"{label} 的远端 LoRA 仅支持 Civitai / HuggingFace / ModelScope HTTPS 直链")
        repo = f"{_REMOTE_LORA_PREFIX}{download_url}"
        weight = weight or "lora.safetensors"
    if not repo or not weight:
        raise request_error_cls(f"{label} 的 lora 配置需要 lora.repo 与 lora.weight")
    scale = raw.get("scale")
    if scale is None:
        # 资产模板里可选键常写 null（scheduler / variant / deviceMap 同款）：按缺省处理。
        return repo, weight, 1.0
    if isinstance(scale, bool) or not isinstance(scale, (int, float)):
        raise request_error_cls(f"{label} 的 lora.scale 必须是数字")
    scale_value = float(scale)
    if not math.isfinite(scale_value):
        raise request_error_cls(f"{label} 的 lora.scale 必须是有限数字")
    return repo, weight, scale_value


class _HotswapUnsupported(RuntimeError):
    """Internal signal: use the controlled unload/reload fallback."""


def build_adapter_plan(spec: dict, loader_name: str, request_error_cls) -> list[dict]:  # noqa: ANN001
    """Describe the active main/style adapters for a diffusers pipeline.

    Adapter names are stable by role (main LoRA / style N), which lets repeated
    style switches replace weights in place instead of accumulating adapter
    names.  Only ``sdxl-lora`` and ``flux2`` use ``pipeline.lora``; other
    families treat it as absent, matching their constructors.
    """
    plan: list[dict] = []
    lora = None
    if loader_name in ("sdxl-lora", "flux2"):
        lora = _lora_config(spec, request_error_cls, label=loader_name)
        if loader_name == "sdxl-lora" and lora is None:
            raise request_error_cls("sdxl-lora 需要 lora.repo 与 lora.weight")
    if lora is not None:
        repo, weight, scale = lora
        plan.append(
            {
                "name": ACCEL_LORA_ADAPTER if loader_name == "sdxl-lora" else FLUX2_LORA_ADAPTER,
                "role": "main",
                "repo": repo,
                "weight": weight,
                "scale": scale,
            }
        )
    entries = _style_lora_entries(spec, request_error_cls)
    for index, (repo, weight, scale) in enumerate(entries):
        name = STYLE_LORA_ADAPTER if len(entries) == 1 else f"{STYLE_LORA_ADAPTER}-{index}"
        plan.append(
            {
                "name": name,
                "role": "style",
                "repo": repo,
                "weight": weight,
                "scale": scale,
            }
        )
    return plan


def _adapter_source(entry: dict) -> tuple[str, str]:
    return str(entry.get("repo") or ""), str(entry.get("weight") or "")


def _loaded_adapters(pipe) -> dict[str, dict]:  # noqa: ANN001
    state = getattr(pipe, ADAPTER_STATE_ATTR, None)
    loaded = state.get("loaded") if isinstance(state, dict) else None
    return loaded if isinstance(loaded, dict) else {}


def _remember_adapters(pipe, plan: list[dict]) -> None:  # noqa: ANN001
    loaded = {
        entry["name"]: {
            "repo": entry["repo"],
            "weight": entry["weight"],
            "scale": entry["scale"],
        }
        for entry in plan
    }
    try:
        setattr(
            pipe,
            ADAPTER_STATE_ATTR,
            {"loaded": loaded, "active": [entry["name"] for entry in plan]},
        )
    except Exception:
        # Minimal test doubles / third-party wrappers may not allow attributes.
        # Runtime switching then conservatively falls back to unload + reload.
        pass


def remember_loaded_adapters(pipe, spec: dict, loader_name: str, request_error_cls) -> None:  # noqa: ANN001
    """Record what the regular construct path mounted (used by later swaps)."""
    _remember_adapters(pipe, build_adapter_plan(spec, loader_name, request_error_cls))


def _resolve_adapter_path(entry: dict, ctx: LoadContext) -> str:
    repo, weight = _adapter_source(entry)
    if repo.startswith(_REMOTE_LORA_PREFIX):
        return _download_remote_lora_url(repo[len(_REMOTE_LORA_PREFIX) :], weight, log=ctx.log)
    local = ctx.cache.resolve_local_weight(repo, weight)
    if local:
        return str(local)
    from hub_download import hub_file_download

    downloaded = hub_file_download(repo, weight, log=ctx.log)
    if not downloaded:
        raise RuntimeError(f"LoRA 权重下载未返回路径：{repo}/{weight}")
    return str(downloaded)


def _load_adapter(pipe, entry: dict, ctx: LoadContext, *, hotswap: bool = False) -> None:  # noqa: ANN001
    loader = getattr(pipe, "load_lora_weights", None)
    if not callable(loader):
        raise _HotswapUnsupported("管线没有 load_lora_weights()")
    path = _resolve_adapter_path(entry, ctx)
    kwargs = {"adapter_name": entry["name"]}
    if hotswap:
        kwargs["hotswap"] = True
    loader(os.path.dirname(path) or ".", weight_name=os.path.basename(path), **kwargs)


def _set_active_adapters(pipe, plan: list[dict]) -> None:  # noqa: ANN001
    if not plan:
        return
    setter = getattr(pipe, "set_adapters", None)
    if not callable(setter):
        raise _HotswapUnsupported("管线没有 set_adapters()")
    setter(
        [entry["name"] for entry in plan],
        adapter_weights=[float(entry["scale"]) for entry in plan],
    )


def _delete_unused_adapters(pipe, loaded: dict[str, dict], plan: list[dict]) -> None:  # noqa: ANN001
    unused = sorted(set(loaded) - {entry["name"] for entry in plan})
    if not unused:
        return
    delete = getattr(pipe, "delete_adapters", None)
    if not callable(delete):
        raise _HotswapUnsupported("管线没有 delete_adapters()，无法释放旧 Adapter")
    delete(unused)


def _assert_no_text_encoder_hotswap(pipe, plan: list[dict]) -> None:  # noqa: ANN001
    """Text-encoder LoRA hotswap is not portable; fall back before accepting it."""
    lister = getattr(pipe, "get_list_adapters", None)
    if not callable(lister):
        return
    listing = lister()
    if not isinstance(listing, dict):
        return
    desired = {entry["name"] for entry in plan}
    for component, names in listing.items():
        if "text_encoder" not in str(component).lower():
            continue
        if not isinstance(names, (list, tuple, set)):
            continue
        if desired.intersection(str(name) for name in names):
            raise _HotswapUnsupported(f"Adapter 命中 Text Encoder（{component}），不支持 hotswap")


def _unload_and_clear(pipe, ctx: LoadContext) -> None:  # noqa: ANN001
    unload = getattr(pipe, "unload_lora_weights", None)
    if not callable(unload):
        raise _HotswapUnsupported("管线没有 unload_lora_weights()")
    unload()
    gc.collect()
    ctx.release_gpu()


def _fallback_reload(pipe, plan: list[dict], ctx: LoadContext) -> None:  # noqa: ANN001
    """Controlled fallback: unload every adapter, reclaim VRAM, then reload."""
    _unload_and_clear(pipe, ctx)
    for entry in plan:
        _load_adapter(pipe, entry, ctx, hotswap=False)
    _set_active_adapters(pipe, plan)
    _remember_adapters(pipe, plan)


def switch_pipeline_adapters(
    pipe,  # noqa: ANN001
    spec: dict,
    ctx: LoadContext,
    *,
    loader_name: str,
) -> str:
    """Switch LoRA/style adapters on an already-loaded base pipeline.

    Returns the strategy used (``set_adapters`` / ``hotswap`` / ``fallback`` /
    ``cleared``).  No pipeline ``.to("cpu")`` call is made here; that is
    especially important while model/group offload hooks are active.
    """
    plan = build_adapter_plan(spec, loader_name, ctx.request_error_cls)
    desired_names = {entry["name"] for entry in plan}
    loaded = dict(_loaded_adapters(pipe))
    if not plan:
        if loaded:
            try:
                _unload_and_clear(pipe, ctx)
            except Exception as exc:  # noqa: BLE001 - 分类后上抛
                raise ctx.error_cls(f"Adapter 卸载失败：{short(exc)}") from exc
        _remember_adapters(pipe, [])
        ctx.log("[load] Adapter 切换：已清空全部 LoRA/style")
        return "cleared"

    unchanged = all(
        entry["name"] in loaded
        and _adapter_source(loaded[entry["name"]]) == _adapter_source(entry)
        for entry in plan
    )
    if unchanged and set(loaded) == desired_names:
        try:
            _set_active_adapters(pipe, plan)
        except Exception as exc:  # noqa: BLE001
            ctx.log(f"[load] WARN set_adapters 失败，回退重载 Adapter：{short(exc)}")
        else:
            _remember_adapters(pipe, plan)
            ctx.log(
                "[load] Adapter 切换：set_adapters（"
                + ", ".join(f"{entry['name']}={entry['scale']}" for entry in plan)
                + "）"
            )
            return "set_adapters"

    try:
        enable = getattr(pipe, "enable_lora_hotswap", None)
        loader = getattr(pipe, "load_lora_weights", None)
        if not callable(enable) or not callable(loader):
            raise _HotswapUnsupported("管线未提供 enable_lora_hotswap/load_lora_weights")
        enable()
        for entry in plan:
            previous = loaded.get(entry["name"])
            if previous is not None and _adapter_source(previous) == _adapter_source(entry):
                continue
            _load_adapter(pipe, entry, ctx, hotswap=True)
        _set_active_adapters(pipe, plan)
        _delete_unused_adapters(pipe, loaded, plan)
        _assert_no_text_encoder_hotswap(pipe, plan)
        _remember_adapters(pipe, plan)
        ctx.log("[load] Adapter 切换：Diffusers 原生 hotswap")
        return "hotswap"
    except Exception as exc:  # noqa: BLE001 - unsupported/broken hotswap always falls back
        if isinstance(exc, ctx.request_error_cls):
            raise
        ctx.log(f"[load] WARN hotswap 不可用，回退 unload + reload：{short(exc)}")
        try:
            _fallback_reload(pipe, plan, ctx)
        except Exception as fallback_exc:  # noqa: BLE001
            if isinstance(fallback_exc, ctx.request_error_cls):
                raise
            raise ctx.error_cls(
                f"Adapter 切换失败（hotswap 与回退均失败）：{short(fallback_exc)}"
            ) from fallback_exc
        ctx.log("[load] Adapter 切换：受控 unload + reload 回退完成")
        return "fallback"


def _transformer_cache_unsupported(transformer) -> str | None:  # noqa: ANN001
    """静态预检 transformer 是否适合 firstBlock 缓存：不适合返回原因，无法判断返回 None。

    判定依据是 diffusers 自己的 block 登记表（``hooks/_helpers.TransformerBlockRegistry``）：

    1. 必须能按 ``apply_first_block_cache`` 的同一套容器名收集到 ≥2 个 block（它会 pop 首尾）；
    2. 所有 block 类必须已注册，否则 ``apply_first_block_cache`` 会在挂 hook 时报 ValueError，
       而且已经挂了前几个 hook（留下半套状态）；
    3. 所有 block 的输出形状必须一致（都返回 tensor 或都返回 (encoder, hidden) 元组）：
       firstBlock 用首块残差修正尾块，diffusers 0.43 的尾块分支遇到"首块 tuple、尾块 tensor"
       的混合堆栈会直接做 tensor - list。flux2 的双栈（``Flux2TransformerBlock`` 返回元组、
       ``Flux2SingleTransformerBlock`` 返回 tensor）正属于这种混合，实测前置证据即在此。

    拿不到 diffusers 私有登记表（版本差异）时返回 None：交给 ``apply_first_block_cache``
    自身报错兜底，不因预检失败误拦。
    """
    try:
        from diffusers.hooks._common import _ALL_TRANSFORMER_BLOCK_IDENTIFIERS
        from diffusers.hooks._helpers import TransformerBlockRegistry
    except Exception:  # noqa: BLE001 - 没有内部登记表就不预检
        return None
    try:
        blocks = []
        for name, container in transformer.named_children():
            if name in _ALL_TRANSFORMER_BLOCK_IDENTIFIERS and container is not None:
                blocks.extend(container)
    except Exception:  # noqa: BLE001 - 结构不像 nn.Module 时不预检
        return None
    if len(blocks) < 2:
        return f"可识别的 transformer block 不足 2 个（{len(blocks)} 个）"
    output_shapes = set()
    for block in blocks:
        try:
            metadata = TransformerBlockRegistry.get(type(block))
            output_shapes.add(metadata.return_encoder_hidden_states_index is not None)
        except ValueError:
            return f"block 类未注册：{type(block).__name__}"
        except Exception:  # noqa: BLE001 - 登记表自身加载失败时不预检，交给 apply 兜底
            return None
    if len(output_shapes) > 1:
        return "block 输出形状混合（tensor 与 (encoder, hidden) 元组并存），firstBlock 不支持"
    return None


def _apply_experimental_cache(pipe, config, *, log=print) -> None:  # noqa: ANN001
    """应用 ``pipeline.accel.cache`` 的实验性特征缓存（仅 firstBlock），只对 ``pipe.transformer`` 生效。

    这是真机 A/B 探针：任何"不支持"都降级为 WARN 并跳过（不阻断出图）。但**应用成功后**的
    前向错误照常上报，不静默退回无缓存出图，否则 A/B 数据会失真。

    幂等：应用标记写在 transformer 上，``from_pipe`` 派生管线共享同一 transformer 时直接跳过。
    """

    def warn(reason: str) -> None:
        log(f"[accel] WARN cache 不适用：{reason}")

    if not isinstance(config, dict):
        warn("cache 配置必须是对象")
        return
    cache_type = str(config.get("type") or "").strip()
    if cache_type not in CACHE_TYPES:
        warn(f"不支持的 cache.type={cache_type!r}（仅支持 {' / '.join(CACHE_TYPES)}）")
        return
    threshold = config.get("threshold", 0.05)
    if isinstance(threshold, bool) or not isinstance(threshold, (int, float)):
        warn("cache.threshold 必须是数字")
        return
    threshold = float(threshold)
    if not math.isfinite(threshold):
        warn("cache.threshold 必须是有限数字")
        return
    transformer = getattr(pipe, "transformer", None)
    if transformer is None:
        warn("该管线没有 transformer（firstBlock 只对 DiT 管线生效）")
        return
    if getattr(transformer, FIRST_BLOCK_CACHE_ATTR, None) is not None:
        log("[accel] transformer 已应用 firstBlock cache，跳过重复应用")
        return
    unsupported = _transformer_cache_unsupported(transformer)
    if unsupported is not None:
        warn(unsupported)
        return
    try:
        from diffusers import FirstBlockCacheConfig, apply_first_block_cache
    except ImportError:
        warn("当前 diffusers 未导出 apply_first_block_cache / FirstBlockCacheConfig")
        return
    try:
        from typing import Any, cast

        apply_first_block_cache(transformer, cast(Any, FirstBlockCacheConfig(threshold=threshold)))
    except Exception as exc:  # noqa: BLE001 - 探针开关：应用失败只告警，不阻断出图
        warn(f"应用失败（{short(exc)}）")
        return
    setattr(transformer, FIRST_BLOCK_CACHE_ATTR, threshold)
    log(f"[accel] firstBlock cache 已应用（threshold={threshold}）")


class DiffusersLoader(ModelLoader):
    """Diffusers 家族模板：``load`` 负责前置与错误分类，子类只实现 ``construct``。"""

    supports_base_ram_cache = True

    def load(self, spec: dict, ctx: LoadContext):  # noqa: ANN201
        source = self.prepare_base(spec, ctx)
        try:
            construct_kwargs = {
                "source": source,
                "local_lora_weight": self.local_lora_weight(spec, ctx),
                "log": ctx.log,
                "error_cls": ctx.error_cls,
                "request_error_cls": ctx.request_error_cls,
            }
            if "local_quantized_weight" in inspect.signature(self.construct).parameters:
                construct_kwargs["local_quantized_weight"] = self.local_quantized_weight(spec, ctx)
            local_styles = []
            if _has_style_lora(spec):
                entries = _style_lora_entries(spec, ctx.request_error_cls)
                local_styles = [
                    None if repo.startswith(_REMOTE_LORA_PREFIX) else ctx.cache.resolve_local_weight(repo, weight)
                    for repo, weight, _ in entries
                ]
            construct_kwargs["local_style_weight"] = local_styles[0] if len(local_styles) == 1 else None
            construct_kwargs["local_style_weights"] = local_styles
            pipe = self.construct(spec, **construct_kwargs)
            # construct 成功后应用加速开关（可选、缺省不做任何事）。放在 try 内：
            # 显式开启的加速项失败要按加载失败上报，而不是留下半套配置静默跑。
            pipe = self.apply_accel(pipe, spec, log=ctx.log)
            remember_loaded_adapters(pipe, spec, self.name, ctx.request_error_cls)
            return pipe
        except Exception as exc:  # noqa: BLE001 - 分类后原样上抛，不吞异常
            # 请求非法（缺 lora 配置等）不清显存：它发生在加载之前，清了也没用。
            if isinstance(exc, ctx.request_error_cls):
                raise
            ctx.release_gpu()
            raise

    def apply_accel(self, pipe, spec: dict, *, log=print):  # noqa: ANN001, ANN201
        """应用 ``pipeline.accel``：VAE tiling/slicing 全家族通用，channels_last / fuse 只对 UNet。

        幂等设计（关键）：``AutoPipelineForImage2Image.from_pipe`` / ``from_pipe`` 派生管线复用
        同一个 UNet 对象，若在基础管线已经 fuse 过，这里必须**跳过而不是重复调用**——
        diffusers 的 ``fuse_qkv_projections()`` 二次调用会覆盖 ``original_attn_processors`` 并
        重新包装注意力处理器，既浪费也可能报错。判定看 UNet 自身的 ``original_attn_processors``
        （fuse 成功时 diffusers 会把它从 None 置为处理器映射），不依赖 daemon 的全局状态，
        因此单测安全重置、切模型、from_pipe 共享组件三种场景都成立。

        ``accel.cache`` 是实验性探针（见 :func:`_apply_experimental_cache`）：缺省不出现时本方法
        的行为与改造前逐字一致；出现时最后单独应用，失败只 WARN。
        """
        accel = spec.get("accel")
        if not isinstance(accel, dict) or not accel:
            return pipe
        # 只认真值：资产校验已保证布尔，这里对注入配置被手改的情况做防御。
        active = [key for key in ACCEL_FLAGS if accel.get(key) is True]
        cache_config = accel.get("cache")
        if not active and cache_config is None:
            return pipe
        if active:
            log(f"[accel] 应用推理加速开关：{', '.join(active)}")
        vae = getattr(pipe, "vae", None)
        for key, method_name, label in (
            ("vaeTiling", "enable_tiling", "VAE tiling"),
            ("vaeSlicing", "enable_slicing", "VAE slicing"),
        ):
            if accel.get(key) is not True:
                continue
            method = getattr(vae, method_name, None)
            if callable(method):
                method()
                log(f"[accel] {label} 已开启")
            else:
                log(f"[accel] WARN 管线没有 vae.{method_name}()，跳过 {key}")
        unet = getattr(pipe, "unet", None)
        if unet is None:
            if accel.get("channelsLast") is True or accel.get("fuseQkv") is True:
                log("[accel] WARN 该管线没有 unet，channelsLast / fuseQkv 不适用，已跳过")
        else:
            if accel.get("channelsLast") is True:
                import torch

                unet.to(memory_format=torch.channels_last)
                log("[accel] UNet channels_last 已切换")
            if accel.get("fuseQkv") is True:
                if getattr(unet, "original_attn_processors", None) is not None:
                    log("[accel] UNet 已融合 Q/K/V 投影，跳过重复 fuse")
                else:
                    fuse = getattr(unet, "fuse_qkv_projections", None)
                    if callable(fuse):
                        fuse()
                        log("[accel] UNet Q/K/V 投影已融合")
                    else:
                        log("[accel] WARN 该 UNet 没有 fuse_qkv_projections()，跳过 fuseQkv")
        if cache_config is not None:
            _apply_experimental_cache(pipe, cache_config, log=log)
        return pipe

    def local_lora_weight(self, spec: dict, ctx: LoadContext) -> str | None:
        """命中预挂载的 LoRA 权重文件；默认没有外部权重。"""
        return None

    def switch_adapters(self, pipe, spec: dict, ctx: LoadContext) -> bool:  # noqa: ANN001
        """Swap adapters on a cached base; return ``True`` when handled."""
        switch_pipeline_adapters(pipe, spec, ctx, loader_name=self.name)
        return True

    def construct(
        self,
        spec: dict,
        *,
        source: str,
        local_lora_weight: str | None = None,
        local_style_weight: str | None = None,
        local_style_weights: list[str | None] | None = None,
        on_lora_download=None,  # noqa: ANN001 - 下载回调，仅验证 payload 使用
        log=print,  # noqa: ANN001
        error_cls=RuntimeError,  # noqa: ANN001
        request_error_cls=ValueError,  # noqa: ANN001
    ):
        raise NotImplementedError(f"{type(self).__name__} 未实现 construct()")

    default_dtype = "fp16"

    @classmethod
    def _resolve_dtype(cls, spec: dict, request_error_cls=ValueError):  # noqa: ANN001, ANN205
        """解析 ``pipeline.dtype``（fp16/bf16/fp32）；缺省按类默认，非法值报请求错误。"""
        import torch

        raw = spec.get("dtype")
        key = str(raw if raw is not None else cls.default_dtype).strip().lower()
        mapping = {
            "fp16": getattr(torch, "float16", None),
            "float16": getattr(torch, "float16", None),
            "bf16": getattr(torch, "bfloat16", None),
            "bfloat16": getattr(torch, "bfloat16", None),
            "fp32": getattr(torch, "float32", None),
            "float32": getattr(torch, "float32", None),
        }
        if key not in mapping:
            raise request_error_cls(f"不支持的 pipeline.dtype={raw!r}（仅支持 fp16 / bf16 / fp32）")
        resolved = mapping[key]
        if resolved is None:
            raise request_error_cls(f"当前 torch 环境不支持 dtype={key}")
        return resolved

    @classmethod
    def _base_kwargs(cls, spec: dict, *, request_error_cls=ValueError) -> dict:  # noqa: ANN001
        """``from_pretrained`` 的公共 kwargs：按 ``dtype`` + safetensors，可选变体。"""
        kwargs: dict = {
            "torch_dtype": cls._resolve_dtype(spec, request_error_cls=request_error_cls),
            "use_safetensors": True,
        }
        if spec.get("maintainedPlan") is not None:
            kwargs["local_files_only"] = True
        variant = spec.get("variant")
        if variant:
            kwargs["variant"] = str(variant)
        return kwargs

    @staticmethod
    def _cuda_device_count() -> int:
        try:
            import torch

            return int(torch.cuda.device_count())
        except Exception:  # noqa: BLE001 - 没有 torch 时按未知处理
            return 0

    @classmethod
    def _apply_device_map_kwarg(
        cls,
        spec: dict,
        kwargs: dict,
        *,
        default_map: str | None = None,
        log=print,  # noqa: ANN001
    ) -> tuple[bool, int]:
        """决定加载时是否传 ``device_map``；任何 offload 档与单卡都跳过分片。"""
        total_vram_mb, free_vram_mb = gpu_vram_mb()
        strategy = select_offload_strategy(
            spec, total_vram_mb=total_vram_mb, free_vram_mb=free_vram_mb
        )
        cpu_offload = strategy != "cuda"
        device_count = cls._cuda_device_count()
        raw_map = spec.get("deviceMap")
        device_map = str(raw_map).strip() if raw_map else (default_map or "")
        if cpu_offload:
            log(
                f"[load] {spec.get('loader') or 'diffusers'} 将启用 {strategy}，"
                "跳过 device_map 分片"
            )
            return False, device_count
        if not device_map:
            return False, device_count
        if device_count == 1:
            log(f"[load] {spec.get('loader') or 'diffusers'} 单卡（device_count=1），跳过 device_map 分片")
            return False, device_count
        kwargs["device_map"] = device_map
        log(
            f"[load] {spec.get('loader') or 'diffusers'} 使用 device_map={device_map}（device_count={device_count}）"
        )
        return True, device_count

    @staticmethod
    def _place_pipe(pipe, spec: dict, *, used_device_map: bool, log=print):  # noqa: ANN001, ANN205
        """Complete placement using the full-CUDA -> model -> group gradient.

        ``sequential_cpu_offload`` is honored only when explicitly requested by
        ``offload``/``offloadStrategy``; it is never an automatic fallback.
        """
        total_vram_mb, free_vram_mb = gpu_vram_mb()
        strategy = select_offload_strategy(
            spec, total_vram_mb=total_vram_mb, free_vram_mb=free_vram_mb
        )
        if strategy == "cuda":
            if used_device_map:
                try:
                    setattr(pipe, "_imagen_offload_strategy", "device_map")
                except Exception:
                    pass
                return pipe
            moved = pipe.to("cuda")
            try:
                setattr(moved, "_imagen_offload_strategy", "cuda")
            except Exception:
                pass
            log(
                f"[load] 管线已移至 cuda（execution_device={getattr(moved, '_execution_device', 'cuda')}）"
            )
            return moved

        if strategy == "group_offload":
            group = getattr(pipe, "enable_group_offload", None)
            if callable(group):
                try:
                    group(
                        onload_device=_torch_device("cuda"),
                        offload_device=_torch_device("cpu"),
                        offload_type="block_level",
                        num_blocks_per_group=1,
                    )
                    try:
                        setattr(pipe, "_imagen_offload_strategy", "group_offload")
                        setattr(pipe, "_imagen_group_blocks_per_group", 1)
                    except Exception:
                        pass
                    log(
                        "[load] 已启用 enable_group_offload("
                        "onload_device='cuda', offload_device='cpu', "
                        "offload_type='block_level', num_blocks_per_group=1)"
                    )
                    return pipe
                except Exception as exc:  # noqa: BLE001 - 旧版/不兼容管线自动回退
                    try:
                        setattr(pipe, "_imagen_memory_fallback", "group_offload_failed")
                    except Exception:
                        pass
                    log(f"[load] WARN enable_group_offload 失败，回退 model_cpu_offload：{short(exc)}")
            else:
                try:
                    setattr(pipe, "_imagen_memory_fallback", "group_offload_unsupported")
                except Exception:
                    pass
                log("[load] WARN 管线不支持 enable_group_offload，回退 model_cpu_offload")
            strategy = "model_cpu_offload"

        if strategy == "sequential_cpu_offload":
            sequential = getattr(pipe, "enable_sequential_cpu_offload", None)
            if callable(sequential):
                sequential()
                try:
                    setattr(pipe, "_imagen_offload_strategy", "sequential_cpu_offload")
                except Exception:
                    pass
                log("[load] 已启用显式请求的 enable_sequential_cpu_offload()")
                return pipe
            try:
                setattr(
                    pipe,
                    "_imagen_memory_fallback",
                    "sequential_cpu_offload_unsupported",
                )
            except Exception:
                pass
            log("[load] WARN 管线不支持 enable_sequential_cpu_offload，回退 model_cpu_offload")
            strategy = "model_cpu_offload"

        offload = getattr(pipe, "enable_model_cpu_offload", None)
        if callable(offload):
            offload()
            try:
                setattr(pipe, "_imagen_offload_strategy", "model_cpu_offload")
            except Exception:
                pass
            log("[load] 已启用 enable_model_cpu_offload()")
            return pipe
        if spec.get("maintainedPlan") is not None:
            raise RuntimeError("固定执行方案需要 cpuOffload，当前管线不支持；未回退")
        try:
            setattr(pipe, "_imagen_memory_fallback", "model_cpu_offload_unsupported")
        except Exception:
            pass
        log("[load] WARN 管线不支持 enable_model_cpu_offload()，回退到 .to('cuda')")
        if used_device_map:
            try:
                setattr(pipe, "_imagen_offload_strategy", "device_map")
            except Exception:
                pass
            return pipe
        moved = pipe.to("cuda")
        try:
            setattr(moved, "_imagen_offload_strategy", "cuda")
        except Exception:
            pass
        log(f"[load] 管线已移至 cuda（execution_device={getattr(moved, '_execution_device', 'cuda')}）")
        return moved


def _torch_device(name: str):  # noqa: ANN202
    """Return ``torch.device(name)`` when torch is available, else the device string."""
    try:
        import torch

        device_ctor = getattr(torch, "device", None)
        if callable(device_ctor):
            return device_ctor(name)
    except Exception:
        pass
    return name


def _resolve_gguf_compute_dtype(
    quantization: dict,
    *,
    request_error_cls,
    log=print,  # noqa: ANN001
):  # noqa: ANN001, ANN201
    """Resolve ``quantization.computeDtype`` with a Turing-safe BF16 fallback."""
    import torch

    raw = quantization.get("computeDtype")
    key = str(raw if raw is not None else "bf16").strip().lower()
    mapping = {
        "bf16": ("bfloat16", getattr(torch, "bfloat16", None)),
        "bfloat16": ("bfloat16", getattr(torch, "bfloat16", None)),
        "fp16": ("float16", getattr(torch, "float16", None)),
        "float16": ("float16", getattr(torch, "float16", None)),
        "fp32": ("float32", getattr(torch, "float32", None)),
        "float32": ("float32", getattr(torch, "float32", None)),
    }
    resolved = mapping.get(key)
    if resolved is None or resolved[1] is None:
        raise request_error_cls(
            f"不支持的 quantization.computeDtype={raw!r}（仅支持 bf16 / fp16 / fp32）"
        )
    label, dtype = resolved
    if label == "bfloat16":
        try:
            cuda = getattr(torch, "cuda", None)
            if cuda is not None and callable(getattr(cuda, "is_available", None)) and cuda.is_available():
                major, _minor = cuda.get_device_capability(0)
                if int(major) < 8:
                    dtype = getattr(torch, "float16", None)
                    if dtype is None:
                        raise request_error_cls(
                            "当前 torch 不支持 bfloat16，且没有 float16 可用于 Turing GPU"
                        )
                    label = "float16"
                    log(
                        "[load] WARN GPU compute capability < 8.0（Turing/T4），"
                        "quantization.computeDtype=bf16 已降级为 fp16"
                    )
        except request_error_cls:
            raise
        except Exception:  # noqa: BLE001 - 探测失败时保留配置值
            pass
    return dtype, label


class SdxlLoader(DiffusersLoader):
    """SDXL 底座：``AutoPipelineForText2Image`` + 按 spec 替换调度器。

    ``spec.nativeInpaint`` 为真时改用 ``AutoPipelineForInpainting`` 加载专用 inpaint 权重
    （9 通道 UNet）：这类底座只能带蒙版出图，daemon 的 run_task 会按同一标记拦截文生图请求。
    """

    name = "sdxl"
    supports_img2img = True
    supports_inpaint = True
    supports_control = True

    def required_repos(self, spec: dict) -> list[str]:
        repos = super().required_repos(spec)
        # 共享 ControlNet 权重不写在每个模型的 pipeline 里；显式保留仓库，避免切模型
        # 时缓存清理把刚下载的 2.5GB 权重删掉。
        if "xinsir/controlnet-union-sdxl-1.0" not in repos:
            repos.append("xinsir/controlnet-union-sdxl-1.0")
        return repos

    def construct(  # noqa: ANN001, ANN201 - 签名与基类一致，参数不逐个标注
        self,
        spec,
        *,
        source,
        local_lora_weight=None,
        local_style_weight=None,
        local_style_weights=None,
        on_lora_download=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        native_inpaint = spec.get("nativeInpaint") is True
        single_file = str(spec.get("singleFile") or "").strip()
        single_file_url = str(spec.get("singleFileUrl") or "").strip()
        if single_file_url and native_inpaint:
            raise request_error_cls("自定义单文件 SDXL 底模暂不支持 nativeInpaint 模式")
        if (single_file or single_file_url) and not native_inpaint:
            from diffusers import StableDiffusionXLPipeline
            from hub_download import hub_file_download

            base_kwargs = self._base_kwargs(spec, request_error_cls=request_error_cls)
            torch_dtype = base_kwargs["torch_dtype"]
            revision = str(spec.get("revision") or "").strip() or None
            if single_file_url:
                url_path = urllib.parse.urlsplit(single_file_url).path.lower()
                hint_fmt = str(spec.get("singleFileFormat") or "").strip().lower()
                if url_path.endswith(".gguf") or hint_fmt == "gguf":
                    raise request_error_cls(
                        "云端 SDXL Loader 暂不支持 GGUF 单文件底模，请改用 .safetensors 或切换本机 GPU 运行"
                    )
                log(f"[load] 下载自定义 SDXL 单文件权重 {opaque(single_file_url)}")
                ckpt_path = _download_remote_lora_url(
                    single_file_url,
                    weight_hint="checkpoint.safetensors",
                    log=log,
                    timeout=600,
                )
            elif os.path.isfile(str(source)):
                ckpt_path = str(source)
            elif os.path.isdir(str(source)) and os.path.isfile(os.path.join(str(source), single_file)):
                ckpt_path = os.path.join(str(source), single_file)
            else:
                repo = str(spec.get("base") or source)
                log(f"[load] 读取 SDXL 单文件权重 {repo}/{single_file}")
                ckpt_path = hub_file_download(repo, single_file, revision=revision, log=log)
            pipe = StableDiffusionXLPipeline.from_single_file(
                str(ckpt_path),
                torch_dtype=torch_dtype,
                use_safetensors=True,
            )
        else:
            if native_inpaint:
                from diffusers import AutoPipelineForInpainting

                factory = AutoPipelineForInpainting
                log("[load] sdxl 专用局部重绘底座：AutoPipelineForInpainting.from_pretrained")
            else:
                from diffusers import AutoPipelineForText2Image

                factory = AutoPipelineForText2Image
            pipe = from_pretrained_with_variant_fallback(
                factory,
                source,
                self._base_kwargs(spec, request_error_cls=request_error_cls),
                self.name,
                log=log,
                error_cls=error_cls,
            )
        apply_scheduler(pipe, spec, log=log)
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=False, log=log)


class SdxlLoraLoader(DiffusersLoader):
    """SDXL + LoRA：调度器默认 ``euler``（与底座不同），权重优先用预挂载文件。"""

    name = "sdxl-lora"
    supports_img2img = True
    supports_control = True

    def required_repos(self, spec: dict) -> list[str]:
        repos = super().required_repos(spec)
        if "xinsir/controlnet-union-sdxl-1.0" not in repos:
            repos.append("xinsir/controlnet-union-sdxl-1.0")
        return repos
    supports_inpaint = True

    def local_lora_weight(self, spec: dict, ctx: LoadContext) -> str | None:
        """命中预挂载的 LoRA 权重文件；配置缺字段时返回 None，由 construct 归为请求错误。"""
        return _local_lora_weight(spec, ctx)

    def construct(  # noqa: ANN001, ANN201 - 签名与基类一致，参数不逐个标注
        self,
        spec,
        *,
        source,
        local_lora_weight=None,
        local_style_weight=None,
        local_style_weights=None,
        on_lora_download=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        lora = spec.get("lora") or {}
        lora_repo = str(lora.get("repo") or "").strip()
        lora_weight = str(lora.get("weight") or "").strip()
        if not lora_repo or not lora_weight:
            raise request_error_cls("sdxl-lora 需要 lora.repo 与 lora.weight")

        from diffusers import StableDiffusionXLPipeline

        pipe = from_pretrained_with_variant_fallback(
            StableDiffusionXLPipeline,
            source,
            self._base_kwargs(spec, request_error_cls=request_error_cls),
            self.name,
            log=log,
            error_cls=error_cls,
        )
        apply_scheduler(pipe, spec, default_type="euler", log=log)
        # Always give the main LoRA a stable name so a later style-only switch
        # can set/delete adapters deterministically instead of inheriting
        # PEFT's process-dependent ``default_0``.
        adapter_kwargs = {"adapter_name": ACCEL_LORA_ADAPTER}

        def load_weights(source, **kwargs):  # noqa: ANN001, ANN202
            try:
                pipe.load_lora_weights(source, **kwargs)
            except TypeError as exc:
                # Very small third-party test doubles / older mixins may not
                # accept adapter_name; retry only for that specific argument.
                if "adapter_name" not in str(exc):
                    raise
                retry = {key: value for key, value in kwargs.items() if key != "adapter_name"}
                pipe.load_lora_weights(source, **retry)

        if local_lora_weight:
            log(f"[load] 使用预挂载 LoRA 权重：{local_lora_weight}")
            load_weights(
                os.path.dirname(local_lora_weight) or ".",
                weight_name=os.path.basename(local_lora_weight),
                **adapter_kwargs,
            )
        else:
            from hub_download import active_model_source, hub_file_download

            downloaded = hub_file_download(lora_repo, lora_weight, log=log)
            log(f"[load] LoRA 权重就绪：{opaque(downloaded)}")
            if on_lora_download is not None:
                on_lora_download(downloaded)
            if active_model_source() == "modelscope" and downloaded:
                load_weights(
                    os.path.dirname(downloaded) or ".",
                    weight_name=os.path.basename(downloaded),
                    **adapter_kwargs,
                )
            else:
                load_weights(lora_repo, weight_name=lora_weight, **adapter_kwargs)
        log(f"[load] LoRA 已挂载：{lora_repo}/{lora_weight}")
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            existing_adapters=[(ACCEL_LORA_ADAPTER, 1.0)],
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=False, log=log)


class Flux2Loader(DiffusersLoader):
    """Flux.2：走 ``device_map`` 分层装载，不替换调度器、不做转设备。

    该家族的基础管线（``Flux2KleinPipeline``）原生接收 ``image=[PIL...]`` 参考条件：
    daemon 的 ``run_task`` 直接把解码后的参考图列表作为 ``image=`` kwargs 传入，
    **不需要** ``AutoPipelineForImage2Image.from_pipe``、也没有 strength 语义。

    可选 LoRA（``pipeline.lora = {repo, weight, scale?}``）：``Flux2KleinPipeline`` 自带
    ``Flux2LoraLoaderMixin``，与 ``sdxl-lora`` 同一套"预挂载优先 → hf_hub_download → 挂载"
    流程；区别是 LoRA 属于 flux2 底座的可选叠加项，不是独立 loader，缺省时行为不变。
    PEFT 格式（``base_model.model.*``）由 diffusers 0.43 的 ``Flux2LoraLoaderMixin`` 自行
    转成 ``diffusion_model.*``，这里只负责把权重交给它。

    原生局部重绘（本轮不接入，只留结论）：diffusers 0.43 的 ``AutoPipelineForInpainting``
    mapping 里没有 flux2-klein，必须按显式类 ``Flux2KleinInpaintPipeline`` 加载；且它的内部
    1 MP 面积上限会把画布静默缩小（如 1536×864 → 1360×768），出图尺寸与扩图接缝不可控，
    因此 Phase C1 不把它接进默认扩图路径（详见 docs/SPEC.md §2.2 的「原生局部重绘未接入」）。
    """

    name = "flux2"
    supports_reference = True

    def local_lora_weight(self, spec: dict, ctx: LoadContext) -> str | None:
        """命中预挂载的 LoRA 权重文件；配置缺字段时返回 None，由 construct 归为请求错误。"""
        return _local_lora_weight(spec, ctx)

    def _mount_lora(  # noqa: ANN001, ANN201 - lora 是 construct 解析后的三元组
        self,
        pipe,
        lora,
        *,
        local_lora_weight=None,
        hotswap=False,
        on_lora_download=None,
        log=print,
        error_cls=RuntimeError,
    ):
        """挂载 flux2 LoRA（可选 scale）；任何挂载异常都归为加载失败，不静默出图不带 LoRA。"""
        repo, weight, scale = lora
        try:
            load_lora = getattr(pipe, "load_lora_weights", None)
            if not callable(load_lora):
                raise RuntimeError("该管线没有 load_lora_weights()，不能挂载 LoRA")
            hotswap_requested = bool(hotswap)
            if local_lora_weight:
                log(f"[load] 使用预挂载 LoRA 权重：{local_lora_weight}")
                load_kwargs = {
                    "weight_name": os.path.basename(local_lora_weight),
                    "adapter_name": FLUX2_LORA_ADAPTER,
                }
                if hotswap_requested:
                    load_kwargs["hotswap"] = True
                load_lora(os.path.dirname(local_lora_weight) or ".", **load_kwargs)
            else:
                from hub_download import active_model_source, hub_file_download

                downloaded = hub_file_download(repo, weight, log=log)
                log(f"[load] LoRA 权重就绪：{opaque(downloaded)}")
                if on_lora_download is not None:
                    on_lora_download(downloaded)
                if active_model_source() == "modelscope" and downloaded:
                    load_kwargs = {
                        "weight_name": os.path.basename(downloaded),
                        "adapter_name": FLUX2_LORA_ADAPTER,
                    }
                    if hotswap_requested:
                        load_kwargs["hotswap"] = True
                    load_lora(os.path.dirname(downloaded) or ".", **load_kwargs)
                else:
                    load_kwargs = {"weight_name": weight, "adapter_name": FLUX2_LORA_ADAPTER}
                    if hotswap_requested:
                        load_kwargs["hotswap"] = True
                    load_lora(repo, **load_kwargs)
            if scale != 1.0:
                set_adapters = getattr(pipe, "set_adapters", None)
                if not callable(set_adapters):
                    raise RuntimeError("该管线没有 set_adapters()，无法应用 lora.scale")
                set_adapters(FLUX2_LORA_ADAPTER, adapter_weights=scale)
        except Exception as exc:  # noqa: BLE001 - 分类后原样上抛，不吞异常
            if isinstance(exc, error_cls):
                raise
            raise error_cls(f"flux2 LoRA 挂载失败：{short(exc)}") from exc
        scale_text = f"（scale={scale}）" if scale != 1.0 else ""
        log(f"[load] flux2 LoRA 已挂载：{repo}/{weight}{scale_text}")

    def construct(  # noqa: ANN001, ANN201 - 签名与基类一致，参数不逐个标注
        self,
        spec,
        *,
        source,
        local_lora_weight=None,
        local_style_weight=None,
        local_style_weights=None,
        local_quantized_weight=None,
        on_lora_download=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        _reject_unsupported_single_file(spec, self.name, request_error_cls)
        # 先校验 LoRA 配置：缺字段是请求错误（400），不能等底座加载几十秒后才报。
        lora = _lora_config(spec, request_error_cls)
        from diffusers import AutoPipelineForText2Image

        kwargs = self._base_kwargs(spec, request_error_cls=request_error_cls)
        quantization = spec.get("quantization")
        if isinstance(quantization, dict) and quantization.get("scheme") == "gguf":
            kwargs["transformer"] = ZImageLoader._load_gguf_transformer(
                spec,
                source=source,
                quantization=quantization,
                default_model_class="Flux2Transformer2DModel",
                local_quantized_weight=local_quantized_weight,
                log=log,
                error_cls=error_cls,
                request_error_cls=request_error_cls,
            )
        used_device_map, _device_count = self._apply_device_map_kwarg(
            spec, kwargs, default_map="balanced", log=log
        )
        pipe = from_pretrained_with_variant_fallback(
            AutoPipelineForText2Image, source, kwargs, self.name, log=log, error_cls=error_cls
        )
        # LoRA 在转设备/cpuOffload 前挂载：注入的适配器层跟随管线一起上卡或挂 offload hook；
        # device_map="balanced" 路径不转设备，直接挂在已分片的 transformer 上。
        if lora is not None:
            self._mount_lora(
                pipe,
                lora,
                local_lora_weight=local_lora_weight,
                hotswap=spec.get("adapterHotswap") is True,
                on_lora_download=on_lora_download,
                log=log,
                error_cls=error_cls,
            )
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            existing_adapters=[(FLUX2_LORA_ADAPTER, lora[2])] if lora is not None else None,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=used_device_map, log=log)


class ZImageLoader(DiffusersLoader):
    """Z-Image（S3-DiT）：默认 ``bf16``，支持 ``AutoPipelineForImage2Image/Inpainting.from_pipe``。"""

    name = "zimage"
    default_dtype = "bf16"
    supports_img2img = True
    supports_inpaint = True

    def construct(  # noqa: ANN001, ANN201
        self,
        spec,
        *,
        source,
        local_lora_weight=None,
        local_style_weight=None,
        local_style_weights=None,
        local_quantized_weight=None,
        on_lora_download=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        _reject_unsupported_single_file(spec, self.name, request_error_cls)
        import diffusers

        quantization = spec.get("quantization")
        if isinstance(quantization, dict) and quantization.get("scheme") == "gguf":
            return self._construct_gguf(
                spec,
                source=source,
                quantization=quantization,
                local_quantized_weight=local_quantized_weight,
                local_style_weight=local_style_weight,
                local_style_weights=local_style_weights,
                log=log,
                error_cls=error_cls,
                request_error_cls=request_error_cls,
            )

        factory = getattr(diffusers, "ZImagePipeline", None) or diffusers.AutoPipelineForText2Image
        kwargs = self._base_kwargs(spec, request_error_cls=request_error_cls)
        used_device_map, _device_count = self._apply_device_map_kwarg(spec, kwargs, log=log)
        pipe = from_pretrained_with_variant_fallback(
            factory, source, kwargs, self.name, log=log, error_cls=error_cls
        )
        apply_scheduler(pipe, spec, log=log)
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=used_device_map, log=log)

    @staticmethod
    def _download_revision_of(spec: dict, repo: str, filename: str) -> str | None:
        downloads = spec.get("downloads")
        if not isinstance(downloads, list):
            return None
        for entry in downloads:
            if not isinstance(entry, dict) or str(entry.get("repo") or "") != repo:
                continue
            files = entry.get("files")
            if isinstance(files, list) and filename in [str(item) for item in files]:
                revision = entry.get("revision")
                return revision.strip() if isinstance(revision, str) and revision.strip() else None
        return None

    @classmethod
    def _load_gguf_transformer(  # noqa: ANN001, ANN201
        cls,
        spec,
        *,
        source,
        quantization,
        default_model_class="ZImageTransformer2DModel",
        local_quantized_weight=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        """通用 GGUF DiT 主干加载：供 Z-Image / FLUX.2 / Chroma 共用。"""
        import diffusers

        components = quantization.get("components")
        transformer_spec = components.get("transformer") if isinstance(components, dict) else None
        if not isinstance(transformer_spec, dict):
            raise request_error_cls("pipeline.quantization.components.transformer 缺失")
        repo = str(transformer_spec.get("repo") or "").strip()
        filename = str(transformer_spec.get("file") or "").strip()
        if not repo or not filename:
            raise request_error_cls("pipeline.quantization.components.transformer 需要 repo 与 file")

        gguf_path = local_quantized_weight
        if not gguf_path:
            from hub_download import hub_file_download

            revision = cls._download_revision_of(spec, repo, filename)
            log(f"[load] 读取 GGUF 主干 {repo}/{filename}" + (f"@{revision[:12]}" if revision else ""))
            gguf_path = hub_file_download(repo, filename, revision=revision, log=log)
        else:
            log(f"[load] 使用预挂载 GGUF 主干：{opaque(gguf_path)}")

        model_class_name = str(transformer_spec.get("modelClass") or default_model_class)
        model_cls = getattr(diffusers, model_class_name, None)
        config_cls = getattr(diffusers, "GGUFQuantizationConfig", None)
        if model_cls is None or config_cls is None:
            raise error_cls(
                f"当前 diffusers 缺少 {model_class_name} / GGUFQuantizationConfig，无法加载 GGUF 主干"
            )
        config_repo = str(transformer_spec.get("configRepo") or spec.get("base") or "").strip()
        config_subfolder = str(transformer_spec.get("configSubfolder") or "transformer").strip()
        if isinstance(source, str) and source and os.path.isdir(os.path.join(source, config_subfolder)):
            config_repo = source
        compute_dtype, compute_label = _resolve_gguf_compute_dtype(
            quantization, request_error_cls=request_error_cls, log=log
        )
        kwargs = {
            "config": config_repo,
            "subfolder": config_subfolder,
            "quantization_config": config_cls(compute_dtype=compute_dtype),
        }
        signature = inspect.signature(model_cls.from_single_file)
        if "dtype" in signature.parameters:
            kwargs["dtype"] = compute_dtype
        else:
            kwargs["torch_dtype"] = compute_dtype
        log(
            f"[load] 加载 {model_class_name} GGUF 主干"
            f"（{quantization.get('scheme')} / computeDtype={compute_label}）…"
        )
        return model_cls.from_single_file(str(gguf_path), **kwargs)

    def _construct_gguf(  # noqa: ANN001, ANN201
        self,
        spec,
        *,
        source,
        quantization,
        local_quantized_weight=None,
        local_style_weight=None,
        local_style_weights=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        """加载「GGUF DiT + 原仓 Text Encoder/VAE/tokenizer」并组装 ZImagePipeline。"""
        import diffusers

        transformer = self._load_gguf_transformer(
            spec,
            source=source,
            quantization=quantization,
            default_model_class="ZImageTransformer2DModel",
            local_quantized_weight=local_quantized_weight,
            log=log,
            error_cls=error_cls,
            request_error_cls=request_error_cls,
        )
        factory = getattr(diffusers, "ZImagePipeline", None) or diffusers.AutoPipelineForText2Image
        pipe_kwargs = self._base_kwargs(spec, request_error_cls=request_error_cls)
        pipe_kwargs["transformer"] = transformer
        used_device_map, _device_count = self._apply_device_map_kwarg(spec, pipe_kwargs, log=log)
        pipe = from_pretrained_with_variant_fallback(
            factory, source, pipe_kwargs, self.name, log=log, error_cls=error_cls
        )
        apply_scheduler(pipe, spec, log=log)
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=used_device_map, log=log)


class SanaSprintLoader(DiffusersLoader):
    """SANA-Sprint（1.6B Linear DiT，1~4 步）：默认 ``bf16``，纯文生图极速底座。"""

    name = "sana-sprint"
    default_dtype = "bf16"

    @staticmethod
    def _supports_native_bf16() -> bool:
        try:
            import torch

            if not torch.cuda.is_available():
                return True
            major, _minor = torch.cuda.get_device_capability(0)
            return major >= 8
        except Exception:  # noqa: BLE001 - 检测失败时不额外改动管线
            return True

    def construct(  # noqa: ANN001, ANN201
        self,
        spec,
        *,
        source,
        local_lora_weight=None,
        local_style_weight=None,
        local_style_weights=None,
        on_lora_download=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        _reject_unsupported_single_file(spec, self.name, request_error_cls)
        import diffusers
        import torch

        factory = getattr(diffusers, "SanaSprintPipeline", None) or diffusers.AutoPipelineForText2Image
        kwargs = self._base_kwargs(spec, request_error_cls=request_error_cls)
        used_device_map, _device_count = self._apply_device_map_kwarg(spec, kwargs, log=log)
        pipe = from_pretrained_with_variant_fallback(
            factory, source, kwargs, self.name, log=log, error_cls=error_cls
        )
        # Turing (sm_75, T4) 的 cuDNN 缺少 AutoencoderDC 所需 bf16 conv2d 引擎；
        # 仅将解码 VAE 升为 fp32（与解码入口做 dtype 对齐）即可保留主体 bf16 稳定性并绕开引擎报错。
        if (
            kwargs.get("torch_dtype") == getattr(torch, "bfloat16", None)
            and not self._supports_native_bf16()
            and getattr(pipe, "vae", None) is not None
        ):
            pipe.vae.to(dtype=torch.float32)
            orig_decode = pipe.vae.decode

            @functools.wraps(orig_decode)
            def _decode_fp32(z, *args, **kwargs_inner):
                if hasattr(z, "dtype") and z.dtype != torch.float32:
                    z = z.to(dtype=torch.float32)
                return orig_decode(z, *args, **kwargs_inner)

            pipe.vae.decode = _decode_fp32
            log("[load] sana-sprint: GPU 无原生 bf16（sm<80），VAE 已升为 fp32")
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=used_device_map, log=log)


class QwenImage21Loader(DiffusersLoader):
    """Qwen-Image 2.1（7B 单流 DiT + Qwen3-VL-8B）：默认 ``bf16``，支持原生多图参考与编辑。

    ``QwenImage21Pipeline`` 同时承接纯文生图与多图参考条件（``image=[PIL...]``，与 ``flux2``
    同走 ``supports_reference`` 路径，不走加噪 img2img）；真实 CFG 入口参数名为 ``true_cfg_scale``
    （在 ``filter_call_kwargs`` 自动从 ``cfg`` 映射，``> 1`` 时才生效 ``negative_prompt``）。
    """

    name = "qwen-image-2.1"
    default_dtype = "bf16"
    supports_reference = True

    def construct(  # noqa: ANN001, ANN201
        self,
        spec,
        *,
        source,
        local_lora_weight=None,
        local_style_weight=None,
        local_style_weights=None,
        local_quantized_weight=None,
        on_lora_download=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        _reject_unsupported_single_file(spec, self.name, request_error_cls)
        import diffusers

        factory = getattr(diffusers, "QwenImage21Pipeline", None) or diffusers.AutoPipelineForText2Image
        kwargs = self._base_kwargs(spec, request_error_cls=request_error_cls)
        quantization = spec.get("quantization")
        if isinstance(quantization, dict) and quantization.get("scheme") == "gguf":
            kwargs["transformer"] = ZImageLoader._load_gguf_transformer(
                spec,
                source=source,
                quantization=quantization,
                default_model_class="QwenImage21Transformer2DModel",
                local_quantized_weight=local_quantized_weight,
                log=log,
                error_cls=error_cls,
                request_error_cls=request_error_cls,
            )
        used_device_map, _device_count = self._apply_device_map_kwarg(spec, kwargs, log=log)
        pipe = from_pretrained_with_variant_fallback(
            factory, source, kwargs, self.name, log=log, error_cls=error_cls
        )
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=used_device_map, log=log)


class Krea2Loader(DiffusersLoader):
    """Krea 2 Turbo: native Diffusers pipeline, no reference/edit claims."""

    name = "krea2"
    default_dtype = "bf16"

    def construct(self, spec, *, source, local_lora_weight=None, local_style_weight=None,
                  local_style_weights=None, local_quantized_weight=None, on_lora_download=None,
                  log=print, error_cls=RuntimeError, request_error_cls=ValueError):
        _reject_unsupported_single_file(spec, self.name, request_error_cls)
        import diffusers

        factory = getattr(diffusers, "Krea2Pipeline", None)
        if factory is None:
            raise error_cls("Krea 2 需要包含 Krea2Pipeline 的 diffusers 0.43.0 运行环境")
        kwargs = self._base_kwargs(spec, request_error_cls=request_error_cls)
        quantization = spec.get("quantization")
        if isinstance(quantization, dict) and quantization.get("scheme") == "gguf":
            kwargs["transformer"] = ZImageLoader._load_gguf_transformer(
                spec,
                source=source,
                quantization=quantization,
                default_model_class="Krea2Transformer2DModel",
                local_quantized_weight=local_quantized_weight,
                log=log,
                error_cls=error_cls,
                request_error_cls=request_error_cls,
            )
        pipe = from_pretrained_with_variant_fallback(
            factory, source, kwargs, self.name, log=log, error_cls=error_cls,
        )
        # Turbo's native scheduler reads is_distilled from model_index.json and
        # applies mu=1.15. Replacing it with an SD Euler scheduler is incorrect.
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=False, log=log)


class _Flux3PipelineAdapter:
    """Adapt Diffusers ModularPipeline (FLUX.3 distilled) to the Worker pipe contract."""

    def __init__(self, pipe, *, components_manager=None):
        self._pipe = pipe
        self._components_manager = components_manager

    def __call__(
        self,
        prompt,
        width: int = 1024,
        height: int = 1024,
        num_inference_steps: int = 16,
        generator=None,
    ):
        import types

        kwargs = {
            "prompt": prompt,
            "width": width,
            "height": height,
            "num_inference_steps": num_inference_steps,
            "output": "images",
        }
        if generator is not None:
            kwargs["generator"] = generator
        result = self._pipe(**kwargs)
        if hasattr(result, "images"):
            return result
        return types.SimpleNamespace(images=list(result))

    def enable_model_cpu_offload(self):
        if self._components_manager is not None:
            offload = getattr(self._components_manager, "enable_auto_cpu_offload", None)
            if callable(offload):
                offload(device="cuda")
                return
        offload = getattr(self._pipe, "enable_model_cpu_offload", None)
        if callable(offload):
            offload()
            return
        raise RuntimeError("FLUX.3 ModularPipeline 缺少 ComponentsManager.enable_auto_cpu_offload")

    def to(self, *args, **kwargs):
        self._pipe.to(*args, **kwargs)
        return self

    def __getattr__(self, name: str):
        return getattr(self._pipe, name)


class Flux3Loader(DiffusersLoader):
    """FLUX.3 Image Klein (5.6B DiT + Qwen3-VL-4B): Diffusers ModularPipeline, no remote code."""

    name = "flux3"
    default_dtype = "bf16"

    @staticmethod
    def _resolve_classes(error_cls=RuntimeError):
        import diffusers

        modular = getattr(diffusers, "ModularPipeline", None)
        transformer = getattr(diffusers, "Flux3Transformer2DModel", None)
        if modular is None or transformer is None:
            raise error_cls(
                "FLUX.3 Image Klein 需要包含 ModularPipeline 与 Flux3Transformer2DModel 的 diffusers 0.43.0 运行环境"
            )
        components_manager_cls = getattr(diffusers, "ComponentsManager", None)
        if components_manager_cls is None:
            try:
                from diffusers.modular_pipelines import ComponentsManager as cm_cls

                components_manager_cls = cm_cls
            except Exception:
                components_manager_cls = None
        return modular, components_manager_cls

    def load(self, spec, ctx):
        # Fail before downloading ~18.93 GiB on an incompatible Worker environment.
        _reject_unsupported_single_file(spec, self.name, ctx.request_error_cls)
        self._resolve_classes(ctx.error_cls)
        return super().load(spec, ctx)

    def construct(
        self,
        spec,
        *,
        source,
        local_lora_weight=None,
        local_style_weight=None,
        local_style_weights=None,
        local_quantized_weight=None,
        on_lora_download=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        _reject_unsupported_single_file(spec, self.name, request_error_cls)
        modular_cls, components_manager_cls = self._resolve_classes(error_cls)
        import torch

        dtype = self._resolve_dtype(spec, request_error_cls=request_error_cls)
        vae_dtype = getattr(torch, "float32", dtype)
        local_only = spec.get("maintainedPlan") is not None
        quantization = spec.get("quantization")
        use_gguf = isinstance(quantization, dict) and quantization.get("scheme") == "gguf"
        components_manager = None
        from_kwargs = {"trust_remote_code": False}
        if local_only:
            from_kwargs["local_files_only"] = True
        if spec.get("cpuOffload") is True:
            if components_manager_cls is None:
                raise error_cls("FLUX.3 启用 cpuOffload 需要 diffusers ComponentsManager")
            components_manager = components_manager_cls()
            from_kwargs["components_manager"] = components_manager
        try:
            pipe = modular_cls.from_pretrained(source, **from_kwargs)
            # ModularPipeline.blocks returns deepcopy(self._blocks); mutate _blocks directly.
            blocks = getattr(pipe, "_blocks", None)
            sub_blocks = getattr(blocks, "sub_blocks", None)
            if isinstance(sub_blocks, dict):
                sub_blocks.pop("prompt_upsampler", None)
            if use_gguf:
                gguf_transformer = ZImageLoader._load_gguf_transformer(
                    spec,
                    source=source,
                    quantization=quantization,
                    default_model_class="Flux3Transformer2DModel",
                    local_quantized_weight=local_quantized_weight,
                    log=log,
                    error_cls=error_cls,
                    request_error_cls=request_error_cls,
                )
                component_names = ["text_encoder", "tokenizer", "vae"]
                dtype_map = {"text_encoder": dtype, "vae": vae_dtype}
                safetensors_map = {"text_encoder": True, "vae": True}
            else:
                gguf_transformer = None
                component_names = ["text_encoder", "tokenizer", "transformer", "vae"]
                dtype_map = {"text_encoder": dtype, "transformer": dtype, "vae": vae_dtype}
                safetensors_map = {"text_encoder": True, "transformer": True, "vae": True}
            load_kwargs = {
                "names": component_names,
                "pretrained_model_name_or_path": source,
                "dtype": dtype_map,
                "use_safetensors": safetensors_map,
            }
            if local_only:
                load_kwargs["local_files_only"] = True
            pipe.load_components(**load_kwargs)
            if gguf_transformer is not None:
                pipe.update_components(transformer=gguf_transformer)
        except Exception as exc:
            from pipeline_loader import is_gated_repo_error, is_oom_error

            if is_oom_error(exc) or is_gated_repo_error(exc):
                raise
            raise error_cls(f"FLUX.3 组件加载失败：{short(exc)}") from exc
        adapter = _Flux3PipelineAdapter(pipe, components_manager=components_manager)
        mount_style_lora(
            adapter,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(adapter, spec, used_device_map=False, log=log)


class MossImageLoader(DiffusersLoader):
    """Load audited, bundled MOSS components; never execute snapshot Python."""

    name = "moss_image"
    default_dtype = "bf16"

    @staticmethod
    def _check_dependencies(error_cls=RuntimeError, pins=None):
        import importlib.metadata
        from packaging.version import Version

        for package, minimum in (("torch", "2.9"), ("transformers", "5.3"), ("diffusers", "0.43.0")):
            actual = importlib.metadata.version(package)
            if Version(actual) < Version(minimum):
                raise error_cls(f"MOSS-Image 需要 {package}>={minimum}，当前 {actual}；请使用独立运行环境")
        for package, expected in (pins or {}).items():
            actual = importlib.metadata.version(package)
            if Version(actual).base_version != expected:
                raise error_cls(f"MOSS-Image 固定方案需要 {package}=={expected}，当前 {actual}")

    def load(self, spec, ctx):
        # Fail before downloading ~27 GB on an incompatible private Worker.
        _reject_unsupported_single_file(spec, self.name, ctx.request_error_cls)
        self._check_dependencies(ctx.error_cls, spec.get("dependencyVersions"))
        return super().load(spec, ctx)

    def local_lora_weight(self, spec: dict, ctx: LoadContext) -> str | None:
        return _local_lora_weight(spec, ctx)

    def switch_adapters(self, pipe, spec: dict, ctx: LoadContext) -> bool:  # noqa: ANN001
        # MOSS-Image LoRA weights are fused in-place into transformer Linear layers; reload on adapter change.
        return False

    def construct(self, spec, *, source, local_lora_weight=None, local_style_weight=None,
                  local_style_weights=None, on_lora_download=None, log=print,
                  error_cls=RuntimeError, request_error_cls=ValueError):
        _reject_unsupported_single_file(spec, self.name, request_error_cls)
        self._check_dependencies(error_cls, spec.get("dependencyVersions"))
        from worker.inference.moss_image import apply_moss_lora, load_moss_pipeline

        dtype = self._resolve_dtype(spec, request_error_cls=request_error_cls)
        lora = _lora_config(spec, request_error_cls, label="moss_image")
        slg = spec.get("slg", {"enabled": True, "layer": 22})
        if (not isinstance(slg, dict) or type(slg.get("enabled")) is not bool
                or type(slg.get("layer")) is not int or not 0 <= slg["layer"] < 42):
            raise request_error_cls("MOSS-Image slg 需要 enabled 布尔值与 0..41 的 layer")
        try:
            pipe = load_moss_pipeline(source, dtype=dtype, slg=slg,
                                      scheduler_spec=spec.get("scheduler"))
        except Exception as exc:
            from pipeline_loader import is_oom_error
            if is_oom_error(exc):
                raise
            raise error_cls(f"MOSS-Image 组件加载失败：{short(exc)}") from exc
        if lora is not None:
            repo, weight, scale = lora
            raw_lora = spec.get("lora") or {}
            revision = str(raw_lora.get("revision") or "").strip() or None
            try:
                if local_lora_weight:
                    log(f"[load] 使用预挂载 MOSS-Image LoRA 权重：{local_lora_weight}")
                    lora_path = local_lora_weight
                else:
                    from hub_download import hub_file_download

                    lora_path = hub_file_download(repo, weight, revision=revision, log=log)
                    log(f"[load] MOSS-Image LoRA 权重就绪：{lora_path}")
                    if on_lora_download is not None:
                        on_lora_download(lora_path)
                apply_moss_lora(pipe.transformer, lora_path, scale=scale, log=log)
            except Exception as exc:
                from pipeline_loader import is_oom_error
                if is_oom_error(exc):
                    raise
                raise error_cls(f"MOSS-Image LoRA 加载失败：{short(exc)}") from exc
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=False, log=log)


class ChromaLoader(DiffusersLoader):
    """Chroma1-HD（8.9B 去蒸馏 Apache-2.0 FLUX 派生 DiT）：支持真实 CFG、负向词、GGUF 量化与 styleLora。"""

    name = "chroma"
    default_dtype = "bf16"
    supports_img2img = True
    supports_inpaint = True

    def construct(  # noqa: ANN001, ANN201
        self,
        spec,
        *,
        source,
        local_lora_weight=None,
        local_style_weight=None,
        local_style_weights=None,
        local_quantized_weight=None,
        on_lora_download=None,
        log=print,
        error_cls=RuntimeError,
        request_error_cls=ValueError,
    ):
        _reject_unsupported_single_file(spec, self.name, request_error_cls)
        import diffusers

        factory = getattr(diffusers, "ChromaPipeline", None) or diffusers.AutoPipelineForText2Image
        kwargs = self._base_kwargs(spec, request_error_cls=request_error_cls)
        quantization = spec.get("quantization")
        if isinstance(quantization, dict) and quantization.get("scheme") == "gguf":
            kwargs["transformer"] = ZImageLoader._load_gguf_transformer(
                spec,
                source=source,
                quantization=quantization,
                default_model_class="ChromaTransformer2DModel",
                local_quantized_weight=local_quantized_weight,
                log=log,
                error_cls=error_cls,
                request_error_cls=request_error_cls,
            )
        used_device_map, _device_count = self._apply_device_map_kwarg(spec, kwargs, log=log)
        pipe = from_pretrained_with_variant_fallback(
            factory, source, kwargs, self.name, log=log, error_cls=error_cls
        )
        apply_scheduler(pipe, spec, log=log)
        mount_style_lora(
            pipe,
            spec,
            local_weight=local_style_weight,
            local_weights=local_style_weights,
            log=log,
            error_cls=error_cls,
        )
        return self._place_pipe(pipe, spec, used_device_map=used_device_map, log=log)
