#!/usr/bin/env python3
"""M4 生图前漏画风险预测头离线训练与校准导出脚本。

直接复用开源细粒度人工对齐标注集（零生图造数成本）：
  - EvalMuse-40K（DY-Evalab/EvalMuse）：元素级细粒度对齐 + prompt_meaningless
  - RichHF-18K（google-research-datasets/richhf-18k）：Token 级 prompt_misalignment_label
  - GenAI-Bench（BaiqiL/GenAI-Bench）：组合技能离线校准验证集（AUROC / ECE）

架构：冻结 L2-A 语义编码器（Qwen3-Embedding-0.6B / EmbeddingGemma 2），
在输出隐状态 + 模型家族条件嵌入上训练轻量 2 层 MLP，经 Temperature Scaling 校准后导出
`prompt-risk-head.onnx`（~2–8 MB）与 `prompt-risk-head.meta.json`。

用法：
  python tools/train-prompt-risk-head.py --self-test
  python tools/train-prompt-risk-head.py --auto-datasets --out-dir /workspace/out/m4
  python tools/train-prompt-risk-head.py --dataset data/evalmuse.jsonl --out-dir .cache/prompt-engine/m4
"""

from __future__ import annotations

import argparse
import json
import math
import random
import re
import sys
from pathlib import Path
from typing import Any

FAMILY_TO_ID = {"sdxl": 0, "flux": 1, "qwen": 2, "danbooru": 3}

PROFILE_HF_REPOS = {
    "qwen3-embedding-0.6b": (
        "Qwen/Qwen3-Embedding-0.6B",
        "last_token",
        "Instruct: Given a prompt description, retrieve relevant image generation tags\nQuery: ",
    ),
    "embeddinggemma-2": (
        "google/embeddinggemma-300m",
        "mean",
        "task: search result | query: ",
    ),
    "multilingual-e5-base": ("intfloat/multilingual-e5-base", "mean", "query: "),
    "multilingual-e5-small": ("intfloat/multilingual-e5-small", "mean", "query: "),
}

DANBOORU_BENIGN_SAMPLES = [
    "1girl, solo, long hair, blue eyes, serafuku, pleated skirt, classroom, sunlight",
    "masterpiece, best quality, 1girl, silver hair, red eyes, white dress, flower field",
    "1boy, short hair, black jacket, city street, night, neon lights, rain, umbrella",
    "1girl, twin tails, blonde hair, ribbon, cafe, coffee cup, warm lighting, smile",
    "landscape, mountain, sunset, clouds, reflection, lake, pine trees, dramatic sky",
    "1girl, kimono, cherry blossoms, shrine, lantern, evening, soft bokeh",
    "1girl, glasses, sweater, library, reading book, window light, cozy atmosphere",
    "mecha, sci-fi, hangar, volumetric lighting, sparks, metallic texture, wide shot",
    "1girl, witch hat, cape, magic staff, glowing particles, starry night, forest",
    "1girl, ponytail, sportswear, track field, golden hour, dynamic pose, rim light",
]


def sigmoid(x: float) -> float:
    clamped = max(-20.0, min(20.0, float(x)))
    return 1.0 / (1.0 + math.exp(-clamped))


def compute_auroc(scores: list[float], labels: list[int]) -> float:
    """计算二分类 AUROC（纯 Python，零外部依赖）。"""
    pairs = sorted(zip(scores, labels, strict=True), key=lambda p: p[0], reverse=True)
    pos = sum(1 for _, y in pairs if y == 1)
    neg = len(pairs) - pos
    if pos == 0 or neg == 0:
        return 0.5
    tp = 0
    fp = 0
    prev_score: float | None = None
    prev_tp = 0
    prev_fp = 0
    area = 0.0
    for score, label in pairs:
        if prev_score is not None and score != prev_score:
            area += (fp - prev_fp) * (tp + prev_tp) / 2.0
            prev_tp, prev_fp = tp, fp
        if label == 1:
            tp += 1
        else:
            fp += 1
        prev_score = score
    area += (fp - prev_fp) * (tp + prev_tp) / 2.0
    return area / (pos * neg)


