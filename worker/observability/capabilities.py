"""能力协商与硬件快照：``/health.capabilities`` / ``/health.hardware`` 的唯一组装点。

为什么单独成模块：Host 要用 capabilities 决定「能不能走 binary / SSE / 某个 loader」，
声明错会让 Host 发出注定失败的请求。这里只声明**真实可用**的能力——来源是 loader
注册表与当前进程已加载的 torch，不照抄契约。

``hardware`` 允许为 None（CPU 容器 / 驱动不可读）：Host 只把它用于 UI 与模型建议，
不做硬门槛；显存不足由任务执行期返回 ``gpu_unavailable`` / OOM。
"""

from __future__ import annotations

import sys

MIB = 1024 * 1024


def has_mesh3d_pbr_ops() -> bool:
    """探测 3D PBR 预编译 CUDA/C++ 扩展是否真实可用（不触发重库 import）。"""
    try:
        import importlib.util
        return all(
            importlib.util.find_spec(name) is not None
            for name in ("custom_rasterizer", "mesh_inpaint_processor")
        )
    except Exception:
        return False


def mesh3d_capabilities(
    *, geometry: bool = True, pbr: bool = False, trellis2: bool = False, flash_vdm: bool = False, models=None
) -> dict:
    """生成 3D 能力子块，保证 /health 与 ready 握手口径一致且不虚标 PBR。"""
    if models is None:
        models = []
        if geometry:
            # flashVdm 只在真正装了 turbo VAE 资产时上报：Host 用它决定要不要在卡片上标「快抽」。
            models.append({"id": "hunyuan3d-2mini", "texture": False, "flashVdm": bool(flash_vdm)})
        if pbr:
            models.append({"id": "hunyuan3d-2.1", "texture": True})
        if trellis2:
            models.append({"id": "trellis2-4b", "texture": True})
    return {
        "geometry": bool(geometry),
        "pbr": bool(pbr or trellis2),
        "flashVdm": bool(flash_vdm),
        "models": list(models),
    }


def spatial3dgs_capabilities(*, available: bool = True, models=None, formats=None) -> dict:
    """生成实验性单图 3DGS 能力子块，供 Host 在调度前校验证实支持。"""
    return {
        "available": bool(available),
        "formats": list(formats) if formats is not None else ["spz", "ply"],
        "models": list(models) if models is not None else ["ml-sharp"],
    }


def video_capabilities(
    *,
    models=None,
    backends=None,
    nvfp4_ready: bool = False,
    sage_attention: bool = False,
) -> dict:
    """生成开源视频能力子块，供 Host 协商 /health.capabilities.video。"""
    return {
        "models": list(models) if models is not None else ["wan22-i2v-a14b"],
        "backends": list(backends) if backends is not None else ["wan22"],
        "nvfp4Ready": bool(nvfp4_ready),
        "sageAttention": bool(sage_attention),
    }


def capabilities_payload(
    *,
    loaders=(),
    reference_loaders=(),
    img2img_loaders=(),
    control_loaders=(),
    inpaint_loaders=(),
    quantization=(),
    result_modes=("inline", "binary"),
    tools=("generate", "upscale"),
    worker_profile="runtime",
    mesh3d=None,
    spatial3dgs=None,
    video=None,
    zero_disk: bool | None = None,
    artifact_max_mb: int | None = None,
    e2ee: str | None = None,
) -> dict:
    """按实际注册的 loader 生成能力位；未注册的能力不虚标。"""
    # Resolve the lazy export without importing Torch at health time. Older
    # installed Diffusers builds lacking Union Img2Img must not advertise it.
    from importlib.util import find_spec
    from pathlib import Path

    try:
        spec = find_spec("diffusers")
        union_img2img = bool(spec and spec.origin and (
            Path(spec.origin).parent / "pipelines" / "controlnet" / "pipeline_controlnet_union_sd_xl_img2img.py"
        ).is_file())
    except (ImportError, ValueError):
        union_img2img = False
    payload = {
        "result_modes": list(result_modes),
        "events": True,
        "artifact_range": True,
        # 阅后即焚：真实实现是内存池，DELETE 一定能释放；磁盘后端也能删文件，
        # 所以两者都是 True，这个位表达的是「协议支持」而不是「当前用的哪条路径」。
        "artifact_delete": True,
        # 运行中取消：POST /cancel（排队直接出队、运行中置标记并在采样步中止）。
        # Host 用这个能力位决定 abort 轮询还是回退旧 Worker 的合作式停止。
        "cancel": True,
        "tools": list(tools),
        "loaders": list(loaders),
        "reference": bool(reference_loaders),
        "hires_fix": bool(img2img_loaders),
        "hires_fix_loaders": list(img2img_loaders),
        "inpaint": bool(inpaint_loaders),
        "control": bool(control_loaders),
        "control_img2img": union_img2img and bool(set(control_loaders) & set(img2img_loaders)),
        "quantization": list(quantization),
        "style_lora": True,
        "maintained_plans": True,
    }
    if zero_disk is None or artifact_max_mb is None:
        from worker.jobs.artifacts import artifact_backend, artifact_max_bytes

        if zero_disk is None:
            zero_disk = artifact_backend() == "memory"
        if artifact_max_mb is None:
            artifact_max_mb = artifact_max_bytes() // MIB
    payload["zero_disk"] = bool(zero_disk)
    payload["artifact_max_mb"] = int(artifact_max_mb)
    # 只有真正启用了密码学后端才声明；Host 据此决定是否走握手。缺失 = 明文协议。
    if e2ee:
        payload["e2ee"] = str(e2ee)
    payload["worker_profile"] = str(worker_profile or "runtime")
    payload["mesh3d"] = (
        mesh3d
        if isinstance(mesh3d, dict)
        else mesh3d_capabilities(geometry="mesh3d" in payload["tools"])
    )
    if isinstance(spatial3dgs, dict):
        payload["spatial3dgs"] = spatial3dgs
    elif "spatial3dgs" in payload["tools"]:
        payload["spatial3dgs"] = spatial3dgs_capabilities()
    if isinstance(video, dict):
        payload["video"] = video
    elif "video" in payload["tools"]:
        payload["video"] = video_capabilities()
    return payload


