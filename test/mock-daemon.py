#!/usr/bin/env python3
"""Host 端到端测试用的假 Daemon（不依赖 torch / diffusers / GPU）。

用途：Host 侧（index.js + lib/**）在没排到 Kaggle GPU 的时候也能跑通
「探测 /health → 拉 /logs → POST /generate → 落盘 PNG → POST /shutdown」全链路。

协议与 ``worker/daemon.py``（docs/SPEC.md）保持一致：
  GET  /health              phase 报告 booting/installing/loading/ready/error，
                            并带 tunnel_provider / tunnel_state / tunnel_restarts
  GET  /logs?since=N        {lines, next}，环形缓冲最多 400 行
  POST /generate            {status:"accepted", job_id, model_id, created_at}（202，入队即返回）
                            tool=generate（缺省，扩散出图）| upscale（高清放大，源图 ×factor）
  GET  /job?id=<job_id>     {status:queued|running|done|failed, tool, progress, results|error, ...}
  POST /shutdown            {"status": "shutting_down"} 后退出

0.5.0 起 /generate 是异步的：提交只做校验+入队，202 返回；后台 worker 线程串行执行，
Host 用 GET /job 轮询。这样同步长请求不会再被代理/隧道当成「响应空闲」掐断。

契约：启动时加载 ``worker/contract.json``（由 ``node tools/gen-contract-json.mjs`` 从
shared/contract.js 生成），参数边界与 daemon 注入的 ``config.contract`` 同源；文件缺失或损坏
时退回内置旧边界并 WARN。HTTP 路由是 daemon 协议的一部分，由本文件的 ROUTE_PATHS 固定。
越界请求返回 400 ``{"error": {"code": "invalid_request", ...}}``，
不再静默钳制（P9 起 daemon 已改为严格校验）。

失败注入分支（供 Host 的错误分支回归使用）：
  --phase installing|loading|error   /generate 返回 503（warming / load_failed）
  --fail oom|load_failed|...         固定错误码（提交时同步报错，旧错误分类分支）
  --fail-generate 400|500            固定 HTTP 状态码的错误响应（提交时同步报错）
  --fail-job oom|load_failed|...     入队成功、worker 执行时让 job 变成 failed

图片编码优先用 Pillow；没装 Pillow 时退回内置的最小 PNG 编码（zlib + CRC32），
保证任何环境都能返回合法 PNG。

高清放大（tool=upscale）不读 pipeline / tasks：mock 从 reference.image_b64 的头部解析
源图宽高，按 limits.upscale.factor 放大后返回纯色 PNG，并在 result 里回带
upscale / scale / sourceWidth / sourceHeight（与真 daemon 的结果字段同形）。

资产工坊 GPU 后处理（tool=remove-bg / pbr）同样不读扩散 pipeline：mock 校验
``workshop: {model, steps}`` 与源图头（字节 / 长边边界用 ``limits.workshop.*``），
remove-bg 返回 1 张带 Alpha 的 PNG（``channel='cutout'``），pbr 按固定顺序返回 4 张 PNG
（``channel`` = albedo / normal / roughness / metallic）；``marigold`` 与 ``chord``
均按四通道返回（未接入实现的占位才以 ``pbr_model_unavailable`` 文案失败）。

图生 3D（tool=mesh3d，M4.4a）走同构的独立分支：只收带透明通道的 PNG，按
``limits.mesh3d`` 校验源图与目标面数，返回 1 个 ``glb_b64``（合法 GLB 容器，含
顶点 / 三角面 / 材质统计）。``--mesh3d-truncate`` 让它返回被截断的 GLB，用于验证
Host 的「校验失败 → 不落盘」分支。

原生参考生图（supportsReference）与真 daemon 同口径：job 级 referenceImages 数组（逐项只认
image_b64、loader 白名单只有 flux2、数量/体积/PNG-JPEG/最小长边按 limits.referenceImages），
与单图 reference 互斥；执行时出图宽高严格取任务请求值、results 不追加 strength 字段。

示例：
  python test/mock-daemon.py --port 17860 --token test-token
  python test/mock-daemon.py --port 17860 --token test-token --delay 1.5
  python test/mock-daemon.py --port 17860 --token test-token --fail oom
  python test/mock-daemon.py --port 17860 --token test-token --fail-job oom
  python test/mock-daemon.py --port 17860 --token test-token --warm-seconds 20
  python test/mock-daemon.py --port 17860 --token test-token --phase error
  python test/mock-daemon.py --port 17860 --token test-token --fail-generate 500
  python test/mock-daemon.py --port 17860 --token test-token --mesh3d-truncate
"""

from __future__ import annotations

import argparse
import base64
import binascii
import hmac
import importlib.metadata
import io
import json
import math
import os
import platform
import re
import struct
import sys
import threading
import time
import urllib.parse
import zlib
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:  # Pillow 可选：仅用于画出更像样的测试图
    from PIL import Image, ImageDraw

    _HAS_PILLOW = True
except Exception:  # pragma: no cover - 只在极简环境触发
    Image = None  # type: ignore[assignment]
    ImageDraw = None  # type: ignore[assignment]
    _HAS_PILLOW = False

VERSION = "2.0.0-mock"
LOG_MAX_LINES = 400
SUPPORTED_LOADERS = ("sdxl", "sdxl-lora", "flux2", "anima")
SUPPORTED_IMG2IMG_LOADERS = ("sdxl", "sdxl-lora")
# 局部重绘白名单：与 worker/inference/registry.py 的 inpaint_names() 同值（首期仅 SDXL 家族）。
SUPPORTED_INPAINT_LOADERS = ("sdxl", "sdxl-lora")
# 原生参考生图白名单：与 worker/inference/registry.py 的 reference_names() 同值（首期仅 flux2）。
SUPPORTED_REFERENCE_LOADERS = ("flux2",)
# 原生参考图逐项允许的字段（与 worker/inference/reference_codec.py 同值）：
# 只有 image_b64，没有 strength / 蒙版语义。
REFERENCE_IMAGE_ITEM_FIELDS = ("image_b64",)
# 远端 /generate 接受的 tool 取值：与契约 PROTOCOL.daemon.requestTools 同值。
# outpaint 在远端就是「带蒙版的局部重绘」，不单列。
PROTOCOL_TOOLS = ("generate", "upscale", "remove-bg", "pbr", "depth", "relight", "mesh3d", "mesh3d-paint")
# 资产工坊 GPU 后处理算子：与真 daemon 的 WORKSHOP_TOOLS 同值。
WORKSHOP_TOOLS = ("remove-bg", "pbr", "depth", "relight")
# 图生 3D（M4.4a）：独立 tool，与真 daemon 的 MESH3D_TOOL 同值。
MESH3D_TOOL = "mesh3d"
# 3D 模型目录（proto 侧兜底白名单，与 shared/contract.js 的 MESH3D.models 同值）：
# id → (HF 仓库, 是否支持贴图)。
MESH3D_MODELS = {
    "hunyuan3d-2mini": ("tencent/Hunyuan3D-2mini", False),
}
MESH3D_DEFAULT_MODEL = "hunyuan3d-2mini"
# 工坊算子的模型目录（proto 侧兜底白名单，与 shared/contract.js 的 WORKSHOP.*.models 同值）：
# id → HF 仓库。
WORKSHOP_MODELS = {
    "remove-bg": {
        "rmbg-2.0": "briaai/RMBG-2.0",
        "birefnet": "ZhengPeng7/BiRefNet",
    },
    "pbr": {
        "marigold": "prs-eth/marigold-iid-appearance-v1-1",
        "chord": "ubisoft/ubisoft-laforge-chord",
    },
    "depth": {
        "da3-small": "ByteDance-Seed/DA3-SMALL",
        "da3mono-large": "depth-anything/DA3MONO-LARGE",
        "da3-large": "depth-anything/DA3-LARGE",
        "moge-2-vitl": "Ruicheng/moge-2-vitl-normal",
    },
    "relight": {
        "ic-light": "lllyasviel/ic-light",
    },
}
WORKSHOP_DEFAULT_MODEL = {
    "remove-bg": "birefnet",
    "pbr": "marigold",
    "depth": "da3mono-large",
    "relight": "ic-light",
}
# 工坊算子的结果通道顺序（契约唯一来源的镜像：remove-bg 单通道，pbr 四通道固定顺序）。
WORKSHOP_CHANNELS = {
    "remove-bg": ("cutout",),
    "pbr": ("albedo", "normal", "roughness", "metallic"),
    "depth": ("depth", "normal"),
    "relight": ("relit",),
}
REFERENCE_IMAGE_FORMATS = ("PNG", "JPEG")
# 蒙版只接受 PNG：与 worker/inference/reference_codec.py 的 MASK_IMAGE_FORMATS 同值。
MASK_IMAGE_FORMATS = ("PNG",)
FAIL_CHOICES = ("none", "oom", "load_failed", "invalid_request", "generation_failed")
FAIL_GENERATE_CHOICES = ("none", "400", "500")
# --fail-job：入队成功、worker 执行阶段失败（用于 Host 的 job 失败分支回归）。
FAIL_JOB_CHOICES = ("none", "oom", "load_failed", "generation_failed")
# --phase 取值域：auto = 按 --warm-seconds 推导；其余与 worker/daemon.py 的 /health.phase 一致。
PHASE_CHOICES = ("auto", "ready", "installing", "loading", "error")

CONTRACT_PATH = Path(__file__).resolve().parent.parent / "worker" / "contract.json"