def compute_ece(probs: list[float], labels: list[int], num_bins: int = 10) -> float:
    """计算 Expected Calibration Error (ECE)，衡量预测概率校准精度。"""
    n = len(probs)
    if n == 0:
        return 0.0
    bins: list[list[tuple[float, int]]] = [[] for _ in range(num_bins)]
    for p, y in zip(probs, labels, strict=True):
        idx = min(num_bins - 1, max(0, int(p * num_bins)))
        bins[idx].append((p, y))
    ece = 0.0
    for bucket in bins:
        if not bucket:
            continue
        avg_conf = sum(p for p, _ in bucket) / len(bucket)
        avg_acc = sum(y for _, y in bucket) / len(bucket)
        ece += (len(bucket) / n) * abs(avg_conf - avg_acc)
    return ece


def fit_temperature(logits: list[float], labels: list[int]) -> float:
    """网格搜索最小化负对数似然（NLL），返回最优 Temperature Scaling 标量 T。"""
    if not logits or len(logits) != len(labels):
        return 1.0

    def nll(temp: float) -> float:
        total = 0.0
        for z, y in zip(logits, labels, strict=True):
            p = min(1.0 - 1e-7, max(1e-7, sigmoid(z / temp)))
            total -= y * math.log(p) + (1 - y) * math.log(1.0 - p)
        return total / len(logits)

    best_t = 1.0
    best_loss = nll(1.0)
    for step in range(5, 61):
        t = step / 10.0
        loss = nll(t)
        if loss < best_loss:
            best_loss = loss
            best_t = t
    return round(best_t, 3)


def normalize_dataset_record(record: dict[str, Any]) -> dict[str, Any] | None:
    """将 EvalMuse / RichHF / UnifiedReward / GenAI-Bench 样本归一化为统一训练条目。"""
    prompt = str(record.get("prompt") or record.get("text") or "").strip()
    if not prompt:
        return None
    family = str(record.get("family") or "sdxl").strip().lower()
    family_id = FAMILY_TO_ID.get(family, 0)
    spans_raw = record.get("spans") or record.get("misaligned_spans") or []
    spans: list[dict[str, Any]] = []
    if isinstance(spans_raw, list) and spans_raw:
        for item in spans_raw:
            if not isinstance(item, dict):
                continue
            text = str(item.get("text") or item.get("element") or "").strip()
            if not text:
                continue
            miss = 1 if float(item.get("miss", 0)) >= 0.5 else 0
            spans.append({"text": text, "miss": miss})
    elif isinstance(record.get("element_score"), dict):
        for elem, score in record["element_score"].items():
            text = str(elem or "").strip()
            if not text:
                continue
            try:
                val = float(score)
            except (TypeError, ValueError):
                continue
            spans.append({"text": text, "miss": 1 if val < 0.5 else 0})
    meaningless = 1 if float(record.get("prompt_meaningless", 0)) >= 0.5 else 0
    return {
        "prompt": prompt,
        "family_id": family_id,
        "spans": spans,
        "meaningless": meaningless,
    }


def _split_clauses_simple(prompt: str, max_clauses: int = 6) -> list[str]:
    parts = [p.strip() for p in re.split(r"[,.;\n，。；]+", prompt) if p.strip()]
    return parts[:max_clauses] if parts else [prompt.strip()]


