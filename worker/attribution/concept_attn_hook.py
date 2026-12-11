"""FLUX / SD3 Diffusers 白盒归因钩子（ConceptAttention：MMDiT 输出空间线性投影）。

核心机制：无需关闭 Flash Attention，直接利用 MMDiT 注意力层输出空间的图像隐状态 `img_out`
与文本隐状态 `txt_out` 的点积投影生成锐利概念显著图，并导出统一 `<stem>.attr.json.gz`。
"""

from __future__ import annotations

import math
from typing import Any

from . import (
    GRID_SIZE,
    downsample_to_grid_float,
    estimate_token_groups,
    extract_prompt_spans,
    quantize_normalized,
    serialize_attribution_sidecar,
    should_record_step,
)
from .daam_hook import spatial_snr


def project_concept_saliency(
    img_out: Any,
    txt_out: Any,
    token_groups: list[tuple[int, int]],
    spatial_h: int,
    spatial_w: int,
) -> list[list[list[float]]]:
    """计算 `<img_out, txt_out^T>` 概念显著图并按词组聚合为 `[group, H, W]`。"""
    if hasattr(img_out, "detach") and hasattr(txt_out, "detach"):
        import torch  # type: ignore[import-not-found]

        img = img_out.detach().float()
        txt = txt_out.detach().float()
        if img.ndim == 3:
            img = img[0]
        if txt.ndim == 3:
            txt = txt[0]
        # L2 归一化后点积，映射到 [0, 1] 正响应（ReLU 去负相关噪声）
        img_n = img / (img.norm(dim=-1, keepdim=True).clamp(min=1e-6))
        txt_n = txt / (txt.norm(dim=-1, keepdim=True).clamp(min=1e-6))
        sim = torch.matmul(img_n, txt_n.transpose(0, 1)).clamp(min=0.0)
        seq_len = int(sim.shape[-1])
        results: list[list[list[float]]] = []
        for start_tok, end_tok in token_groups:
            lo = max(0, min(seq_len, start_tok))
            hi = max(lo + 1, min(seq_len, end_tok))
            if lo >= seq_len:
                results.append([[0.0] * spatial_w for _ in range(spatial_h)])
                continue
            vec = sim[:, lo:hi].mean(dim=-1)
            results.append(vec.reshape(spatial_h, spatial_w).cpu().tolist())
        return results

    # 纯 Python 列表路径（离线单元测试用）
    hw = spatial_h * spatial_w
    dim = len(img_out[0]) if img_out else 0
    if hw == 0 or dim == 0:
        return []

    def norm_vec(v: list[float]) -> list[float]:
        n = math.sqrt(sum(float(x) * float(x) for x in v))
        if n <= 1e-8:
            return [0.0] * len(v)
        return [float(x) / n for x in v]

    img_n = [norm_vec(v) for v in img_out[:hw]]
    txt_n = [norm_vec(v) for v in txt_out]
    results = []
    for start_tok, end_tok in token_groups:
        grid = [[0.0] * spatial_w for _ in range(spatial_h)]
        count = max(1, min(end_tok, len(txt_n)) - start_tok)
        for pos in range(hw):
            acc = 0.0
            iv = img_n[pos]
            for tok in range(start_tok, min(end_tok, len(txt_n))):
                tv = txt_n[tok]
                dot = sum(a * b for a, b in zip(iv, tv, strict=True))
                if dot > 0.0:
                    acc += dot
            grid[pos // spatial_w][pos % spatial_w] = acc / count
        results.append(grid)
    return results


class ConceptAttentionCollector:
    """FLUX / SD3 MMDiT 概念显著图聚合器（Flash Attention 友好）。"""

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
        self._token_groups: list[tuple[int, int]] = self._estimate_token_groups()
        self._hook_handles: list[Any] = []

    def _estimate_token_groups(self) -> list[tuple[int, int]]:
        return estimate_token_groups(self.pipe, self.prompt, self.spans, has_bos=False)

    def record_outputs(
        self,
        img_out: Any,
        txt_out: Any,
        spatial_h: int,
        spatial_w: int,
    ) -> None:
        if not should_record_step(self.current_step, self.total_steps) or not self.spans:
            return
        grids = project_concept_saliency(img_out, txt_out, self._token_groups, spatial_h, spatial_w)
        for idx, grid in enumerate(grids):
            # 与 DAAM 一致：跨层/跨步先累加未归一化浮点值，导出时再统一量化，保留绝对能量对比。
            flat = downsample_to_grid_float(grid, self.grid)
            peak = max(flat, default=0.0)
            if peak > self._peaks[idx]:
                self._peaks[idx] = peak
            acc = self._accum[idx]
            for pos, value_at in enumerate(flat):
                acc[pos] += value_at

    def on_step_end(self, _pipe: Any = None, step_index: int = 0, _timestep: Any = None, callback_kwargs: dict[str, Any] | None = None) -> dict[str, Any]:
        if should_record_step(step_index, self.total_steps):
            self.steps_used += 1
        self.current_step = step_index + 1
        return callback_kwargs or {}

    def _infer_spatial_dims(self, hw: int) -> tuple[int, int]:
        ratio = max(0.25, min(4.0, self.width / max(1, self.height)))
        spatial_h = max(1, int(round(math.sqrt(hw / ratio))))
        spatial_w = max(1, hw // spatial_h)
        if spatial_h * spatial_w != hw:
            side = int(math.isqrt(hw))
            spatial_h, spatial_w = side, max(1, hw // max(1, side))
        return spatial_h, spatial_w

    def _on_block_output(self, _module: Any, _args: Any, output: Any) -> None:
        if not should_record_step(self.current_step, self.total_steps) or not self.spans:
            return
        if not isinstance(output, tuple) or len(output) < 2:
            return
        try:
            first, second = output[0], output[1]
            if not (hasattr(first, "shape") and hasattr(second, "shape")):
                return
            if first.ndim != 3 or second.ndim != 3:
                return
            # Diffusers FluxTransformerBlock / SD3JointTransformerBlock 返回 (encoder_hidden_states, hidden_states)
            txt_out, img_out = first, second
            hw = int(img_out.shape[1])
            if hw <= 0 or hw > 16384:
                return
            spatial_h, spatial_w = self._infer_spatial_dims(hw)
            if spatial_h * spatial_w != hw:
                return
            self.record_outputs(img_out, txt_out, spatial_h, spatial_w)
        except Exception:
            pass

    def __enter__(self) -> ConceptAttentionCollector:
        transformer = getattr(self.pipe, "transformer", None)
        blocks = getattr(transformer, "transformer_blocks", None) if transformer is not None else None
        if blocks is None:
            return self
        try:
            total = len(blocks)
        except TypeError:
            return self
        if total <= 0:
            return self
        # 仅在中间 4 个双流 block 注册轻量 forward hook，保持 Flash Attention 开启且开销 < 5%
        lo = total // 4
        hi = max(lo + 1, (3 * total) // 4)
        stride = max(1, (hi - lo) // 4)
        selected = list(range(lo, hi, stride))[:4]
        for idx in selected:
            block = blocks[idx]
            register = getattr(block, "register_forward_hook", None)
            if callable(register):
                self._hook_handles.append(register(self._on_block_output))
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        for handle in self._hook_handles:
            remove = getattr(handle, "remove", None)
            if callable(remove):
                try:
                    remove()
                except Exception:
                    pass
        self._hook_handles.clear()
        return None

    def export_sidecar(self) -> bytes:
        total_energy = sum(sum(acc) for acc in self._accum)
        tokens: list[dict[str, Any]] = []
        for idx, span in enumerate(self.spans):
            acc = self._accum[idx]
            map_bytes = quantize_normalized(acc, self.grid)
            energy = sum(acc)
            tokens.append(
                {
                    "text": span["text"],
                    "from": span["from"],
                    "to": span["to"],
                    "peak": max(0.0, self._peaks[idx]),
                    "map_bytes": map_bytes,
                    "snr": spatial_snr(acc),
                    "energyShare": round(energy / total_energy, 4) if total_energy > 0 else 0.0,
                }
            )
        return serialize_attribution_sidecar(
            tokens,
            method="concept_attention",
            width=self.width,
            height=self.height,
            steps_used=self.steps_used,
            prompt=self.prompt,
            grid=self.grid,
        )