# 契约文件缺失/损坏时的兜底：**数值必须与 worker/contract.json 同值**，否则 mock 与真 daemon
# 的边界会静默漂移（host-e2e 里 mock 放行的请求，真 daemon 会 400，反之亦然）。
# 真 daemon 侧已改为直接读 contract.json（Batch 3，见 worker/config.py），这份副本是给
# "文件都没了"的极端情况用的；`test/worker/test_config.py::MockDaemonContractTest` 逐键比对。
FALLBACK_CONTRACT = {
    # 与 worker/contract.json 同源：协议版本（不是产品版本），由 test_config 逐字节比对。
    "version": "2.0.0",
    "limits": {
        # 模型级约束：按 presetId 投影，mock 与 Worker 的 sizeStep / 采样边界 / 操作能力同源。
        "models": {
            "anima-turbo-v1.1": {"base":"circlestone-labs/Anima","cfgRange":{"max":2,"min":1},"loader":"anima","promptMaxChars":2000,"repo":"circlestone-labs/Anima","sizeStep":16,"stepsRange":None,"supportedOperations":{"control":False,"img2img":False,"inpaint":False,"reference":False}},
            "biglust-v16": {"base":"John6666/big-lust-v16-sdxl","cfgRange":{"max":9,"min":3},"loader":"sdxl","promptMaxChars":2000,"repo":"John6666/big-lust-v16-sdxl","sizeStep":8,"stepsRange":{"max":40,"min":18},"supportedOperations":{"control":True,"img2img":True,"inpaint":True,"reference":False}},
            "chroma1-hd": {"base":"lodestones/Chroma1-HD","cfgRange":{"max":7,"min":1},"loader":"chroma","promptMaxChars":2000,"repo":"lodestones/Chroma1-HD","sizeStep":8,"stepsRange":{"max":45,"min":8},"supportedOperations":{"control":False,"img2img":True,"inpaint":False,"reference":False}},
            "flux2-klein-4b": {"base":"black-forest-labs/FLUX.2-klein-4B","loader":"flux2","promptMaxChars":2000,"repo":"black-forest-labs/FLUX.2-klein-4B","sizeStep":8,"stepsRange":None,"supportedOperations":{"control":False,"img2img":False,"inpaint":False,"reference":True}},
            "flux2-klein-9b": {"base":"black-forest-labs/FLUX.2-klein-9B","loader":"flux2","promptMaxChars":2000,"repo":"black-forest-labs/FLUX.2-klein-9B","sizeStep":8,"stepsRange":None,"supportedOperations":{"control":False,"img2img":False,"inpaint":False,"reference":True}},
            "flux3-klein": {"base":"black-forest-labs/flux-3-image-klein","loader":"flux3","promptMaxChars":2000,"repo":"black-forest-labs/flux-3-image-klein","sizeStep":16,"stepsRange":{"max":20,"min":4},"supportedOperations":{"control":False,"img2img":False,"inpaint":False,"reference":False}},
            "krea-2": {"base":"krea/Krea-2-Turbo","loader":"krea2","promptMaxChars":2000,"repo":"krea/Krea-2-Turbo","sizeStep":16,"stepsRange":{"max":12,"min":6},"supportedOperations":{"control":False,"img2img":False,"inpaint":False,"reference":False}},
            "lustify-endgame-dmd2": {"base":"John6666/lustify-sdxl-nsfwsfw-endgame-sdxl","cfgRange":{"max":8,"min":1},"loader":"sdxl","promptMaxChars":2000,"repo":"John6666/lustify-sdxl-nsfwsfw-endgame-sdxl","sizeStep":8,"stepsRange":{"max":40,"min":4},"supportedOperations":{"control":True,"img2img":True,"inpaint":True,"reference":False}},
            "moss-image": {"base":"OpenMOSS-Team/MOSS-Image-SFT","cfgRange":{"max":6,"min":2.5},"loader":"moss_image","promptMaxChars":16000,"repo":"OpenMOSS-Team/MOSS-Image-SFT","sizeStep":16,"stepsRange":{"max":50,"min":25},"supportedOperations":{"control":False,"img2img":False,"inpaint":False,"reference":False}},
            "qwen-image-2.1": {"base":"Qwen/Qwen-Image-2.1-Turbo","cfgRange":{"max":3,"min":1},"loader":"qwen-image-2.1","promptMaxChars":2000,"repo":"Qwen/Qwen-Image-2.1-Turbo","sizeStep":8,"stepsRange":None,"supportedOperations":{"control":False,"img2img":False,"inpaint":False,"reference":True}},
            "realvisxl-lightning": {"base":"off-grid-ai/realvisxl-v5.0-lightning-GGUF","cfgRange":{"max":2,"min":1},"loader":"sdxl-gguf","promptMaxChars":2000,"repo":"SG161222/RealVisXL_V5.0_Lightning","sizeStep":8,"stepsRange":None,"supportedOperations":{"control":True,"img2img":True,"inpaint":True,"reference":False}},
            "sana-sprint-1.6b": {"base":"Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers","cfgRange":{"max":5.5,"min":3.5},"loader":"sana-sprint","promptMaxChars":2000,"repo":"Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers","sizeStep":8,"stepsRange":None,"supportedOperations":{"control":False,"img2img":False,"inpaint":False,"reference":False}},
            "sdxl-lightning": {"base":"stabilityai/stable-diffusion-xl-base-1.0","loader":"sdxl-lora","promptMaxChars":2000,"repo":"stabilityai/stable-diffusion-xl-base-1.0 + ByteDance/SDXL-Lightning","sizeStep":8,"stepsRange":None,"supportedOperations":{"control":False,"img2img":True,"inpaint":True,"reference":False}},
            "wai-nsfw-illustrious": {"base":"votepurchase/waiNSFWIllustrious_v140","cfgRange":{"max":9,"min":1},"loader":"sdxl","promptMaxChars":2000,"repo":"votepurchase/waiNSFWIllustrious_v140","sizeStep":8,"stepsRange":{"max":40,"min":6},"supportedOperations":{"control":True,"img2img":True,"inpaint":True,"reference":False}},
            "z-image-turbo": {"base":"Tongyi-MAI/Z-Image-Turbo","loader":"zimage","promptMaxChars":2000,"repo":"Tongyi-MAI/Z-Image-Turbo","sizeStep":8,"stepsRange":None,"supportedOperations":{"control":False,"img2img":True,"inpaint":True,"reference":False}},
        },
        "width": {"max": 1536, "min": 256, "step": 8},
        "height": {"max": 1536, "min": 256, "step": 8},
        "steps": {"max": 60, "min": 1},
        "cfg": {"max": 20, "min": 0},
        "control": {
            "end": {"default": 0.85, "max": 1, "min": 0.2, "step": 0.05},
            "localTypes": {
                "canny": "canny",
                "depth": "depth",
                "lineart": "lineart",
                "scribble": "scribble",
            },
            "maxBytes": 25165824,
            "maxEdge": 1536,
            "minEdge": 128,
            "modes": ["lineart", "scribble", "canny", "depth"],
            "modesIndex": {"canny": 3, "depth": 1, "lineart": 3, "scribble": 2},
            "presets": {
                "distilled": {"end": 0.75, "strength": 0.55},
                "standard": {"end": 0.85, "strength": 0.75},
            },
            "strength": {"default": 0.75, "max": 1.2, "min": 0.1, "step": 0.05},
            "weights": {
                "bytes": 2513342408,
                "configFile": "config_promax.json",
                "file": "diffusion_pytorch_model_promax.safetensors",
                "repo": "xinsir/controlnet-union-sdxl-1.0",
                "revision": "801a4a3fa3d4c936f4feea95b98607bc6726f80c",
                "sha256": "9fae2e50cb431bfcbe05822b59ec2228df545ef27f711dea8949e9f4ed9f7cdc",
            },
        },
        "count": {"max": 4, "min": 1},
        "seed": {"max": 2**31 - 1},
        "prompt": {"maxChars": 2000},
        "negativePrompt": {"maxChars": 1000},
        "reference": {"maxBytes": 24 * 1024 * 1024, "maxEdge": 1536, "minEdge": 128},
        # 原生参考生图（supportsReference）：与 reference 隔离的张数 / 单张字节 / 长边上下限。
        "referenceImages": {
            "maxCount": 2,
            "maxBytes": 4 * 1024 * 1024,
            "maxEdge": 1024,
            "minEdge": 128,
        },
        # strength.max 是纯 img2img 上限；带蒙版局部重绘放宽到 inpaintMax（只放宽这一档）。
        "strength": {"min": 0.2, "max": 0.9, "inpaintMax": 1.0, "step": 0.05, "default": 0.6},
        # 局部重绘蒙版：黑白 PNG（白 = 重绘区域，黑 = 保留区域），尺寸由远端对齐参考图；
        # minCoverage 是白色区域最小占比（低于它按空蒙版拒绝，全白允许）。
        "mask": {"maxBytes": 2 * 1024 * 1024, "minCoverage": 0.0005},
        # 高清放大（tool=upscale）：输入/输出长边上限与固定倍率，Host 与 daemon 共用同一份。
        "upscale": {"factor": 2, "id": "realesrgan-x2plus", "maxInputEdge": 2048, "maxOutputEdge": 4096},
        # 资产工坊 GPU 后处理（tool=remove-bg / pbr）：源图长边 / 字节边界、pbr 步数与通道清单。
        "workshop": {
            "channels": {"maxCount": 8},
            "cutout": {"maxBytes": 8 * 1024 * 1024, "maxInputEdge": 1536, "minInputEdge": 128},
            "pbr": {
                "channels": ["albedo", "normal", "roughness", "metallic"],
                "maxBytes": 8 * 1024 * 1024,
                "maxInputEdge": 1024,
                "minInputEdge": 256,
                "steps": {"default": 4, "max": 8, "min": 1},
            },
            "depth": {
                "channels": ["depth", "normal"],
                "maxBytes": 8 * 1024 * 1024,
                "maxInputEdge": 1536,
                "minInputEdge": 256,
                "models": [
                    {"id": "da3-small", "repo": "ByteDance-Seed/DA3-SMALL", "runtime": "local-onnx"},
                    {"id": "da3mono-large", "repo": "depth-anything/DA3MONO-LARGE", "runtime": "gpu-worker"},
                    {"id": "da3-large", "repo": "depth-anything/DA3-LARGE", "runtime": "gpu-worker"},
                    {"id": "moge-2-vitl", "repo": "Ruicheng/moge-2-vitl-normal", "runtime": "gpu-worker"},
                ],
            },
            "relight": {
                "cfg": {"default": 2, "max": 7, "min": 1, "step": 0.1},
                "maxBytes": 8 * 1024 * 1024,
                "maxInputEdge": 1024,
                "maxPromptChars": 400,
                "minInputEdge": 256,
                "models": [{"id": "ic-light", "repo": "lllyasviel/ic-light"}],
                "outputEdge": 768,
                "steps": {"default": 16, "max": 40, "min": 4},
            },
        },
        # 图生 3D（tool=mesh3d，M4.4a/b）：源图 / 产物边界、目标面数与模型能力。
        "mesh3d": {
            "maxBytes": 8 * 1024 * 1024,
            "maxInputEdge": 1024,
            "maxOutputBytes": 48 * 1024 * 1024,
            "minInputEdge": 256,
            "models": [
                {
                    "id": "hunyuan3d-2mini",
                    "repo": "tencent/Hunyuan3D-2mini",
                    "texture": False,
                    "resolutions": [{"value": 512}],
                },
                {
                    "id": "hunyuan3d-2.1",
                    "repo": "tencent/Hunyuan3D-2.1",
                    "texture": True,
                    "resolutions": [{"value": 512}],
                },
                {
                    "id": "trellis2-4b",
                    "repo": "microsoft/TRELLIS.2-4B",
                    "texture": True,
                    "resolutions": [{"value": 512}, {"value": 1024}],
                },
            ],
            "resolution": 512,
            "seed": {"max": 2147483647},
            "targetFaces": {"default": 40000, "max": 200000, "min": 4000},
            "texture": False,
        },
    },
}
try:
    if CONTRACT_PATH.is_file():
        FALLBACK_CONTRACT = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
except (OSError, ValueError):
    pass
_LIMIT_NUMERIC_KEYS = (
    "min",
    "max",
    "step",
    "maxChars",
    "default",
    "maxBytes",
    "maxEdge",
    "minEdge",
    "maxCount",
    "inpaintMax",
    "minCoverage",
    # 高清放大（tool=upscale）：放大倍数与输入/输出长边上限（与 worker/config.py 同表）。
    "factor",
    "maxInputEdge",
    "maxOutputEdge",
    # 资产工坊 GPU 后处理（tool=remove-bg / pbr）的源图长边下限。
    "minInputEdge",
    # 图生 3D 的缺省分辨率档（模型级可选档在 models[].resolutions 里，整体覆盖）。
    "resolution",
)
# 契约 limits 里的嵌套块：与 worker/config.py 的 LIMIT_NESTED_KEYS 同值，递归合并。
_LIMIT_NESTED_KEYS = ("workshop",)
# 嵌套块里的非数值清单字段：同类型时整体覆盖（与 worker/config.py 同口径）。
_LIMIT_LIST_KEYS = ("channels", "models")

CONTRACT: dict = {}
# HTTP 路由路径是 daemon 协议的一部分（与 worker/daemon.py 一致），不从契约文件读取。
ROUTE_PATHS = {
    "health": "/health",
    "logs": "/logs",
    "generate": "/generate",
    "job": "/job",
    "shutdown": "/shutdown",
}

_START_TS = time.time()
_ARGS: argparse.Namespace  # 在 main() 里赋值

_LOG_LOCK = threading.Lock()
_LOG_LINES: deque[str] = deque(maxlen=LOG_MAX_LINES)
_LOG_SEQ = 0


# ─────────────────────────────────────────────────────────────────────────────
# 日志环（语义与 worker/daemon.py 相同）
# ─────────────────────────────────────────────────────────────────────────────


def log(*parts) -> None:
    global _LOG_SEQ
    text = " ".join(str(p) for p in parts)
    for piece in text.replace("\r", "\n").split("\n"):
        piece = piece.strip()
        if not piece:
            continue
        line = f"[{time.time() - _START_TS:7.1f}s] {piece}"
        with _LOG_LOCK:
            _LOG_LINES.append(line[:2000])
            _LOG_SEQ += 1
        print(line, flush=True)


def log_since(since: int) -> tuple[list[str], int]:
    with _LOG_LOCK:
        total = _LOG_SEQ
        snapshot = list(_LOG_LINES)
    if not snapshot:
        return [], total
    first_seq = total - len(snapshot) + 1
    lines = [line for offset, line in enumerate(snapshot) if first_seq + offset > since]
    return lines, total


# ─────────────────────────────────────────────────────────────────────────────
# 契约（worker/contract.json，与 daemon 注入的 config.contract 同源）
# ─────────────────────────────────────────────────────────────────────────────


def load_contract() -> dict:
    """加载远端契约 JSON；缺失/损坏时回退内置兜底并 WARN，不让 mock 起不来。"""
    global CONTRACT
    try:
        data = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
    except FileNotFoundError:
        CONTRACT = json.loads(json.dumps(FALLBACK_CONTRACT))
        log(f"[mock] WARN 未找到 {CONTRACT_PATH}，回退内置契约（旧边界）")
    except Exception as exc:  # noqa: BLE001 - 契约坏掉也要能起 mock
        CONTRACT = json.loads(json.dumps(FALLBACK_CONTRACT))
        log(f"[mock] WARN 契约解析失败（{type(exc).__name__}: {exc}），回退内置契约")
    else:
        if isinstance(data, dict):
            CONTRACT = data
        else:
            CONTRACT = json.loads(json.dumps(FALLBACK_CONTRACT))
            log("[mock] WARN 契约不是 JSON 对象，回退内置契约")
    log(
        f"[mock] 契约 version={CONTRACT.get('version')} "
        f"limits={','.join(sorted((CONTRACT.get('limits') or {}).keys())) or 'none'}"
    )
    return CONTRACT