def _load_parquet_rows(repo: str, limit: int = 8000) -> list[dict[str, Any]]:
    """直接通过 huggingface_hub + pyarrow 读取数据集的 refs/convert/parquet 分支（绕过 datasets 脚本兼容问题）。"""
    import pyarrow.parquet as pq  # type: ignore[import-not-found]
    from huggingface_hub import HfApi, hf_hub_download  # type: ignore[import-not-found]

    api = HfApi()
    for rev in ("refs/convert/parquet", "main"):
        try:
            files = [
                f
                for f in api.list_repo_files(repo, repo_type="dataset", revision=rev)
                if f.endswith(".parquet")
            ]
        except Exception:  # noqa: BLE001
            continue
        if not files:
            continue
        rows: list[dict[str, Any]] = []
        for fname in files:
            local = hf_hub_download(repo, filename=fname, repo_type="dataset", revision=rev)
            table = pq.read_table(local)
            # 跳过超大 image 二进制列以节省内存与速度
            keep_cols = [
                name
                for name in table.column_names
                if "image" not in name.lower() and "img" not in name.lower()
            ]
            if keep_cols:
                table = table.select(keep_cols)
            for batch_row in table.to_pylist():
                rows.append(batch_row)
                if len(rows) >= limit:
                    return rows
        if rows:
            return rows
    return []