def quantization_payload() -> list[str]:
    """当前解释器真实可用的权重量化格式；不 import 重库。"""
    try:
        import importlib.util

        return ["gguf"] if importlib.util.find_spec("gguf") is not None else []
    except Exception:  # noqa: BLE001 - 探测失败只按不可用处理
        return []


def hardware_payload() -> dict | None:
    """只读 torch 的 GPU 信息；未加载 torch / 无 CUDA 时返回 None（不触发重库 import）。"""
    torch = sys.modules.get("torch")
    if torch is None:
        return None
    try:
        cuda = torch.cuda
        if not cuda.is_available():
            return None
        props = cuda.get_device_properties(0)
        total = int(getattr(props, "total_memory", 0) or 0)
        cards = []
        for index in range(int(cuda.device_count())):
            card = cuda.get_device_properties(index)
            try:
                free, capacity = cuda.mem_get_info(index)
            except Exception:
                free, capacity = None, getattr(card, "total_memory", None)
            cards.append({"name": str(getattr(card, "name", "") or ""), "backend": "cuda",
                          "free_mb": int(free // MIB) if free is not None else None,
                          "total_mb": int(capacity // MIB) if capacity else None})
        return {
            "gpus": cards,
            "gpu_name": str(getattr(props, "name", "") or "").strip() or None,
            "vram_total_mb": int(total // MIB) if total > 0 else None,
            "count": int(cuda.device_count()),
            "cuda": str(getattr(torch.version, "cuda", "") or "") or None,
            # 驱动版本不在 torch 里稳定可取：保留字段但允许 null，Host 只做展示。
            "driver": None,
        }
    except Exception:
        return None


def resources_payload() -> dict:
    """Actual Linux MemAvailable and current HF-cache filesystem space.

    Missing probes stay unknown; report neither paths nor host credentials.
    """
    from pathlib import Path
    import shutil
    from cache_ops import hf_hub_cache_dir

    ram = None
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                ram = int(line.split()[1]) // 1024
                break
    except Exception:
        pass
    # Container /proc may expose host RAM. Bound it by cgroup headroom when
    # available; do not turn the entire host into a container resource promise.
    for limit_path, used_path in (
        ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory.current"),
        ("/sys/fs/cgroup/memory/memory.limit_in_bytes", "/sys/fs/cgroup/memory/memory.usage_in_bytes"),
    ):
        try:
            limit = int(Path(limit_path).read_text().strip())
            used = int(Path(used_path).read_text().strip())
            available = max(0, limit - used) // MIB
            ram = available if ram is None else min(ram, available)
        except Exception:
            pass
    disk = None
    try:
        path = Path(hf_hub_cache_dir())
        while not path.exists() and path != path.parent:
            path = path.parent
        disk = shutil.disk_usage(path).free
    except Exception:
        pass
    return {"ram_free_mb": ram, "cache_free_bytes": disk}