def _merge_limit_item(fallback: dict, item: dict) -> dict:
    """把注入契约的单个 limits 项按「单键」合并到内置兜底上（嵌套块递归合并）。

    与 ``worker/config.py`` 的 ``_merge_limit_item`` 同口径：嵌套块（``workshop``）逐键合并，
    清单字段（``channels``）同类型整体覆盖。两边必须一致，否则 mock 放行的请求真 daemon 会拒。
    """
    merged = dict(fallback)
    for key, value in item.items():
        current = fallback.get(key)
        if key in _LIMIT_NESTED_KEYS or isinstance(current, dict):
            if isinstance(current, dict) and isinstance(value, dict):
                merged[key] = _merge_limit_item(current, value)
            continue
        if key in _LIMIT_NUMERIC_KEYS:
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                merged[key] = value
        elif key in _LIMIT_LIST_KEYS:
            if isinstance(value, list) and isinstance(current, list):
                merged[key] = list(value)
    return merged


def _limit(name: str) -> dict:
    """取参数边界：优先契约 limits，缺失项用内置兜底（合并口径与 daemon 的 _limit_spec 一致）。"""
    fallback = dict(FALLBACK_CONTRACT["limits"][name])
    limits = CONTRACT.get("limits") if isinstance(CONTRACT, dict) else None
    if not isinstance(limits, dict):
        return fallback
    item = limits.get(name)
    if not isinstance(item, dict):
        return fallback
    return _merge_limit_item(fallback, item)


def _limit_max_bytes(name: str) -> int:
    """取某个 limits 项的 ``maxBytes``；缺失 / 非正数按 0 处理（与 daemon 的取数口径一致）。"""
    value = _limit(name).get("maxBytes")
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return 0
    return int(value)


def _request_body_limit() -> int:
    """请求体字节上限：按「参考图 + 蒙版」与「原生参考图列表」两种形状的较大者推导，下限 8MB。

    与 worker/config.py 的 `request_body_limit()` 同一条公式：两种形状互斥（reference 单图垫图 /
    referenceImages 原生参考），取 max 而不是相加。缺省项用兜底契约的同名字段。
    """
    base = 8 * 1024 * 1024
    reference_bytes = _limit_max_bytes("reference") + _limit_max_bytes("mask")
    images_limits = _limit("referenceImages")
    image_bytes = 0
    try:
        count = int(images_limits.get("maxCount") or 0)
        per_image = int(images_limits.get("maxBytes") or 0)
    except (TypeError, ValueError):
        count, per_image = 0, 0
    if count > 0 and per_image > 0:
        image_bytes = count * per_image
    shape_bytes = max(reference_bytes, image_bytes, _limit_max_bytes("mesh3d"))
    if shape_bytes <= 0:
        return base
    return max(base, 4 * ((int(shape_bytes) + 2) // 3) + 1024 * 1024)


def _max_tasks() -> int:
    fallback = int(FALLBACK_CONTRACT["limits"]["count"]["max"])
    try:
        value = int(_limit("count").get("max"))
    except (TypeError, ValueError):
        return fallback
    return value if value > 0 else fallback


# ─────────────────────────────────────────────────────────────────────────────
# PNG 编码
# ─────────────────────────────────────────────────────────────────────────────


def _clamp8(value: int) -> int:
    return 0 if value < 0 else (255 if value > 255 else value)


def _seed_color(seed: int) -> tuple[int, int, int]:
    value = abs(int(seed))
    return (
        40 + (value * 37) % 180,
        40 + (value * 91) % 180,
        40 + (value * 53) % 180,
    )


def _png_chunk(tag: bytes, payload: bytes) -> bytes:
    return (
        struct.pack(">I", len(payload))
        + tag
        + payload
        + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
    )


def _encode_png_rgb(width: int, height: int, rows) -> bytes:  # noqa: ANN001
    """把逐行 RGB 字节拼成 PNG（truecolor 8bit，无滤波）。"""
    raw = bytearray()
    for row in rows:
        raw.append(0)  # filter type 0
        raw.extend(row)
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"IDAT", zlib.compress(bytes(raw), 6))
        + _png_chunk(b"IEND", b"")
    )