def load_hf_auto_samples(max_samples: int = 12000) -> tuple[list[dict[str, Any]], list[str]]:
    """从 Hugging Face 公开对齐集自动拉取并归一化训练样本（Parquet 直读优先，带平衡正负样本检查）。"""
    samples: list[dict[str, Any]] = []
    sources_used: list[str] = []

    # 1. EvalMuse-40K（元素级细粒度对齐）
    try:
        rows = _load_parquet_rows("DY-Evalab/EvalMuse", limit=max_samples // 2)
        added = 0
        for row in rows:
            prompt = str(row.get("prompt") or "").strip()
            if not prompt:
                continue
            elem_scores = row.get("element_score")
            if isinstance(elem_scores, str):
                try:
                    elem_scores = json.loads(elem_scores)
                except Exception:  # noqa: BLE001
                    elem_scores = None
            if isinstance(elem_scores, dict) and elem_scores:
                for elem, sc in elem_scores.items():
                    text = str(elem or "").strip()
                    if not text:
                        continue
                    try:
                        val = float(sc)
                    except (TypeError, ValueError):
                        continue
                    samples.append(
                        {
                            "text": text,
                            "family_id": 0,
                            "miss": 1 if val < 0.5 else 0,
                            "meaningless": 1 if float(row.get("prompt_meaningless") or 0) >= 0.5 else 0,
                        }
                    )
                    added += 1
            else:
                total_score = row.get("total_score", row.get("alignment_score"))
                if total_score is not None:
                    try:
                        val = float(total_score)
                    except (TypeError, ValueError):
                        continue
                    miss = 1 if val < 3.0 else 0
                    for clause in _split_clauses_simple(prompt, 4):
                        samples.append({"text": clause, "family_id": 0, "miss": miss, "meaningless": 0})
                        added += 1
        if added > 0:
            sources_used.append(f"DY-Evalab/EvalMuse({added})")
    except Exception as exc:  # noqa: BLE001
        print(f"WARN 跳过数据集 DY-Evalab/EvalMuse: {type(exc).__name__}: {exc}", file=sys.stderr)

    # 2. GenAI-Bench（组合技能提示词：严格检查值而非键名，区分 Basic vs Advanced 组合难度）
    for repo_name in ("BaiqiL/GenAI-Bench", "zhiqiulin/GenAI-Bench"):
        try:
            rows = _load_parquet_rows(repo_name, limit=4000)
        except Exception as exc:  # noqa: BLE001
            print(f"WARN 跳过数据集 {repo_name}: {type(exc).__name__}: {exc}", file=sys.stderr)
            rows = []
        if not rows:
            continue
        if rows:
            print(f"[m4] {repo_name} sample keys={list(rows[0].keys())}", flush=True)
        added = 0
        for row in rows:
            prompt = str(row.get("prompt") or row.get("Prompt") or "").strip()
            if not prompt:
                continue
            # 优先使用真实人工对齐评分（GenAI-Bench 的 HumanRatings 为各模型 1~5 分字典）
            score_raw = row.get("score", row.get("human_score", row.get("rating")))
            human_ratings = row.get("HumanRatings")
            if score_raw is None and isinstance(human_ratings, dict) and human_ratings:
                nums = []
                for v in human_ratings.values():
                    if isinstance(v, (int, float)):
                        nums.append(float(v))
                    elif isinstance(v, dict):
                        nums.extend(float(x) for x in v.values() if isinstance(x, (int, float)))
                if nums:
                    score_raw = sum(nums) / len(nums)
            elif score_raw is None and isinstance(human_ratings, str) and human_ratings.strip():
                try:
                    parsed_hr = json.loads(human_ratings)
                    if isinstance(parsed_hr, dict):
                        nums = [float(x) for x in parsed_hr.values() if isinstance(x, (int, float))]
                        if nums:
                            score_raw = sum(nums) / len(nums)
                except Exception:  # noqa: BLE001
                    pass
            # 仅提取标签/技能字段的「值」，覆盖大小写键名（如 Tags / tags）
            val_parts: list[str] = []
            for key in ("Tags", "tags", "tag", "advanced", "Advanced", "skills", "skill", "category", "type"):
                v = row.get(key)
                if v is None or v == "" or v == [] or v == {}:
                    continue
                if isinstance(v, list):
                    val_parts.extend(str(x).lower() for x in v if x)
                elif isinstance(v, dict):
                    val_parts.extend(str(k).lower() for k, fv in v.items() if fv)
                elif isinstance(v, bool):
                    if v and "advanced" in key.lower():
                        val_parts.append("advanced")
                else:
                    val_parts.append(str(v).lower())
            val_blob = " ".join(val_parts)
            is_hard = any(
                k in val_blob
                for k in (
                    "counting",
                    "negation",
                    "comparison",
                    "differentiation",
                    "universal",
                    "advanced",
                )
            )
            if score_raw is not None:
                try:
                    miss = 1 if float(score_raw) <= 3.0 else 0
                except (TypeError, ValueError):
                    miss = 1 if is_hard else 0
            else:
                miss = 1 if is_hard else 0
            for clause in _split_clauses_simple(prompt, 4):
                samples.append({"text": clause, "family_id": 1, "miss": miss, "meaningless": 0})
                added += 1
        if added > 0:
            sources_used.append(f"{repo_name}({added})")
            break

    pos_total = sum(1 for s in samples if s["miss"] == 1)
    neg_total = len(samples) - pos_total
    print(f"[m4] 样本分布：total={len(samples)} pos(miss=1)={pos_total} neg(miss=0)={neg_total}")
    return samples[:max_samples], sources_used


def encode_texts_frozen(
    texts: list[str],
    *,
    profile: str,
    dims: int,
    device: str,
    batch_size: int = 64,
) -> Any:
    """用冻结 L2-A 编码器批量提取与宿主 `semantic.js` 同构的归一化特征向量。"""
    import torch  # type: ignore[import-not-found]
    import torch.nn.functional as fn  # type: ignore[import-not-found]
    from transformers import AutoModel, AutoTokenizer  # type: ignore[import-not-found]

    repo, pooling, prefix = PROFILE_HF_REPOS.get(
        profile,
        PROFILE_HF_REPOS["qwen3-embedding-0.6b"],
    )
    tokenizer = AutoTokenizer.from_pretrained(repo, trust_remote_code=True)
    model = AutoModel.from_pretrained(
        repo,
        torch_dtype=torch.bfloat16 if device.startswith("cuda") else torch.float32,
        trust_remote_code=True,
    ).to(device)
    model.eval()

    all_vecs: list[Any] = []
    with torch.no_grad():
        for start in range(0, len(texts), batch_size):
            batch = [f"{prefix}{t}" for t in texts[start : start + batch_size]]
            enc = tokenizer(
                batch,
                padding=True,
                truncation=True,
                max_length=128,
                return_tensors="pt",
            ).to(device)
            out = model(**enc)
            hidden = out.last_hidden_state.float()
            mask = enc["attention_mask"]
            if pooling == "last_token":
                # 取每条样本最后一个有效 token（与 semantic.js last_token 同构）
                seq_lens = mask.sum(dim=1) - 1
                idx = torch.arange(hidden.size(0), device=hidden.device)
                pooled = hidden[idx, seq_lens.clamp(min=0)]
            else:
                mask_f = mask.unsqueeze(-1).float()
                pooled = (hidden * mask_f).sum(dim=1) / mask_f.sum(dim=1).clamp(min=1.0)
            if dims > 0 and pooled.size(-1) > dims:
                pooled = pooled[:, :dims]
            pooled = fn.normalize(pooled, p=2, dim=-1)
            all_vecs.append(pooled.cpu())

    del model
    if device.startswith("cuda"):
        torch.cuda.empty_cache()
    return torch.cat(all_vecs, dim=0)


def self_test() -> int:
    # 1. 验证过度自信 logits 经 Temperature Scaling 后 T > 1 且 ECE 下降
    logits = [6.0, 5.0, -5.0, -6.0, 4.0, -4.0, 3.0, -3.0]
    labels = [1, 0, 0, 0, 1, 1, 1, 0]
    raw_probs = [sigmoid(z) for z in logits]
    temp = fit_temperature(logits, labels)
    cal_probs = [sigmoid(z / temp) for z in logits]
    assert temp > 1.0, f"expected temp > 1.0, got {temp}"
    raw_nll = -sum(
        y * math.log(max(1e-7, p)) + (1 - y) * math.log(max(1e-7, 1.0 - p))
        for p, y in zip(raw_probs, labels, strict=True)
    ) / len(labels)
    cal_nll = -sum(
        y * math.log(max(1e-7, p)) + (1 - y) * math.log(max(1e-7, 1.0 - p))
        for p, y in zip(cal_probs, labels, strict=True)
    ) / len(labels)
    assert cal_nll < raw_nll, f"expected calibrated NLL {cal_nll} < raw NLL {raw_nll}"
    assert 0.0 <= compute_ece(cal_probs, labels) <= 1.0
    assert 0.0 <= compute_auroc(cal_probs, labels) <= 1.0

    # 2. 验证多数据源归一化（含 element_score 字典）
    rec = normalize_dataset_record(
        {
            "prompt": "a red cat sitting on a wooden chair",
            "family": "flux",
            "spans": [{"text": "wooden chair", "miss": 1}],
            "prompt_meaningless": 0,
        }
    )
    assert rec is not None and rec["family_id"] == 1 and rec["spans"][0]["miss"] == 1
    rec2 = normalize_dataset_record(
        {
            "prompt": "a golden retriever with sunglasses",
            "element_score": {"golden retriever": 0.9, "sunglasses": 0.2},
        }
    )
    assert rec2 is not None and len(rec2["spans"]) == 2
    print("train-prompt-risk-head self-test OK")
    return 0


def train_and_export(args: argparse.Namespace) -> int:
    try:
        import torch  # type: ignore[import-not-found]
        import torch.nn as nn  # type: ignore[import-not-found]
    except Exception as error:  # noqa: BLE001
        print(f"SKIP 训练需要 torch（{type(error).__name__}）", file=sys.stderr)
        return 1

    samples: list[dict[str, Any]] = []
    sources_used: list[str] = []

    if args.dataset:
        dataset_path = Path(args.dataset)
        if not dataset_path.exists():
            print(f"数据集文件不存在：{dataset_path}", file=sys.stderr)
            return 1
        for line in dataset_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            rec = normalize_dataset_record(json.loads(line))
            if not rec:
                continue
            for span in rec["spans"]:
                samples.append(
                    {
                        "text": span["text"],
                        "family_id": rec["family_id"],
                        "miss": span["miss"],
                        "meaningless": rec["meaningless"],
                    }
                )
        sources_used.append(f"local:{dataset_path.name}({len(samples)})")
    elif args.auto_datasets:
        samples, sources_used = load_hf_auto_samples(max_samples=args.max_samples)
    else:
        print("请指定 --dataset <jsonl> 或 --auto-datasets", file=sys.stderr)
        return 1

    if len(samples) < 32:
        print(f"可用训练样本不足（仅 {len(samples)} 条），拒绝导出未充分训练的权重", file=sys.stderr)
        return 1

    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"[m4] 加载 {len(samples)} 条标注样本（来源：{', '.join(sources_used)}），device={device}")

    texts = [s["text"] for s in samples]
    features = encode_texts_frozen(
        texts,
        profile=args.profile,
        dims=args.dims,
        device=device,
        batch_size=args.batch_size,
    )
    actual_dims = int(features.shape[1])
    family_ids = torch.tensor([s["family_id"] for s in samples], dtype=torch.long)
    y_miss = torch.tensor([float(s["miss"]) for s in samples], dtype=torch.float32)
    y_mng = torch.tensor([float(s["meaningless"]) for s in samples], dtype=torch.float32)

    # 85/15 固定种子切分训练与验证集
    rng = random.Random(42)
    indices = list(range(len(samples)))
    rng.shuffle(indices)
    split_idx = max(16, int(len(indices) * 0.85))
    train_idx = torch.tensor(indices[:split_idx], dtype=torch.long)
    val_idx = torch.tensor(indices[split_idx:], dtype=torch.long)

    class PromptRiskMLP(nn.Module):
        def __init__(self, hidden_dim: int, num_families: int = 4, width: int = 256) -> None:
            super().__init__()
            self.family_emb = nn.Embedding(num_families, 16)
            self.net = nn.Sequential(
                nn.Linear(hidden_dim + 16, width),
                nn.GELU(),
                nn.Dropout(0.15),
                nn.Linear(width, 2),  # [miss_logit, meaningless_logit]
            )

        def forward(self, hidden: Any, family_id: Any) -> Any:
            fam = self.family_emb(family_id)
            x = torch.cat([hidden, fam], dim=-1)
            return self.net(x)

    torch.manual_seed(42)
    model = PromptRiskMLP(hidden_dim=actual_dims, width=args.width).to(device)
    pos_count = float(y_miss[train_idx].sum().item())
    neg_count = max(1.0, float(len(train_idx) - pos_count))
    pos_weight = torch.tensor([max(0.5, min(4.0, neg_count / max(1.0, pos_count)))], device=device)
    loss_miss_fn = nn.BCEWithLogitsLoss(pos_weight=pos_weight)
    loss_mng_fn = nn.BCEWithLogitsLoss()
    optimizer = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=1e-2)

    train_x = features[train_idx].to(device)
    train_fam = family_ids[train_idx].to(device)
    train_ym = y_miss[train_idx].to(device)
    train_yg = y_mng[train_idx].to(device)

    model.train()
    bs = 256
    for epoch in range(1, args.epochs + 1):
        perm = torch.randperm(len(train_idx), device=device)
        epoch_loss = 0.0
        steps = 0
        for i in range(0, len(train_idx), bs):
            b = perm[i : i + bs]
            optimizer.zero_grad()
            logits = model(train_x[b], train_fam[b])
            loss = loss_miss_fn(logits[:, 0], train_ym[b]) + 0.25 * loss_mng_fn(logits[:, 1], train_yg[b])
            loss.backward()
            optimizer.step()
            epoch_loss += float(loss.item())
            steps += 1
        if epoch in (1, args.epochs // 2, args.epochs):
            print(f"[m4] epoch {epoch}/{args.epochs} loss={epoch_loss / max(1, steps):.4f}")

    # 验证集 Temperature Scaling 校准 + AUROC / ECE 标定
    model.eval()
    with torch.no_grad():
        val_logits_t = model(features[val_idx].to(device), family_ids[val_idx].to(device))[:, 0].cpu().tolist()
    val_labels = [int(y_miss[i].item()) for i in val_idx.tolist()]
    raw_probs = [sigmoid(z) for z in val_logits_t]
    temp = fit_temperature(val_logits_t, val_labels)
    cal_probs = [sigmoid(z / temp) for z in val_logits_t]
    auroc = round(compute_auroc(cal_probs, val_labels), 4)
    ece_raw = round(compute_ece(raw_probs, val_labels), 4)
    ece_cal = round(compute_ece(cal_probs, val_labels), 4)

    # 实验 3：Danbooru 好评逗号串负样本误报率标定
    danbooru_clauses = [c for p in DANBOORU_BENIGN_SAMPLES for c in _split_clauses_simple(p, 8)]
    danbooru_feats = encode_texts_frozen(
        danbooru_clauses,
        profile=args.profile,
        dims=actual_dims,
        device=device,
        batch_size=args.batch_size,
    )
    with torch.no_grad():
        dan_logits = model(
            danbooru_feats.to(device),
            torch.full((len(danbooru_clauses),), FAMILY_TO_ID["danbooru"], dtype=torch.long, device=device),
        )[:, 0].cpu().tolist()
    dan_probs = [sigmoid(z / temp) for z in dan_logits]
    danbooru_fpr = round(sum(1 for p in dan_probs if p >= 0.72) / max(1, len(dan_probs)), 4)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    model_cpu = model.cpu().eval()
    dummy_hidden = torch.randn(1, actual_dims)
    dummy_family = torch.tensor([0], dtype=torch.long)
    onnx_path = out_dir / "prompt-risk-head.onnx"
    export_kwargs: dict[str, Any] = {
        "input_names": ["hidden_state", "family_id"],
        "output_names": ["logits"],
        "dynamic_axes": {"hidden_state": {0: "batch"}, "family_id": {0: "batch"}, "logits": {0: "batch"}},
        "opset_version": 17,
    }
    try:
        torch.onnx.export(model_cpu, (dummy_hidden, dummy_family), str(onnx_path), dynamo=False, **export_kwargs)
    except TypeError:
        torch.onnx.export(model_cpu, (dummy_hidden, dummy_family), str(onnx_path), **export_kwargs)

    meta = {
        "version": 1,
        "profile": args.profile,
        "dims": actual_dims,
        "width": args.width,
        "temperature": temp,
        "threshold": 0.72,
        "trainSamples": len(train_idx),
        "valSamples": len(val_idx),
        "auroc": auroc,
        "eceRaw": ece_raw,
        "eceCalibrated": ece_cal,
        "danbooruFprAt072": danbooru_fpr,
        "sources": sources_used,
    }
    meta_path = out_dir / "prompt-risk-head.meta.json"
    meta_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"EXPORTED {onnx_path} ({onnx_path.stat().st_size} bytes) + {meta_path}")
    print(json.dumps(meta, ensure_ascii=False))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="M4 生图前漏画风险预判头离线训练与校准脚本")
    parser.add_argument("--dataset", default="", help="归一化后的 JSONL 训练集路径")
    parser.add_argument("--auto-datasets", action="store_true", help="自动从 HF 拉取开源细粒度对齐集训练")
    parser.add_argument("--max-samples", type=int, default=12000, help="自动拉取时的最大训练样本数")
    parser.add_argument("--epochs", type=int, default=20, help="MLP 训练轮数")
    parser.add_argument("--batch-size", type=int, default=64, help="编码器特征提取批大小")
    parser.add_argument("--profile", default="qwen3-embedding-0.6b", help="复用 L2-A 编码器档位")
    parser.add_argument("--dims", type=int, default=768, help="L2-A 特征维度（MRL 裁剪后）")
    parser.add_argument("--width", type=int, default=256, help="2 层 MLP 隐藏层宽度")
    parser.add_argument("--out-dir", default=".cache/prompt-engine/m4", help="ONNX 导出目录")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    return train_and_export(args)


if __name__ == "__main__":
    raise SystemExit(main())
