"""SDXL Diffusers 白盒归因钩子（DAAM：UNet Cross-Attention 空间聚合）。

用法：
    with DaamAttributionCollector(pipe, prompt, total_steps=steps, width=w, height=h) as attr:
        image = pipe(..., callback_on_step_end=attr.on_step_end).images[0]
    sidecar_bytes = attr.export_sidecar()
"""

from __future__ import annotations

import math
from typing import Any

from . import (
    GRID_SIZE,
    downsample_to_64x64_uint8,
    extract_prompt_spans,
    serialize_attribution_sidecar,
    should_record_step,
)


def aggregate_cross_attention_maps(
    attn_probs: Any,
    token_groups: list[tuple[int, int]],
    spatial_h: int,
    spatial_w: int,
) -> list[list[list[float]]]:
    """将 `[heads, H*W, seq_len]` 交叉注意力矩阵按词组聚合为 `[group, H, W]`。"""
    if hasattr(attn_probs, "detach"):
        # [B*H, HW, seq] → mean over heads → [HW, seq]
        mean_map = attn_probs.detach().float().mean(dim=0)
        seq_len = int(mean_map.shape[-1])
        results: list[list[list[float]]] = []
        for start_tok, end_tok in token_groups:
            lo = max(0, min(seq_len, start_tok))
            hi = max(lo + 1, min(seq_len, end_tok))
            if lo >= seq_len:
                results.append([[0.0] * spatial_w for _ in range(spatial_h)])
                continue
            token_slice = mean_map[:, lo:hi].mean(dim=-1)
            grid = token_slice.reshape(spatial_h, spatial_w).cpu().tolist()
            results.append(grid)
        return results

    # 纯 Python 列表路径（离线单元测试用）
    num_heads = len(attn_probs)
    if num_heads == 0:
        return []
    hw = spatial_h * spatial_w
    results = []
    for start_tok, end_tok in token_groups:
        grid = [[0.0] * spatial_w for _ in range(spatial_h)]
        count = max(1, end_tok - start_tok)
        for pos in range(hw):
            acc = 0.0
            for head in attn_probs:
                row = head[pos]
                for tok in range(start_tok, min(end_tok, len(row))):
                    acc += float(row[tok])
            val = acc / (num_heads * count)
            grid[pos // spatial_w][pos % spatial_w] = val
        results.append(grid)
    return results


class DaamAttributionCollector:
    """SDXL UNet `attn2` Cross-Attention 轻量聚合器（零训练、自动恢复原 processor）。"""

    def __init__(
        self,
        pipe: Any,
        prompt: str,
        *,
        total_steps: int,
        width: int,
        height: int,
        grid: int = GRID_SIZE,
    ) -> None:
        self.pipe = pipe
        self.prompt = str(prompt or "")
        self.total_steps = max(1, int(total_steps))
        self.width = int(width)
        self.height = int(height)
        self.grid = int(grid)
        self.current_step = 0
        self.steps_used = 0
        self.spans = extract_prompt_spans(self.prompt)
        self._accum: list[list[float]] = [
            [0.0] * (self.grid * self.grid) for _ in self.spans
        ]
        self._peaks: list[float] = [0.0] * len(self.spans)
        self._orig_processors: dict[str, Any] | None = None
        self._token_groups: list[tuple[int, int]] = self._estimate_token_groups()

    def _estimate_token_groups(self) -> list[tuple[int, int]]:
        """把提示词片段映射到 CLIP token 索引区间（索引 0 为 BOS）。"""
        groups: list[tuple[int, int]] = []
        cursor = 1
        for span in self.spans:
            words = max(1, len(span["text"].split()))
            groups.append((cursor, cursor + words))
            cursor += words + 1
        return groups

    def record_attention(self, attn_probs: Any, spatial_h: int | None = None, spatial_w: int | None = None) -> None:
        """由钩子或单元测试喂入单层 Cross-Attention 概率张量 `[heads, HW, seq]`。"""
        if not should_record_step(self.current_step, self.total_steps):
            return
        if not self.spans:
            return
        if spatial_h is None or spatial_w is None:
            hw = int(attn_probs.shape[1]) if hasattr(attn_probs, "shape") else len(attn_probs[0])
            ratio = max(0.25, min(4.0, self.width / max(1, self.height)))
            spatial_h = max(1, int(round(math.sqrt(hw / ratio))))
            spatial_w = max(1, hw // spatial_h)
            if spatial_h * spatial_w != hw:
                side = int(math.isqrt(hw))
                spatial_h, spatial_w = side, max(1, hw // max(1, side))
        grids = aggregate_cross_attention_maps(attn_probs, self._token_groups, spatial_h, spatial_w)
        for idx, grid in enumerate(grids):
            raw_bytes = downsample_to_64x64_uint8(grid, self.grid)
            peak = max((max(row) for row in grid), default=0.0)
            if peak > self._peaks[idx]:
                self._peaks[idx] = peak
            acc = self._accum[idx]
            for pos, byte_val in enumerate(raw_bytes):
                acc[pos] += byte_val / 255.0

    def on_step_end(self, _pipe: Any = None, step_index: int = 0, _timestep: Any = None, callback_kwargs: dict[str, Any] | None = None) -> dict[str, Any]:
        if should_record_step(step_index, self.total_steps):
            self.steps_used += 1
        self.current_step = step_index + 1
        return callback_kwargs or {}

    def __enter__(self) -> DaamAttributionCollector:
        unet = getattr(self.pipe, "unet", None)
        if unet is None or not hasattr(unet, "attn_processors"):
            return self
        self._orig_processors = dict(unet.attn_processors)
        if not hasattr(unet, "set_attn_processor"):
            return self
        wrapped: dict[str, Any] = {}
        for name, proc in self._orig_processors.items():
            if name.endswith("attn2.processor"):
                wrapped[name] = _DaamAttnProcessorWrapper(proc, self)
            else:
                wrapped[name] = proc
        unet.set_attn_processor(wrapped)
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        unet = getattr(self.pipe, "unet", None)
        if unet is not None and self._orig_processors is not None and hasattr(unet, "set_attn_processor"):
            unet.set_attn_processor(self._orig_processors)
        self._orig_processors = None

    def export_sidecar(self) -> bytes:
        tokens: list[dict[str, Any]] = []
        for idx, span in enumerate(self.spans):
            acc = self._accum[idx]
            grid_2d = [
                acc[r * self.grid : (r + 1) * self.grid] for r in range(self.grid)
            ]
            map_bytes = downsample_to_64x64_uint8(grid_2d, self.grid)
            tokens.append(
                {
                    "text": span["text"],
                    "from": span["from"],
                    "to": span["to"],
                    "peak": min(1.0, self._peaks[idx]),
                    "map_bytes": map_bytes,
                }
            )
        return serialize_attribution_sidecar(
            tokens,
            method="daam",
            width=self.width,
            height=self.height,
            steps_used=self.steps_used,
            prompt=self.prompt,
            grid=self.grid,
        )


class _DaamAttnProcessorWrapper:
    """轻量代理原 Diffusers `attn2` processor：原结果 100% 透传，仅在采样窗口内额外聚合注意力图。"""

    def __init__(self, orig_processor: Any, collector: DaamAttributionCollector) -> None:
        self._orig = orig_processor
        self._collector = collector

    def __call__(
        self,
        attn: Any,
        hidden_states: Any,
        encoder_hidden_states: Any = None,
        attention_mask: Any = None,
        temb: Any = None,
        *args: Any,
        **kwargs: Any,
    ) -> Any:
        out = self._orig(
            attn,
            hidden_states,
            encoder_hidden_states=encoder_hidden_states,
            attention_mask=attention_mask,
            temb=temb,
            *args,
            **kwargs,
        )
        if (
            encoder_hidden_states is None
            or not should_record_step(self._collector.current_step, self._collector.total_steps)
            or not self._collector.spans
        ):
            return out
        try:
            import torch  # type: ignore[import-not-found]

            if (
                hasattr(attn, "to_q")
                and hasattr(attn, "to_k")
                and hasattr(attn, "head_to_batch_dim")
                and hasattr(attn, "get_attention_scores")
                and hasattr(hidden_states, "shape")
                and hidden_states.ndim == 3
                and int(hidden_states.shape[1]) <= 4096
            ):
                with torch.no_grad():
                    query = attn.head_to_batch_dim(attn.to_q(hidden_states))
                    key = attn.head_to_batch_dim(attn.to_k(encoder_hidden_states))
                    attn_probs = attn.get_attention_scores(query, key, attention_mask)
                    # CFG 批大小为 2 时仅取条件分支（后半 batch），避免无条件分支稀释显著图
                    batch_size = int(hidden_states.shape[0])
                    if batch_size >= 2 and attn_probs.shape[0] % batch_size == 0:
                        heads = attn_probs.shape[0] // batch_size
                        attn_probs = attn_probs[-heads:]
                    self._collector.record_attention(attn_probs)
        except Exception:
            pass
        return out