def _render_fallback(width: int, height: int, seed: int) -> bytes:
    """不依赖 Pillow 的最小渲染：竖向渐变 + 中央棋盘条，尺寸与请求一致。"""
    red, green, blue = _seed_color(seed)
    stripe_half = max(4, width // 16)
    x0 = max(0, width // 2 - stripe_half)
    x1 = min(width, width // 2 + stripe_half)
    stripe = b"\xff\xff\xff" * (x1 - x0)
    block = max(1, height // 32)

    rows = []
    for y in range(height):
        ratio = y / max(1, height - 1)
        pixel = bytes(
            (
                _clamp8(int(red * (0.35 + 0.65 * ratio))),
                _clamp8(int(green * (0.35 + 0.65 * ratio))),
                _clamp8(int(blue * (0.35 + 0.65 * ratio))),
            )
        )
        row = bytearray(pixel * width)
        if (y // block) % 2 == 0:
            row[3 * x0 : 3 * x1] = stripe
        rows.append(bytes(row))
    return _encode_png_rgb(width, height, rows)


def _render_pillow(width: int, height: int, seed: int) -> bytes:
    red, green, blue = _seed_color(seed)
    image = Image.new("RGB", (width, height), (red // 4, green // 4, blue // 4))
    draw = ImageDraw.Draw(image)

    bands = 24
    band_h = max(1, height // bands)
    for index in range(bands):
        top = index * band_h
        if top >= height:
            break
        color = (
            _clamp8(red + index * 4),
            _clamp8(green + index * 3),
            _clamp8(blue + index * 2),
        )
        draw.rectangle([0, top, width, min(height - 1, top + band_h - 1)], fill=color)

    size = max(16, min(width, height) // 5)
    offset = (abs(int(seed)) % 17 - 8) * max(1, width // 64)
    cx = min(width - size - 1, max(size + 1, width // 2 + offset))
    cy = max(size + 1, height // 2)
    draw.rectangle(
        [cx - size, cy - size, cx + size, cy + size],
        outline=(255, 255, 255),
        width=max(2, size // 16),
    )
    try:
        draw.text((6, 6), f"mock seed {seed} {width}x{height}", fill=(255, 255, 255))
    except Exception:
        pass

    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def render_png(width: int, height: int, seed: int) -> bytes:
    if _HAS_PILLOW:
        try:
            return _render_pillow(width, height, seed)
        except Exception as exc:  # Pillow 万一不可用就退回内置编码
            log(f"[mock] Pillow 渲染失败，改用内置 PNG 编码：{type(exc).__name__}: {exc}")
    return _render_fallback(width, height, seed)


def _encode_png_rgba(width: int, height: int, rows) -> bytes:  # noqa: ANN001
    """把逐行 RGBA 字节拼成 PNG（truecolor+alpha 8bit，无滤波）。"""
    raw = bytearray()
    for row in rows:
        raw.append(0)  # filter type 0
        raw.extend(row)
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"IDAT", zlib.compress(bytes(raw), 6))
        + _png_chunk(b"IEND", b"")
    )


def render_cutout_png(width: int, height: int, seed: int) -> bytes:
    """抹除背景的 mock 产物：中心区域不透明、四角全透明的 RGBA PNG（带 alpha 通道）。"""
    red, green, blue = _seed_color(seed)
    width, height = max(1, int(width)), max(1, int(height))
    cx, cy = width / 2.0, height / 2.0
    radius = max(1.0, min(width, height) / 3.0)
    if _HAS_PILLOW:
        try:
            image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
            draw = ImageDraw.Draw(image)
            draw.ellipse(
                [cx - radius, cy - radius, cx + radius, cy + radius],
                fill=(red, green, blue, 255),
            )
            buffer = io.BytesIO()
            image.save(buffer, format="PNG")
            return buffer.getvalue()
        except Exception as exc:  # pragma: no cover - 只在 Pillow 异常时触发
            log(f"[mock] Pillow 抠图渲染失败，改用内置编码：{type(exc).__name__}: {exc}")
    rows = []
    for y in range(height):
        row = bytearray()
        for x in range(width):
            inside = (x - cx) ** 2 + (y - cy) ** 2 <= radius**2
            row.extend((red, green, blue, 255) if inside else (0, 0, 0, 0))
        rows.append(bytes(row))
    return _encode_png_rgba(width, height, rows)


# ─────────────────────────────────────────────────────────────────────────────
# 状态与配置
# ─────────────────────────────────────────────────────────────────────────────


def _phase() -> str:
    """当前 phase：--phase 显式指定优先；auto 时按 --warm-seconds 模拟 loading。"""
    configured = str(getattr(_ARGS, "phase", "auto") or "auto")
    if configured != "auto":
        return configured
    warm = float(_ARGS.warm_seconds or 0.0)
    if warm > 0 and (time.time() - _START_TS) < warm:
        return "loading"
    return "ready"


HEALTH_VERSION_MODULES = (
    ("torch", "torch", "torch"),
    ("diffusers", "diffusers", "diffusers"),
    ("transformers", "transformers", "transformers"),
    ("accelerate", "accelerate", "accelerate"),
    ("peft", "peft", "peft"),
    ("huggingface_hub", "huggingface_hub", "huggingface-hub"),
    ("safetensors", "safetensors", "safetensors"),
    ("pillow", "PIL", "pillow"),
)
_VERSION_RE = re.compile(r"^[0-9][0-9A-Za-z.+!_-]{0,63}$")


def _clean_version(value) -> str | None:  # noqa: ANN001
    """只接受纯版本号字符串（数字开头）；其他形态丢弃，避免把路径带进 /health。"""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or not _VERSION_RE.match(text):
        return None
    return text


def dependency_versions() -> dict:
    """python + 可选依赖的纯版本号快照；取不到就省略该键。"""
    versions: dict = {}
    python_version = _clean_version(platform.python_version())
    if python_version:
        versions["python"] = python_version
    for key, module_name, dist_name in HEALTH_VERSION_MODULES:
        version = None
        module = sys.modules.get(module_name)
        if module is not None:
            version = _clean_version(getattr(module, "__version__", None))
        if version is None:
            try:
                version = _clean_version(importlib.metadata.version(dist_name))
            except Exception:
                version = None
        if version is not None:
            versions[key] = version
    return versions


def gpu_memory_payload() -> dict | None:
    """与 worker/daemon.py 对齐的显存快照；mock 未加载 torch/CUDA 时返回 None。"""
    torch = sys.modules.get("torch")
    if torch is None:
        return None
    try:
        cuda = torch.cuda
        if not cuda.is_available():
            return None
        mib = 1024 * 1024
        return {
            "allocated_mb": int(cuda.memory_allocated() // mib),
            "reserved_mb": int(cuda.memory_reserved() // mib),
            "max_allocated_mb": int(cuda.max_memory_allocated() // mib),
        }
    except Exception:
        return None


def health_payload(extra: dict | None = None) -> dict:
    phase = _phase()
    payload = {
        "status": "error" if phase == "error" else "ok",
        "phase": phase,
        "version": VERSION,
        "versions": dependency_versions(),
        "model_id": "mock/mock-model",
        "loaded": ["mock:mock-model"],
        "device": "Mock GPU",
        "device_count": 1,
        "idle_seconds": round(time.time() - _LAST_ACTIVE, 1),
        "idle_timeout_sec": int(_ARGS.idle_timeout),
        "jobs_done": _JOBS_DONE["count"],
        "queue_depth": queue_depth(),
        "last_error": _LAST_ERROR["value"],
        "last_error_code": _LAST_ERROR["code"],
        "detail": (extra.get("detail") if extra else None)
        or (_LAST_ERROR["value"] if phase == "error" else None),
        "uptime_seconds": round(time.time() - _START_TS, 1),
        # P0.2 / P2.2：与真实 daemon 的 /health 新字段对齐（mock 常驻一条 cloudflare 通道）。
        "tunnel_provider": "cloudflare",
        "tunnel_state": "up",
        "tunnel_restarts": 0,
        "gpu_memory": gpu_memory_payload(),
        "mock": True,
    }
    return payload


_LAST_ACTIVE = time.time()
_JOBS_DONE = {"count": 0}
# 与真实 daemon 契约一致：last_error 是字符串（Host 直接拼进 UI）
_LAST_ERROR = {"value": None, "code": None}
_AUTH_TOKEN = ""
_GEN_LOCK = threading.Lock()

# ── 异步 job（0.5.0）：与 worker/daemon.py 同名同形，语义一致 ────────────────
JOB_MAX_FINISHED = 8
JOB_TTL_SEC = 600.0
JOB_ID_MAX_CHARS = 64
JOB_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_JOB_LOCK = threading.RLock()
_JOB_QUEUE: deque = deque()
_JOB_TABLE: dict[str, dict] = {}
_JOB_FINISHED: deque = deque()
_JOB_WAKE = threading.Event()


def iso_time(ts: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def new_job_id() -> str:
    return f"job-{int(time.time() * 1000):x}-{os.urandom(4).hex()}"


def normalize_job_id(value):  # noqa: ANN001, ANN201
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("jobId 必须是字符串")
    text = value.strip()
    if not text:
        return None
    if len(text) > JOB_ID_MAX_CHARS or not JOB_ID_RE.match(text):
        raise ValueError("jobId 只能是 1~64 位的字母、数字、点、下划线或短横线")
    return text


def prune_jobs(now: float | None = None) -> None:
    current = time.time() if now is None else now
    while _JOB_FINISHED:
        job_id = _JOB_FINISHED[0]
        job = _JOB_TABLE.get(job_id)
        if job is None:
            _JOB_FINISHED.popleft()
            continue
        finished_at = job.get("finished_at")
        expired = finished_at is not None and current - finished_at >= JOB_TTL_SEC
        overflow = len(_JOB_FINISHED) > JOB_MAX_FINISHED
        if not expired and not overflow:
            break
        _JOB_FINISHED.popleft()
        _JOB_TABLE.pop(job_id, None)


def submit_job(  # noqa: ANN001, ANN201
    pipeline: dict,
    model_id: str,
    tasks: list[dict],
    job_id=None,
    reference=None,
    tool: str = "generate",
    reference_images=None,
):
    with _JOB_LOCK:
        prune_jobs()
        if job_id:
            existing = _JOB_TABLE.get(job_id)
            if existing is not None:
                return existing, False
        job = {
            "job_id": job_id or new_job_id(),
            "model_id": str(model_id),
            "tool": str(tool or "generate"),
            "pipeline": dict(pipeline),
            "tasks": list(tasks),
            "reference": dict(reference) if reference is not None else None,
            # 原生参考图（与 reference 互斥）：只记宽高供 execute 分支判断，不存 base64。
            "reference_images": dict(reference_images) if reference_images is not None else None,
            "status": "queued",
            "results": [],
            "error": None,
            "load_seconds": None,
            "created_at": time.time(),
            "updated_at": time.time(),
            "finished_at": None,
        }
        _JOB_TABLE[job["job_id"]] = job
        _JOB_QUEUE.append(job)
        queue_len = len(_JOB_QUEUE)
        _JOB_WAKE.set()
        if job["reference"] is not None:
            reference_note = "，带参考图"
        elif job["reference_images"] is not None:
            reference_note = f"，带原生参考图 {len(job['reference_images'].get('items') or [])} 张"
        else:
            reference_note = ""
        log(
            f"[job] 入队 {job['job_id']}（tool={job['tool']}，tasks={len(job['tasks'])}，排队 {queue_len}"
            f"{reference_note}）"
        )
        return job, True


def get_job(job_id: str):  # noqa: ANN201
    with _JOB_LOCK:
        prune_jobs()
        return _JOB_TABLE.get(job_id)


def queue_depth() -> int:
    with _JOB_LOCK:
        return len(_JOB_QUEUE)


def job_payload(job: dict) -> dict:
    with _JOB_LOCK:
        return {
            "status": job["status"],
            "job_id": job["job_id"],
            "model_id": job["model_id"],
            # Job 模型（Phase B）：tool 缺省 generate，与 daemon 的公开载荷一致。
            "tool": job.get("tool", "generate"),
            "progress": {"done": len(job["results"]), "total": len(job["tasks"])},
            "created_at": iso_time(job["created_at"]),
            "updated_at": iso_time(job["updated_at"]),
            "load_seconds": job.get("load_seconds"),
            "results": list(job["results"]) if job["status"] == "done" else None,
            "error": dict(job["error"]) if job.get("error") else None,
        }


def _finish_job(job: dict, status: str, error: dict | None = None) -> None:
    now = time.time()
    with _JOB_LOCK:
        job["status"] = status
        job["error"] = error
        job["updated_at"] = now
        job["finished_at"] = now
        _JOB_FINISHED.append(job["job_id"])
        prune_jobs(now)


def _run_upscale_job(job: dict) -> None:
    """高清放大（tool=upscale）：按源图尺寸 ×factor 返回合法 PNG，不加载任何扩散管线。

    与真 daemon 的分支语义一致：只读 reference（源图头部已由 ``parse_upscale_reference``
    校验），合成 1 条 steps/cfg = 0 的任务，result 里回带 upscale / scale / sourceWidth /
    sourceHeight，Host 落盘时据此写 meta.upscale / upscaleScale / upscaleSource。
    """
    limits = _limit("upscale")
    factor = int(limits.get("factor") or 2)
    reference = job.get("reference") or {}
    source_w = int(reference.get("width") or 0)
    source_h = int(reference.get("height") or 0)
    results = []
    with _GEN_LOCK:
        for task in job["tasks"]:
            delay = max(0.0, float(_ARGS.delay or 0.0))
            if delay:
                time.sleep(delay)
            width = max(1, int(task.get("width") or source_w))
            height = max(1, int(task.get("height") or source_h))
            out_w, out_h = width * factor, height * factor
            png = render_png(out_w, out_h, task["seed"])
            results.append(
                {
                    "name": task["name"],
                    "seed": task["seed"],
                    "seconds": round(max(delay, 0.001), 2),
                    "width": out_w,
                    "height": out_h,
                    # 放大没有采样语义：steps / cfg 固定 0（与真 daemon 的 result 同形）。
                    "steps": 0,
                    "cfg": 0.0,
                    "png_bytes": len(png),
                    "image_b64": base64.b64encode(png).decode("ascii"),
                    "upscale": True,
                    "scale": factor,
                    "sourceWidth": width,
                    "sourceHeight": height,
                }
            )
            log(f"[mock] 放大 {task['name']} 源图 {width}x{height} → {out_w}x{out_h} {len(png)} 字节")
            with _JOB_LOCK:
                job["results"] = list(results)
                job["updated_at"] = time.time()
            _LAST_ACTIVE = time.time()
    _JOBS_DONE["count"] += len(results)
    with _JOB_LOCK:
        job["results"] = list(results)
        job["load_seconds"] = 0.05
    _finish_job(job, "done")
    log(f"[job] {job['job_id']} 放大完成 {len(results)} 张")


def _run_workshop_job(job: dict) -> None:
    """资产工坊 GPU 后处理（tool=remove-bg / pbr）：按契约通道顺序返回 PNG，不加载任何模型。

    与真 daemon 的结果形状逐项对齐：每张都带 ``channel``；remove-bg 是 1 张带 Alpha 的
    移除背景出 1 张（cutout），pbr 出 4 张（albedo / normal / roughness / metallic）。
    """
    global _LAST_ACTIVE
    spec = (job.get("pipeline") or {}).get("workshop") or {}
    tool = str(job.get("tool") or "")
    model_id = str(spec.get("model") or "")
    steps = int(spec.get("steps") or 0)
    channels = WORKSHOP_CHANNELS.get(tool) or ()
    if not channels:
        raise RuntimeError(f"未知的工坊算子 tool={tool!r}")
    if spec.get("implemented") is False:
        raise RuntimeError(
            f"pbr_model_unavailable：模型 {model_id}（{spec.get('repo')}）已登记但远端尚未接入实现；"
            "当前只支持 Marigold 基线，请改用默认模型后重试"
        )
    reference = job.get("reference") or {}
    width = max(1, int(reference.get("width") or 0))
    height = max(1, int(reference.get("height") or 0))
    task = (job.get("tasks") or [{}])[0]
    seed = int(task.get("seed") or 0)
    results = []
    with _GEN_LOCK:
        for channel in channels:
            delay = max(0.0, float(_ARGS.delay or 0.0))
            if delay:
                time.sleep(delay)
            if channel == "cutout":
                png = render_cutout_png(width, height, seed)
            else:
                png = render_png(width, height, seed)
            results.append(
                {
                    "name": channel,
                    "seed": seed,
                    "seconds": round(max(delay, 0.001), 2),
                    "width": width,
                    "height": height,
                    "steps": steps,
                    "cfg": 0.0,
                    "png_bytes": len(png),
                    "image_b64": base64.b64encode(png).decode("ascii"),
                    # Host 落盘按 channel 命名 <role>.png 并登记 meta.channels[]。
                    "channel": channel,
                }
            )
            log(
                f"[mock] 工坊 {tool} model={model_id} 通道 {channel} "
                f"{width}x{height} {len(png)} 字节"
            )
            with _JOB_LOCK:
                job["results"] = list(results)
                job["updated_at"] = time.time()
            _LAST_ACTIVE = time.time()
    _JOBS_DONE["count"] += len(results)
    with _JOB_LOCK:
        job["results"] = list(results)
        job["load_seconds"] = 0.05
    _finish_job(job, "done")
    log(f"[job] {job['job_id']} 工坊 {tool} 完成 {len(results)} 个通道")


def _build_glb(target_faces: int) -> tuple[bytes, dict]:
    """造一个结构合法的 GLB（网格 + 单材质），返回 ``(bytes, stats)``。

    用最小的手写二进制而不是第三方库：mock 的职责是让 Host 的容器校验、网格统计与落盘
    链路有真实字节可走，不引入 trimesh / numpy 依赖。格子数按目标面数粗略换算，
    让不同 ``targetFaces`` 得到不同的顶点 / 三角面数（Host 的 meta 统计可被断言）。
    """
    cells = int(max(2, min(24, round(math.sqrt(max(target_faces, 4) / 2)))))
    step = 1.0 / cells
    positions: list[float] = []
    for row in range(cells + 1):
        for col in range(cells + 1):
            positions.extend([col * step - 0.5, 0.0, row * step - 0.5])
    indices: list[int] = []
    stride = cells + 1
    for row in range(cells):
        for col in range(cells):
            a = row * stride + col
            b = a + 1
            c = a + stride
            d = c + 1
            indices.extend([a, c, b, b, c, d])
    vertex_bytes = struct.pack(f"<{len(positions)}f", *positions)
    index_bytes = struct.pack(f"<{len(indices)}H", *indices)
    bin_data = vertex_bytes + index_bytes
    padding = (-len(bin_data)) % 4
    bin_data += b"\x00" * padding
    min_pos = [-0.5, 0.0, -0.5]
    max_pos = [0.5, 0.0, 0.5]
    gltf = {
        "asset": {"version": "2.0", "generator": "aigc-studio-mock-daemon"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "material": 0}]}],
        "materials": [
            {
                "name": "mock-clay",
                "pbrMetallicRoughness": {
                    "baseColorFactor": [0.82, 0.82, 0.84, 1.0],
                    "metallicFactor": 0.0,
                    "roughnessFactor": 0.85,
                },
            }
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": len(positions) // 3,
                "type": "VEC3",
                "min": min_pos,
                "max": max_pos,
            },
            {"bufferView": 1, "componentType": 5123, "count": len(indices), "type": "SCALAR"},
        ],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(vertex_bytes), "target": 34962},
            {
                "buffer": 0,
                "byteOffset": len(vertex_bytes),
                "byteLength": len(index_bytes),
                "target": 34963,
            },
        ],
        "buffers": [{"byteLength": len(bin_data)}],
    }
    json_data = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    json_data += b" " * ((-len(json_data)) % 4)
    total = 12 + 8 + len(json_data) + 8 + len(bin_data)
    glb = b"".join(
        [
            struct.pack("<III", 0x46546C67, 2, total),
            struct.pack("<II", len(json_data), 0x4E4F534A),
            json_data,
            struct.pack("<II", len(bin_data), 0x004E4942),
            bin_data,
        ]
    )
    stats = {
        "bytes": len(glb),
        "vertices": len(positions) // 3,
        "triangles": len(indices) // 3,
        "materials": 1,
        "hasTexture": False,
    }
    return glb, stats


def _run_mesh3d_job(job: dict) -> None:
    """图生 3D（tool=mesh3d）：返回 1 个 GLB，不加载任何模型。

    ``--mesh3d-truncate`` 时把 GLB 尾部裁掉几个字节：远端仍按 done 返回，
    用于验证 Host 在落盘前的容器校验（声明长度 ≠ 实际字节 → 任务失败、不建产物目录）。
    """
    global _LAST_ACTIVE
    spec = (job.get("pipeline") or {}).get("mesh3d") or {}
    model_id = str(spec.get("model") or "")
    target_faces = int(spec.get("targetFaces") or 0)
    task = (job.get("tasks") or [{}])[0]
    seed = int(task.get("seed") or 0)
    glb, stats = _build_glb(target_faces)
    truncated = bool(getattr(_ARGS, "mesh3d_truncate", False))
    payload = glb[: max(0, len(glb) - 9)] if truncated else glb
    delay = max(0.0, float(_ARGS.delay or 0.0))
    if delay:
        time.sleep(delay)
    results = [
        {
            "name": "01",
            "seed": seed,
            "seconds": round(max(delay, 0.001), 2),
            "mediaType": "mesh3d",
            "glb_bytes": len(payload),
            "glb_b64": base64.b64encode(payload).decode("ascii"),
            "vertices": stats["vertices"],
            "triangles": stats["triangles"],
            "materials": stats["materials"],
            "hasTexture": stats["hasTexture"],
        }
    ]
    log(
        f"[mock] 图生 3D model={model_id} targetFaces={target_faces} "
        f"{len(payload)} 字节{'（已截断，用于负向用例）' if truncated else ''}"
    )
    _JOBS_DONE["count"] += len(results)
    with _JOB_LOCK:
        job["results"] = list(results)
        job["load_seconds"] = 0.05
    _finish_job(job, "done")
    log(f"[job] {job['job_id']} 图生 3D 完成（{len(payload)} 字节）")


def _execute_job(job: dict) -> None:
    """mock 的 job 执行：按 --delay / --fail-job 模拟出图与失败。"""
    global _LAST_ACTIVE
    job["status"] = "running"
    job["updated_at"] = time.time()
    _LAST_ACTIVE = time.time()
    fail_job = str(getattr(_ARGS, "fail_job", "none") or "none")
    try:
        if fail_job != "none":
            raise RuntimeError(f"mock 按 --fail-job 注入的错误：{fail_job}")
        # 高清放大走独立分支：不读 pipeline / strength，按源图尺寸 ×factor 出图后直接收尾。
        if job.get("tool") == "upscale":
            _run_upscale_job(job)
            return
        # 资产工坊 GPU 后处理：同样独立分支，按通道返回 PNG。
        if job.get("tool") in WORKSHOP_TOOLS:
            _run_workshop_job(job)
            return
        # 图生 3D（M4.4a）：独立分支，返回 1 个 GLB。
        if job.get("tool") == MESH3D_TOOL:
            _run_mesh3d_job(job)
            return
        ref = job.get("reference")
        ref_size = None
        ref_strength = None
        ref_mask = None
        # 原生参考生图（supportsReference）：参考图只作为条件，出图宽高严格取任务请求值，
        # results 不追加 strength / referenceWidth 等垫图字段（与真 daemon 的 results 同形）。
        ref_images = (job.get("reference_images") or {}).get("items") or []
        if ref is not None:
            ref_size = _scaled_reference_size(ref["width"], ref["height"])
            ref_strength = _coerce_strength(ref.get("strength"))
            if ref.get("mask_bytes") is not None:
                # 局部重绘：回显客户端蒙版原始尺寸，出图尺寸仍跟随（缩放后的）参考图。
                ref_mask = (int(ref.get("mask_width") or 0), int(ref.get("mask_height") or 0))
        with _GEN_LOCK:
            results = []
            for task in job["tasks"]:
                delay = max(0.0, float(_ARGS.delay or 0.0))
                if delay:
                    time.sleep(delay)
                out_w, out_h = ref_size if ref_size is not None else (task["width"], task["height"])
                png = render_png(out_w, out_h, task["seed"])
                item = {
                    "name": task["name"],
                    "seed": task["seed"],
                    "seconds": round(max(delay, 0.001), 2),
                    "width": int(out_w),
                    "height": int(out_h),
                    "steps": task["steps"],
                    "cfg": task["cfg"],
                    "png_bytes": len(png),
                    "image_b64": base64.b64encode(png).decode("ascii"),
                }
                if ref_size is not None:
                    item["strength"] = ref_strength
                    item["referenceWidth"] = int(ref_size[0])
                    item["referenceHeight"] = int(ref_size[1])
                if ref_mask is not None:
                    item["inpaint"] = True
                    item["maskWidth"] = int(ref_mask[0])
                    item["maskHeight"] = int(ref_mask[1])
                results.append(item)
                if ref_images:
                    scene = f"reference（参考图 {len(ref_images)} 张）"
                else:
                    scene = "inpaint " if ref_mask is not None else ("img2img " if ref_size is not None else "")
                log(
                    f"[mock] {scene}生成 {task['name']} "
                    f"seed={task['seed']} {out_w}x{out_h} {len(png)} 字节"
                )
                with _JOB_LOCK:
                    job["results"] = list(results)
                    job["updated_at"] = time.time()
                _LAST_ACTIVE = time.time()
        _JOBS_DONE["count"] += len(results)
        with _JOB_LOCK:
            job["results"] = list(results)
            job["load_seconds"] = 0.05
        _finish_job(job, "done")
        log(f"[job] {job['job_id']} 完成 {len(results)} 张")
    except Exception as exc:  # noqa: BLE001 - mock 不区分错误类型，按注入值上报
        code = fail_job if fail_job != "none" else "generation_failed"
        message = str(exc)
        # 与真 daemon 的工坊失败归因对齐：未接入实现的模型是 load_failed（不是 generation）。
        if fail_job == "none" and "pbr_model_unavailable" in message:
            code = "load_failed"
        _LAST_ERROR["value"] = f"{code}: {message}"
        _LAST_ERROR["code"] = code
        _finish_job(job, "failed", {"code": code, "message": message})
        log(f"[job] {job['job_id']} 失败（{code}）：{message}")


def _job_worker_loop() -> None:
    log("[job] mock worker 启动，等待队列")
    while True:
        with _JOB_LOCK:
            job = _JOB_QUEUE.popleft() if _JOB_QUEUE else None
        if job is None:
            _JOB_WAKE.wait(timeout=0.5)
            _JOB_WAKE.clear()
            continue
        _execute_job(job)


def _int_param(value, field: str, low: int, high: int) -> int:  # noqa: ANN001
    if isinstance(value, bool):
        raise ValueError(f"{field} 必须是整数")
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise ValueError(f"{field} 必须是整数") from None
    if number < low or number > high:
        raise ValueError(f"{field} 必须在 {low}..{high} 之间，收到 {number}")
    return number


def _coerce_strength(value, has_mask: bool = False) -> float:  # noqa: ANN001
    """重绘强度归一到 ``contract.limits.strength``：带蒙版时上限取 ``inpaintMax``。"""
    limits = _limit("strength")
    low = float(limits.get("min", 0.0))
    high = float(limits.get("max", 1.0))
    if has_mask:
        high = float(limits.get("inpaintMax", high))
    default = float(limits.get("default", 0.6))
    if value is None or isinstance(value, bool):
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(number):
        return default
    return round(min(max(number, low), high), 4)


def _probe_image_header_fallback(image_bytes: bytes) -> tuple[str, int, int]:
    """不依赖 Pillow 时从 PNG/JPEG 头部解析尺寸。"""
    if image_bytes.startswith(b"\x89PNG\r\n\x1a\n") and len(image_bytes) >= 24 and image_bytes[12:16] == b"IHDR":
        width, height = struct.unpack(">II", image_bytes[16:24])
        return "PNG", int(width), int(height)
    if image_bytes.startswith(b"\xff\xd8"):
        idx = 2
        size = len(image_bytes)
        while idx + 1 < size:
            while idx < size and image_bytes[idx] == 0xFF:
                idx += 1
            if idx >= size:
                break
            marker = image_bytes[idx]
            idx += 1
            if marker in (0x00, 0x01) or 0xD0 <= marker <= 0xD9:
                continue
            if idx + 2 > size:
                break
            seg_len = struct.unpack(">H", image_bytes[idx : idx + 2])[0]
            if seg_len < 2 or idx + seg_len > size:
                break
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                if seg_len < 7:
                    break
                height, width = struct.unpack(">HH", image_bytes[idx + 3 : idx + 7])
                return "JPEG", int(width), int(height)
            idx += seg_len
        raise ValueError("参考图 JPEG 头部不完整或已损坏")
    raise ValueError("参考图必须是 PNG 或 JPEG 图片")


def _probe_reference_image(image_bytes: bytes, *, min_edge: int | None = None) -> tuple[str, int, int]:
    """校验参考图格式（PNG/JPEG）与最小长边，返回 (format, width, height)。

    ``min_edge`` 缺省取 ``limits.reference.minEdge``；原生参考图列表传
    ``limits.referenceImages.minEdge``（两份口径独立，虽然当前同值）。
    """
    if min_edge is None:
        min_edge = int(_limit("reference").get("minEdge") or 0)
    if _HAS_PILLOW:
        from PIL import UnidentifiedImageError

        bomb_error = getattr(Image, "DecompressionBombError", None)
        try:
            image = Image.open(io.BytesIO(image_bytes))
        except UnidentifiedImageError:
            raise ValueError("参考图必须是 PNG 或 JPEG 图片") from None
        except Exception as exc:  # noqa: BLE001
            if bomb_error is not None and isinstance(exc, bomb_error):
                raise ValueError("参考图分辨率过大，无法处理") from None
            raise ValueError(f"参考图无法解析：{type(exc).__name__}") from None
        try:
            image_format = str(getattr(image, "format", "") or "").upper()
            if image_format not in REFERENCE_IMAGE_FORMATS:
                raise ValueError(f"参考图必须是 PNG 或 JPEG（收到 {image_format or '未知格式'}）")
            width, height = image.size
        finally:
            try:
                image.close()
            except Exception:
                pass
    else:
        image_format, width, height = _probe_image_header_fallback(image_bytes)
    if width <= 0 or height <= 0:
        raise ValueError("参考图尺寸非法")
    if min_edge > 0 and max(width, height) < min_edge:
        raise ValueError(f"参考图长边至少 {min_edge}px（收到 {width}x{height}）")
    return image_format, int(width), int(height)


def _scaled_reference_size(width: int, height: int) -> tuple[int, int]:
    max_edge = int(_limit("reference").get("maxEdge") or 0)
    long_edge = max(width, height)
    if max_edge > 0 and long_edge > max_edge:
        scale = max_edge / float(long_edge)
        return (max(1, round(width * scale)), max(1, round(height * scale)))
    return (int(width), int(height))


def _probe_mask_image(image_bytes: bytes) -> tuple[int, int]:
    """校验蒙版格式（只接受 PNG）并返回 (width, height)；不校验最小长边（执行期再对齐）。"""
    expected = " 或 ".join(MASK_IMAGE_FORMATS)
    if _HAS_PILLOW:
        from PIL import UnidentifiedImageError

        bomb_error = getattr(Image, "DecompressionBombError", None)
        try:
            image = Image.open(io.BytesIO(image_bytes))
        except UnidentifiedImageError:
            raise ValueError(f"蒙版必须是 {expected} 图片") from None
        except Exception as exc:  # noqa: BLE001
            if bomb_error is not None and isinstance(exc, bomb_error):
                raise ValueError("蒙版分辨率过大，无法处理") from None
            raise ValueError(f"蒙版无法解析：{type(exc).__name__}") from None
        try:
            image_format = str(getattr(image, "format", "") or "").upper()
            if image_format not in MASK_IMAGE_FORMATS:
                raise ValueError(f"蒙版必须是 {expected}（收到 {image_format or '未知格式'}）")
            width, height = image.size
        finally:
            try:
                image.close()
            except Exception:
                pass
    else:
        if not (
            image_bytes.startswith(b"\x89PNG\r\n\x1a\n")
            and len(image_bytes) >= 24
            and image_bytes[12:16] == b"IHDR"
        ):
            raise ValueError(f"蒙版必须是 {expected} 图片")
        width, height = struct.unpack(">II", image_bytes[16:24])
    if width <= 0 or height <= 0:
        raise ValueError("蒙版尺寸非法")
    return int(width), int(height)


def _decode_mask_b64(encoded) -> bytes:  # noqa: ANN001
    """解码 reference.mask_b64：base64 合法性 + 体积上限（口径与 daemon 一致）。"""
    if not isinstance(encoded, str) or not encoded.strip():
        raise ValueError("reference.mask_b64 必须是非空字符串")
    max_bytes = int(_limit("mask").get("maxBytes") or 0)
    try:
        data = base64.b64decode(encoded.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("reference.mask_b64 不是合法 base64") from None
    if not data:
        raise ValueError("reference.mask_b64 解码后为空")
    if max_bytes > 0 and len(data) > max_bytes:
        raise ValueError(f"蒙版体积 {len(data)} 字节，超过上限 {max_bytes} 字节")
    return data


def parse_reference_spec(raw, pipeline_spec: dict) -> dict | None:  # noqa: ANN001
    """与 worker/daemon.py 对齐的图生图参考图校验，失败抛 ValueError（-> 400 invalid_request）。

    ``reference.mask_b64`` 存在时按局部重绘再校验一遍：loader 必须在 inpaint 白名单里、
    蒙版只接受 PNG 且体积不超过 ``limits.mask.maxBytes``。
    """
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("reference 必须是对象")
    loader = str(pipeline_spec.get("loader") or "").strip()
    has_mask = raw.get("mask_b64") is not None
    # 带蒙版时用户意图是局部重绘，先给「不支持局部重绘」的精确文案（与 daemon 同一口径）。
    if has_mask and loader not in SUPPORTED_INPAINT_LOADERS:
        raise ValueError(
            f"该模型不支持局部重绘（首期仅开放 SDXL 家族，当前 loader={loader or '未知'}）"
        )
    if loader not in SUPPORTED_IMG2IMG_LOADERS:
        raise ValueError(
            f"该模型不支持垫图重绘（首期仅开放 SDXL 家族，当前 loader={loader or '未知'}）"
        )
    encoded = raw.get("image_b64")
    if not isinstance(encoded, str) or not encoded.strip():
        raise ValueError("reference.image_b64 必须是非空字符串")
    max_bytes = int(_limit("reference").get("maxBytes") or 0)
    try:
        data = base64.b64decode(encoded.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("reference.image_b64 不是合法 base64") from None
    if not data:
        raise ValueError("reference.image_b64 解码后为空")
    if max_bytes > 0 and len(data) > max_bytes:
        raise ValueError(f"参考图体积 {len(data)} 字节，超过上限 {max_bytes} 字节")
    _fmt, width, height = _probe_reference_image(data)
    spec = {
        "image_bytes": data,
        # 带蒙版时按 inpaintMax 归一（与 worker/inference/reference_codec.py 同一口径）。
        "strength": _coerce_strength(raw.get("strength"), has_mask=has_mask),
        "width": int(width),
        "height": int(height),
    }
    mask_encoded = raw.get("mask_b64")
    if mask_encoded is not None:
        # 白名单已在入口按「带蒙版」判定过；这里只校验蒙版载荷本身（base64 / PNG / 体积）。
        mask_bytes = _decode_mask_b64(mask_encoded)
        mask_width, mask_height = _probe_mask_image(mask_bytes)
        spec["mask_bytes"] = mask_bytes
        spec["mask_width"] = int(mask_width)
        spec["mask_height"] = int(mask_height)
    return spec


# ── 原生参考生图（supportsReference，阶段十五 Phase C1）─────────────────────


def parse_reference_images(raw, pipeline_spec: dict) -> dict | None:  # noqa: ANN001
    """与 worker/inference/reference_codec.py 对齐的原生参考图校验，失败抛 ValueError。

    口径：loader 必须在 reference 白名单（首期仅 flux2）、数组 1..maxCount、逐项只认
    ``image_b64``（无 strength / 蒙版）、PNG/JPEG 头部 + 体积 + 最小长边。只做头部校验，
    不做像素解码（mock 不需要真的把参考图喂给模型）。
    """
    if raw is None:
        return None
    loader = str(pipeline_spec.get("loader") or "").strip()
    if loader not in SUPPORTED_REFERENCE_LOADERS:
        raise ValueError(f"该模型不支持参考生图（当前 loader={loader or '未知'}）")
    if not isinstance(raw, list):
        raise ValueError("referenceImages 必须是数组")
    if not raw:
        raise ValueError("referenceImages 不能为空数组")
    limits = _limit("referenceImages")
    max_count = int(limits.get("maxCount") or 0)
    if max_count > 0 and len(raw) > max_count:
        raise ValueError(f"参考图最多 {max_count} 张（收到 {len(raw)} 张）")
    max_bytes = int(limits.get("maxBytes") or 0)
    min_edge = int(limits.get("minEdge") or 0)
    items = []
    for index, entry in enumerate(raw):
        label = f"第 {index + 1} 张参考图"
        if not isinstance(entry, dict):
            raise ValueError(f"{label}必须是对象")
        unknown = sorted(set(entry) - set(REFERENCE_IMAGE_ITEM_FIELDS))
        if unknown:
            raise ValueError(
                f"{label}只支持 image_b64 字段（收到 {', '.join(unknown)}）；"
                "原生参考生图没有 strength 与蒙版语义"
            )
        encoded = entry.get("image_b64")
        if not isinstance(encoded, str) or not encoded.strip():
            raise ValueError(f"referenceImages[{index}].image_b64 必须是非空字符串")
        try:
            data = base64.b64decode(encoded.strip(), validate=True)
        except (binascii.Error, ValueError):
            raise ValueError(f"referenceImages[{index}].image_b64 不是合法 base64") from None
        if not data:
            raise ValueError(f"{label}解码后为空")
        if max_bytes > 0 and len(data) > max_bytes:
            raise ValueError(f"{label}体积 {len(data)} 字节，超过上限 {max_bytes} 字节")
        _fmt, width, height = _probe_reference_image(data, min_edge=min_edge)
        items.append({"width": int(width), "height": int(height)})
    return {"items": items}


# ── 高清放大（tool=upscale，阶段十五 Phase B1）─────────────────────────────


def normalize_tool(value):  # noqa: ANN001, ANN201
    """归一请求的 tool：缺省 generate，只接受远端协议声明的取值（与 daemon 同口径）。"""
    if value is None:
        return "generate"
    if not isinstance(value, str):
        raise ValueError("tool 必须是字符串")
    tool = value.strip()
    if not tool:
        return "generate"
    if tool not in PROTOCOL_TOOLS:
        raise ValueError(f"tool 只支持 {' / '.join(PROTOCOL_TOOLS)}，收到 {tool}")
    return tool


def parse_upscale_reference(raw) -> dict:  # noqa: ANN001
    """tool=upscale 的源图校验：PNG/JPEG 头部 + 体积 + 长边上下限；不读 strength、不允许蒙版。"""
    if raw is None:
        raise ValueError("tool=upscale 时必须提供 reference.image_b64")
    if not isinstance(raw, dict):
        raise ValueError("reference 必须是对象")
    if raw.get("mask_b64") is not None:
        raise ValueError("tool=upscale 不接受蒙版（mask_b64）")
    encoded = raw.get("image_b64")
    if not isinstance(encoded, str) or not encoded.strip():
        raise ValueError("tool=upscale 时 reference.image_b64 必须是非空字符串")
    max_bytes = int(_limit("reference").get("maxBytes") or 0)
    try:
        data = base64.b64decode(encoded.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("reference.image_b64 不是合法 base64") from None
    if not data:
        raise ValueError("reference.image_b64 解码后为空")
    if max_bytes > 0 and len(data) > max_bytes:
        raise ValueError(f"参考图体积 {len(data)} 字节，超过上限 {max_bytes} 字节")
    # 参考图那套头部校验（PNG/JPEG + 长边 ≥ minEdge）；不做 loader 白名单、不读 strength。
    _fmt, width, height = _probe_reference_image(data)
    limits = _limit("upscale")
    max_input_edge = int(limits.get("maxInputEdge") or 0)
    if max_input_edge > 0 and max(width, height) > max_input_edge:
        raise ValueError(
            f"源图长边 {max(width, height)}px 超过 {max_input_edge}px 上限"
            f"（limits.upscale.maxInputEdge）"
        )
    return {"image_bytes": data, "width": int(width), "height": int(height)}


def validate_upscale_spec(spec) -> tuple[str, list[dict], dict]:  # noqa: ANN001
    """tool=upscale 的请求校验：不读 pipeline，合成 1 条超分任务（与 daemon 的 Job 模型同形）。"""
    if not isinstance(spec, dict):
        raise ValueError("请求体必须是 JSON 对象")
    reference = parse_upscale_reference(spec.get("reference"))
    limits = _limit("upscale")
    seed_limit = int(_limit("seed").get("max") or 2**31 - 1)
    seed = int(time.time() * 1000) % seed_limit
    # 宽高 = 源图宽高；steps / cfg 固定 0（放大不采样）。tasks 由 daemon 自行合成，Host 不下发。
    task = {
        "name": "01",
        "prompt": "",
        "negative_prompt": "",
        "seed": seed,
        "width": reference["width"],
        "height": reference["height"],
        "steps": 0,
        "cfg": 0.0,
    }
    model_id = str(limits.get("id") or "realesrgan-x2plus")
    return model_id, [task], reference


# ── 资产工坊 GPU 后处理（tool=remove-bg / pbr）────────────────────────────────


def _workshop_limits(tool: str) -> dict:
    """取 ``limits.workshop.<cutout|pbr>`` 边界块；缺项按空表处理（工具名与契约键名映射）。"""
    workshop = _limit("workshop")
    if not isinstance(workshop, dict):
        return {}
    key = {"remove-bg": "cutout", "pbr": "pbr", "depth": "depth", "relight": "relight"}.get(tool, tool)
    item = workshop.get(key)
    return item if isinstance(item, dict) else {}


def _workshop_model(tool: str, requested):  # noqa: ANN001, ANN202
    """归一工坊模型 id：缺省取默认模型，未知 id 400（与真 daemon 同口径）。"""
    catalog = WORKSHOP_MODELS.get(tool) or {}
    if not catalog:
        raise ValueError(f"工坊算子 {tool!r} 没有登记模型目录")
    raw = requested
    if raw is None or raw == "":
        model_id = WORKSHOP_DEFAULT_MODEL.get(tool) or next(iter(catalog))
    elif not isinstance(raw, str):
        raise ValueError("model 必须是字符串")
    else:
        model_id = raw.strip()
    if model_id not in catalog:
        raise ValueError(f"{tool} 的模型只支持 {', '.join(catalog)}（收到 {model_id!r}）")
    return model_id, catalog[model_id]


def _workshop_steps(tool: str, raw):  # noqa: ANN001, ANN202
    """pbr / relight 采样步数：按各自 ``limits.workshop.<tool>.steps`` 严格校验。"""
    if tool not in ("pbr", "relight"):
        return 0
    spec = _workshop_limits(tool).get("steps")
    if not isinstance(spec, dict):
        spec = {}
    low = int(spec.get("min") or 1)
    high = int(spec.get("max") or 8)
    default = int(spec.get("default") or low)
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not float(raw).is_integer():
        raise ValueError("workshop.steps 必须是整数")
    value = int(raw)
    if value < low or value > high:
        raise ValueError(f"workshop.steps 必须在 {low}..{high} 之间，收到 {value}")
    return value


def parse_workshop_reference(raw, tool: str) -> dict:  # noqa: ANN001
    """tool=remove-bg / pbr 的源图校验：PNG/JPEG 头部 + 体积 + ``limits.workshop.<tool>`` 长边边界。"""
    if raw is None:
        raise ValueError(f"tool={tool} 时必须提供 reference.image_b64")
    if not isinstance(raw, dict):
        raise ValueError("reference 必须是对象")
    if raw.get("mask_b64") is not None:
        raise ValueError(f"tool={tool} 不接受蒙版（mask_b64）")
    encoded = raw.get("image_b64")
    if not isinstance(encoded, str) or not encoded.strip():
        raise ValueError(f"tool={tool} 时 reference.image_b64 必须是非空字符串")
    limits = _workshop_limits(tool)
    max_bytes = int(limits.get("maxBytes") or 0)
    try:
        data = base64.b64decode(encoded.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("reference.image_b64 不是合法 base64") from None
    if not data:
        raise ValueError("reference.image_b64 解码后为空")
    if max_bytes > 0 and len(data) > max_bytes:
        raise ValueError(f"源图体积 {len(data)} 字节，超过上限 {max_bytes} 字节")
    min_edge = int(limits.get("minInputEdge") or 0)
    _fmt, width, height = _probe_reference_image(data, min_edge=min_edge)
    long_edge = max(int(width), int(height))
    max_input_edge = int(limits.get("maxInputEdge") or 0)
    if max_input_edge > 0 and long_edge > max_input_edge:
        raise ValueError(
            f"源图长边 {long_edge}px 超过 {tool} 的输入上限 {max_input_edge}px"
            f"（limits.workshop.{tool}.maxInputEdge）"
        )
    return {"image_bytes": data, "width": int(width), "height": int(height)}


def validate_workshop_spec(spec, tool: str) -> tuple[dict, str, list[dict], dict]:  # noqa: ANN001
    """tool=remove-bg / pbr 的请求校验：不读扩散 pipeline，合成 1 条工坊任务。

    同时校验 Host 下发的 `workshop: {model, steps}`（顶层 `model` 若给了必须与其一致），
    这样 Host 与 daemon 的模型白名单 / 步数边界一旦漂移会在 mock 侧直接暴露成 400。
    """
    if not isinstance(spec, dict):
        raise ValueError("请求体必须是 JSON 对象")
    workshop = spec.get("workshop")
    if workshop is None:
        workshop = {}
    if not isinstance(workshop, dict):
        raise ValueError("workshop 必须是对象")
    top_model = spec.get("model")
    if top_model is not None and workshop.get("model") is not None:
        if str(top_model).strip() != str(workshop.get("model")).strip():
            raise ValueError(
                f"model（{top_model}）与 workshop.model（{workshop.get('model')}）不一致"
            )
    model_id, repo = _workshop_model(
        tool, workshop.get("model", spec.get("model", spec.get("modelId")))
    )
    steps = _workshop_steps(tool, workshop.get("steps", spec.get("steps")))
    reference = parse_workshop_reference(spec.get("reference"), tool)
    options = {}
    if tool == "relight":
        raw_options = workshop.get("options", spec.get("options"))
        if raw_options is not None and not isinstance(raw_options, dict):
            raise ValueError("workshop.options 必须是对象")
        raw_options = raw_options or {}
        prompt = raw_options.get("prompt", workshop.get("prompt", spec.get("prompt", "")))
        if not isinstance(prompt, str):
            raise ValueError("relight.prompt 必须是字符串")
        max_prompt = int(_workshop_limits(tool).get("maxPromptChars") or 400)
        if len(prompt.strip()) > max_prompt:
            raise ValueError(f"relight.prompt 最多 {max_prompt} 个字符")
        cfg_spec = _workshop_limits(tool).get("cfg") or {}
        raw_cfg = raw_options.get("cfg", cfg_spec.get("default", 2))
        if isinstance(raw_cfg, bool) or not isinstance(raw_cfg, (int, float)):
            raise ValueError("relight.cfg 必须是数字")
        low = float(cfg_spec.get("min") or 1)
        high = float(cfg_spec.get("max") or 7)
        options = {
            "prompt": prompt.strip(),
            "cfg": max(low, min(high, float(raw_cfg))),
            "seed": raw_options.get("seed"),
            "preset": str(raw_options.get("preset") or "")[:80],
        }
    seed_limit = int(_limit("seed").get("max") or 2**31 - 1)
    seed = options.get("seed") if options.get("seed") is not None else int(time.time() * 1000) % seed_limit
    task = {
        "name": "01",
        "prompt": options.get("prompt", ""),
        "negative_prompt": "",
        "seed": max(0, min(seed_limit, int(seed))),
        "width": reference["width"],
        "height": reference["height"],
        "steps": steps,
        "cfg": float(options.get("cfg") or 0.0),
    }
    pipeline = {
        "loader": "workshop",
        "base": tool,
        "workshop": {
            "model": model_id,
            "repo": repo,
            "steps": steps,
            "implemented": True,
            "options": options,
        },
    }
    return pipeline, repo, [task], reference


# ── 图生 3D（tool=mesh3d，M4.4a）──────────────────────────────────────────────


def _mesh3d_limits() -> dict:
    """``limits.mesh3d`` 边界块；缺项按空表处理。"""
    spec = _limit(MESH3D_TOOL)
    return spec if isinstance(spec, dict) else {}


def _mesh3d_model(requested):  # noqa: ANN001, ANN202
    """归一 3D 模型 id → ``(model_id, repo, texture_supported)``；未知 id 400。"""
    catalog = dict(MESH3D_MODELS)
    for item in _mesh3d_limits().get("models") or []:
        if not isinstance(item, dict):
            continue
        model_id = str(item.get("id") or "").strip()
        repo = str(item.get("repo") or "").strip()
        if model_id and repo:
            catalog[model_id] = (repo, bool(item.get("texture")))
    if not catalog:
        raise ValueError("图生 3D 没有登记模型目录（limits.mesh3d.models）")
    if requested is None or requested == "":
        model_id = MESH3D_DEFAULT_MODEL if MESH3D_DEFAULT_MODEL in catalog else next(iter(catalog))
    elif not isinstance(requested, str):
        raise ValueError("mesh3d.model 必须是字符串")
    else:
        model_id = requested.strip()
    entry = catalog.get(model_id)
    if entry is None:
        raise ValueError(f"mesh3d 的模型只支持 {', '.join(catalog)}（收到 {model_id!r}）")
    repo, texture_supported = entry
    return model_id, repo, texture_supported


def _mesh3d_target_faces(raw) -> int:  # noqa: ANN001, ANN202
    """目标面数：按 ``limits.mesh3d.targetFaces`` 钳制（越界自动校正）。"""
    spec = _mesh3d_limits().get("targetFaces") or {}
    low = int(spec.get("min") or 1000)
    high = int(spec.get("max") or 200000)
    default = int(spec.get("default") or low)
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError("mesh3d.targetFaces 必须是整数")
    if not float(raw).is_integer():
        raise ValueError("mesh3d.targetFaces 必须是整数")
    return max(low, min(high, int(raw)))


def _mesh3d_seed(raw) -> int:  # noqa: ANN001, ANN202
    """随机种子：与真 daemon 一致按 ``limits.seed.max`` 钳制（缺省沿用时基随机值）。"""
    seed_limit = int(_limit("seed").get("max") or 2**31 - 1)
    if raw is None:
        return int(time.time() * 1000) % seed_limit
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not float(raw).is_integer():
        raise ValueError("mesh3d.seed 必须是整数")
    return max(0, min(seed_limit, int(raw)))


def _mesh3d_resolution(raw, model_id: str) -> int:  # noqa: ANN001, ANN202
    """分辨率档位：只接受契约里该模型登记的档位，缺省取 ``limits.mesh3d.resolution``。"""
    limits = _mesh3d_limits()
    allowed: set[int] = set()
    for item in limits.get("models") or []:
        if isinstance(item, dict) and str(item.get("id") or "") == model_id:
            for entry in item.get("resolutions") or []:
                if isinstance(entry, dict) and entry.get("value") is not None:
                    allowed.add(int(entry["value"]))
    if not allowed:
        allowed = {int(limits.get("resolution") or 512)}
    default = int(limits.get("resolution") or 512)
    if default not in allowed:
        default = min(allowed)
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not float(raw).is_integer():
        raise ValueError("mesh3d.resolution 必须是整数")
    value = int(raw)
    if value not in allowed:
        supported = " / ".join(str(item) for item in sorted(allowed))
        raise ValueError(f"模型 {model_id} 的分辨率只支持 {supported}（收到 {value}）")
    return value


def _png_has_alpha(data: bytes) -> bool:
    """只读 IHDR 判断 PNG 是否带透明通道（调色板 PNG 还需有 tRNS 块）。"""
    if not data.startswith(b"\x89PNG\r\n\x1a\n") or len(data) < 33:
        return False
    if data[12:16] != b"IHDR":
        return False
    color_type = data[25]
    if color_type in (4, 6):
        return True
    if color_type != 3:
        return False
    offset = 8
    while offset + 8 <= len(data):
        length = int.from_bytes(data[offset : offset + 4], "big")
        chunk_type = data[offset + 4 : offset + 8]
        if chunk_type == b"tRNS":
            return True
        if chunk_type in (b"IDAT", b"IEND"):
            return False
        offset += 12 + length
    return False


def parse_mesh3d_reference(raw) -> dict:  # noqa: ANN001
    """tool=mesh3d 的源图校验：只收带 Alpha 的 PNG + ``limits.mesh3d`` 的体积 / 长边边界。"""
    if raw is None:
        raise ValueError("tool=mesh3d 时必须提供 reference.image_b64")
    if not isinstance(raw, dict):
        raise ValueError("reference 必须是对象")
    if raw.get("mask_b64") is not None:
        raise ValueError("tool=mesh3d 不接受蒙版（mask_b64）")
    encoded = raw.get("image_b64")
    if not isinstance(encoded, str) or not encoded.strip():
        raise ValueError("tool=mesh3d 时 reference.image_b64 必须是非空字符串")
    limits = _mesh3d_limits()
    max_bytes = int(limits.get("maxBytes") or 0)
    try:
        data = base64.b64decode(encoded.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("reference.image_b64 不是合法 base64") from None
    if not data:
        raise ValueError("reference.image_b64 解码后为空")
    if max_bytes > 0 and len(data) > max_bytes:
        raise ValueError(f"源图体积 {len(data)} 字节，超过上限 {max_bytes} 字节")
    min_edge = int(limits.get("minInputEdge") or 0)
    fmt, width, height = _probe_reference_image(data, min_edge=min_edge)
    if fmt != "PNG":
        raise ValueError("图生 3D 的源图只支持 PNG（需要透明通道）")
    if not _png_has_alpha(data):
        raise ValueError(
            "图生 3D 的源图必须是带透明通道的 PNG（RGBA）：请先在工坊「抹除背景」"
            "或本机去背后再提交"
        )
    long_edge = max(int(width), int(height))
    max_input_edge = int(limits.get("maxInputEdge") or 0)
    if max_input_edge > 0 and long_edge > max_input_edge:
        raise ValueError(
            f"源图长边 {long_edge}px 超过 mesh3d 的输入上限 {max_input_edge}px"
            f"（limits.mesh3d.maxInputEdge）"
        )
    return {"image_bytes": data, "width": int(width), "height": int(height)}


def validate_mesh3d_spec(spec) -> tuple[dict, str, list[dict], dict]:  # noqa: ANN001
    """tool=mesh3d 的请求校验：不读扩散 pipeline，合成 1 条 3D 任务。"""
    if not isinstance(spec, dict):
        raise ValueError("请求体必须是 JSON 对象")
    block = spec.get("mesh3d")
    if block is None:
        block = {}
    if not isinstance(block, dict):
        raise ValueError("mesh3d 必须是对象")
    top_model = spec.get("model")
    if top_model is not None and block.get("model") is not None:
        if str(top_model).strip() != str(block.get("model")).strip():
            raise ValueError(f"model（{top_model}）与 mesh3d.model（{block.get('model')}）不一致")
    model_id, repo, texture_supported = _mesh3d_model(
        block.get("model", spec.get("model", spec.get("modelId")))
    )
    raw_texture = block.get("texture", spec.get("texture"))
    if raw_texture is None:
        texture = False
    elif isinstance(raw_texture, bool):
        texture = raw_texture
    else:
        raise ValueError("mesh3d.texture 必须是布尔值")
    if texture and not texture_supported:
        raise ValueError(
            f"模型 {model_id} 只输出几何白模（texture=false）：带贴图的 PBR 需要 24GB 容器"
        )
    target_faces = _mesh3d_target_faces(block.get("targetFaces", spec.get("targetFaces")))
    seed = _mesh3d_seed(block.get("seed", spec.get("seed")))
    resolution = _mesh3d_resolution(block.get("resolution", spec.get("resolution")), model_id)
    reference = parse_mesh3d_reference(spec.get("reference"))
    task = {
        "name": "01",
        "prompt": "",
        "negative_prompt": "",
        "seed": seed,
        "width": reference["width"],
        "height": reference["height"],
        "steps": 0,
        "cfg": 0.0,
    }
    pipeline = {
        "loader": MESH3D_TOOL,
        "base": MESH3D_TOOL,
        "mesh3d": {
            "model": model_id,
            "repo": repo,
            "targetFaces": target_faces,
            "texture": texture,
            "seed": seed,
            "resolution": resolution,
            "implemented": True,
        },
    }
    return pipeline, repo, [task], reference


def validate_spec(spec) -> tuple[dict, str, list[dict]]:  # noqa: ANN001
    """与 worker/daemon.py 相同的校验口径（边界来自 contract.limits），越界返回 400。"""
    if not isinstance(spec, dict):
        raise ValueError("请求体必须是 JSON 对象")
    pipeline = spec.get("pipeline")
    if not isinstance(pipeline, dict):
        raise ValueError("缺少 pipeline 对象")
    loader = str(pipeline.get("loader") or "").strip()
    if loader not in SUPPORTED_LOADERS:
        raise ValueError(f"未知 loader：{loader!r}（支持 {', '.join(SUPPORTED_LOADERS)}）")
    base = pipeline.get("base")
    if not isinstance(base, str) or not base.strip():
        raise ValueError("pipeline.base 必须是非空字符串")
    tasks_raw = spec.get("tasks")
    if not isinstance(tasks_raw, list) or not tasks_raw:
        raise ValueError("tasks 必须是非空数组")
    max_tasks = _max_tasks()
    if len(tasks_raw) > max_tasks:
        raise ValueError(f"单次请求最多 {max_tasks} 个任务")

    width_limit = _limit("width")
    height_limit = _limit("height")
    steps_limit = _limit("steps")
    cfg_limit = _limit("cfg")
    seed_limit = _limit("seed")
    prompt_max = int(_limit("prompt").get("maxChars") or 0)
    neg_max = int(_limit("negativePrompt").get("maxChars") or 0)
    width_min, width_max = int(width_limit["min"]), int(width_limit["max"])
    height_min, height_max = int(height_limit["min"]), int(height_limit["max"])
    width_step = int(width_limit.get("step") or 8)
    height_step = int(height_limit.get("step") or 8)
    steps_min, steps_max = int(steps_limit["min"]), int(steps_limit["max"])
    cfg_min, cfg_max = cfg_limit["min"], cfg_limit["max"]
    seed_max = int(seed_limit.get("max") or 2**31 - 1)

    model_id = spec.get("modelId") or spec.get("model_id") or base
    tasks = []
    for index, raw in enumerate(tasks_raw):
        if not isinstance(raw, dict):
            raise ValueError(f"tasks[{index}] 必须是对象")
        prompt = raw.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError(f"tasks[{index}].prompt 必填")
        prompt = prompt.strip()
        if prompt_max > 0 and len(prompt) > prompt_max:
            raise ValueError(f"tasks[{index}].prompt 最长 {prompt_max} 个字符")
        neg_raw = raw.get("negative_prompt")
        if neg_raw is None:
            neg_prompt = ""
        elif not isinstance(neg_raw, str):
            raise ValueError(f"tasks[{index}].negative_prompt 必须是字符串")
        else:
            neg_prompt = neg_raw.strip()
        if neg_max > 0 and len(neg_prompt) > neg_max:
            raise ValueError(f"tasks[{index}].negative_prompt 最长 {neg_max} 个字符")
        width = _int_param(raw.get("width", 1024), f"tasks[{index}].width", width_min, width_max)
        height = _int_param(raw.get("height", 1024), f"tasks[{index}].height", height_min, height_max)
        steps = _int_param(raw.get("steps", 4), f"tasks[{index}].steps", steps_min, steps_max)
        raw_cfg = raw.get("cfg", 0.0)
        if isinstance(raw_cfg, bool):
            raise ValueError(f"tasks[{index}].cfg 必须是数字")
        try:
            cfg = float(raw_cfg)
        except (TypeError, ValueError):
            raise ValueError(f"tasks[{index}].cfg 必须是数字") from None
        if not math.isfinite(cfg):
            raise ValueError(f"tasks[{index}].cfg 必须是有限数字")
        if cfg < cfg_min or cfg > cfg_max:
            raise ValueError(f"tasks[{index}].cfg 必须在 {cfg_min}..{cfg_max} 之间")
        raw_seed = raw.get("seed", -1)
        if isinstance(raw_seed, bool):
            raise ValueError(f"tasks[{index}].seed 必须是整数")
        try:
            seed = int(raw_seed)
        except (TypeError, ValueError):
            raise ValueError(f"tasks[{index}].seed 必须是整数") from None
        if seed < 0:
            seed = int(time.time() * 1000) % seed_max
        elif seed > seed_max:
            raise ValueError(f"tasks[{index}].seed 必须不超过 {seed_max}")
        tasks.append(
            {
                "name": str(raw.get("name") or f"{index + 1:02d}"),
                "prompt": prompt,
                "negative_prompt": neg_prompt,
                "seed": seed,
                "width": width - width % width_step,
                "height": height - height % height_step,
                "steps": steps,
                "cfg": cfg,
            }
        )
    return pipeline, str(model_id), tasks


# ─────────────────────────────────────────────────────────────────────────────
# HTTP
# ─────────────────────────────────────────────────────────────────────────────


class MockHandler(BaseHTTPRequestHandler):
    server_version = f"imagen-mock/{VERSION}"
    sys_version = ""

    def log_message(self, fmt, *args):  # noqa: ANN001
        # 请求日志走日志环，Host 的 /logs 分页测试才有稳定的新行可拉。
        pass

    def _send_json(self, code: int, payload: dict, headers: dict | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _send_error(self, code: int, error_code: str, message: str, headers: dict | None = None) -> None:
        self._send_json(code, {"error": {"code": error_code, "message": message}}, headers)

    def _require_auth(self) -> bool:
        if not _AUTH_TOKEN:
            return True
        header = self.headers.get("Authorization", "") or ""
        if header.startswith("Bearer ") and hmac.compare_digest(
            header[len("Bearer ") :].strip(), _AUTH_TOKEN
        ):
            return True
        log(f"[http] 401 {self.command} {self.path}")
        self._send_error(401, "unauthorized", "缺少或错误的 Bearer Token")
        return False

    def _read_json(self):  # noqa: ANN202
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            length = 0
        if length <= 0:
            return {}
        limit = _request_body_limit()
        if length > limit:
            raise ValueError(f"请求体超过上限（{round(limit / 1024 / 1024, 1)}MB）")
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ValueError(f"请求体不是合法 JSON：{type(exc).__name__}") from None

    def do_GET(self):  # noqa: N802
        if not self._require_auth():
            return
        parts = urllib.parse.urlsplit(self.path)
        path = parts.path.rstrip("/") or "/"
        query = urllib.parse.parse_qs(parts.query)

        if path == ROUTE_PATHS.get("health", "/health"):
            # 与真实 daemon 一致：/health 轮询不写日志环，否则会把 /logs 分页搅乱。
            self._send_json(200, health_payload())
            return

        if path == ROUTE_PATHS.get("logs", "/logs"):
            try:
                since = int((query.get("since") or ["0"])[0])
            except (TypeError, ValueError):
                since = 0
            lines, nxt = log_since(since)
            self._send_json(200, {"lines": lines, "next": nxt})
            return

        if path == ROUTE_PATHS.get("job", "/job"):
            job_id = str((query.get("id") or [""])[0]).strip()
            if not job_id:
                self._send_error(400, "invalid_request", "缺少 job id（GET /job?id=...）")
                return
            job = get_job(job_id)
            if job is None:
                self._send_error(404, "unknown_job", "任务不存在或已过期")
                return
            self._send_json(200, job_payload(job))
            return

        self._send_error(404, "not_found", f"未知路径：{path}")

    def do_POST(self):  # noqa: N802
        if not self._require_auth():
            return
        parts = urllib.parse.urlsplit(self.path)
        path = parts.path.rstrip("/") or "/"

        if path == ROUTE_PATHS.get("shutdown", "/shutdown"):
            log("[http] 200 POST /shutdown（0.3s 后退出）")
            self._send_json(200, {"status": "shutting_down"})
            threading.Thread(target=self._delayed_exit, daemon=True).start()
            return

        if path == ROUTE_PATHS.get("generate", "/generate"):
            self._handle_generate()
            return

        self._send_error(404, "not_found", f"未知路径：{path}")

    @staticmethod
    def _delayed_exit() -> None:
        time.sleep(0.3)
        os._exit(0)

    def _handle_generate(self) -> None:
        phase = _phase()
        if phase != "ready":
            if phase == "error":
                # 与 daemon 一致：启动失败时 /generate 返回 503 + load_failed（错误详情可读）。
                message = _LAST_ERROR["value"] or "mock 启动失败"
                log("[http] 503 /generate（phase=error）")
                self._send_error(503, "load_failed", message)
            else:
                log(f"[http] 503 /generate（phase={phase}）")
                self._send_error(
                    503,
                    "warming",
                    f"mock 尚未就绪（phase={phase}），请稍后重试",
                    {"Retry-After": "5"},
                )
            return

        try:
            spec = self._read_json()
            tool = normalize_tool(spec.get("tool"))
            reference = None
            reference_images = None
            # 参考图两条路径互斥（与 worker/transport/validator.py 同口径）：同时出现 400，
            # referenceImages 只对 tool=generate 生效。
            if spec.get("referenceImages") is not None and tool != "generate":
                raise ValueError("referenceImages 只对 tool=generate 生效")
            if spec.get("reference") is not None and spec.get("referenceImages") is not None:
                raise ValueError(
                    "reference 与 referenceImages 不能同时使用："
                    "单图垫图重绘与原生参考生图是两条互斥路径"
                )
            if tool == "upscale":
                # 放大不读 pipeline / tasks：源图尺寸 + limits.upscale.factor 就是全部输入。
                model_id, tasks, reference = validate_upscale_spec(spec)
                pipeline = {}
            elif tool in WORKSHOP_TOOLS:
                # 资产工坊 GPU 后处理：与真 daemon 同口径，校验 model/steps 与源图边界后合成任务。
                pipeline, model_id, tasks, reference = validate_workshop_spec(spec, tool)
            elif tool == MESH3D_TOOL:
                # 图生 3D（M4.4a）：只收带 Alpha 的 PNG，按 limits.mesh3d 校验后合成 1 条任务。
                pipeline, model_id, tasks, reference = validate_mesh3d_spec(spec)
            else:
                pipeline, model_id, tasks = validate_spec(spec)
                reference = parse_reference_spec(spec.get("reference"), pipeline)
                reference_images = parse_reference_images(spec.get("referenceImages"), pipeline)
            job_id = normalize_job_id(spec.get("jobId"))
        except ValueError as exc:
            log(f"[http] 400 /generate 校验失败：{exc}")
            self._send_error(400, "invalid_request", str(exc))
            return

        fail_generate = str(getattr(_ARGS, "fail_generate", "none") or "none")
        if fail_generate != "none":
            status = int(fail_generate)
            code = "invalid_request" if status == 400 else "generation_failed"
            message = f"mock 按 --fail-generate {status} 注入的错误：{code}"
            _LAST_ERROR["value"] = f"{code}: {message}"
            _LAST_ERROR["code"] = code
            log(f"[http] {status} /generate 注入错误 {code}（--fail-generate）")
            self._send_error(status, code, message)
            return

        if _ARGS.fail != "none":
            code = str(_ARGS.fail)
            status = 400 if code == "invalid_request" else 500
            message = f"mock 按 --fail 注入的错误：{code}"
            _LAST_ERROR["value"] = f"{code}: {message}"
            _LAST_ERROR["code"] = code
            log(f"[http] {status} /generate 注入错误 {code}")
            self._send_error(status, code, message)
            return

        job, created = submit_job(
            pipeline,
            model_id,
            tasks,
            job_id,
            reference,
            tool=tool,
            reference_images=reference_images,
        )
        if not created:
            log(f"[http] 202 /generate 幂等命中 {job['job_id']}（status={job['status']}）")
        self._send_json(
            202,
            {
                "status": "accepted",
                "job_id": job["job_id"],
                "model_id": job["model_id"],
                "created_at": iso_time(job["created_at"]),
            },
        )


def parse_args(argv=None):  # noqa: ANN001, ANN201
    parser = argparse.ArgumentParser(
        description="Host 端到端测试用的假 Daemon（不依赖 torch）",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--host", default="127.0.0.1", help="监听地址")
    parser.add_argument("--port", type=int, default=7860, help="监听端口")
    parser.add_argument("--token", default="", help="Bearer Token；留空则不校验")
    parser.add_argument("--delay", type=float, default=0.0, help="每张图额外模拟的推理耗时（秒）")
    parser.add_argument(
        "--fail",
        choices=FAIL_CHOICES,
        default="none",
        help="让 /generate 返回指定错误码，用于测试 Host 的错误分支",
    )
    parser.add_argument(
        "--fail-generate",
        choices=FAIL_GENERATE_CHOICES,
        default="none",
        help="让 /generate 返回固定 HTTP 状态码的错误（400 invalid_request / 500 generation_failed）",
    )
    parser.add_argument(
        "--fail-job",
        choices=FAIL_JOB_CHOICES,
        default="none",
        help="入队成功、后台执行阶段让 job 失败（用于 Host 的 job 失败分支回归）",
    )
    parser.add_argument(
        "--phase",
        choices=PHASE_CHOICES,
        default="auto",
        help="固定 /health 的 phase；auto 表示按 --warm-seconds 推导",
    )
    parser.add_argument(
        "--warm-seconds",
        type=float,
        default=0.0,
        help="启动后多少秒内 /health 报 phase=loading（模拟 warming）",
    )
    parser.add_argument("--idle-timeout", type=int, default=1800, help="仅在 /health 里回显的字段")
    parser.add_argument(
        "--mesh3d-truncate",
        action="store_true",
        help="图生 3D 返回被截断的 GLB（验证 Host「校验失败 → 不落盘」分支）",
    )
    return parser.parse_args(argv)


def main(argv=None) -> int:  # noqa: ANN001
    global _ARGS, _AUTH_TOKEN
    _ARGS = parse_args(argv)
    _AUTH_TOKEN = str(_ARGS.token or "")
    load_contract()

    log("=" * 60)
    log(f"imagen mock daemon v{VERSION}（Pillow={'on' if _HAS_PILLOW else 'off'}）")
    log(
        f"host={_ARGS.host} port={_ARGS.port} auth={'on' if _AUTH_TOKEN else 'off'} "
        f"delay={_ARGS.delay}s fail={_ARGS.fail} fail_generate={_ARGS.fail_generate} "
        f"fail_job={_ARGS.fail_job} phase={_ARGS.phase} warm={_ARGS.warm_seconds}s"
    )
    if _ARGS.phase == "error":
        # 模拟 daemon 启动失败：/health status=error，/generate → 503 load_failed。
        _LAST_ERROR["value"] = "load_failed: mock 按 --phase error 注入的启动失败"
        _LAST_ERROR["code"] = "load_failed"
        log("[mock] 模拟启动失败：phase=error，/generate 将返回 503 load_failed")
    if _ARGS.warm_seconds and _ARGS.warm_seconds > 0:
        log(f"[mock] 模拟加载中：{_ARGS.warm_seconds}s 内 /health 报 phase=loading")
    if _ARGS.mesh3d_truncate:
        log("[mock] 图生 3D 负向模式：返回被截断的 GLB（Host 应在落盘前拒绝）")

    try:
        server = ThreadingHTTPServer((_ARGS.host, _ARGS.port), MockHandler)
    except OSError as exc:
        log(f"[mock] 端口 {_ARGS.port} 监听失败：{exc}")
        return 2
    server.daemon_threads = True
    log(f"[mock] 监听 http://{_ARGS.host}:{_ARGS.port}")
    threading.Thread(target=_job_worker_loop, name="mock-job-worker", daemon=True).start()
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        log("[mock] 收到 Ctrl-C，退出")
    return 0


if __name__ == "__main__":
    sys.exit(main())
