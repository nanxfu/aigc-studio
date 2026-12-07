"""轻量原生视频推理核心组件（Phase 3，零 ComfyUI 依赖）。

涵盖 4 条核心工程保障（见 docs/plans/custom_lora_and_video_plan.md §4.2–§4.3）：
1. GGUF 量化底座上的动态 LoRA 旁路注入（Runtime LoRA Hook：`y + scale * (x @ A^T @ B^T)`）；
2. Wan 2.2 A14B MoE 双专家分阶段路由（极速试错 / 动效与 NSFW 主力 Split-Phase / 纯原版兜底）；
3. LTX-2.5 文本编码隐私安全路由（隐私模式或挂载 NSFW LoRA 强制禁止云端免费编码 API）；
4. 单机批量预编码 Conditioning 磁盘缓存（~2 MB 落盘复用，编码完即可卸载文本编码器释放显存）。

遵循顶层零重库导入原则：不把 ``torch`` / ``diffusers`` 放在模块顶层。
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

WAN22_MODES = ("fast", "balanced", "quality")


@dataclass(frozen=True)
class LoraAdapterSpec:
    """单个运行时 LoRA 旁路适配器。"""

    name: str
    scale: float
    lora_down: Any  # shape: [rank, in_features]
    lora_up: Any  # shape: [out_features, rank]
    alpha: float | None = None

    @property
    def effective_scale(self) -> float:
        if self.alpha is None:
            return float(self.scale)
        rank = 0
        shape = getattr(self.lora_down, "shape", None)
        if shape and len(shape) >= 1:
            rank = int(shape[0])
        elif isinstance(self.lora_down, (list, tuple)):
            rank = len(self.lora_down)
        if rank <= 0:
            return float(self.scale)
        return float(self.scale) * (float(self.alpha) / float(rank))


class RuntimeLoraHook:
    """挂在量化线性层上的动态低秩旁路累加器（不修改量化权重，支持热插拔与滑块调权）。"""

    def __init__(self, adapters: list[LoraAdapterSpec] | None = None) -> None:
        self.adapters: list[LoraAdapterSpec] = list(adapters or [])
        # 按 (adapter_idx, device_obj, dtype_obj, eff) 缓存已搬上目标设备的低秩矩阵与缩放后权重。
        self._device_cache: dict[tuple[int, Any, Any, float], tuple[Any, Any]] = {}

    def set_scale(self, name: str, scale: float) -> bool:
        updated = False
        next_list: list[LoraAdapterSpec] = []
        for item in self.adapters:
            if item.name == name:
                next_list.append(
                    LoraAdapterSpec(
                        name=item.name,
                        scale=float(scale),
                        lora_down=item.lora_down,
                        lora_up=item.lora_up,
                        alpha=item.alpha,
                    )
                )
                updated = True
            else:
                next_list.append(item)
        self.adapters = next_list
        return updated

    def __call__(self, _module: Any, inputs: tuple[Any, ...], output: Any) -> Any:
        if not self.adapters or not inputs:
            return output
        x = inputs[0]
        delta_total = None
        x_dev = getattr(x, "device", None)
        x_dtype = getattr(x, "dtype", None)
        for idx, adapter in enumerate(self.adapters):
            eff = adapter.effective_scale
            if eff == 0.0:
                continue
            down = adapter.lora_down
            up = adapter.lora_up
            if x_dev is not None and x_dtype is not None and hasattr(down, "to") and hasattr(up, "to"):
                cache_key = (idx, x_dev, x_dtype, eff)
                cached = self._device_cache.get(cache_key)
                if cached is None:
                    down = down.to(device=x_dev, dtype=x_dtype).contiguous()
                    up_scaled = (up.to(device=x_dev, dtype=x_dtype) * eff).contiguous()
                    self._device_cache[cache_key] = (down, up_scaled)
                else:
                    down, up_scaled = cached
                delta = _compute_low_rank_delta_fast(x, down, up_scaled)
            else:
                delta = _compute_low_rank_delta(x, down, up, eff)
            delta_total = delta if delta_total is None else delta_total + delta
        if delta_total is None:
            return output
        return output + delta_total


def _compute_low_rank_delta_fast(x: Any, down: Any, up_scaled: Any) -> Any:
    """使用 F.linear 直接计算 `x @ down^T @ up_scaled^T`（零 transpose/逐元素乘法开销）。"""
    import torch.nn.functional as F

    return F.linear(F.linear(x, down), up_scaled)


def _compute_low_rank_delta(x: Any, lora_down: Any, lora_up: Any, scale: float) -> Any:
    """计算 `scale * (x @ lora_down^T @ lora_up^T)`；兼容 torch.Tensor 与纯嵌套 list（便于离线单测）。"""
    if hasattr(x, "matmul") or hasattr(x, "dtype"):
        down = lora_down.to(device=x.device, dtype=x.dtype) if hasattr(lora_down, "to") else lora_down
        up = lora_up.to(device=x.device, dtype=x.dtype) if hasattr(lora_up, "to") else lora_up
        hidden = x @ down.transpose(-1, -2)
        return (hidden @ up.transpose(-1, -2)) * scale

    # 纯 Python 2D 矩阵兜底：[batch, in] @ [in, rank] @ [rank, out]
    out_rows = []
    for row in x:
        hidden = [sum(float(row[i]) * float(d_row[i]) for i in range(len(row))) for d_row in lora_down]
        out_row = [
            sum(hidden[r] * float(u_row[r]) for r in range(len(hidden))) * float(scale)
            for u_row in lora_up
        ]
        out_rows.append(out_row)
    return out_rows


def attach_runtime_lora_hooks(
    model: Any,
    layer_adapters: dict[str, list[LoraAdapterSpec]],
) -> list[Any]:
    """按模块名批量挂载 RuntimeLoraHook，返回可卸载的 handle 列表。"""
    handles: list[Any] = []
    named_modules = getattr(model, "named_modules", None)
    if not callable(named_modules):
        return handles
    for module_name, module in named_modules():
        specs = layer_adapters.get(module_name)
        if not specs:
            continue
        reg = getattr(module, "register_forward_hook", None)
        if callable(reg):
            handles.append(reg(RuntimeLoraHook(specs)))
    return handles


def detach_runtime_lora_hooks(handles: list[Any]) -> int:
    """卸载全部 RuntimeLoraHook，释放引用恢复底座零开销。"""
    removed = 0
    for handle in handles:
        remove = getattr(handle, "remove", None)
        if callable(remove):
            remove()
            removed += 1
    return removed


@dataclass(frozen=True)
class Wan22ExpertPhase:
    """Wan 2.2 双专家单个阶段（high_noise 或 low_noise）的执行配置。"""

    stage: str
    steps: int
    cfg: float
    use_distill_lora: bool
    user_loras: tuple[dict[str, Any], ...]
    magcache_enabled: bool
    magcache_retention_ratio: float
    nag_enabled: bool


@dataclass(frozen=True)
class Wan22SplitPhasePlan:
    """Wan 2.2 A14B MoE 双专家完整路由计划。"""

    mode: str
    high_noise: Wan22ExpertPhase
    low_noise: Wan22ExpertPhase
    may_dampen_motion: bool
    reasons: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _norm_lora_list(raw: list[dict[str, Any]] | tuple[dict[str, Any], ...] | None) -> tuple[dict[str, Any], ...]:
    if not raw:
        return ()
    return tuple(dict(item) for item in raw if isinstance(item, dict))


def resolve_wan22_split_phase(
    mode: str = "balanced",
    *,
    high_noise_loras: list[dict[str, Any]] | None = None,
    low_noise_loras: list[dict[str, Any]] | None = None,
    has_action_or_nsfw_lora: bool = False,
    negative_prompt: str = "",
    piecewise_sigmas: bool = True,
    piecewise_high_steps: int | None = None,
    piecewise_low_steps: int | None = None,
) -> Wan22SplitPhasePlan:
    """规划 Wan 2.2 High/Low 双专家分阶段策略（遵循 §4.3 防僵硬铁律）。"""
    norm_mode = str(mode or "balanced").strip().lower()
    if norm_mode not in WAN22_MODES:
        norm_mode = "balanced"
    hi_loras = _norm_lora_list(high_noise_loras)
    lo_loras = _norm_lora_list(low_noise_loras)
    has_neg = bool(str(negative_prompt or "").strip())
    action_guard = bool(has_action_or_nsfw_lora or any(item.get("nsfw") for item in (*hi_loras, *lo_loras)))
    retention = 0.2 if action_guard else 0.1
    reasons: list[str] = []

    if norm_mode == "fast":
        reasons.append("wan22:fast_full_distill_8steps_disable_magcache")
        return Wan22SplitPhasePlan(
            mode="fast",
            high_noise=Wan22ExpertPhase(
                stage="high_noise",
                steps=4,
                cfg=1.0,
                use_distill_lora=True,
                user_loras=hi_loras,
                magcache_enabled=False,
                magcache_retention_ratio=0.0,
                nag_enabled=has_neg,
            ),
            low_noise=Wan22ExpertPhase(
                stage="low_noise",
                steps=4,
                cfg=1.0,
                use_distill_lora=True,
                user_loras=lo_loras,
                magcache_enabled=False,
                magcache_retention_ratio=0.0,
                nag_enabled=has_neg,
            ),
            may_dampen_motion=True,
            reasons=tuple(reasons),
        )

    if norm_mode == "quality":
        # Round 7 实测定版：24 步（12+12）双原生零蒸馏为综合观感最优甜点（4090 热推 ~10.8 分钟），
        # 替代旧 40 步（~16 分钟）作为实用主力纯原版档位。
        reasons.append("wan22:quality_native_24steps_no_distill")
        return Wan22SplitPhasePlan(
            mode="quality",
            high_noise=Wan22ExpertPhase(
                stage="high_noise",
                steps=12,
                cfg=3.5,
                use_distill_lora=False,
                user_loras=hi_loras,
                magcache_enabled=False,
                magcache_retention_ratio=retention,
                nag_enabled=False,
            ),
            low_noise=Wan22ExpertPhase(
                stage="low_noise",
                steps=12,
                cfg=3.5,
                use_distill_lora=False,
                user_loras=lo_loras,
                magcache_enabled=False,
                magcache_retention_ratio=retention,
                nag_enabled=False,
            ),
            may_dampen_motion=False,
            reasons=tuple(reasons),
        )

    if piecewise_sigmas:
        hi_steps = max(1, int(piecewise_high_steps if piecewise_high_steps is not None else 8))
        lo_steps = max(1, int(piecewise_low_steps if piecewise_low_steps is not None else 4))
        reasons.append(f"wan22:balanced_piecewise_sigmas_{hi_steps}h_{lo_steps}l_high_native_low_distill")
        return Wan22SplitPhasePlan(
            mode="balanced",
            high_noise=Wan22ExpertPhase(
                stage="high_noise",
                steps=hi_steps,
                cfg=3.5,
                use_distill_lora=False,
                user_loras=hi_loras,
                magcache_enabled=False,
                magcache_retention_ratio=retention,
                nag_enabled=False,
            ),
            low_noise=Wan22ExpertPhase(
                stage="low_noise",
                steps=lo_steps,
                cfg=1.0,
                use_distill_lora=True,
                user_loras=lo_loras,
                magcache_enabled=False,
                magcache_retention_ratio=0.0,
                nag_enabled=has_neg,
            ),
            may_dampen_motion=False,
            reasons=tuple(reasons),
        )

    # balanced（主力原版均衡档）：在官方 boundary_ratio=0.9 + flow_shift=5.0 下，
    # 24 步切分为 High ~10 步 + Low ~14 步；双专家均不挂 4 步蒸馏 LoRA、关闭 MagCache，
    # 彻底避免高噪欠去噪与低噪 4 步蒸馏 LoRA 超步数重影畸变。
    reasons.append("wan22:balanced_native_24steps_no_distill_no_magcache")
    return Wan22SplitPhasePlan(
        mode="balanced",
        high_noise=Wan22ExpertPhase(
            stage="high_noise",
            steps=12,
            cfg=3.5,
            use_distill_lora=False,
            user_loras=hi_loras,
            magcache_enabled=False,
            magcache_retention_ratio=retention,
            nag_enabled=False,
        ),
        low_noise=Wan22ExpertPhase(
            stage="low_noise",
            steps=12,
            cfg=3.5,
            use_distill_lora=False,
            user_loras=lo_loras,
            magcache_enabled=False,
            magcache_retention_ratio=retention,
            nag_enabled=False,
        ),
        may_dampen_motion=False,
        reasons=tuple(reasons),
    )


def resolve_ltx_text_encoder_route(
    *,
    privacy_mode: bool = False,
    has_nsfw_lora: bool = False,
    has_nsfw_model: bool = False,
    allow_cloud_api: bool = True,
) -> dict[str, Any]:
    """LTX-2.5 文本编码隐私安全路由：隐私模式或挂载 NSFW 资产时强制禁止云端免费编码 API。"""
    blocked_reasons: list[str] = []
    if privacy_mode:
        blocked_reasons.append("privacy_mode")
    if has_nsfw_lora:
        blocked_reasons.append("nsfw_lora")
    if has_nsfw_model:
        blocked_reasons.append("nsfw_model")
    if not allow_cloud_api:
        blocked_reasons.append("cloud_api_disabled")

    if blocked_reasons:
        return {
            "route": "offline_gguf",
            "cloud_api_allowed": False,
            "reasons": blocked_reasons,
        }
    return {
        "route": "lightricks_cloud_api",
        "cloud_api_allowed": True,
        "reasons": ["sfw_cloud_api_fast_path"],
    }


class ConditioningCache:
    """单机批量预编码 Conditioning 磁盘缓存（每条 ~2 MB 级，支持跨 Seed / LoRA 零耗时复用）。"""

    # v2：对齐 Diffusers WanImageToVideoPipeline._get_t5_prompt_embeds（prompt_clean + <pad> 置零），
    # 避免复用 v1 时期未置零 <pad> 的坏 .cond.bin 缓存。
    KEY_VERSION = 2

    def __init__(self, cache_dir: str | Path) -> None:
        self.root = Path(cache_dir)
        self.root.mkdir(parents=True, exist_ok=True)

    @classmethod
    def key_for(
        cls,
        *,
        model_id: str,
        prompt: str,
        negative_prompt: str = "",
        offline: bool = True,
    ) -> str:
        payload = json.dumps(
            {
                "version": cls.KEY_VERSION,
                "model_id": str(model_id or "").strip(),
                "prompt": str(prompt or "").strip(),
                "negative_prompt": str(negative_prompt or "").strip(),
                "offline": bool(offline),
            },
            ensure_ascii=False,
            sort_keys=True,
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:24]

    def path_for(self, key: str) -> Path:
        return self.root / f"{key}.cond.bin"

    def has(self, key: str) -> bool:
        return self.path_for(key).is_file()

    def put_bytes(self, key: str, raw: bytes) -> Path:
        target = self.path_for(key)
        tmp = target.with_suffix(".tmp")
        tmp.write_bytes(raw)
        tmp.replace(target)
        return target

    def get_bytes(self, key: str) -> bytes | None:
        target = self.path_for(key)
        if not target.is_file():
            return None
        return target.read_bytes()

    def stats(self) -> dict[str, int]:
        files = list(self.root.glob("*.cond.bin"))
        total_bytes = sum(f.stat().st_size for f in files if f.is_file())
        return {"entries": len(files), "bytes": total_bytes}
