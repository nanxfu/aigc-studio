#!/usr/bin/env python3
"""远端推理 Daemon（协议 v2）。

运行位置：Kaggle GPU Kernel 容器内，由 Host 通过 ``kaggle kernels push`` 拉起。
协议字段以 ``docs/SPEC.md`` 与本文档顶部说明为准，本文件是 Daemon 侧唯一实现。

设计要点（第 1–6 条各对应一次实测故障，第 7–9 条为 0.3.1 起的加固项）：

1. 模块顶层只依赖标准库。HTTP 服务必须**先**起来，pip 安装与模型加载放在后台线程里，
   否则排队 30 分钟才启动的 Kernel 在装依赖期间完全不可观测，Host 只能看到超时。
   ``/health`` 的 ``phase`` 字段（booting / installing / loading / ready / error）
   就是给 Host 区分 warming 与 ready 用的。
2. 日志环保留最近 ``LOG_MAX_LINES`` 行，pip 输出、模型加载输出、cloudflared stderr
   全部入环，Host 用 ``GET /logs?since=N`` 增量拉取，用户才能看到"正在装依赖"而不是干等。
3. cloudflared 的 stderr 必须由**独立线程持续读取**。拿到 trycloudflare 地址后如果停止读取，
   管道写满会让 cloudflared 卡死，隧道随后失效。
4. 向 ntfy 发布必须用 ``Content-Type: text/plain``、正文是 JSON 字符串。
   用 ``application/json`` 会被 ntfy 当成发布指令（publish 指令）解析并失败。
5. 生成持锁串行；错误按 oom / load_failed / invalid_request / generation_failed 分类，
   OOM 先 ``torch.cuda.empty_cache()`` 再回错，让 Host 可以原样重试。
6. 没有 ``auth_token`` 时不对外服务：``/health`` 等路由一律 401，启动阶段直接
   ``fail_boot('unauthorized')`` 并退出（不发布 ready）。本地调试必须显式配置
   ``allow_no_auth: true``，避免"配置注入失败 → 公网隧道变成无鉴权端点"。
7. 隧道只是会合通道，进程必须自愈：cloudflared 中途退出时 Host 想重连也没用，
   所以 daemon 内有常驻监管线程负责重拉、重播 ready，且每 ``TUNNEL_ANNOUNCE_SEC``
   秒重播一次；``/health`` 的 ``tunnel_state`` / ``tunnel_restarts`` 用于排障。
8. 冷启动失败要能归因：pip 装完必须做 import 自检（装成功 ≠ 能 import），
   依赖约束、HF_TOKEN 与磁盘预检都在下载/加载前完成，失败给出可读原因。
9. 权重可以来自预挂载的 Kaggle Dataset：``local_models`` 命中的仓库优先本地加载，
   既省冷启动下载时间，也彻底避开 HuggingFace 匿名限流。
10. **0.5.0 异步 job**：``POST /generate`` 只校验+入队，立即 202 返回 ``job_id``；
   常驻 worker 线程串行执行，Host 用 ``GET /job?id=`` 轮询。同步长请求在
   Cloudflare quick tunnel / 本地代理上会被判成响应空闲中途掐断（表现为
   cloudflared ``context canceled``），80s 级的模型必中；拆成短请求后，任何一层
   代理或隧道都不会再因为「长时间零字节」丢掉整次生成。
11. **0.8.0 切模型缓存清理**：Kaggle 20GB 磁盘放不下两个大模型的全量权重。切换
    pipeline 时先释放旧模型，再按「目标模型依赖 + 预挂载仓库」构建 keep_set，把
   HF 缓存里其余 ``models--*`` 按 mtime 旧→新删除；每次删完重读磁盘，够了就停，
   清完仍不足才抛「磁盘空间不足」。只读挂载目录永远不碰。
12. **0.8.0 无 GPU 明确报错**：Kaggle 账号未完成手机号验证时会静默降级成 CPU 容器。
   启动阶段检测到没 GPU 就立刻 ``fail_boot('gpu_unavailable', …)``，文案直接给出
   「手机号验证 + 启用 GPU 加速器」的下一步；``/health.last_error_code`` 与 ntfy
   ``error`` 事件都带该码，Host 据此出专用指引卡，不再用 CPU 硬跑。
13. **0.8.1 固定 cloudflared 版本**：下载地址从滚动的 ``/releases/latest/download/``
   改为固定 tag，并对 ``cloudflared-linux-amd64`` 做 SHA256 校验（``CLOUDFLARED_SHA256``）。
   上游发版或网络只传半截文件时不再留下坏二进制：校验不匹配会删掉重下一次，
   两次都失败就带着「期望 / 实际」校验和报错，Host 侧能看到明确原因并回退备用通道。
14. **图生图（垫图重绘）**：job spec 可选 ``reference: {image_b64, strength}``，一张参考图
    跑整批 count。提交期（``parse_reference_spec``）只读图片头做校验：loader 白名单
    （仅 SDXL 家族）、base64 与原始字节上限、PNG/JPEG、最小长边、strength 归一，
    不合法直接 400；执行期（``decode_reference_image``）完整解码恰好一次，长边超过
    ``contract.limits.reference.maxEdge`` 时等比 LANCZOS 缩小、转 RGB。图生图管线用
    ``AutoPipelineForImage2Image.from_pipe`` 复用已加载的 txt2img 底座，不重复加载、
    不额外占显存，随 ``STATE.pipeline_key`` 切换与 ``release_pipeline()`` 一起清理。
15. **局部重绘（Inpaint）**：在图生图之上再带可选 ``reference.mask_b64``——客户端导出的
    黑白 PNG（白 = 重绘区域，黑 = 保留区域）。提交期除参考图校验外还查 ``inpaint``
    loader 白名单（首期仅 SDXL 家族，服务端独立兜底）与蒙版 PNG / ``limits.mask.maxBytes``；
    带蒙版时 ``strength`` 上限放宽到 ``limits.strength.inpaintMax``（img2img 仍用 ``max``）。
    执行期（``decode_mask_image``）完整解码一次，转灰度 ``'L'`` 并按最近邻精确对齐到参考图
    宽高；对齐后统计白色覆盖率，低于 ``limits.mask.minCoverage`` 的空蒙版在加载模型前
    直接 ``invalid_request``（全白 = 整图重绘，允许）。羽化半径按覆盖率自适应（小蒙版 2px /
    中 4px / 大 6~8px）。管线用 ``AutoPipelineForInpainting.from_pipe(STATE.pipe)`` 复用
    同一批底座组件，缓存与释放规则同 ``ensure_img2img_pipeline``；出图尺寸跟随参考图，
    并显式传按 8 对齐的参考图宽高（不支持该参数的管线由 ``filter_call_kwargs`` 丢弃）。
16. **高清放大（``tool=upscale``，0.13.0）**：``POST /generate`` 可带 ``tool=upscale``，
    源图只做参考图那套头部校验（PNG/JPEG、``limits.reference.maxBytes``、``minEdge``）
    加长边 ≤ ``limits.upscale.maxInputEdge``；不读 pipeline、不查 loader 白名单、不允许
    蒙版，源图头校验通过后由 daemon 合成 1 条任务入队（宽高取源图实际尺寸）。
    ``execute_job`` 走独立分支：只加载 Real-ESRGAN RRDBNet(x2) 权重（固定 URL + SHA256，
    落盘工作目录 ``sr/``），**不碰任何扩散 pipeline**；奇数宽高 reflect pad 到偶数、CUDA
    时 fp16，执行结束（含异常）卸载模型并 ``torch.cuda.empty_cache()``，避免和后续扩散
    任务争显存。结果在原有 results 字段上追加 ``upscale`` / ``scale`` / ``sourceWidth`` /
    ``sourceHeight``；``tool=generate`` 的请求与执行行为与改造前逐字不变。
17. **模型原生参考生图（``referenceImages``，阶段十五 Phase C1）**：``tool=generate`` 可带
    job 级 ``referenceImages: [{image_b64}, ...]``（数组长度 ≤ ``limits.referenceImages.maxCount``），
    与单图垫图的 ``reference`` 是两条**互斥**路径（同时出现由 ``validate_generate_spec`` 400）。
    提交期（``parse_reference_images``）只读图片头：loader 白名单 ``SUPPORTED_REFERENCE_LOADERS``
    （首期只有 ``flux2``，其它 loader 显式 400，不静默丢弃）、逐项只认 ``image_b64``（没有
    strength / 蒙版语义）、单张体积 / PNG-JPEG / 最小长边。执行期（``decode_reference_images``）
    逐张完整解码一次、转 RGB、长边超过 ``maxEdge`` 等比缩小（不写盘）；``run_task`` 走基础管线
    分支，把 PIL 列表作为 ``image=`` 传入，**宽高严格使用请求值**（不跟随参考图），结果字段与
    文生图完全一致。原生参考产物不折叠进参考图版本树：Host 在 ``meta.json`` 写
    ``referenceSources`` 溯源，daemon 不写任何路径。
18. **资产工坊 GPU 后处理（``tool=remove-bg / pbr / depth / relight``，M4.2a/b/e）**：与 upscale 同构的独立
    分支——``POST /generate`` 不读 pipeline / tasks，源图按 ``limits.workshop.<cutout|pbr>``
    的字节与长边边界在提交期只读图片头校验（``parse_workshop_reference``），任务由
    ``build_workshop_task`` 按源图宽高合成。执行期 ``run_workshop_job`` 调
    ``worker/inference/game_ops.py``：remove-bg 走 BiRefNet / RMBG-2.0 出 RGBA 图
    （``channel='cutout'``），pbr 支持 Marigold 双管线与 ``Ubisoft CHORD``（单步链式 SVBRDF）
    拆解 albedo / normal / roughness / metallic 四通道；未接入模型占位则以
    ``depth`` 输出 depth/normal，``relight`` 走 IC-Light，``pbr_model_unavailable`` 明确失败。
    可选依赖（transformers / diffusers / torchvision）缺失或权重加载失败 → job ``load_failed``
    且文案写清缺什么、怎么装；执行结束（含异常）关闭所有 PIL 句柄并 ``gc`` + 清 CUDA 缓存，
    不把显存留给后续扩散任务。``tool=generate / upscale`` 的请求与执行行为逐字不变。
19. **图生 3D（``tool=mesh3d``，M4.4a）**：与工坊算子同构的独立分支——``POST /generate``
    不读扩散 pipeline，源图必须带 Alpha 且只收 PNG（``parse_mesh3d_reference``，提交期只读
    图片头），模型 / ``targetFaces`` / ``texture`` 按 ``limits.mesh3d`` 校验（
    ``validate_mesh3d_spec``）。执行期 ``run_mesh3d_job`` 调固定资产的 Hunyuan3D-2mini，
    产物是二进制 ``.glb``（原始字节 → ``/artifact`` 的 ``model/gltf-binary``），
    不走通道编码。

文件边界（Batch 2 切片⑥f 之后）：本文件只留**配置注入点、ntfy 会合、模型加载的装配与出图
执行、job 执行、/health 取样、以及三处装配块**（HTTP_API / TUNNEL / APP）。HTTP 传输层在
``worker/transport/http_server.py``，进程生命周期（启动顺序 / 信号 / 退出清理 / 空闲看门狗）
在 ``worker/app.py``，模型家族的加载策略（白名单、垫图能力、keep_set 推导、构建）在
``worker/inference/{registry.py,loaders/}``，缓存与隧道各由 ``CACHE`` / ``TUNNEL`` 单实例持有。

**不再保留任何转发门面**：切片⑥f 删掉了 25 个「只是转手」的包装与别名（job 视图 6 个、
缓存 11 个、隧道 13 个中的同名方法别名、``JOB_WAKE`` 兼容对象）。想观测或打桩就打到真正
的持有者上——``JOB_STORE.*`` / ``CACHE.*`` / ``TUNNEL.*``；留在本文件的函数都是**被内部
调用**的实现（``ensure_pipeline`` / ``run_task`` / ``install_dependencies`` 等），不是影子。

本文件仍是入口模块，因为启动器按 ``daemon.main`` 与 ``daemon.set_embedded_config`` 取符号、
``test/kernel-package.mjs`` 按 ``daemon.EMBEDDED_CONFIG_B64`` 观测注入是否落地。把这三件事
搬进 ``app.py`` 需要同时改启动器与打包测试，与本切片的「删转发层」无关，单列在架构规格
§2.1 的待推进项里（连同 ntfy / pipeline_manager / executor 的逻辑下沉）。
"""

from __future__ import annotations

import base64
import binascii
import gc
import hashlib
import io
import json
import math
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
# 只有 ThreadingHTTPServer 还留在本文件（start_http_server 的返回类型）；handler 本体与
# Bearer 鉴权的 hmac 比较随 transport/http_server.py 一起搬走了。
from http.server import ThreadingHTTPServer

# Keep expandable segments for native CUDA (T4 VAE fragmentation), but select
# the native allocator on WSL where CUDA VMM can fail on the first allocation.
from worker.infra.cuda_allocator import configure_cuda_allocator

configure_cuda_allocator()

# ─────────────────────────────────────────────────────────────────────────────
# Host 注入点：推 Kaggle 时由启动器（worker/_entry.py）在 import 之后调用下面的
# set_embedded_config()；本地直接跑本文件时保持空串，走"无注入配置"的兜底路径。
# 不要改成环境变量或文件读取：配置里有 auth_token，只允许存在于内存与临时目录里。
# ─────────────────────────────────────────────────────────────────────────────
EMBEDDED_CONFIG_B64 = ""


def set_embedded_config(value: str) -> None:
    """写入本次会话的注入配置（启动器唯一的注入入口）。

    为什么留在入口模块而不是搬进 worker/config.py：启动器（worker/_entry.py）按
    `getattr(entry_module, "set_embedded_config")` 取这个函数，`test/kernel-package.mjs`
    也按 `daemon.EMBEDDED_CONFIG_B64` 验证注入是否落地。变量与 setter 同处本模块，
    "函数写进了另一个模块的变量"这种静默丢配置就不会发生；配置的解析与归一在
    worker/config.py，由 load_config() 转交。
    """
    global EMBEDDED_CONFIG_B64
    EMBEDDED_CONFIG_B64 = value or ""

# Host↔Worker 协议版本（不是产品版本）。单源在 shared/contract.js 的 PROTOCOL_VERSION，
# 由注入的 config.contract.version 覆盖；这里的常量只用于本地调试与未注入契约时的兜底。
# 与产品版本分离后，客户端升级不再要求远端 daemon / 私有 Worker 同步重装。
VERSION = "2.0.0"

# 依赖约束默认留空（0.4.1 修正）。0.4.0 曾内置「版本上限」做固化
# （diffusers<1.0 / transformers<5 / accelerate<2 / peft<1），实测与当前 diffusers
# 新版直接冲突：diffusers 0.42+ 依赖 huggingface-hub>=1.32，而 transformers 4.x
# 要求 huggingface-hub<1.0，pip 只能回溯到 2019 年的 transformers 4.12.2；在
# Kaggle 镜像存在预装包时解析直接失败（远端表现 load_failed: pip install 退出码 1）。
# 需要固定版本时用 Host 的 `pipConstraints` 显式钉一组自己验证过的组合；默认装
# 最新兼容组合，再用导入自检兜底。
PIP_CONSTRAINTS: dict[str, str] = {}
IMPORT_CHECK_MODULES = ("torch", "diffusers", "transformers", "accelerate", "peft")

# 参考图格式常量随 worker/inference/reference_codec.py 一起走，这里同名再导出
# （`d.REFERENCE_IMAGE_FORMATS` 这类外部引用保持不变）。loader 白名单与垫图能力不在这里
# 维护：唯一真源是 `worker/inference/registry.py`，见下面的 `LOADERS`。
from worker.inference.reference_codec import REFERENCE_IMAGE_FORMATS  # noqa: E402
from worker.inference import hires_fix as hires_fix_runtime  # noqa: E402
from worker.inference.sampling import control_guidance_end, img2img_steps, refinement_strength  # noqa: E402
from worker.inference import quant_accel  # noqa: E402

# ─────────────────────────────────────────────────────────────────────────────
# 异步 job 协议（0.5.0）
#
# POST /generate 只做校验与入队，立即 202 返回；常驻 worker 线程串行执行，
# Host 用 GET /job?id= 轮询。原因：同步长请求在 Cloudflare quick tunnel /
# 本地代理链路上会被判成「响应空闲」中途掐断（cloudflared context canceled），
# 一张图 80s 以上的模型必中。拆成短请求 + 轮询后，任何一层都不会被长连接拖住。
#
# 保留策略（留多少个、TTL 多长）在 worker/jobs/models.py 的常量里，淘汰实现在
# worker/jobs/store.py；这里不再重复数字，避免改一处漏一处。
# ─────────────────────────────────────────────────────────────────────────────
# job 领域常量、实体与失败分类已搬到 worker/jobs/models.py；这里同名导入，
# `d.Job` / `d.JOB_STATUS_DONE` / `d.JOB_MAX_FINISHED` / `d.normalize_job_id` 等引用不变。
from worker.jobs.models import (  # noqa: E402
    JOB_ID_MAX_CHARS,
    JOB_ID_RE,
    JOB_MAX_FINISHED,
    JOB_STATUS_CANCELLED,
    JOB_STATUS_DONE,
    JOB_STATUS_FAILED,
    JOB_STATUS_QUEUED,
    JOB_STATUS_RUNNING,
    JOB_TTL_SEC,
    Job,
    classify_failure,
    iso_time,
    new_job_id,
    normalize_job_id,
)
from worker.jobs.runner import JobRunner  # noqa: E402
from worker.jobs.store import JOB_MAX_QUEUE_DEPTH, JobStore  # noqa: E402
# 二进制产物（协议 v2）：binary 模式入内存池 + /artifact 下载；淘汰/删除时清零释放。
from worker.jobs.artifacts import (  # noqa: E402
    artifact_file,
    cleanup_all_artifacts,
    cleanup_job_artifacts,
    materialize_results,
    release_artifact,
    release_job_artifacts,
)
# 事件流（协议 v2）：/events SSE 的环形缓冲与订阅者；生产者分散在各业务点。
from worker.events import EVENTS, EventHub  # noqa: E402


def _materialize(job, results):  # noqa: ANN001, ANN202
    """binary 产物入池；预算不足时先让 JobStore 清一次过期任务再重试。

    这里不持 ``JOB_LOCK``：``prune`` 会拿它，而 ``on_evict`` 的回调又要拿 ``_POOL.lock``，
    先放锁再清理才不会与唯一锁方向（JOB_LOCK → _POOL.lock）相反。

    先按普通签名调用一次：绝大多数任务放得下，不需要为了一个可能用不上的回调去碰
    JobStore 的锁。真的超限才把 ``prune`` 交进去重试。
    """
    from worker.errors import ArtifactMemoryError

    try:
        return materialize_results(job, results)
    except ArtifactMemoryError:
        return materialize_results(job, results, prune=lambda: JOB_STORE.prune())

# ─────────────────────────────────────────────────────────────────────────────
# 日志环（单份源码在 worker/log_ring.py，随源码包一起推送到 Kaggle）
# ─────────────────────────────────────────────────────────────────────────────

from log_ring import LOG_LINE_MAX_CHARS, LOG_MAX_LINES, _LOG_LINES, _LOG_LOCK, _LOG_SEQ, _NOISE_RE, _ORIG_STDERR, _ORIG_STDOUT, _START_TS, _StreamTee, _console, _elapsed, _ring_append, install_stream_tee, log, log_since, reset_log_ring  # noqa: E402


# ─────────────────────────────────────────────────────────────────────────────
# 状态与配置（单份源码在 worker/state.py、worker/config.py）
#
# 历史：配置、运行期资源、统计与生命周期原先塞在同一个模块级 dict 里（23 个键），
# 无法在单测里构造隔离实例；0.9 拆成三个 dataclass，但对象与锁仍留在本文件顶层，
# 于是每个函数都能绕过边界直接改字段（见架构规格 §1.3）。
#
# 现在：状态对象、锁、配置与契约边界各自搬进独立模块，本文件只做 re-export，
# 保住 `d.CONFIG` / `d.STATE` / `d.BOOT` / `d.DaemonConfig` 这些既有引用面。
#
# 约定（架构规格 §5.9 / §5.10）：
#   1. 三个单例**只在 import 时创建一次，之后只做原地更新**。禁止在本文件里写
#      `CONFIG = load_config()` 或 `STATE = RuntimeState()`——worker/state.py 与
#      worker/config.py 内部读的是同一个对象，重新绑定只会让两边各自持有一份状态，
#      且不报错（单测断言会静默测到旧对象，假绿）。
#   2. 全文件只用属性访问（STATE.phase / BOOT.tunnel_url / CONFIG.port）。
# ─────────────────────────────────────────────────────────────────────────────

from worker.config import (  # noqa: E402
    CONFIG,
    DEFAULT_PORT,
    KNOWN_CONFIG_KEYS as _KNOWN_CONFIG_KEYS,
    DaemonConfig,
    build_config as _build_config,
    contract_limits as _contract_limits,
    limit_spec as _limit_spec,
    load_config as load_config_impl,
    max_tasks as _max_tasks,
    normalize_fallback_command,
    normalize_local_models,
    normalize_pip_constraints,
    request_body_limit as _request_body_limit,
)
from worker.state import (  # noqa: E402, F401
    BOOT,
    BOOT_LOCK,
    STATE,
    STATE_LOCK,
    BootState,
    RuntimeState,
    # 门面导出：旧调用点（单测）按 `d._TunnelAttempt` 造"过期的尝试令牌"，
    # 真实现已归 worker/infra/tunnel.py 使用（`TUNNEL.attempt` 内部构造）。
    TunnelAttempt as _TunnelAttempt,
    record_error,
    set_phase,
)


# 生成串行锁与清理闸门：只属于本进程，不塞进状态对象（状态复制时不该连带复制锁）。
GEN_LOCK = threading.Lock()
_CLEANUP_LOCK = threading.Lock()
_CLEANUP_DONE = False


def _max_queue_depth() -> int:
    """允许排队的最大待执行 job 数（防止内存 DoS）；契约下发 limits.queue.maxPending 时以契约为准。

    用回调交给 JobStore 而不是传一个数字：契约在 ``load_config()`` 里被原地填充，队列上限
    必须每次取最新值（启动期构造 store 时契约还是空的）。
    """
    limits = _contract_limits()
    queue_cfg = limits.get("queue") if limits else None
    raw = queue_cfg.get("maxPending") if isinstance(queue_cfg, dict) else None
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and int(raw) > 0:
        return int(raw)
    return JOB_MAX_QUEUE_DEPTH


# 异步 job 的唯一存储：表、待执行队列、结束顺序与它们的两把锁都在 JobStore 内部
# （worker/jobs/store.py）。这里只保留一个实例 + 兼容旧调用面的薄包装。


def _on_job_evict(job) -> None:  # noqa: ANN001
    """任务淘汰：释放产物内存与潜变量快照。

    回调在 ``JOB_LOCK`` 内执行，所以两条释放都必须是纯内存操作：不碰 JobStore、
    不阻塞等待任何 I/O。
    """
    cleanup_job_artifacts(job)
    from worker.attribution.causal_delta import drop_job_memo

    drop_job_memo(str(getattr(job, "job_id", "") or ""))


JOB_STORE = JobStore(
    capacity=_max_queue_depth,
    on_evict=_on_job_evict,
)

# worker 循环本身在 worker/jobs/runner.py；这里把三个协作者以 lambda 注入：
# 每次调用才解析模块属性，单测替换 d.execute_job / 关停 BOOT.stop_event 才能生效。
job_runner = JobRunner(
    JOB_STORE,
    execute=lambda job: execute_job(job),
    should_stop=lambda: BOOT.stop_event.is_set(),
    finish_job=lambda job, status, error=None: _finish_job(job, status, error),
)


# ─────────────────────────────────────────────────────────────────────────────
# 领域异常（单份源码在 worker/errors.py，随源码包一起推送到 Kaggle）
#
# 搬家的原因：请求校验与参考图编解码两个子模块都要抛这三种异常，定义留在 daemon.py
# 会让子模块反向依赖入口文件。这里同名导入，`d.RequestError` 等引用保持不变。
# ─────────────────────────────────────────────────────────────────────────────

from worker.errors import JobCancelled, LoadError, QueueFullError, RequestError  # noqa: E402


# `short()` 的单份实现在 worker/text.py（infra.process 也要用同一份，避免第 6 份副本）。
# 其余三处（tunnel / pipeline_loader / cache_ops）按规格 §5.7 单列一批合并。
from worker.text import short  # noqa: E402


# `set_phase` / `record_error` 已随状态对象搬到 worker/state.py（锁与数据同笼），
# 这里按名字 re-export，`d.set_phase(...)` 与 `fail_boot` 的调用面不变。


# ── 异步 job：表、队列与轮询视图（协议 0.5.0） ────────────────────────────────
#
# 实体与状态常量在 worker/jobs/models.py，表 / 队列 / 淘汰策略与两把锁都在
# worker/jobs/store.py 的 JobStore 里。**本文件不再保留同名薄包装**（切片⑥f 删除）：
# 入队幂等、轮询视图、队列深度、TTL/FIFO 淘汰一律直接调 ``JOB_STORE.submit / get /
# payload / queue_depth / active_count / prune``。以前那层包装的害处见架构规格 §1.3.6：
# 包装只是转手，替换包装名却不会改到 JobStore 内部，断言会静默测到旧对象。


def fail_boot(code: str, message: str, *, tunnel: bool = False) -> None:
    """启动阶段失败的唯一出口：记录错误 → phase=error → 尽力通过 ntfy 告知 Host。

    收敛原先散落在 tunnel_boot / runtime_boot 的 6 处同构代码；调用方只给错误码与文案
    （错误码与文案逐字保持原样，Host 按 code 分支）。``tunnel=True`` 时额外记下
    隧道错误原因，供启动等待逻辑复用。
    """
    if tunnel:
        with BOOT_LOCK:
            BOOT.tunnel_error = message
    record_error(code, message)
    set_phase("error", message)
    publish_error(code, message)


def protocol_version() -> str:
    """对外版本号：优先注入契约的 version，其次注入的 version，最后本文件的 VERSION。

    Host 的 check-contract 按 ``CONFIG.contract.version`` 对齐；本地调试没有注入时退回常量。
    """
    candidates = [CONFIG.contract.get("version") if isinstance(CONFIG.contract, dict) else None, CONFIG.version]
    for candidate in candidates:
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return VERSION


# ─────────────────────────────────────────────────────────────────────────────
# 配置
#
# DaemonConfig、注入键表、各注入项的归一与契约边界取数都在 worker/config.py
# （"本次会话允许什么"只有一个取数点）。本文件只剩两件事：
#   1. 注入串与 setter —— 启动器与打包测试按 `daemon.EMBEDDED_CONFIG_B64` 观测注入结果，
#      所以变量与函数必须留在入口模块；
#   2. load_config() 薄包装 —— 把注入串交给 config.load_config()，由后者**原地**回填 CONFIG。
# ─────────────────────────────────────────────────────────────────────────────


def load_config() -> DaemonConfig:
    """读取 Host 注入的配置；环境变量 IMAGEN_CONFIG_B64 作为兜底（本地调试用）。

    返回值就是模块级 ``CONFIG`` 本身（原地更新）。**不要写成 ``CONFIG = load_config()``**：
    worker/config.py 内部读的是它自己的那个单例，重新绑定只会让两边各持一份配置，
    而且不会报错（表现为"配置没生效"的假绿）。

    拆分边界：解析、归一、日志都在 config.load_config()；注入串留在这里，因为启动器
    （worker/_entry.py）与 test/kernel-package.mjs 都通过本模块的属性验证"注入已落地"。
    """
    return load_config_impl(EMBEDDED_CONFIG_B64, target=CONFIG)


# `build_config` / `normalize_pip_constraints` / `normalize_fallback_command` /
# `normalize_local_models` / `_KNOWN_CONFIG_KEYS` 已搬到 worker/config.py；本文件按上面的
# 导入块保留 `_build_config` / `_KNOWN_CONFIG_KEYS` 等同名引用（单测与内部调用面不变）。


def auth_missing() -> bool:
    """既没有 auth_token 又没显式允许无鉴权 —— 必须拒绝启动的危险配置。"""
    return not CONFIG.auth_token and not CONFIG.allow_no_auth


def apply_hf_token() -> bool:
    """把 hf_token 写进 HuggingFace 官方约定的两个环境变量（值不落日志），并同步模型下载源。

    gated 仓库与匿名限流都需要它；huggingface_hub 优先读环境变量，所以不需要
    把它传进每个下载调用。
    """
    from hub_download import apply_model_source

    apply_model_source(getattr(CONFIG, "model_source", ""), log=log)
    civitai_key = (getattr(CONFIG, "civitai_api_key", "") or "").strip()
    if civitai_key:
        os.environ["CIVITAI_API_KEY"] = civitai_key
        log("[config] 已配置 CIVITAI_API_KEY（值不写入日志）")
    token = (CONFIG.hf_token or "").strip()
    if not token:
        return bool(civitai_key)
    os.environ["HF_TOKEN"] = token
    os.environ["HUGGING_FACE_HUB_TOKEN"] = token
    log("[config] 已配置 HF_TOKEN / HUGGING_FACE_HUB_TOKEN（值不写入日志）")
    return True


# ─────────────────────────────────────────────────────────────────────────────
# ntfy 会合点
# ─────────────────────────────────────────────────────────────────────────────


from worker.rendezvous import (  # noqa: E402
    ntfy_publish as _ntfy_publish_impl,
    write_endpoint_file as _write_endpoint_file_impl,
)


def ntfy_publish(payload: dict, label: str) -> bool:
    """发布一条 JSON 字符串到 ntfy topic（Content-Type 必须为 text/plain）。"""
    return _ntfy_publish_impl(
        payload,
        label,
        topic=CONFIG.ntfy_topic,
        server=CONFIG.ntfy_server,
        protocol_version_fn=protocol_version,
        log_fn=log,
        sleep_fn=time.sleep,
    )


def write_endpoint_file(payload: dict) -> bool:
    """Colab 会合：把 ready/error 事件原子写入 Host 指定文件，不依赖 ntfy。"""
    return _write_endpoint_file_impl(payload, path=CONFIG.endpoint_file, log_fn=log)


def publish_ready() -> None:
    with BOOT_LOCK:
        endpoint = BOOT.tunnel_url
        provider = BOOT.tunnel_provider
        port = BOOT.tunnel_port
    with STATE_LOCK:
        model_id = STATE.model_id
        device = STATE.device
    payload = {
        "type": "ready",
        "endpoint": endpoint,
        # P2.2：Host 据此展示通道类型，并决定可信域校验策略。
        "provider": provider,
        # 实际监听端口：colab_local 通道下 Host 用它连容器内回环，是唯一权威来源。
        "port": port,
        "model_id": model_id,
        "device": device,
        **({"attempt_id": CONFIG.attempt_id} if CONFIG.attempt_id else {}),
    }
    write_endpoint_file(payload)
    ntfy_publish(payload, "ready")


def publish_error(code: str, message: str) -> None:
    payload = {
        "type": "error",
        "code": code,
        "message": message[:800],
        **({"attempt_id": CONFIG.attempt_id} if CONFIG.attempt_id else {}),
    }
    write_endpoint_file(payload)
    ntfy_publish(payload, f"error({code})")


def publish_stage(stage: str) -> None:
    """Async best-effort boot stage heartbeat for ntfy (Kaggle) and endpoint_file (Colab)."""
    if not stage:
        return
    clean_stage = str(stage)[:48]
    payload = {
        "type": "stage",
        "stage": clean_stage,
        **({"attempt_id": CONFIG.attempt_id} if getattr(CONFIG, "attempt_id", "") else {}),
    }
    # Colab uses endpoint_file instead of ntfy; never overwrite a ready/error payload.
    endpoint_file = getattr(CONFIG, "endpoint_file", "") or ""
    if endpoint_file and clean_stage != "ready" and not STATE.shutting_down and STATE.phase != "error":
        try:
            write_endpoint_file(payload)
        except Exception:  # noqa: BLE001 - heartbeat must never interfere with boot
            pass
    topic = getattr(CONFIG, "ntfy_topic", "") or ""
    if not topic:
        return

    def _send() -> None:
        try:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            url = f"{CONFIG.ntfy_server}/{urllib.parse.quote(topic)}"
            req = urllib.request.Request(
                url,
                data=body,
                method="POST",
                headers={
                    "Content-Type": "text/plain",
                    "User-Agent": f"imagen-daemon/{protocol_version()}",
                },
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                resp.read()
        except Exception:  # noqa: BLE001 - heartbeat must never interfere with boot
            pass

    threading.Thread(target=_send, name=f"stage-{stage}", daemon=True).start()


def request_shutdown() -> None:
    """收到 /shutdown：标记停机并让隧道监管线程退出（进程随后由调用方安排退出）。"""
    with STATE_LOCK:
        STATE.shutting_down = True
    BOOT.stop_event.set()
    log("[shutdown] 收到 /shutdown，0.3s 后退出进程")


def mark_claimed() -> None:
    """Host 已接管：任一通过鉴权的请求都置位 ``BOOT.claim_event``，取消 claim 看门狗。

    为什么在鉴权通过时标记而不是在 /health 里：/health、/shutdown、/generate、/job、
    /logs 都可能是 Host 的第一个请求（例如恢复会话时先补发 /shutdown），按路由标记会漏。
    置位是幂等的（``threading.Event``），Host 每 10s 轮询 /health 也只会在这里做一次
    is_set() 判断；首次接管打一条日志，便于排障时区分「无人接管」与「接管后来空闲」。
    """
    if BOOT.claim_event.is_set():
        return
    BOOT.claim_event.set()
    log("[claim] Host 已接管（Bearer Token 校验通过），取消启动看门狗")


def _cleanup_before_exit() -> None:
    """进程退出前尽力关闭 HTTP 服务与隧道子进程（幂等，可重复调用）。"""
    global _CLEANUP_DONE
    with _CLEANUP_LOCK:
        if _CLEANUP_DONE:
            return
        _CLEANUP_DONE = True
    with STATE_LOCK:
        STATE.shutting_down = True
    BOOT.stop_event.set()
    with BOOT_LOCK:
        server = BOOT.http_server
        proc = BOOT.cloudflared
    if server is not None:
        try:
            shutdown = getattr(server, "shutdown", None)
            if callable(shutdown):
                shutdown()
        except Exception:
            pass
        try:
            server_close = getattr(server, "server_close", None)
            if callable(server_close):
                server_close()
        except Exception:
            pass
    # 二进制产物与潜变量快照都是随时可重建的诊断产物：进程退出时整棵清掉。
    cleanup_all_artifacts()
    from worker.attribution.causal_delta import clear_probe_memory

    clear_probe_memory()
    if proc is not None:
        terminate_tunnel_process(proc)


# ─────────────────────────────────────────────────────────────────────────────
# 依赖安装（pip plumbing 在 worker/infra/process.py）
#
# `stream_process`（原 `_stream_process`）/ `run_streaming*` / `run_command_tail` /
# `tail_summary` / `package_name` / `merge_pip_constraints` / `write_constraints_file` 与
# `IMPORT_CHECK_CODE` 已搬进 worker/infra/process.py：流式读行与 pip 环境只有一份实现
# （复用 pipeline_loader.pip_env()，不再各抄一遍环境变量），约束合并/包名归一也只有一处。
#
# 留在这里的是**启动编排**而不是 plumbing：install_dependencies 要按 phase 切换、带约束
# 失败后去掉重试、清理临时目录；verify_dependencies 要把自检失败映射成 LoadError 文案。
# 两者都按模块属性被单测打桩（`d.run_streaming_tail` / `d.run_command_tail`），编排留在
# 原处才能继续被替换。等切片⑥的 app.py 落地再连同 phase 一起搬。
# ─────────────────────────────────────────────────────────────────────────────

from pipeline_loader import PIP_INSTALL, PIP_UNINSTALL, TORCHAO_CONFLICT_BELOW, detect_uv_bin, filter_call_kwargs, is_gated_repo_error, is_oom_error, maintained_dependency_constraints, optional_dependency_packages, pipeline_dependency_packages, pip_fallback_argv, pip_install_argv, pip_uninstall_argv, pipe_signature_params  # noqa: E402
from worker.boot_timing import format_boot_timing, to_ms  # noqa: E402
from worker.infra.process import (  # noqa: E402
    IMPORT_CHECK_CODE,
    IMPORT_CHECK_MODULES,  # noqa: F811
    PIP_CONSTRAINTS,  # noqa: F811
    merge_pip_constraints as merge_pip_constraints_impl,
    package_name,
    run_command_tail,
    run_streaming,
    run_streaming_tail,
    tail_summary,
    write_constraints_file,
)


def merge_pip_constraints(injected) -> list[str]:  # noqa: ANN001
    """默认约束按包名合并 Host 注入项：同名覆盖（保持原位置），新包追加。"""
    return merge_pip_constraints_impl(injected, PIP_CONSTRAINTS)


_PROCESS_RUN_COMMAND_TAIL = run_command_tail
_LAST_INSTALL_CHANGED: bool | None = None


def _verify_dependencies_subprocess() -> None:
    code, tail = run_command_tail([sys.executable, "-c", IMPORT_CHECK_CODE], "[verify]")
    if code != 0:
        detail = " / ".join(tail[-3:]) if tail else "无输出"
        raise LoadError(f"依赖导入自检失败（退出码 {code}）：{detail}")
    log("[verify] 依赖导入自检通过")


def verify_dependencies(*, packages_changed: bool | None = None, isolated: bool | None = None) -> None:
    """安装后导入自检；失败抛 LoadError（由 runtime_boot 转成 load_failed）。"""
    use_subprocess = (
        isolated is True
        or (
            isolated is None
            and (
                os.environ.get("AIGC_VERIFY_SUBPROCESS", "").strip() == "1"
                or run_command_tail is not _PROCESS_RUN_COMMAND_TAIL
            )
        )
    )
    if use_subprocess:
        _verify_dependencies_subprocess()
        return

    changed = _LAST_INSTALL_CHANGED if packages_changed is None else packages_changed
    if changed is None:
        changed = True

    if not changed:
        # 本会话一个包都没动过：只做 metadata 探测（毫秒级），不起子进程、也不在本进程
        # 里冷导入 torch/diffusers。真正的 import 会在 ensure_pipeline 里发生，其异常
        # 已经由 classify_failure 归一成 load_failed（见 worker/jobs/models.py），
        # 所以这里的"重复冷导入"对失败归因没有增量信息，只白烧十几秒。
        from worker.dependency_plan import installed_version

        missing: list[str] = []
        found: list[str] = []
        for name in IMPORT_CHECK_MODULES:
            ver = installed_version(name)
            if ver is None:
                missing.append(name)
            else:
                found.append(f"{name}=={ver}")
        if missing:
            raise LoadError(f"依赖导入自检失败：缺少 {', '.join(missing)}")
        reason = "即将预加载" if CONFIG.preload else "首次请求时再导入"
        log(f"[verify] 未改动依赖，跳过冷导入（{reason}；metadata：{' / '.join(found)}）")
        log("[verify] 依赖导入自检通过")
        return

    import importlib

    try:
        if changed:
            importlib.invalidate_caches()
        loaded: list[str] = []
        for name in IMPORT_CHECK_MODULES:
            module = importlib.import_module(name)
            loaded.append(f"{name}=={getattr(module, '__version__', 'unknown')}")
        diffusers_mod = importlib.import_module("diffusers")
        if getattr(diffusers_mod, "DiffusionPipeline", None) is None:
            raise ImportError("cannot import name 'DiffusionPipeline' from 'diffusers'")
    except Exception as exc:  # noqa: BLE001 - 导入/ABI 异常统一映射为 load_failed
        raise LoadError(f"依赖导入自检失败：{short(exc)}") from exc
    log(f"[verify] 主进程导入校验完成：{' / '.join(loaded)}")
    log("[verify] 依赖导入自检通过")


def verify_plan_dependencies(spec: dict | None = None) -> None:
    """Fail before downloading if installed versions do not satisfy the plan."""
    from worker.dependency_plan import dependency_errors, plan_requirements

    target = spec if isinstance(spec, dict) else CONFIG.preload
    requirements = plan_requirements(target)
    if not requirements:
        return
    errors = dependency_errors(target)
    if errors:
        raise LoadError("执行方案依赖校验失败：" + "；".join(errors) + "。固定容器请在镜像构建期锁定依赖。")
    log("[verify] 执行方案依赖版本匹配")


def _install_with_uv_fallback(argv: list[str], prefix: str, tail_lines: int) -> tuple[int, list[str]]:
    """跑安装命令；uv argv 非零退出时自动用等价 pip argv 重试一次。

    为什么在编排层做而不是在 `pip_install_argv` 里做：argv 的构造是纯函数（可单测），
    "失败了换一条命令再跑"是启动策略，需要日志与重试；两者混在一起会让纯函数开始读
    环境、读日志。回退只在 argv 确实来自 uv 时发生（`pip_fallback_argv` 返回 None 即
    标准 pip），所以标准 pip 失败仍是原样失败，不会多跑一遍。
    """
    code, tail = run_streaming_tail(argv, prefix, tail_lines)
    if code == 0:
        return code, tail
    fallback = pip_fallback_argv(argv)
    if fallback is None:
        return code, tail
    log(f"{prefix} WARN uv 执行失败（退出码 {code}），回退标准 pip 重试一次")
    return run_streaming_tail(fallback, prefix, tail_lines)


def _uninstall_with_uv_fallback(argv: list[str], prefix: str) -> int:
    """同上，用于卸载：不需要尾部输出，保持 `run_streaming` 的既有打桩点。"""
    code = run_streaming(argv, prefix)
    if code == 0:
        return code
    fallback = pip_fallback_argv(argv)
    if fallback is None:
        return code
    log(f"{prefix} WARN uv 卸载失败（退出码 {code}），回退标准 pip 重试一次")
    return run_streaming(fallback, prefix)


def install_dependencies() -> None:
    """按需检查并增量安装依赖（Phase 1 冷启动优化）。"""
    global _LAST_INSTALL_CHANGED
    from worker.dependency_plan import (
        conflicting_packages_installed,
        dependency_errors,
        resolve_install_packages,
    )

    set_phase("installing", "检查并按需安装 diffusers 相关依赖")
    t_check = time.monotonic()
    conflicts = conflicting_packages_installed(
        PIP_UNINSTALL, conflict_below={"torchao": TORCHAO_CONFLICT_BELOW}
    )
    constraints = merge_pip_constraints(CONFIG.pip_constraints)
    optional_packages = optional_dependency_packages(CONFIG.preload)
    extra_packages = pipeline_dependency_packages(CONFIG.preload)
    target_packages = [*PIP_INSTALL, *optional_packages, *extra_packages]
    to_install, retry_packages, skipped = resolve_install_packages(
        target_packages,
        spec=CONFIG.preload,
        constraints=constraints,
    )
    deps_check_sec = time.monotonic() - t_check

    if skipped:
        log(f"[pip] 已满足版本要求，跳过安装：{', '.join(skipped)}")
    if optional_packages:
        log(f"[pip] 本会话按需依赖：{', '.join(optional_packages)}")

    t_pip = time.monotonic()
    packages_changed = False
    if conflicts:
        conflict_desc = ", ".join(f"{name}=={ver}" for name, ver in conflicts)
        log(
            f"[pip] 检测到冲突预装包（{conflict_desc}；低于 {TORCHAO_CONFLICT_BELOW} 与新版"
            "diffusers 的 ABI 不兼容），执行卸载"
        )
        _uninstall_with_uv_fallback(
            pip_uninstall_argv([name for name, _ in conflicts]), "[pip]"
        )
        packages_changed = True
    else:
        log(
            f"[pip] 未检测到冲突预装包（torchao 缺失或 >= {TORCHAO_CONFLICT_BELOW}），跳过卸载"
        )

    uv_bin = detect_uv_bin()
    installer_label = "skipped(all_satisfied)"
    if to_install:
        packages_changed = True
        total_targets = len(to_install) + len(skipped)
        installer_label = f"{'uv' if uv_bin else 'pip'}({len(to_install)}/{total_targets})"
        plain_argv = pip_install_argv(packages=retry_packages or to_install)
        constraints_dir: str | None = None
        try:
            if constraints:
                constraints_dir = tempfile.mkdtemp(prefix="imagen-constraints-")
                constraints_path = write_constraints_file(constraints, directory=constraints_dir)
                log(f"[pip] 依赖约束（Host 注入）：{' | '.join(constraints)}")
                install_argv = pip_install_argv(constraints_path, packages=to_install)
            else:
                log("[pip] 未配置版本约束：按需安装缺失或低于基线的依赖（需要复现时用 pipConstraints 钉死已验证版本）")
                install_argv = plain_argv

            code, tail = _install_with_uv_fallback(install_argv, "[pip]", 12)
            if code != 0 and constraints and (CONFIG.preload or {}).get("maintainedPlan") is not None:
                raise LoadError(f"固定执行方案依赖安装失败，未放弃版本约束：{tail_summary(tail)}")
            if code == 0:
                plan_errors = dependency_errors(CONFIG.preload)
                if plan_errors:
                    raise LoadError(
                        "执行方案依赖校验失败：" + "；".join(plan_errors)
                        + "。固定容器请在镜像构建期锁定依赖。"
                    )
            if code != 0 and constraints:
                log(f"[pip] WARN 带约束安装失败（退出码 {code}）：{tail_summary(tail)}")
                log("[pip] 去掉约束重试一次；成功后本次会话按最新兼容组合运行")
                code, tail = run_streaming_tail(plain_argv, "[pip]", 12)
                if code == 0:
                    log("[pip] WARN 未使用版本约束安装成功：如需固定版本，请修正 pipConstraints")
            if code != 0:
                raise LoadError(f"pip install 失败（退出码 {code}）：{tail_summary(tail)}")
        finally:
            if constraints_dir:
                shutil.rmtree(constraints_dir, ignore_errors=True)
    else:
        plan_errors = dependency_errors(CONFIG.preload)
        if plan_errors:
            raise LoadError(
                "执行方案依赖校验失败：" + "；".join(plan_errors)
                + "。固定容器请在镜像构建期锁定依赖。"
            )
    pip_sec = time.monotonic() - t_pip
    _LAST_INSTALL_CHANGED = packages_changed

    t_verify = time.monotonic()
    verify_dependencies()
    verify_sec = time.monotonic() - t_verify
    log(
        format_boot_timing(
            "deps",
            probe_ms=to_ms(deps_check_sec),
            install_ms=to_ms(pip_sec),
            verify_ms=to_ms(verify_sec),
            installer=installer_label,
            changed=int(packages_changed),
            conflicts=len(conflicts),
            optional=len(optional_packages),
            skipped=len(skipped),
        )
    )


# ─────────────────────────────────────────────────────────────────────────────
# 模型加载
# ─────────────────────────────────────────────────────────────────────────────


from worker.memory import (  # noqa: E402
    check_host_ram_for_load as _check_host_ram_for_load_impl,
    free_cuda_cache as _free_cuda_cache_impl,
    required_host_ram_mb,
    reset_peak_memory_stats as _reset_peak_memory_stats_impl,
    trim_process_heap,
)


def _is_oom(exc: BaseException) -> bool:
    return is_oom_error(exc)


def free_cuda_cache() -> None:
    """OOM 之后先清缓存再回错，让 Host 的重试有救。"""
    _free_cuda_cache_impl(log_fn=log)


def check_host_ram_for_load(spec: dict, *, available_mb: int | None = None) -> bool:
    return _check_host_ram_for_load_impl(spec, available_mb=available_mb, log_fn=log)


def reset_peak_memory_stats() -> None:
    _reset_peak_memory_stats_impl(log_fn=log)


from cache_ops import CACHE_PROBE_WORK_DIR, DISK_HEADROOM, HF_CACHE_ENV_NAMES, HF_CACHE_REPO_PREFIX, HF_REPO_RE, HF_TOKEN_ENV_NAMES, _SECRET_MIN_CHARS, _cache_free_gib, _cache_path_protected, _decode_mount_path, _dir_size_gib, _existing_ancestor, _redact_secrets, _repo_key, _with_headroom, anima_local_assets_from, build_cache_probe_lines, cache_keep_repos_from, cache_model_dirs, cache_repo_candidates, disk_usage_root, disk_usage_target, disk_usage_text, ensure_cache_capacity_with, ensure_disk_capacity_with, evict_cache_dirs, hf_hub_cache_dir, local_model_dir_from, longest_mount_prefix, mount_point_of_path, pipeline_repos, prefetch_weights, probe_free_gib, read_mount_points, repo_from_cache_dir_name, required_download_gb, resolve_local_model_from, resolve_local_weight_from, run_disk_precheck  # noqa: E402

from worker.inference.policy import (  # noqa: E402
    apply as apply_cpu_offload_policy,
    cpu_offload_payload,
    describe as describe_cpu_offload,
)
from worker.inference.cache_policy import (  # noqa: E402
    cache_ram_limit_gb,
    combined_pipeline_key,
    estimate_spec_gb,
    host_ram_gb,
    should_cache_inactive_base,
    split_pipeline_cache_keys,
)
from worker.inference.registry import LoadContext, default_registry  # noqa: E402
from worker.infra.cache import CacheManager  # noqa: E402

# 模型加载注册表：白名单、垫图能力、keep_set 推导与管线构建的唯一入口。
# 先于 CACHE 构造——缓存闸门要用它的 required_repos 推导"切模型时哪些仓库不能删"。
LOADERS = default_registry()

# `d.SUPPORTED_LOADERS` / `d.SUPPORTED_IMG2IMG_LOADERS` / `d.SUPPORTED_INPAINT_LOADERS`
# 是注册表的只读投影（旧引用面）：白名单与垫图 / 局部重绘能力不再在本文件维护，
# 新增 loader 只改 worker/inference/registry.py。
SUPPORTED_LOADERS = LOADERS.names()
SUPPORTED_IMG2IMG_LOADERS = LOADERS.img2img_names()
SUPPORTED_INPAINT_LOADERS = LOADERS.inpaint_names()
# 原生参考生图（supportsReference）的 loader 白名单：首期只有 flux2。
SUPPORTED_REFERENCE_LOADERS = LOADERS.reference_names()

# 磁盘与缓存的门面：构造一次；config 传活对象（注入契约在启动期原地回填，见 config.py）。
CACHE = CacheManager(
    config=CONFIG, log_fn=log, error_cls=LoadError, required_repos_fn=LOADERS.required_repos
)

# 切片⑥f 删掉了这里原有的 11 个**别名**（resolve_local_model / evict_cache_for /
# ensure_cache_capacity 等）。它们只是 `CACHE` 上同名方法的转手：替换别名不会改变内部
# 行为（内部调用一律 `self.*`），断言却在"以为替换生效"的假象里保持绿色——§1.3.6 的
# 假绿形态。现在缓存域只有 `CACHE` 一个入口，观测与打桩都直接打 `CACHE` 的方法。


def _load_context() -> LoadContext:
    """每次加载现取协作者：`CACHE` / `free_cuda_cache` 都是模块全局，替换后要立刻生效。"""
    return LoadContext(
        cache=CACHE,
        log=log,
        error_cls=LoadError,
        request_error_cls=RequestError,
        release_gpu=free_cuda_cache,
    )


def _execution_plan_of(pipeline_spec: dict | None) -> dict | None:
    """Capture the plan identity and physical runtime facts for /health and results."""
    if not isinstance(pipeline_spec, dict):
        return None
    plan = pipeline_spec.get("executionPlan")
    if not isinstance(plan, dict):
        return None
    return {
        "id": plan.get("id"),
        "digest": plan.get("digest"),
        "runtime": plan.get("runtime"),
        "components": plan.get("components"),
        "options": plan.get("options"),
    }


def build_pipeline(pipeline_spec: dict):
    """按 loader 分派到注册表里的策略；返回 (pipe, 人类可读的 loaded 标识)。

    具体家族（预挂载解析、磁盘预检、预下载、构建与错误分类）见
    ``worker/inference/loaders/``；本函数只保留"装配"这一件事，Batch 3 随门面一起删。

    显存策略覆写在这里再应用一次（幂等）：``tools`` 与单测会直接调本函数构建管线，
    不走 ``ensure_pipeline`` 的缓存键；两处口径必须一致，否则压测脚本直连时开关会失效。
    """
    pipeline_spec, _policy = apply_cpu_offload_policy(pipeline_spec)
    return LOADERS.build(pipeline_spec, _load_context())


from worker.pipeline_cache import (  # noqa: E402
    activate_pipeline_state as _activate_pipeline_state_impl,
    cache_active_pipeline_in_ram as _cache_active_pipeline_in_ram_impl,
    clear_active_pipeline_locked as _clear_active_pipeline_locked_impl,
    clear_ram_cache_locked as _clear_ram_cache_locked_impl,
    dispose_pipeline as _dispose_pipeline_impl,
    restore_ram_cached_pipeline as _restore_ram_cached_pipeline_impl,
    take_ram_cached_pipeline as _take_ram_cached_pipeline_impl,
    try_switch_adapters as _try_switch_adapters_impl,
)


def _clear_active_pipeline_locked():  # noqa: ANN202
    return _clear_active_pipeline_locked_impl(STATE)


def _clear_ram_cache_locked():  # noqa: ANN202
    return _clear_ram_cache_locked_impl(STATE)


def _detach_active_pipeline():  # noqa: ANN202
    with STATE_LOCK:
        return _clear_active_pipeline_locked()


def _dispose_pipeline(pipe) -> None:  # noqa: ANN001
    _dispose_pipeline_impl(pipe, log_fn=log)


def _cache_active_pipeline_in_ram() -> bool:
    return _cache_active_pipeline_in_ram_impl(
        state=STATE,
        state_lock=STATE_LOCK,
        loaders=LOADERS,
        cache_ram_limit_gb_fn=cache_ram_limit_gb,
        host_ram_gb_fn=host_ram_gb,
        estimate_spec_gb_fn=estimate_spec_gb,
        should_cache_fn=should_cache_inactive_base,
        dispose_fn=_dispose_pipeline,
        trim_heap_fn=trim_process_heap,
        free_cuda_fn=free_cuda_cache,
        log_fn=log,
    )


def _take_ram_cached_pipeline(base_key: str):  # noqa: ANN202
    return _take_ram_cached_pipeline_impl(STATE, STATE_LOCK, base_key)


def _release_video_backends_if_loaded() -> None:
    if "worker.inference.video_runner" in sys.modules:
        try:
            sys.modules["worker.inference.video_runner"].VIDEO_BACKENDS.unload_all()
        except Exception:
            pass


def release_pipeline() -> None:
    with STATE_LOCK:
        active, _spec, _base, _adapter = _clear_active_pipeline_locked()
        cached, _cached_spec, _cached_base, _cached_adapter = _clear_ram_cache_locked()
    _dispose_pipeline(active)
    _dispose_pipeline(cached)
    active = None
    cached = None
    gc.collect()
    trim_process_heap()
    free_cuda_cache()


def _activate_pipeline_state(
    pipe,
    pipeline_spec: dict,
    base_key: str,
    adapter_key: str,
    *,
    identity: str | None = None,
) -> None:  # noqa: ANN001
    _activate_pipeline_state_impl(
        STATE,
        STATE_LOCK,
        pipe,
        pipeline_spec,
        base_key,
        adapter_key,
        execution_plan_of=_execution_plan_of,
        identity=identity,
    )


def _try_switch_adapters(
    pipeline_spec: dict,
    base_key: str,
    adapter_key: str,
    previous_phase: str,
) -> float | None:
    return _try_switch_adapters_impl(
        pipeline_spec,
        base_key,
        adapter_key,
        previous_phase,
        state=STATE,
        state_lock=STATE_LOCK,
        loaders=LOADERS,
        load_context_fn=_load_context,
        execution_plan_of=_execution_plan_of,
        set_phase_fn=set_phase,
        log_fn=log,
    )


def _restore_ram_cached_pipeline(
    pipeline_spec: dict,
    base_key: str,
    adapter_key: str,
    previous_phase: str,
) -> tuple[object, float] | None:
    return _restore_ram_cached_pipeline_impl(
        pipeline_spec,
        base_key,
        adapter_key,
        previous_phase,
        take_cached_fn=_take_ram_cached_pipeline,
        loaders=LOADERS,
        load_context_fn=_load_context,
        activate_fn=_activate_pipeline_state,
        dispose_fn=_dispose_pipeline,
        trim_heap_fn=trim_process_heap,
        free_cuda_fn=free_cuda_cache,
        reset_peak_fn=reset_peak_memory_stats,
        set_phase_fn=set_phase,
        log_fn=log,
    )


def ensure_pipeline(pipeline_spec: dict) -> tuple[object, float]:
    """同一个 pipeline 描述只加载一次；描述变了先卸旧模型再加载。

    显存策略（``cpuOffload``）在这里**先于缓存键**覆写：``AIGC_WORKER_CPU_OFFLOAD`` /
    ``--cpu-offload`` 改变的是"这一次运行怎么放权重"，必须参与缓存键，否则切换开关会
    命中上一次的管线，A/B 拿到的是旧加载耗时与旧显存峰值（见 worker/inference/policy.py）。
    """
    pipeline_spec, cpu_offload = apply_cpu_offload_policy(pipeline_spec)
    base_key, adapter_key = split_pipeline_cache_keys(pipeline_spec)
    with STATE_LOCK:
        if (
            STATE.pipe is not None
            and STATE.base_key == base_key
            and STATE.adapter_key == adapter_key
        ):
            return STATE.pipe, 0.0
        has_existing = STATE.pipe is not None
        same_base = STATE.pipe is not None and STATE.base_key == base_key
        cache_target = (
            STATE.ram_cached_pipe is not None and STATE.ram_cached_base_key == base_key
        )
        previous_phase = "ready" if STATE.phase == "ready" else STATE.phase

    # 本次调用进来时进程里是否已有管线：`has_existing` 会在下面的释放分支里被改成 False，
    # 而 `[boot-timing] cold=` 要回答的是"这次是不是进程内首次装配"，所以先留一份快照。
    had_pipeline = has_existing

    if same_base:
        switched = _try_switch_adapters(
            pipeline_spec, base_key, adapter_key, previous_phase
        )
        if switched is not None:
            return STATE.pipe, switched
        log("[load] 同底座 Adapter 切换未完成，回退完整重载")
        release_pipeline()
        has_existing = False

    if cache_target:
        log("[load] 命中 CPU RAM 中的非活跃底座，先释放当前底座")
        active, _spec, _base, _adapter = _detach_active_pipeline()
        _dispose_pipeline(active)
        active = None
        gc.collect()
        trim_process_heap()
        free_cuda_cache()
        restored = _restore_ram_cached_pipeline(
            pipeline_spec, base_key, adapter_key, previous_phase
        )
        if restored is not None:
            return restored
        has_existing = False
    elif has_existing:
        log("[load] 请求的 pipeline 与已加载的不一致，先卸载旧模型")
        if not _cache_active_pipeline_in_ram():
            release_pipeline()
        has_existing = False

    set_phase("loading", f"加载 {pipeline_spec.get('base')}")
    if cpu_offload.get("mode") != "auto" or cpu_offload.get("overridden"):
        log(f"[load] 显存策略覆写：{describe_cpu_offload(cpu_offload)}")
    # 只读诊断：首次加载前记下 HF 缓存与 /kaggle/working 的挂载点/剩余空间（进程内只打一次）。
    CACHE.log_probe_once()
    check_host_ram_for_load(pipeline_spec)
    started = time.time()
    # 观测口径另用 monotonic：`elapsed` 要沿用既有 0.1s 精度的对外返回值，
    # 而 `[boot-timing] load_ms` 要的是亚秒精度（冷启动 A/B 里 300ms 也要能看出来）。
    started_mono = time.monotonic()
    try:
        # M4.1：真正下载/加载前按需清理旧模型缓存。切模型时 release_pipeline 已先执行
        # （其中含 gc.collect() 与 torch.cuda.empty_cache()），这里只删磁盘上的旧权重。
        CACHE.ensure_cache_capacity(pipeline_spec)
        pipe, identity = build_pipeline(pipeline_spec)
    except RequestError:
        set_phase(previous_phase)
        raise
    except Exception as exc:
        free_cuda_cache()
        set_phase("error" if previous_phase != "ready" else "ready", f"模型加载失败：{short(exc, 200)}")
        raise

    elapsed = round(time.time() - started, 1)
    _activate_pipeline_state(
        pipe,
        pipeline_spec,
        base_key,
        adapter_key,
        identity=identity,
    )
    # 显存峰值口径（INFERENCE_ACCELERATION_RESEARCH §4.3.5 复测建议②）：from_pretrained 与
    # device_map 分片装载会把进程级 max_memory_allocated 顶到加载峰值，不重置的话后续
    # /health 读数仍然是"历史最大值"，真机 A/B 档位之间无法比较。重置放在加载成功之后，
    # 只影响观测口径，不改 release / 空闲回收行为。
    reset_peak_memory_stats()
    set_phase("ready")
    log(f"[load] 模型就绪，用时 {elapsed}s（{identity}）")
    # 与启动期两段共用同一份 `[boot-timing]` schema：`load_ms` 就是 traces.js 的 loadMs，
    # `cold` 区分首次装配（A/B 只该比 cold=1 的那条）与切模型重载。
    log(
        format_boot_timing(
            "model",
            load_ms=to_ms(time.monotonic() - started_mono),
            cold=int(not had_pipeline),
            loader=str(pipeline_spec.get("loader") or ""),
        )
    )
    return pipe, elapsed


def _apply_pipeline_accel(pipe):  # noqa: ANN001, ANN201
    """给 from_pipe 派生的管线应用当前底座的 ``pipeline.accel``（无 spec 时原样返回）。

    惰性派生管线与底座共享 VAE / UNet 组件，但 ``from_pipe`` 返回的是新管线对象：
    VAE 的 tiling/slicing 要重新 set 一次；UNet 的 channels_last / fuse 由策略内部按
    「是否已 fuse」幂等处理（共享 UNet 时不会二次 fuse、不会报错）。旧资产没有 accel 时
    这里直接原样返回，派生管线的行为与改造前逐字一致。
    """
    with STATE_LOCK:
        spec = dict(STATE.pipeline_spec) if isinstance(STATE.pipeline_spec, dict) else None
    if not spec:
        return pipe
    return LOADERS.apply_accel(spec, pipe, log=log)


def ensure_img2img_pipeline():
    """惰性创建图生图管线：复用 STATE.pipe 的组件，不重复加载、不额外占显存。

    首次用到参考图时通过 ``AutoPipelineForImage2Image.from_pipe`` 生成，缓存到
    ``STATE.img2img_pipe``；``release_pipeline()`` 与切换底座时会清空（见该函数）。
    img2img 管线的 ``__call__`` 签名与 txt2img 不同，因此单独缓存 ``img2img_sig_params``。
    """
    with STATE_LOCK:
        pipe = STATE.img2img_pipe
        if pipe is not None:
            return pipe
        base_pipe = STATE.pipe
    if base_pipe is None:
        raise RequestError("图生图需要先加载模型底座")
    from diffusers import AutoPipelineForImage2Image

    log("[load] 首次图生图：从已加载底座复用组件创建 img2img 管线（不额外占显存）")
    try:
        pipe = AutoPipelineForImage2Image.from_pipe(base_pipe)
        # 派生管线复用同一批底座组件：按同一份 pipeline 描述重新应用 accel
        # （VAE tiling/slicing 直接生效；UNet 的 fuse 由策略按已 fuse 状态幂等跳过）。
        pipe = _apply_pipeline_accel(pipe)
    except Exception as exc:
        if _is_oom(exc):
            raise
        raise LoadError(f"图生图管线创建失败：{short(exc)}") from exc
    sig_params = pipe_signature_params(pipe)
    with STATE_LOCK:
        STATE.img2img_pipe = pipe
        STATE.img2img_sig_params = sig_params
    log("[load] 图生图管线就绪")
    return pipe


def ensure_inpaint_pipeline():
    """惰性创建局部重绘管线：复用 STATE.pipe 的组件，不重复加载、不额外占显存。

    首次用到蒙版时通过 ``AutoPipelineForInpainting.from_pipe`` 生成，缓存到
    ``STATE.inpaint_pipe``；``release_pipeline()`` 与切换底座时会清空（见该函数）。
    inpaint 管线的 ``__call__`` 签名与 txt2img / img2img 不同（多 ``mask_image``），
    因此单独缓存 ``inpaint_sig_params``。

    SDXL 家族走 ``StableDiffusionXLInpaintPipeline``：底座 UNet 是 4 通道，diffusers 在
    ``prepare_latents`` 里按 ``unet.config.in_channels`` 自动选 4 通道分支（不拼接 mask /
    masked_image，改为每步把未涂抹区域的原图 latent 混回去），所以不会出现 9 通道 UNet
    才有的维度不匹配，也不需要额外下载 inpaint 专用权重。
    """
    with STATE_LOCK:
        # 专用 inpaint 底座（9 通道）本身就是 inpaint 管线：直接复用，不再 from_pipe 派生。
        if STATE.native_inpaint and STATE.pipe is not None:
            if not STATE.inpaint_sig_params:
                STATE.inpaint_sig_params = set(STATE.sig_params)
            return STATE.pipe
        pipe = STATE.inpaint_pipe
        if pipe is not None:
            return pipe
        base_pipe = STATE.pipe
    if base_pipe is None:
        raise RequestError("局部重绘需要先加载模型底座")
    from diffusers import AutoPipelineForInpainting

    log("[load] 首次局部重绘：从已加载底座复用组件创建 inpaint 管线（不额外占显存）")
    try:
        pipe = AutoPipelineForInpainting.from_pipe(base_pipe)
        # 局部重绘派生管线同样带上同一套 accel（不重复 fuse 共享 UNet）。
        pipe = _apply_pipeline_accel(pipe)
    except Exception as exc:
        if _is_oom(exc):
            raise
        raise LoadError(f"局部重绘管线创建失败：{short(exc)}") from exc
    sig_params = pipe_signature_params(pipe)
    with STATE_LOCK:
        STATE.inpaint_pipe = pipe
        STATE.inpaint_sig_params = sig_params
    log("[load] 局部重绘管线就绪")
    return pipe


def _controlnet_alias_dir(weights: dict) -> str:
    """把 HF 快照整理成 diffusers 可直接加载的目录。

    ProMax 的配置文件名是 ``config_promax.json``，而 ``ControlNetUnionModel`` 固定读
    ``config.json``；权重文件名也不是标准名。这里用轻量符号链接（失败则硬链接）组装
    一个稳定的别名目录，不复制 2.5GB 权重。配置只有 1KB，复制即可。
    """
    from hub_download import hub_snapshot_download

    repo = str(weights.get("repo") or "")
    revision = str(weights.get("revision") or "")
    weight_file = str(weights.get("file") or "")
    config_file = str(weights.get("configFile") or "config_promax.json")
    if not repo or not revision or not weight_file:
        raise LoadError("ControlNet 权重契约缺少 repo / revision / file")
    snapshot = hub_snapshot_download(
        repo,
        allow_patterns=[weight_file, config_file],
        revision=revision,
        log=log,
    )
    source_weight = os.path.join(snapshot, weight_file)
    source_config = os.path.join(snapshot, config_file)
    if not os.path.isfile(source_weight) or not os.path.isfile(source_config):
        raise LoadError(f"ControlNet 权重下载不完整：{repo}@{revision[:12]}")
    alias = os.path.join(tempfile.gettempdir(), "aigc-studio-controlnet", revision)
    os.makedirs(alias, exist_ok=True)
    target_config = os.path.join(alias, "config.json")
    target_weight = os.path.join(alias, "diffusion_pytorch_model.safetensors")
    if not os.path.isfile(target_config):
        shutil.copy2(source_config, target_config)
    if not os.path.exists(target_weight):
        try:
            os.symlink(source_weight, target_weight)
        except OSError:
            try:
                os.link(source_weight, target_weight)
            except OSError as exc:
                raise LoadError(f"ControlNet 权重目录组装失败：{short(exc)}") from exc
    return alias


def ensure_control_pipeline(*, img2img=False):
    """惰性创建 SDXL ControlNet Union 管线：复用底座组件，只额外加载 ControlNet。

    缓存按 ``STATE.base_key`` 失效；与 img2img / inpaint 一样随底座切换、Adapter
    热切换和 ``release_pipeline()`` 一起释放。ControlNet 模型本身按 revision 缓存，
    避免同一底座上下反复启用控制时重复读取 2.5GB 权重。
    """
    with STATE_LOCK:
        pipe = STATE.control_img2img_pipe if img2img else STATE.control_pipe
        base_key = STATE.base_key
        if pipe is not None and STATE.control_pipe_base_key == base_key:
            return pipe
        base_pipe = STATE.pipe
        base_spec = STATE.pipeline_spec if isinstance(STATE.pipeline_spec, dict) else {}
        cpu_offload_effective = bool(STATE.cpu_offload_effective)
        existing_controlnet = STATE.controlnet
        existing_key = STATE.controlnet_key
    if base_pipe is None:
        raise RequestError("ControlNet 需要先加载 SDXL 模型底座")
    if base_spec.get("loader") not in ("sdxl", "sdxl-lora"):
        raise RequestError("ControlNet 仅支持 SDXL 模型")

    from diffusers import ControlNetUnionModel, StableDiffusionXLControlNetUnionPipeline
    if img2img:
        from diffusers import StableDiffusionXLControlNetUnionImg2ImgPipeline
    import torch

    limits = _limit_spec("control")
    weights = limits.get("weights") if isinstance(limits, dict) else None
    weights = weights if isinstance(weights, dict) else {}
    controlnet_key = f"{weights.get('repo')}@{weights.get('revision')}"
    base_unet = getattr(base_pipe, "unet", None)
    base_dtype = getattr(base_unet, "dtype", None)
    dtype = base_dtype if isinstance(base_dtype, torch.dtype) else (
        torch.float16 if torch.cuda.is_available() else torch.float32
    )
    use_cpu_offload = bool(
        cpu_offload_effective
        or base_spec.get("cpuOffload") is True
        or getattr(base_unet, "_hf_hook", None) is not None
    )
    controlnet = existing_controlnet if existing_key == controlnet_key and existing_controlnet is not None else None
    if controlnet is None:
        alias = _controlnet_alias_dir(weights)
        log(f"[load] 首次 ControlNet：加载 {controlnet_key or 'SDXL Union ProMax'}")
        try:
            controlnet = ControlNetUnionModel.from_pretrained(
                alias,
                torch_dtype=dtype,
                local_files_only=True,
                low_cpu_mem_usage=True,
            )
        except Exception as exc:
            if _is_oom(exc):
                raise
            raise LoadError(f"ControlNet Union 权重加载失败：{short(exc)}") from exc
        controlnet.eval()

    if not use_cpu_offload:
        target_device = getattr(base_unet, "device", None) or getattr(base_pipe, "device", None)
        if target_device is not None and getattr(target_device, "type", None) != "meta":
            try:
                to_fn = getattr(controlnet, "to", None)
                if callable(to_fn):
                    controlnet = to_fn(device=target_device, dtype=dtype)
            except Exception as exc:
                if _is_oom(exc):
                    raise
                raise LoadError(f"ControlNet 权重迁移至 {target_device} 失败：{short(exc)}") from exc

    log("[load] 从已加载 SDXL 底座派生 ControlNet 管线（不复制 unet/vae/文本编码器）")
    try:
        from worker.inference.loaders.diffusers import derive_shared_pipeline

        factory = StableDiffusionXLControlNetUnionImg2ImgPipeline if img2img else StableDiffusionXLControlNetUnionPipeline
        pipe = derive_shared_pipeline(factory, base_pipe, controlnet=controlnet)
        # Shared modules cannot own two different Accelerate chains. Rebind the
        # chain when entering another derived pipeline, including cached ones.
        if use_cpu_offload:
            offload = getattr(pipe, "enable_model_cpu_offload", None)
            if callable(offload):
                offload()
        pipe = _apply_pipeline_accel(pipe)
    except Exception as exc:
        if _is_oom(exc):
            raise
        raise LoadError(f"ControlNet 管线创建失败：{short(exc)}") from exc
    sig_params = pipe_signature_params(pipe)
    with STATE_LOCK:
        if img2img:
            STATE.control_img2img_pipe = pipe
            STATE.control_img2img_sig_params = sig_params
        else:
            STATE.control_pipe = pipe
            STATE.control_sig_params = sig_params
        STATE.control_pipe_base_key = base_key
        STATE.controlnet = controlnet
        STATE.controlnet_key = controlnet_key
    log("[load] ControlNet 管线就绪")
    return pipe


# ─────────────────────────────────────────────────────────────────────────────
# 请求校验与生成
# ─────────────────────────────────────────────────────────────────────────────


# `_int_param` / `_VALID_HF_REPO_RE` / `_valid_pipeline_base` 已随请求校验搬到
# worker/transport/validator.py（纯函数，参数边界由 limits_for 注入，无 daemon 全局依赖）。


# `_limit_spec` / `_max_tasks` / `_request_body_limit` 已随契约边界解析搬到
# worker/config.py（那里是 `CONFIG.contract` 的唯一取数点）。本文件按导入块保留同名引用，
# 供 `validate_generate_spec` 等薄包装以 `limits_for=` 注入给纯函数，以及单测按
# `d._limit_spec(...)` 调用。
#
# Batch 3 起没有硬编码兜底表：`_BUILTIN_LIMITS` 就是随源码包分发的 `worker/contract.json`
# 的 limits 段（`_BUILTIN_CONTRACT` 为其全文）。无注入契约时按它取边界，因此默认边界从
# 64–2048 收紧到 256–1536（steps 80→60、cfg 30→20、每批 8→4），属行为变更。


# ─────────────────────────────────────────────────────────────────────────────
# 薄包装：实现在 worker/inference/reference_codec.py 与 worker/transport/validator.py
#
# 为什么留同名包装而不是让调用方直接 import 子模块：`run_task` / `execute_job` 与单测都
# 按 daemon 的模块属性调用（`d.parse_reference_spec`、`mock.patch.object(d, …)`），包装让
# 「实现搬家 + 调用面不变」共存；边界来源仍由 daemon 掌握，用关键字参数注入给纯函数。
# ─────────────────────────────────────────────────────────────────────────────

from worker.inference.reference_codec import (  # noqa: E402
    _coerce_strength as _coerce_strength_impl,
    _open_reference_image as _open_reference_image_impl,
    composite_inpaint_image as composite_inpaint_image_impl,
    decode_mask_image as decode_mask_image_impl,
    decode_reference_image as decode_reference_image_impl,
    decode_reference_images as decode_reference_images_impl,
    decode_control_image as decode_control_image_impl,
    feather_mask_image as feather_mask_image_impl,
    parse_reference_images as parse_reference_images_impl,
    parse_reference_spec as parse_reference_spec_impl,
    parse_control_spec as parse_control_spec_impl,
    parse_upscale_reference as parse_upscale_reference_impl,
)
from worker.inference.game_ops import (  # noqa: E402
    MissingDependencyError,
    estimate_depth as estimate_depth_impl,
    estimate_depth_ldi as estimate_depth_ldi_impl,
    run_birefnet_cutout as run_birefnet_cutout_impl,
    run_chord_pbr as run_chord_pbr_impl,
    run_ic_light as run_ic_light_impl,
    run_marigold_pbr as run_marigold_pbr_impl,
)
from worker.inference.upscale import (  # noqa: E402
    UPSCALE_ID,
    UPSCALE_PIPELINE_SPEC,
    UPSCALE_SCALE,
    load_model as load_upscale_model_impl,
    upscale_image as upscale_image_impl,
    weight_path as upscale_weight_path_impl,
)
from worker.transport.validator import (  # noqa: E402
    MESH3D_PIPELINE_LOADER,
    MESH3D_PAINT_LOADER,
    MESH3D_TOOL,
    SPATIAL3DGS_PIPELINE_LOADER,
    SPATIAL3DGS_TOOL,
    VIDEO_PIPELINE_LOADER,
    VIDEO_TOOL,
    WORKSHOP_PIPELINE_LOADER,
    WORKSHOP_TOOLS,
    build_upscale_task as build_upscale_task_impl,
    build_workshop_task as build_workshop_task_impl,
    parse_mesh3d_reference as parse_mesh3d_reference_impl,
    parse_spatial3dgs_reference as parse_spatial3dgs_reference_impl,
    parse_video_reference as parse_video_reference_impl,
    parse_workshop_reference as parse_workshop_reference_impl,
    validate_generate_spec as validate_generate_spec_impl,
)

# 不加载扩散管线、自带模型句柄与显存收尾的「GPU 算子」：工坊后处理 + 图生 3D + 开源视频。
# 失败归因（可选依赖 / HF 权重）与显存清理对这三类走同一套口径。
# 3D 相关但不生成新几何的 tool（python 的 paint 烘焙）与生成 tool 走同一套
# 失败归因 / 显存收尾口径，因此一起计入 GPU_OP_TOOLS。
MESH3D_PAINT_TOOL = MESH3D_PAINT_LOADER
GPU_OP_TOOLS = (*WORKSHOP_TOOLS, MESH3D_TOOL, MESH3D_PAINT_TOOL, SPATIAL3DGS_TOOL, VIDEO_TOOL)


def _coerce_strength(value, has_mask: bool = False) -> float:  # noqa: ANN001
    """重绘强度归一到 ``contract.limits.strength``：带蒙版时上限取 ``inpaintMax``。"""
    return _coerce_strength_impl(value, limits_for=_limit_spec, has_mask=has_mask)


def _open_reference_image(image_bytes: bytes):  # noqa: ANN202
    """只读参考图头部：校验 PNG/JPEG 与最小长边，返回未 load 的 PIL Image。"""
    return _open_reference_image_impl(image_bytes, limits_for=_limit_spec)


def parse_reference_spec(raw, pipeline_spec: dict) -> dict | None:  # noqa: ANN001
    """提交期校验 job 级参考图与可选蒙版。

    归一成 ``{image_bytes, strength, width, height}``；带蒙版时另含 ``mask_bytes`` /
    ``mask_width`` / ``mask_height``。

    工坊 GPU 后处理（remove-bg / pbr）走同一个 HTTP 分支（``/generate`` 的非 upscale 路径），
    但它的 pipeline 是 daemon 内部的伪 loader：这里按 loader 名分流到工坊源图校验，
    避免让 transport/http_server.py 为两个新 tool 再开一条分支。
    """
    loader = str((pipeline_spec or {}).get("loader") or "") if isinstance(pipeline_spec, dict) else ""
    if loader == WORKSHOP_PIPELINE_LOADER:
        return parse_workshop_reference(raw, pipeline_spec)
    if loader == MESH3D_PIPELINE_LOADER:
        return parse_mesh3d_reference(raw, pipeline_spec)
    if loader == MESH3D_PAINT_LOADER:
        return parse_mesh3d_reference(raw, pipeline_spec)
    if loader == SPATIAL3DGS_PIPELINE_LOADER:
        return parse_spatial3dgs_reference_impl(raw, limits_for=_limit_spec)
    if loader == VIDEO_PIPELINE_LOADER:
        return parse_video_reference(raw, pipeline_spec)
    return parse_reference_spec_impl(
        raw,
        pipeline_spec,
        limits_for=_limit_spec,
        img2img_loaders=SUPPORTED_IMG2IMG_LOADERS,
        inpaint_loaders=SUPPORTED_INPAINT_LOADERS,
    )


def parse_workshop_reference(raw, pipeline_spec: dict) -> dict:  # noqa: ANN001
    """``tool=remove-bg / pbr`` 的源图提交期校验（只读图片头）：``{image_bytes, width, height}``。

    工具名取自伪 pipeline 的 ``base``；边界走 ``limits.workshop.<tool>``（见
    ``worker/transport/validator.py`` 的 ``parse_workshop_reference``）。
    """
    tool = str((pipeline_spec or {}).get("base") or "") if isinstance(pipeline_spec, dict) else ""
    return parse_workshop_reference_impl(raw, tool=tool, limits_for=_limit_spec)


def parse_mesh3d_reference(raw, pipeline_spec: dict) -> dict:  # noqa: ANN001
    """``tool=mesh3d`` 的源图提交期校验：只收带 Alpha 的 PNG，归一回 ``{image_bytes,width,height}``。

    边界走 ``limits.mesh3d``（见 ``worker/transport/validator.py`` 的 ``parse_mesh3d_reference``）。
    """
    return parse_mesh3d_reference_impl(raw, limits_for=_limit_spec)


def parse_video_reference(raw, pipeline_spec: dict) -> dict | None:  # noqa: ANN001
    """``tool=video`` 的可选首帧提交期校验：只读图片头，边界走 ``limits.video``。"""
    _ = pipeline_spec
    return parse_video_reference_impl(raw, limits_for=_limit_spec)


def decode_reference_image(reference: dict, *, max_edge: int | None = None) -> object:
    """执行期完整解码参考图一次：转 RGB，长边超过 ``maxEdge`` 时等比 LANCZOS 缩小。"""
    return decode_reference_image_impl(reference, limits_for=_limit_spec, max_edge=max_edge)


def parse_reference_images(raw, pipeline_spec: dict):  # noqa: ANN001
    """提交期校验 job 级原生参考图列表（``referenceImages``，阶段十五 Phase C1）。

    只读图片头：调用方给 loader 白名单，daemon 依此拒绝非支持模型；与 ``reference`` 的
    互斥在 ``validate_generate_spec`` 里拦截。归一回 ``{"items": [...]}`` 或 None。
    """
    return parse_reference_images_impl(
        raw, pipeline_spec, limits_for=_limit_spec, reference_loaders=SUPPORTED_REFERENCE_LOADERS
    )


def parse_control_spec(raw) -> dict | None:  # noqa: ANN001
    """提交期校验 SDXL ControlNet Union 控制图；归一回含 ``image_bytes`` 的 job 级对象。"""
    return parse_control_spec_impl(raw, limits_for=_limit_spec)


def decode_control_image(control: dict):  # noqa: ANN201
    """执行期完整解码 ControlNet 控制图一次（整批共用）。"""
    return decode_control_image_impl(control, limits_for=_limit_spec)


def decode_reference_images(reference_images):  # noqa: ANN001, ANN201
    """执行期把原生参考图列表完整解码一次（逐张转 RGB、长边超 ``maxEdge`` 等比缩小）。"""
    return decode_reference_images_impl(reference_images, limits_for=_limit_spec)


def decode_mask_image(mask: dict, size: tuple[int, int]) -> object:
    """执行期完整解码蒙版一次：转灰度 ``'L'``、对齐参考图宽高并校验不是空蒙版。"""
    return decode_mask_image_impl(mask, size=size, limits_for=_limit_spec)


def feather_mask_image(mask, coverage=None):  # noqa: ANN001, ANN201
    """把二值蒙版做「外扩 + 羽化」：半径按蒙版覆盖率自适应，硬边会留下可见接缝。"""
    return feather_mask_image_impl(mask, coverage=coverage)


def composite_inpaint_image(generated, original, mask):  # noqa: ANN001, ANN201
    """按羽化蒙版把生成图与原图合成：白区取生成结果，黑区保留原图像素。"""
    return composite_inpaint_image_impl(generated, original, mask)


def upscale_weight_path() -> str:
    """超分权重落盘路径：工作目录下 ``sr/RealESRGAN_x2plus.pth``。

    ``CONFIG.work_dir`` 为空时用进程 cwd（Kaggle 是 /kaggle/working、Colab 由 Host 注入
    /content）；不写 HF cache、不需要 Dataset 挂载。
    """
    return upscale_weight_path_impl(CONFIG.work_dir)


def load_upscale_model(weight_path: str):  # noqa: ANN201
    """校验/下载权重并构造 RRDBNet(x2)；失败抛 ``LoadError``（job 收敛为 load_failed）。"""
    return load_upscale_model_impl(weight_path, log=log)


def upscale_image(model, image):  # noqa: ANN001, ANN201
    """对一张 PIL 图做 x2 超分，返回新图（实现在 worker/inference/upscale.py）。"""
    return upscale_image_impl(model, image, log=log)


def parse_upscale_reference(raw) -> dict:  # noqa: ANN001
    """``tool=upscale`` 的源图提交期校验（只读图片头）：返回 ``{image_bytes, width, height}``。"""
    return parse_upscale_reference_impl(raw, limits_for=_limit_spec)


def build_upscale_task(width: int, height: int) -> dict:
    """``tool=upscale`` 的执行任务：prompt 空 / steps=cfg=0 / 宽高取源图实际尺寸。"""
    return build_upscale_task_impl(width, height, limits_for=_limit_spec)


def build_workshop_task(width: int, height: int, steps: int = 0) -> dict:
    """``tool=remove-bg / pbr`` 的执行任务：prompt 空 / cfg=0 / 宽高取源图实际尺寸。"""
    return build_workshop_task_impl(width, height, steps=steps, limits_for=_limit_spec)


def validate_generate_spec(spec) -> tuple[dict, str, list[dict], str]:  # noqa: ANN001
    """把请求体归一成 ``(pipeline_spec, model_id, tasks, tool)``（tool 缺省 generate）。

    ``tool=upscale`` 时 pipeline / model_id 是 daemon 内部合成值、tasks 为空列表，源图头
    校验通过后由 HTTP 层用 ``build_upscale_task`` 补 1 条任务（宽高要等解码图片头才知道）。
    """
    return validate_generate_spec_impl(
        spec,
        limits_for=_limit_spec,
        max_tasks=_max_tasks(),
        supported_loaders=SUPPORTED_LOADERS,
        supported_img2img_loaders=SUPPORTED_IMG2IMG_LOADERS,
        upscale_pipeline=UPSCALE_PIPELINE_SPEC,
        upscale_model_id=UPSCALE_ID,
    )


def _encode_png(image) -> bytes:  # noqa: ANN001
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _sync_cuda() -> None:
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.synchronize()
    except Exception:
        pass


def _available_vram_gb() -> float | None:
    try:
        import torch

        if torch.cuda.is_available():
            props = torch.cuda.get_device_properties(0)
            return float(props.total_memory) / (1024**3)
    except Exception:
        pass
    return None


def _build_attribution_collector(target_pipe, task: dict, width: int, height: int):  # noqa: ANN001
    """按模型架构与显存安全阈值创建白盒归因收集器（SDXL → DAAM，FLUX/SD3 → ConceptAttention）。"""
    if not (task.get("return_attribution") or task.get("returnAttribution")):
        return None
    from worker.attribution import should_disable_for_vram
    from worker.attribution.concept_attn_hook import ConceptAttentionCollector
    from worker.attribution.daam_hook import DaamAttributionCollector

    vram_gb = _available_vram_gb()
    if should_disable_for_vram(width, height, vram_gb):
        log(
            f"[gen] attribution {task.get('name', '01')} 已因高分显存保护跳过"
            f"（{width}x{height}, vram={vram_gb if vram_gb is not None else 'n/a'}GB）"
        )
        return None
    total_steps = int(task.get("steps") or 1)
    prompt = str(task.get("prompt") or "")
    if getattr(target_pipe, "unet", None) is not None:
        return DaamAttributionCollector(
            target_pipe,
            prompt,
            total_steps=total_steps,
            width=width,
            height=height,
        )
    if getattr(target_pipe, "transformer", None) is not None:
        return ConceptAttentionCollector(
            target_pipe,
            prompt,
            total_steps=total_steps,
            width=width,
            height=height,
        )
    return None


def _latent_cache_dir() -> str:
    """潜变量快照的落盘目录（M5.2）。

    跟着 ``CONFIG.work_dir`` 走而不是写死临时目录：Kaggle / Colab 的 ``work_dir`` 是
    持久挂载，快照能在同一次会话的多次 RPC 之间存活；没有 ``work_dir`` 时退回系统临时
    目录，容器退出即丢（快照本来也只是诊断产物）。
    """
    root = str(CONFIG.work_dir or "").strip() or tempfile.gettempdir()
    return os.path.join(root, "attribution-latents")


class _LatentProbe:
    """生图期按目标步抓取 `x_t`，供后续 `attribution_delta` 做单步因果差分。

    抓取是**旁路**的：张量只做一次 CPU 拷贝，落盘失败也只记日志——快照是诊断产物，
    绝不能因为它让整张图失败。``latents`` 是活缓冲区，必须 detach + 深拷贝，
    否则采样器下一步原地写会改掉已抓的值。
    """

    def __init__(self, *, cache_dir: str, job_hint: str, task_index: int, total_steps: int) -> None:
        from worker.attribution.causal_delta import probe_steps

        self._cache_dir = cache_dir
        self._job_hint = job_hint
        self._task_index = int(task_index)
        self._total_steps = max(1, int(total_steps))
        self._targets = probe_steps(self._total_steps)
        self._records: list[dict] = []
        self._seen: set[int] = set()

    def on_step(self, step_index: int, timestep, latents) -> None:  # noqa: ANN001
        """回调入口：只保留目标步，且同一步只抓一次。"""
        if latents is None or not self._targets:
            return
        try:
            index = int(step_index)
        except (TypeError, ValueError):
            return
        if index not in self._targets or index in self._seen:
            return
        try:
            # sigma 用在后续单步前向的 timestep 上：这里存的是**同一个**调度器时刻，
            # 换成"用步号反推"会在自定义 scheduler 上直接对不上。
            sigma = float(timestep.item()) if hasattr(timestep, "item") else float(timestep or 0.0)
        except (TypeError, ValueError):
            sigma = 0.0
        try:
            snapshot = latents.detach().to("cpu").clone()
        except Exception as exc:  # noqa: BLE001 - 抓不到快照就退化成"没有快照"
            log(f"[attr] 潜变量快照抓取失败，已跳过：{short(exc)}")
            return
        self._seen.add(index)
        self._records.append({"step": index, "sigma": sigma, "tensor": snapshot})

    def save(self) -> dict | None:
        """保存并返回元数据；没有快照或保存失败时返回 None。

        零落盘时写进程内 LRU，返回 ``{latentsKey, steps}``；磁盘模式返回
        ``{latentsPath, steps}``。两者只差一个键名，宿主侧本来就只透传 jobId。
        """
        if not self._records:
            return None
        from worker.infra.ephemeral import zero_disk_enabled

        try:
            if zero_disk_enabled():
                from worker.attribution.causal_delta import (
                    memoize_probe_latents,
                    probe_latent_key,
                )

                key = memoize_probe_latents(
                    probe_latent_key(self._job_hint, self._task_index), self._records
                )
                pruned = 0
            else:
                from worker.attribution.causal_delta import (
                    prune_probe_latents,
                    probe_latent_path,
                    save_probe_latents,
                )

                path = probe_latent_path(self._cache_dir, self._job_hint, self._task_index)
                save_probe_latents(path, self._records)
                pruned = prune_probe_latents(self._cache_dir)
        except Exception as exc:  # noqa: BLE001 - 诊断产物失败不影响出图
            log(f"[attr] 潜变量快照保存失败，已跳过：{short(exc)}")
            return None
        finally:
            self._records = []
        if pruned:
            log(f"[attr] 已清理 {pruned} 份过期潜变量快照")
        if zero_disk_enabled():
            return {"key": key, "steps": sorted(self._seen)}
        return {"path": str(path), "steps": sorted(self._seen)}


def _build_latent_probe(task: dict, *, job_hint: str, task_index: int) -> _LatentProbe | None:
    """按任务的 ``probe_latents`` 开关创建快照收集器（未开启返回 None）。"""
    if not (task.get("probe_latents") or task.get("probeLatents")):
        return None
    total_steps = int(task.get("steps") or 0)
    if total_steps <= 0:
        return None
    return _LatentProbe(
        cache_dir=_latent_cache_dir(),
        job_hint=job_hint,
        task_index=task_index,
        total_steps=total_steps,
    )


def run_task(  # noqa: ANN001
    pipe,
    task: dict,
    reference_image=None,
    reference_strength=None,
    mask_image=None,
    reference_images=None,
    control_image=None,
    control_mode=None,
    control_strength=None,
    control_end=None,
    control_invert=None,
    on_step=None,
    on_preview=None,
    cancel_check=None,
) -> dict:
    """执行单个出图任务，返回与旧 ``/generate`` 完全一致的 results 项。

    ``width`` / ``height`` 一律回传 **实际出图尺寸**（PIL ``image.size``），不是请求值：
    anima 运行时会把宽高向下取整到 16 的倍数（如 648 → 640），其它 loader 也可能在内部
    做对齐；Host 的 meta.json 与图片尺寸必须一致。

    ``reference_image`` 非空时走图生图分支（M3）：用惰性复用的 img2img 管线与它自己的
    ``__call__`` 签名过滤参数，不再传 width / height（出图尺寸跟随参考图）。
    ``mask_image`` 非空时再走局部重绘分支（Inpaint）：换成惰性复用的 inpaint 管线，
    参数为 ``image`` + ``mask_image`` + ``strength``；宽高显式取参考图实际送入模型的尺寸
    并按 8 对齐（不支持 width/height 的管线由 ``filter_call_kwargs`` 丢弃）。专用 9 通道
    inpaint 模型在非正方形参考图下若按缺省方形推理，出图再被 composite 拉回会畸变。
    ``reference_images`` 非空时走原生参考生图分支（阶段十五 Phase C1）：直接用已加载的
    基础管线，把解码后的 PIL 列表作为 ``image=`` 传入，**不使用 from_pipe、不吃 strength、
    宽高严格取请求值**（模型把参考图当条件而不是画布，出图尺寸由 width/height 决定）。
    """
    def _check_cancelled() -> None:
        if cancel_check is not None and cancel_check():
            raise JobCancelled()

    _check_cancelled()

    # 具体设备要等 pipeline 选好后再定（device_map 下可能是 cpu），这里先占位。
    generator = None
    use_reference = reference_image is not None
    use_inpaint = use_reference and mask_image is not None
    use_reference_images = reference_images is not None
    use_control = control_image is not None
    if mask_image is not None and reference_image is None:
        # 防御性约束：蒙版脱离参考图无法定位重绘区域；execute_job 不会构造这种组合。
        raise RequestError("局部重绘必须同时提供参考图")
    if use_reference_images and (use_reference or use_inpaint):
        # 防御性约束：单图垫图 / 局部重绘与原生参考生图是两条互斥路径（提交期已拦）。
        raise RequestError("原生参考生图与图生图 / 局部重绘不能同时使用")
    if use_control and (use_inpaint or use_reference_images):
        raise RequestError("ControlNet 与局部重绘 / 原生参考图不能同时使用")
    with STATE_LOCK:
        native_inpaint = bool(STATE.native_inpaint)
    if native_inpaint and not use_inpaint:
        # 专用 inpaint 底座不能文生图 / 纯图生图：少了蒙版就没有可重绘的区域。
        raise RequestError("该模型只支持局部重绘（需要参考图与蒙版），不能文生图或纯图生图")
    import torch
    if use_control:
        target_pipe = ensure_control_pipeline(img2img=True) if use_reference else ensure_control_pipeline()
        with STATE_LOCK:
            sig = set(STATE.control_img2img_sig_params if use_reference else STATE.control_sig_params)
        strength = refinement_strength(task["steps"], _coerce_strength(reference_strength)) if use_reference else None
        effective_steps = img2img_steps(task["steps"], strength) if strength is not None else int(task["steps"])
        requested_control_end = float(control_end if control_end is not None else 0.8)
        effective_control_end = control_guidance_end(requested_control_end, effective_steps)
        if use_reference:
            assert reference_image is not None
            call_width, call_height = reference_image.size
        else:
            call_width, call_height = task["width"], task["height"]
        call_kwargs = {
            "prompt": task["prompt"],
            "control_image": [control_image],
            "control_mode": [int(control_mode or 0)],
            "controlnet_conditioning_scale": float(control_strength if control_strength is not None else 0.75),
            "control_guidance_start": 0.0,
            "control_guidance_end": effective_control_end,
            "num_inference_steps": task["steps"],
            "guidance_scale": task["cfg"],
            "width": call_width,
            "height": call_height,
            "generator": generator,
        }
        if use_reference:
            call_kwargs.update({"image": reference_image, "strength": strength})
    elif use_inpaint:
        target_pipe = ensure_inpaint_pipeline()
        with STATE_LOCK:
            sig = set(STATE.inpaint_sig_params)
        strength = _coerce_strength(reference_strength, has_mask=True)
        # 参考图实际送入模型的尺寸（执行期可能已缩到 maxEdge）：对齐到 8 的倍数再显式
        # 下传，让专用 inpaint 模型按参考图比例推理；composite 兜底保持不变（尺寸不一致
        # 时仍会把生成图缩放回参考图尺寸）。
        assert reference_image is not None
        ref_width, ref_height = reference_image.size
        call_kwargs = {
            "prompt": task["prompt"],
            "image": reference_image,
            "mask_image": mask_image,
            "strength": strength,
            "width": int(ref_width) // 8 * 8,
            "height": int(ref_height) // 8 * 8,
            "num_inference_steps": task["steps"],
            "guidance_scale": task["cfg"],
            "generator": generator,
        }
    elif use_reference:
        target_pipe = ensure_img2img_pipeline()
        with STATE_LOCK:
            sig = set(STATE.img2img_sig_params)
        strength = refinement_strength(task["steps"], _coerce_strength(reference_strength))
        call_kwargs = {
            "prompt": task["prompt"],
            "image": reference_image,
            "strength": strength,
            "num_inference_steps": task["steps"],
            "guidance_scale": task["cfg"],
            "generator": generator,
        }
    elif use_reference_images:
        # 原生参考生图（Phase C1）：基础管线直接接收 image=[PIL...] 条件；
        # 宽高显式取请求值（任务级 width/height），出图尺寸不跟随参考图。
        target_pipe = pipe
        with STATE_LOCK:
            sig = set(STATE.sig_params)
        call_kwargs = {
            "prompt": task["prompt"],
            "image": list(reference_images),
            "num_inference_steps": task["steps"],
            "guidance_scale": task["cfg"],
            "width": task["width"],
            "height": task["height"],
            "generator": generator,
        }
    else:
        target_pipe = pipe
        with STATE_LOCK:
            sig = set(STATE.sig_params)
        call_kwargs = {
            "prompt": task["prompt"],
            "num_inference_steps": task["steps"],
            "guidance_scale": task["cfg"],
            "width": task["width"],
            "height": task["height"],
            "generator": generator,
        }
    actual_steps = img2img_steps(task["steps"], float(strength)) if use_reference and strength is not None else int(task["steps"])
    with STATE_LOCK:
        offload_active = STATE.cpu_offload_effective
    shared_unet = getattr(target_pipe, "unet", None)
    if shared_unet is not None and offload_active and callable(getattr(target_pipe, "enable_model_cpu_offload", None)):
        import weakref

        owner_ref = getattr(shared_unet, "_imagen_offload_owner", None)
        if not isinstance(owner_ref, weakref.ReferenceType) or owner_ref() is not target_pipe:
            target_pipe.enable_model_cpu_offload()
            shared_unet._imagen_offload_owner = weakref.ref(target_pipe)
    guard_width, guard_height = (
        reference_image.size if reference_image is not None else (task["width"], task["height"])
    )
    quant_accel.enable_high_resolution_vae_guard(
        target_pipe,
        guard_width,
        guard_height,
        log=log,
    )
    # Phase 3: on 12-20GB cards, combine FP8 storage/BF16-or-FP16 compute with
    # the block-level group offload selected by the loader. This is request
    # gated so 1K generation keeps the original full-precision path.
    with STATE_LOCK:
        active_pipeline_spec = (
            dict(STATE.pipeline_spec)
            if isinstance(STATE.pipeline_spec, dict)
            else None
        )
    quant_accel.enable_high_resolution_weight_guard(
        target_pipe,
        guard_width,
        guard_height,
        pipeline_spec=active_pipeline_spec,
        log=log,
    )
    # 随机数生成器必须与 pipeline 实际执行设备一致：device_map 分层装载（Flux.2）时
    # 执行设备可能是 cpu，用 cuda generator 会报 "Cannot generate a cpu tensor from a generator of type cuda"。
    try:
        execution_device = str(target_pipe._execution_device)
    except Exception:  # noqa: BLE001 - 拿不到就按 cuda 可用性回退
        execution_device = "cuda" if torch.cuda.is_available() else "cpu"
    generator_device = execution_device if execution_device.startswith("cuda") else "cpu"
    generator = torch.Generator(device=generator_device).manual_seed(task["seed"])
    call_kwargs["generator"] = generator

    attribution_collector = _build_attribution_collector(
        target_pipe, task, guard_width, guard_height
    )
    latent_probe = _build_latent_probe(
        task,
        job_hint=str(task.get("job_id") or task.get("name") or "task"),
        task_index=int(task.get("task_index") or 0),
    )

    # 扩散步数进度（协议 v2）：按 __call__ 签名选择新/旧回调钩子，不支持的管线静默跳过。
    #  - callback_on_step_end(pipe, step_index, timestep, callback_kwargs) → 返回 callback_kwargs；
    #  - callback(step_index, timestep, latents) 是旧版签名，只在没有新钩子时使用。
    # step_index 从 0 开始，对外统一报「已完成步数」（+1）。
    if (
        on_step is not None
        or on_preview is not None
        or attribution_collector is not None
        or latent_probe is not None
        or cancel_check is not None
    ) and task.get("steps"):
        total_steps = actual_steps

        def report(step_index, latents, timestep):
            step = int(step_index) + 1
            if latent_probe is not None:
                # step_index 是 0 基的采样步号，与 probe_steps 的目标索引同一坐标系。
                latent_probe.on_step(step_index, timestep, latents)
            if on_step is not None:
                on_step(step, total_steps)
            if on_preview is not None:
                on_preview(target_pipe, latents, step, total_steps)

        def _step_end(_pipe, step_index, _timestep, callback_kwargs):  # noqa: ANN001
            if cancel_check is not None and cancel_check():
                # 通知 diffusers 在下一步停止，同时抛出内部取消异常直接跳出采样；
                # 这样跳过后续步数与 VAE 解码，不会把残缺图编码/落盘。
                try:
                    _pipe._interrupt = True
                except Exception:  # noqa: BLE001
                    pass
                raise JobCancelled()
            try:
                if attribution_collector is not None:
                    attribution_collector.on_step_end(
                        _pipe, step_index, _timestep, callback_kwargs
                    )
                report(step_index, callback_kwargs.get("latents"), _timestep)
            except Exception:
                pass
            return callback_kwargs

        def _step_legacy(step_index, _timestep, _latents):  # noqa: ANN001
            if cancel_check is not None and cancel_check():
                try:
                    target_pipe._interrupt = True
                except Exception:  # noqa: BLE001
                    pass
                raise JobCancelled()
            try:
                if attribution_collector is not None:
                    attribution_collector.on_step_end(
                        target_pipe, step_index, _timestep, None
                    )
                report(step_index, _latents, _timestep)
            except Exception:
                pass

        if "callback_on_step_end" in sig:
            call_kwargs["callback_on_step_end"] = _step_end
        elif "callback" in sig:
            call_kwargs["callback"] = _step_legacy

    # 只有底座支持 negative_prompt 且 CFG > 0 时才有意义（Lightning 的 cfg=0 会被忽略）。
    call_kwargs = filter_call_kwargs(
        call_kwargs,
        sig,
        negative_prompt=task["negative_prompt"],
        cfg=task["cfg"],
    )

    if use_control:
        source = getattr(control_image, "_imagen_source_size", control_image.size)
        log(
            f"[gen] control {task['name']} mode={control_mode} strength={control_strength} "
            f"end={control_end} seed={task['seed']} {task['width']}x{task['height']} "
            f"control={source[0]}x{source[1]}"
        )
    elif use_inpaint:
        assert reference_image is not None
        source = getattr(reference_image, "_imagen_source_size", reference_image.size)
        mask_source = getattr(mask_image, "_imagen_source_size", mask_image.size)
        log(
            f"[gen] inpaint {task['name']} strength={strength} seed={task['seed']} "
            f"steps={task['steps']} cfg={task['cfg']} promptLen={len(task['prompt'])} "
            f"kw={','.join(sorted(call_kwargs))}"
        )
        if "prompt" not in call_kwargs:
            log("[gen] WARN inpaint 调用的 kwargs 缺少 prompt（__call__ 签名过滤异常）")
        log(
            f"[gen] inpaint 参考图 {source[0]}x{source[1]} → "
            f"{reference_image.size[0]}x{reference_image.size[1]}"
        )
        if mask_image.size != tuple(mask_source):
            log(
                f"[gen] inpaint 蒙版 {mask_source[0]}x{mask_source[1]} → "
                f"{mask_image.size[0]}x{mask_image.size[1]}（最近邻对齐参考图）"
            )
    elif use_reference:
        source = getattr(reference_image, "_imagen_source_size", reference_image.size)
        log(
            f"[gen] img2img {task['name']} strength={strength} seed={task['seed']} "
            f"steps={task['steps']} cfg={task['cfg']}"
        )
        log(
            f"[gen] img2img 参考图 {source[0]}x{source[1]} → "
            f"{reference_image.size[0]}x{reference_image.size[1]}"
        )
    elif use_reference_images:
        # 原生参考生图：参考图只作为图像条件，输出宽高由请求决定（不跟随参考图）。
        log(
            f"[gen] reference {task['name']} images={len(reference_images)} seed={task['seed']} "
            f"{task['width']}x{task['height']} steps={task['steps']} cfg={task['cfg']} "
            f"kw={','.join(sorted(call_kwargs))}"
        )
        for index, reference in enumerate(reference_images, start=1):
            source = getattr(reference, "_imagen_source_size", reference.size)
            log(
                f"[gen] reference 参考图 {index} {source[0]}x{source[1]} → "
                f"{reference.size[0]}x{reference.size[1]}"
            )
    else:
        log(
            f"[gen] {task['name']} seed={task['seed']} {task['width']}x{task['height']} "
            f"steps={task['steps']} cfg={task['cfg']}"
        )
    started = time.time()
    _check_cancelled()
    if attribution_collector is not None:
        with attribution_collector:
            generated = target_pipe(**call_kwargs).images[0]
    else:
        generated = target_pipe(**call_kwargs).images[0]
    _check_cancelled()
    image = generated
    if use_inpaint:
        # 4 通道 inpaint 路径会把整张图过一遍 VAE，未涂抹区也有 1~2/255 的往返噪声；
        # 这里按羽化蒙版做像素级合成，保证保留区真的不变、边界过渡自然。
        try:
            image = composite_inpaint_image(generated, reference_image, mask_image)
        except Exception as exc:  # noqa: BLE001 - 合成失败退回生成结果，不影响出图
            log(f"[gen] inpaint {task['name']} 合成失败，使用生成结果：{short(exc)}")
            image = generated
        if image is not generated:
            close_fn = getattr(generated, "close", None)
            if callable(close_fn):
                try:
                    close_fn()
                except Exception:  # pragma: no cover
                    pass
            log(f"[gen] inpaint {task['name']} 已按蒙版合成：未涂抹区域保留原图像素")
    try:
        _check_cancelled()
        _sync_cuda()
        seconds = round(time.time() - started, 2)
        png = _encode_png(image)
        width, height = image.size
    finally:
        close_fn = getattr(image, "close", None)
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                pass
    if use_reference:
        expected = (reference_image.size[0], reference_image.size[1])
        if (width, height) != expected:
            log(f"[gen] {task['name']} 实际出图 {width}x{height}（参考图 {expected[0]}x{expected[1]}）")
    elif (width, height) != (task["width"], task["height"]):
        log(f"[gen] {task['name']} 实际出图 {width}x{height}（请求 {task['width']}x{task['height']}）")
    log(f"[gen] {task['name']} 完成，{seconds}s，{len(png)} 字节")
    result = {
        "name": task["name"],
        "seed": task["seed"],
        "seconds": seconds,
        "width": int(width),
        "height": int(height),
        "steps": task["steps"],
        "cfg": task["cfg"],
        "png_bytes": len(png),
        "image_b64": base64.b64encode(png).decode("ascii"),
    }
    if use_control:
        source = getattr(control_image, "_imagen_source_size", getattr(control_image, "size", (0, 0)))
        result.update({
            "control": True,
            "controlMode": int(control_mode or 0),
            "controlStrength": float(control_strength if control_strength is not None else 0.75),
            "controlEnd": effective_control_end,
            "controlEndRequested": requested_control_end,
            "controlImg2img": use_reference,
            "controlInvert": bool(control_invert),
            "controlWidth": int(source[0]),
            "controlHeight": int(source[1]),
        })
    if use_reference:
        # 图生图额外字段：strength 与缩放后实际送入模型的参考图尺寸（Host 可记录/透传；
        # 文生图 results 结构与改造前完全一致，不含这些键）。
        result["strength"] = strength
        result["referenceWidth"] = int(reference_image.size[0])
        result["referenceHeight"] = int(reference_image.size[1])
        result["effectiveSteps"] = actual_steps
    if use_inpaint:
        # 局部重绘再补三个标记：inpaint=true 让 Host 记 meta，maskWidth/maskHeight 是
        # 客户端导出的蒙版原始尺寸（执行期可能已被最近邻缩放到参考图宽高，便于排障）。
        mask_source = getattr(mask_image, "_imagen_source_size", mask_image.size)
        result["inpaint"] = True
        result["maskWidth"] = int(mask_source[0])
        result["maskHeight"] = int(mask_source[1])
    if attribution_collector is not None:
        try:
            sidecar_bytes = attribution_collector.export_sidecar()
            if sidecar_bytes:
                result["attribution_gz_b64"] = base64.b64encode(sidecar_bytes).decode("ascii")
        except Exception as exc:  # noqa: BLE001 - 归因导出失败不影响出图
            log(f"[gen] attribution {task['name']} 导出失败，已跳过：{short(exc)}")
    if latent_probe is not None:
        # 快照只是诊断产物：保存失败已经记过日志，这里拿不到结果就不写键，
        # 宿主看到既没有 latentsKey 也没有 latentsPath，就知道后续不该发起 attribution_delta。
        saved = latent_probe.save()
        if saved is not None:
            if "key" in saved:
                result["latentsKey"] = saved["key"]
            else:
                result["latentsPath"] = saved["path"]
            result["latentsSteps"] = saved["steps"]
    return result


def run_hires_fix_task(
    pipe,
    task: dict,
    plan: dict,
    *,
    reference_image=None,  # noqa: ANN001
    on_step=None,  # noqa: ANN001
    on_preview=None,  # noqa: ANN001
    cancel_check=None,  # noqa: ANN001
) -> dict:
    """Run composition at the model-safe size, then low-strength img2img refinement.

    The requested task width/height are final dimensions. Stage 1 uses the
    normalized ``baseWidth/baseHeight``; Lanczos bridges to the exact final
    canvas; stage 2 either refines the whole image or overlapping 1024px tiles.
    Only the final image is returned.
    """
    from PIL import Image

    def image_from_result(result):  # noqa: ANN001, ANN202
        encoded = result.get("image_b64") if isinstance(result, dict) else None
        if not encoded:
            raise RuntimeError("Hires Fix 子阶段没有返回图片")
        image = Image.open(io.BytesIO(base64.b64decode(encoded)))
        try:
            image.load()
            return image.convert("RGB")
        finally:
            image.close()

    total_started = time.time()
    if cancel_check is not None and cancel_check():
        raise JobCancelled()
    tiled = plan.get("tiledActive") is True
    strength = refinement_strength(int(task["steps"]), float(plan["strength"]))
    overlap = int(plan.get("tileOverlap") or 128)
    tile_size = int(plan.get("tileSize") or 1024)
    planned_boxes = (
        hires_fix_runtime.tile_regions(
            int(task["width"]),
            int(task["height"]),
            tile_size=tile_size,
            overlap=overlap,
        )
        if tiled
        else None
    )
    tile_count = len(planned_boxes) if planned_boxes is not None else 1
    base_steps = max(1, int(task.get("steps") or 1))
    stage1_budget = 0 if reference_image is not None else base_steps
    tile_budget = img2img_steps(base_steps, strength)
    grand_total_steps = max(1, stage1_budget + tile_count * tile_budget)
    last_reported_step = 0
    if on_step is not None:
        on_step(0, grand_total_steps)

    def make_stage_step_cb(offset: int, budget: int):
        if on_step is None:
            return None

        def _cb(step, total):  # noqa: ANN001, ANN202
            nonlocal last_reported_step
            sub_total = max(1, int(total or budget))
            ratio = max(0.0, min(1.0, float(step) / float(sub_total)))
            mapped = min(grand_total_steps, offset + int(round(ratio * budget)))
            if mapped >= last_reported_step:
                last_reported_step = mapped
                on_step(mapped, grand_total_steps)

        return _cb

    base_task = {
        **task,
        "width": int(plan["baseWidth"]),
        "height": int(plan["baseHeight"]),
    }
    if reference_image is not None:
        log(
            f"[hires] {task['name']} 单图精修 "
            f"{reference_image.size[0]}x{reference_image.size[1]} "
            f"→ {task['width']}x{task['height']}"
        )
        stage1_seconds = 0.0
        bridge_source = reference_image.convert("RGB")
    else:
        log(
            f"[hires] {task['name']} 阶段 1 构图 "
            f"{base_task['width']}x{base_task['height']} "
            f"→ 最终 {task['width']}x{task['height']}"
        )
        stage1_started = time.time()
        stage1 = run_task(
            pipe,
            base_task,
            on_step=make_stage_step_cb(0, stage1_budget),
            cancel_check=cancel_check,
            **({"on_preview": on_preview} if on_preview is not None else {}),
        )
        stage1_seconds = round(time.time() - stage1_started, 2)
        bridge_source = image_from_result(stage1)
    final_image = bridge_source.resize(
        (int(task["width"]), int(task["height"])),
        Image.Resampling.LANCZOS,
    )
    bridge_source.close()
    final_width, final_height = final_image.size
    stage2_started = time.time()
    try:
        if tiled:
            boxes = planned_boxes or hires_fix_runtime.tile_regions(
                final_width,
                final_height,
                tile_size=tile_size,
                overlap=overlap,
            )
            tile_count = len(boxes)
            accumulator = hires_fix_runtime.TileBlendAccumulator(
                final_width,
                final_height,
                overlap=overlap,
            )
            for tile_index, box in enumerate(boxes, start=1):
                if cancel_check is not None and cancel_check():
                    raise JobCancelled()
                # Crop from the unmodified Lanczos bridge so overlapping bands
                # are never refined twice or tinted by earlier tiles.
                source_tile = final_image.crop(box)
                tile_width, tile_height = source_tile.size
                tile_task = {
                    **task,
                    "name": f"{task['name']}-tile-{tile_index:02d}",
                    "seed": (int(task["seed"]) + tile_index) % 2_147_483_647,
                    "width": tile_width,
                    "height": tile_height,
                }
                tile_offset = stage1_budget + (tile_index - 1) * tile_budget
                refined_result = run_task(
                    pipe,
                    tile_task,
                    reference_image=source_tile,
                    reference_strength=strength,
                    on_step=make_stage_step_cb(tile_offset, tile_budget),
                    cancel_check=cancel_check,
                )
                refined_tile = image_from_result(refined_result)
                try:
                    accumulator.add(refined_tile, box)
                finally:
                    refined_tile.close()
                    source_tile.close()
                free_cuda_cache()
                log(f"[hires] {task['name']} 分块 {tile_index}/{tile_count} 完成")
            blended = accumulator.finalize(fallback=final_image)
            final_image.close()
            final_image = blended
        else:
            refined_result = run_task(
                pipe,
                task,
                reference_image=final_image,
                reference_strength=strength,
                on_step=make_stage_step_cb(stage1_budget, tile_budget),
                cancel_check=cancel_check,
                **({"on_preview": on_preview} if on_preview is not None else {}),
            )
            refined = image_from_result(refined_result)
            final_image.close()
            final_image = refined
        _sync_cuda()
        stage2_seconds = round(time.time() - stage2_started, 2)
        png = _encode_png(final_image)
        width, height = final_image.size
    finally:
        close_fn = getattr(final_image, "close", None)
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                pass
    seconds = round(time.time() - total_started, 2)
    if on_step is not None:
        on_step(grand_total_steps, grand_total_steps)
    log(
        f"[hires] {task['name']} 完成，{seconds}s，"
        f"tiled={str(tiled).lower()} tiles={tile_count}"
    )
    return {
        "name": task["name"],
        "seed": task["seed"],
        "seconds": seconds,
        "width": int(width),
        "height": int(height),
        "steps": task["steps"],
        "cfg": task["cfg"],
        "png_bytes": len(png),
        "image_b64": base64.b64encode(png).decode("ascii"),
        "hiresFix": {
            "scale": float(plan["scale"]),
            "strength": strength,
            "requestedStrength": float(plan["strength"]),
            "stage1Steps": stage1_budget,
            "stage2Steps": tile_budget,
            "totalSteps": grand_total_steps,
            "tiled": bool(tiled),
            "tiledMode": plan["tiled"],
            "tileSize": int(plan.get("tileSize") or 1024),
            "tileOverlap": int(plan.get("tileOverlap") or 128),
            "tileCount": int(tile_count),
            "baseWidth": int(base_task["width"]),
            "baseHeight": int(base_task["height"]),
            "finalWidth": int(width),
            "finalHeight": int(height),
            "stage1Seconds": stage1_seconds,
            "stage2Seconds": stage2_seconds,
            "bridge": "lanczos",
        },
    }


def run_tasks(
    pipe,
    tasks: list[dict],
    on_progress=None,  # noqa: ANN001
    reference_image=None,  # noqa: ANN001
    reference_strength=None,  # noqa: ANN001
    mask_image=None,  # noqa: ANN001
    reference_images=None,  # noqa: ANN001
    control_image=None,  # noqa: ANN001
    control_mode=None,  # noqa: ANN001
    control_strength=None,  # noqa: ANN001
    control_end=None,  # noqa: ANN001
    control_invert=None,  # noqa: ANN001
    on_step=None,  # noqa: ANN001
    on_preview=None,  # noqa: ANN001
    hires_fix=None,  # noqa: ANN001
    cancel_check=None,  # noqa: ANN001
) -> list[dict]:
    """串行跑完一批任务；``on_progress`` 拿到「已完成的结果列表」副本，用于刷新 job 进度。

    ``reference_image`` 非空时整批任务共用同一张参考图（job 级，execute_job 只解码一次）；
    ``mask_image`` 非空时走局部重绘，同样是整批共用（已对齐到参考图宽高）。
    ``reference_images`` 非空时是原生参考生图：整批共用一列已解码的 PIL 图（job 级只解码一次），
    与上面两条路径互斥。
    """
    results: list[dict] = []
    preview_kwargs = {"on_preview": on_preview} if on_preview is not None else {}
    for index, task in enumerate(tasks):
        if cancel_check is not None and cancel_check():
            # 已完成的结果保留在 job.results（on_progress 已逐张写回）；当前张不再开始。
            raise JobCancelled()
        # 潜变量快照按 `<job_id>-<task_index>` 命名，宿主拿到的 `latentsPath` 必须能被
        # 后续 `attribution_delta` 按同一个身份找回；job_id 由 execute_job 提前写进 task。
        task["task_index"] = index
        with STATE_LOCK:
            STATE.last_active = time.time()
        if on_step is not None and task.get("steps") and hires_fix is None:
            # 每张开始先把步数归零：多张出图时进度条不会停在上一张的 28/28。
            try:
                budget = img2img_steps(task["steps"], refinement_strength(task["steps"], _coerce_strength(reference_strength, has_mask=mask_image is not None))) if reference_image is not None else int(task["steps"])
                on_step(0, budget)
            except Exception:
                pass
        if hires_fix is not None:
            if reference_images is not None or control_image is not None or mask_image is not None:
                raise RequestError("Hires Fix 暂不能与原生多图参考、ControlNet 或蒙版同时使用")
            results.append(
                run_hires_fix_task(
                    pipe,
                    task,
                    hires_fix,
                    reference_image=reference_image,
                    on_step=on_step,
                    on_preview=on_preview,
                    cancel_check=cancel_check,
                )
            )
        elif reference_image is None and reference_images is None and control_image is None:
            results.append(
                run_task(
                    pipe,
                    task,
                    on_step=on_step,
                    cancel_check=cancel_check,
                    **preview_kwargs,
                )
            )
        else:
            results.append(
                run_task(
                    pipe,
                    task,
                    reference_image=reference_image,
                    reference_strength=reference_strength,
                    mask_image=mask_image,
                    reference_images=reference_images,
                    control_image=control_image,
                    control_mode=control_mode,
                    control_strength=control_strength,
                    control_end=control_end,
                    control_invert=control_invert,
                    on_step=on_step,
                    cancel_check=cancel_check,
                    **preview_kwargs,
                )
            )
        if on_progress is not None:
            try:
                on_progress(results)
            except Exception as exc:  # pragma: no cover - 进度回调不应影响出图
                log(f"[job] WARN 进度回调失败：{short(exc)}")
        if cancel_check is not None and cancel_check():
            # 当前张已完成（on_progress 已写回 job.results），但用户已取消：不再开始下一张。
            raise JobCancelled()
        # High-resolution tasks stay batch=1. Release allocator cache between
        # images so reserved decode blocks do not accumulate into the next peak;
        # loaded model weights stay resident.
        if index + 1 < len(tasks) and quant_accel.is_high_resolution_generation(
            task.get("width"), task.get("height")
        ):
            free_cuda_cache()
    return results


# `classify_failure` 已随 job 领域模型搬到 worker/jobs/models.py（错误码/文案表与 job.error
# 同源）；这里按名字 re-export，`d.classify_failure(...)` 的调用面不变。


# ── 异步 job：worker 与执行 ──────────────────────────────────────────────────


def _progress_payload(job: Job, done: int) -> dict:
    """``/job`` 与 SSE 共用的 progress：张数 + 可选的扩散步数与权重下载进度（协议 v2）。"""
    payload = {"done": done, "total": job.total}
    if job.steps:
        payload["step"] = max(0, min(int(job.step), int(job.steps)))
        payload["steps"] = int(job.steps)
    if isinstance(job.download, dict):
        payload["download"] = dict(job.download)
    return payload


def _attach_execution_report(job: Job, results: list, *, spec: dict | None = None,
                             engine_version: str | None = None, device: str | None = None) -> list:
    """Attach one normalized report to every completed result item."""
    if not isinstance(results, list):
        return results
    with STATE_LOCK:
        target = spec if isinstance(spec, dict) else (
            STATE.pipeline_spec if isinstance(STATE.pipeline_spec, dict) else None
        )
        plan = STATE.execution_plan if isinstance(STATE.execution_plan, dict) else None
        resolved_device = device or STATE.device
        pipe = STATE.pipe
    report = execution_report_of_spec(
        target,
        plan=plan,
        engine_version=engine_version,
        device=resolved_device,
        offload_strategy=getattr(pipe, "_imagen_offload_strategy", None),
        group_blocks_per_group=getattr(pipe, "_imagen_group_blocks_per_group", None),
        layerwise_casting=getattr(pipe, "_imagen_layerwise_casting", None),
        memory_fallback=getattr(pipe, "_imagen_memory_fallback", None),
    )
    if report is None:
        return results
    return [
        {**item, "executionReport": dict(report)} if isinstance(item, dict) else item
        for item in results
    ]


def _update_job_progress(job: Job, partial: list[dict]) -> None:
    """每张出图后刷新进度（锁在 JobStore 内部），并推送 SSE 进度事件。"""
    JOB_STORE.update_progress(job, partial)
    EVENTS.publish(
        "job",
        {
            "id": job.job_id,
            "status": JOB_STATUS_RUNNING,
            "progress": _progress_payload(job, len(partial)),
        },
    )


def _update_job_step(job: Job, step: int, steps: int) -> None:
    """采样步数进度：写 JobStore 并推送 SSE（调用方已按 1 秒节流）。"""
    JOB_STORE.update_step(job, step, steps)
    EVENTS.publish(
        "job",
        {
            "id": job.job_id,
            "status": JOB_STATUS_RUNNING,
            "progress": _progress_payload(job, len(job.results)),
        },
    )


def _update_job_download(job: Job, info: dict | None) -> None:
    """远端权重下载进度：写 JobStore 并推送 SSE（调用方已按 500ms 节流）。"""
    JOB_STORE.update_download(job, info)
    EVENTS.publish(
        "job",
        {
            "id": job.job_id,
            "status": JOB_STATUS_RUNNING,
            "phase": job.phase,
            "progress": _progress_payload(job, len(job.results)),
        },
    )


def _set_job_phase(job: Job, phase: str) -> None:
    JOB_STORE.set_phase(job, phase)
    EVENTS.publish("job", {
        "id": job.job_id, "status": job.status, "phase": phase,
        "progress": _progress_payload(job, len(job.results)),
    })


def _finish_job(job: Job, status: str, error: dict | None = None) -> None:
    """收尾：置终态、记结束时间、进淘汰队列，并刷新 last_active。

    锁顺序（§5.8）：``JOB_STORE.finish()`` 返回时 JOB_LOCK 已释放，之后才取 STATE_LOCK。
    反过来（持 JOB_LOCK 去取 STATE_LOCK 的同时，/health 持 STATE_LOCK 取队列深度）就会死锁。
    """
    now = JOB_STORE.finish(job, status, error)
    EVENTS.publish(
        "job",
        {
            "id": job.job_id,
            "status": status,
            "progress": _progress_payload(job, len(job.results)),
            **({"error": dict(error)} if error else {}),
        },
    )
    with STATE_LOCK:
        STATE.last_active = now


def _begin_job_resources() -> None:
    """Discard startup/failed-job download counters before this job acquires resources."""
    try:
        from cache_ops import take_download_seconds

        take_download_seconds()
    except Exception as exc:  # noqa: BLE001
        log(f"[perf] 重置下载统计失败（忽略）：{short(exc)}")
    reset_peak_memory_stats()


def _record_job_download(job: Job) -> None:
    """Consume this load's download counter; load_seconds includes downloads."""
    try:
        from cache_ops import take_download_seconds

        download_seconds = take_download_seconds()
    except Exception as exc:  # noqa: BLE001 - 观测口径不能影响任务
        download_seconds = None
        log(f"[perf] 读取下载耗时失败（忽略）：{short(exc)}")
    try:
        JOB_STORE.record_resources(job, download_seconds=download_seconds)
    except Exception as exc:  # noqa: BLE001
        log(f"[perf] 写入下载耗时失败（忽略）：{short(exc)}")


def _record_job_resources(job: Job) -> None:
    """Read the peak after inference, without consuming the download counter twice."""
    peak_vram_mb = None
    try:
        memory = gpu_memory_payload()
        if isinstance(memory, dict) and memory.get("max_allocated_mb") is not None:
            peak_vram_mb = int(memory["max_allocated_mb"])
    except Exception as exc:  # noqa: BLE001 - 同上
        log(f"[perf] 读取显存峰值失败（忽略）：{short(exc)}")
    try:
        JOB_STORE.record_resources(job, peak_vram_mb=peak_vram_mb)
    except Exception as exc:  # noqa: BLE001
        log(f"[perf] 写入分段资源失败（忽略）：{short(exc)}")


def _extract_result_load_seconds(results: list[dict]) -> float:
    """从视频 / 3D 任务产物中提取模型加载耗时（秒），供 JOB_STORE.record_loaded 记账。"""
    total = 0.0
    for item in results or ():
        if not isinstance(item, dict):
            continue
        raw = item.get("load_seconds")
        if raw is None and isinstance(item.get("report"), dict):
            raw = item["report"].get("loadSeconds")
        if raw is None and isinstance(item.get("execution_report"), dict):
            raw = item["execution_report"].get("loadSeconds")
        if isinstance(raw, (int, float)) and raw >= 0:
            total += float(raw)
    return round(total, 3)


# ── 高清放大（tool=upscale）：模型句柄与结果组装 ────────────────────────────


from worker.upscale_runner import (  # noqa: E402
    ensure_upscale_model as _ensure_upscale_model_impl,
    release_upscale_model as _release_upscale_model_impl,
    run_upscale_job as _run_upscale_job_impl,
    run_upscale_task as _run_upscale_task_impl,
)


def ensure_upscale_model() -> tuple[object, float]:
    return _ensure_upscale_model_impl(
        state=STATE,
        state_lock=STATE_LOCK,
        weight_path_fn=upscale_weight_path,
        load_model_fn=load_upscale_model,
        release_model_fn=release_upscale_model,
        free_cuda_fn=free_cuda_cache,
        log_fn=log,
    )


def release_upscale_model() -> None:
    _release_upscale_model_impl(
        state=STATE,
        state_lock=STATE_LOCK,
        free_cuda_fn=free_cuda_cache,
    )


def run_upscale_task(model, task: dict, source_image) -> dict:  # noqa: ANN001
    return _run_upscale_task_impl(
        model,
        task,
        source_image,
        state=STATE,
        state_lock=STATE_LOCK,
        upscale_image_fn=upscale_image,
        sync_cuda_fn=_sync_cuda,
        encode_png_fn=_encode_png,
        upscale_scale=UPSCALE_SCALE,
        log_fn=log,
    )


def run_upscale_job(job: Job) -> tuple[list[dict], float]:
    return _run_upscale_job_impl(
        job,
        limit_spec_fn=_limit_spec,
        decode_reference_image_fn=decode_reference_image,
        job_store=JOB_STORE,
        ensure_model_fn=ensure_upscale_model,
        run_task_fn=run_upscale_task,
        release_model_fn=release_upscale_model,
    )


# ── 资产工坊 GPU 后处理（tool=remove-bg / pbr）：模型调用与结果组装 ──────────


from worker.spatial3dgs_runner import run_spatial3dgs_job as _run_spatial3dgs_job_impl  # noqa: E402
from worker.workshop_runner import (  # noqa: E402
    WORKSHOP_PBR_CHANNELS_DEFAULT,
    WorkshopUnavailableError,
    classify_workshop_failure,
    encode_workshop_channel as _encode_workshop_channel_impl,
    run_mesh3d_job as _run_mesh3d_job_impl,
    run_mesh3d_paint_job as _run_mesh3d_paint_job_impl,
    run_workshop_job as _run_workshop_job_impl,
    workshop_pbr_channels as _workshop_pbr_channels_impl,
    workshop_pil as _workshop_pil,
)


def _workshop_pbr_channels() -> tuple[str, ...]:
    """pbr 结果通道顺序：契约 ``limits.workshop.pbr.channels`` 优先，缺失时用同值兜底。"""
    return _workshop_pbr_channels_impl(_limit_spec)


def run_cutout_model(image, repo_id: str):  # noqa: ANN001, ANN201
    """抹除背景：调用 BiRefNet / RMBG-2.0 得到带 Alpha 的 RGBA 图。

    实现在 ``worker/inference/game_ops.py``（模型在函数内加载/释放）；这里保留一层同名
    包装，单测可 ``mock.patch.object(d, "run_cutout_model")`` 而不必搭建 GPU。
    """
    return run_birefnet_cutout_impl(image, repo_id=repo_id)


def run_pbr_model(image, steps: int, *, model_id: str = "marigold", repo_id: str = ""):  # noqa: ANN001, ANN201
    """PBR 材质拆解：按 model_id 分派 Marigold 或 Ubisoft CHORD，返回 ``{albedo, normal, roughness, metallic}``。"""
    if model_id == "chord":
        return run_chord_pbr_impl(image, repo_id=repo_id or "ubisoft/ubisoft-laforge-chord")
    return run_marigold_pbr_impl(image, steps=int(steps), include_normals=True)


def run_depth_model(image, *, model_id: str = "da3mono-large", repo_id: str = "", ldi: bool = False):  # noqa: ANN001, ANN201
    """深度 / 法线底座：按仓库加载 DA3 或 MoGe，可选追加 LDI 背景补全通道。"""
    target_repo = repo_id or "depth-anything/DA3MONO-LARGE"
    if ldi:
        return estimate_depth_ldi_impl(image, depth_repo_id=target_repo)
    return estimate_depth_impl(image, repo_id=target_repo)


def run_relight_model(
    image,
    *,
    prompt: str = "",
    steps: int = 16,
    guidance: float = 2.0,
    seed: int = 12345,
    light_x: float = 0.42,
    light_y: float = 0.3,
    light_z: float = 0.42,
    light_color: str = "#FFF4E0",
):  # noqa: ANN001, ANN201
    """IC-Light 生成式重打光；模型权重在 game_ops 内按需加载并释放。"""
    return run_ic_light_impl(
        image,
        prompt=prompt,
        steps=int(steps),
        guidance=float(guidance),
        seed=int(seed),
        light_x=float(light_x),
        light_y=float(light_y),
        light_z=float(light_z),
        light_color=str(light_color),
        output_edge=int((_limit_spec("workshop").get("relight") or {}).get("outputEdge") or 768),
    )


def release_workshop_memory() -> None:
    """释放工坊算子的显存与句柄（含异常路径）。"""
    gc.collect()
    free_cuda_cache()


def _encode_workshop_channel(image, channel: str, task: dict) -> dict:  # noqa: ANN001
    return _encode_workshop_channel_impl(
        image,
        channel,
        task,
        state=STATE,
        state_lock=STATE_LOCK,
        encode_png_fn=_encode_png,
        sync_cuda_fn=_sync_cuda,
    )


def run_workshop_job(job: Job) -> list[dict]:
    return _run_workshop_job_impl(
        job,
        state=STATE,
        state_lock=STATE_LOCK,
        job_store=JOB_STORE,
        decode_reference_image_fn=decode_reference_image,
        run_cutout_fn=run_cutout_model,
        run_pbr_fn=run_pbr_model,
        run_depth_fn=run_depth_model,
        run_relight_fn=run_relight_model,
        pbr_channels_fn=_workshop_pbr_channels,
        encode_channel_fn=_encode_workshop_channel,
        release_memory_fn=release_workshop_memory,
        log_fn=log,
    )


def run_mesh3d_job(job: Job) -> list[dict]:
    return _run_mesh3d_job_impl(
        job,
        job_store=JOB_STORE,
        release_pipeline_fn=release_pipeline,
        update_job_step_fn=_update_job_step,
        release_memory_fn=release_workshop_memory,
    )


def run_mesh3d_paint_job(job: Job) -> list[dict]:
    return _run_mesh3d_paint_job_impl(
        job,
        job_store=JOB_STORE,
        release_pipeline_fn=release_pipeline,
        update_job_step_fn=_update_job_step,
        release_memory_fn=release_workshop_memory,
    )


def run_spatial3dgs_job(job: Job) -> list[dict]:
    return _run_spatial3dgs_job_impl(
        job,
        job_store=JOB_STORE,
        release_pipeline_fn=release_pipeline,
        update_job_step_fn=_update_job_step,
        release_memory_fn=release_workshop_memory,
    )


def run_video_job(job: Job) -> list[dict]:
    from worker.inference.video_runner import run_video_job as _run_video_job_impl

    return _run_video_job_impl(
        job,
        job_store=JOB_STORE,
        release_pipeline_fn=release_pipeline,
        update_job_step_fn=_update_job_step,
        update_job_download_fn=_update_job_download,
        release_memory_fn=release_workshop_memory,
        log_fn=log,
    )


def _cancel_requested(job: Job) -> bool:
    """任务是否已受理取消（排队出队/运行中标记都由 JobStore 统一维护）。"""
    checker = getattr(JOB_STORE, "is_cancelled", None)
    if callable(checker):
        return bool(checker(job.job_id))
    return bool(getattr(job, "cancel_requested", False))


def _raise_if_cancelled(job: Job) -> None:
    if _cancel_requested(job):
        raise JobCancelled()


def execute_job(job: Job) -> None:
    """worker 里执行单个 job：加载 pipeline → 逐张出图 → 更新进度/终态。

    异常一律收在内部转成 job.error，绝不让 worker 线程退出。
    """
    JOB_STORE.mark_running(job)
    # 独立 GPU 算子的加载在执行器内部；没有细分证据时只报告 running。
    if job.tool not in GPU_OP_TOOLS and job.tool != "upscale":
        JOB_STORE.set_phase(job, "loading")
    EVENTS.publish(
        "job",
        {
            "id": job.job_id,
            "status": JOB_STATUS_RUNNING,
            "phase": job.phase,
            "progress": _progress_payload(job, len(job.results)),
        },
    )
    with STATE_LOCK:
        STATE.last_active = time.time()
    GEN_LOCK.acquire()
    reference_image = None
    mask_image = None
    reference_images = None
    control_image = None
    control_mode = None
    control_strength = None
    control_end = None
    control_invert = None
    try:
        started = time.time()
        # 排队期间/出队后立刻取消的窗口：这里不再加载模型或出图。
        _raise_if_cancelled(job)
        # Reset for every job, including warm reuse (ensure_pipeline returns early).
        _begin_job_resources()
        if job.tool == "upscale":
            # 高清放大：独立执行分支，不加载任何扩散 pipeline（INTERFACES §2.1）。
            # 模型与源图的释放都在 run_upscale_job 内部完成（含异常），这里只收结果。
            results, load_seconds = run_upscale_job(job)
            _raise_if_cancelled(job)
            results = _attach_execution_report(job, results, spec={"loader": "upscale"})
            results = _materialize(job, results)
            JOB_STORE.set_results(job, results)
            JOB_STORE.record_loaded(job, load_seconds)
            _record_job_download(job)
            _record_job_resources(job)
            with STATE_LOCK:
                STATE.jobs_done += len(results)
            total = round(time.time() - started, 2)
            log(
                f"[job] {job.job_id} 完成：{len(results)} 张，总耗时 {total}s"
                f"（加载 {load_seconds}s）"
            )
            _finish_job(job, JOB_STATUS_DONE)
            return
        if job.tool in WORKSHOP_TOOLS:
            _release_video_backends_if_loaded()
            # 资产工坊 GPU 后处理（remove-bg / pbr）：独立执行分支，不加载扩散 pipeline。
            # 模型加载 / 推理 / 显存释放在 run_workshop_job 内部完成（含异常），这里只收结果。
            results = run_workshop_job(job)
            _raise_if_cancelled(job)
            results = _attach_execution_report(job, results, spec=job.pipeline)
            results = _materialize(job, results)
            JOB_STORE.set_results(job, results)
            # 加载与推理在同一个函数里，无法拆分加载耗时：record 0 让 /health 的
            # load_seconds 不出现虚构值（各通道耗时在 results[].seconds 里）。
            JOB_STORE.record_loaded(job, 0.0)
            _record_job_download(job)
            _record_job_resources(job)
            with STATE_LOCK:
                STATE.jobs_done += len(results)
            total = round(time.time() - started, 2)
            log(
                f"[job] {job.job_id} 完成：{len(results)} 个通道，总耗时 {total}s"
                f"（工坊 {job.tool}）"
            )
            _finish_job(job, JOB_STATUS_DONE)
            return
        if job.tool == MESH3D_TOOL:
            _release_video_backends_if_loaded()
            # 图生 3D：不加载扩散 pipeline，失败归因沿用 GPU_OP_TOOLS。
            # 加载耗时由 run_mesh3d_job 在 pop 前自行 record_loaded；这里再按产物提取
            # 只会读到已被移除的字段并把正确的值覆盖成 0。
            results = run_mesh3d_job(job)
            _raise_if_cancelled(job)
            _record_job_download(job)
            _record_job_resources(job)
            results = _attach_execution_report(job, results, spec=job.pipeline)
            results = _materialize(job, results)
            JOB_STORE.set_results(job, results)
            with STATE_LOCK:
                STATE.jobs_done += len(results)
            total = round(time.time() - started, 2)
            log(f"[job] {job.job_id} 完成：{len(results)} 个网格，总耗时 {total}s（mesh3d）")
            _finish_job(job, JOB_STATUS_DONE)
            return
        if job.tool == MESH3D_PAINT_TOOL:
            _release_video_backends_if_loaded()
            # 已有网格的 PBR 烘焙：只加载 Paint 段，产出与 mesh3d 同形的二进制 .glb。
            results = run_mesh3d_paint_job(job)
            _raise_if_cancelled(job)
            _record_job_download(job)
            _record_job_resources(job)
            results = _attach_execution_report(job, results, spec=job.pipeline)
            results = _materialize(job, results)
            JOB_STORE.set_results(job, results)
            with STATE_LOCK:
                STATE.jobs_done += len(results)
            total = round(time.time() - started, 2)
            log(f"[job] {job.job_id} 完成：{len(results)} 个贴图网格，总耗时 {total}s（mesh3d-paint）")
            _finish_job(job, JOB_STATUS_DONE)
            return
        if job.tool == SPATIAL3DGS_TOOL:
            _release_video_backends_if_loaded()
            results = run_spatial3dgs_job(job)
            _raise_if_cancelled(job)
            _record_job_download(job)
            _record_job_resources(job)
            results = _attach_execution_report(job, results, spec=job.pipeline)
            results = _materialize(job, results)
            JOB_STORE.set_results(job, results)
            with STATE_LOCK:
                STATE.jobs_done += len(results)
            total = round(time.time() - started, 2)
            log(f"[job] {job.job_id} 完成：{len(results)} 份 3DGS，总耗时 {total}s（spatial3dgs）")
            _finish_job(job, JOB_STATUS_DONE)
            return
        if job.tool == VIDEO_TOOL:
            # 开源视频生成（WP2/WP3）：独立执行分支，先卸生图底座再调度 VideoBackendRegistry。
            results = run_video_job(job)
            _raise_if_cancelled(job)
            JOB_STORE.record_loaded(job, _extract_result_load_seconds(results))
            _record_job_download(job)
            _record_job_resources(job)
            results = _attach_execution_report(job, results, spec=job.pipeline)
            results = _materialize(job, results)
            JOB_STORE.set_results(job, results)
            with STATE_LOCK:
                STATE.jobs_done += len(results)
            total = round(time.time() - started, 2)
            log(f"[job] {job.job_id} 完成：{len(results)} 段视频，总耗时 {total}s（video）")
            _finish_job(job, JOB_STATUS_DONE)
            return
        reference_strength = None
        if job.control is not None and (job.reference_images is not None or (job.reference is not None and job.reference.get("mask_bytes") is not None)):
            raise RequestError("control 与蒙版 / referenceImages 不能同时使用")
        if job.reference is not None and job.reference_images is not None:
            # 防御性约束：提交期（validator._validate_reference_shapes）已拦掉同时给出，
            # 这里兜一层，避免绕过 HTTP 直接构造 job 的调用方得到意外的推理行为。
            raise RequestError("reference 与 referenceImages 不能同时使用")
        if job.reference is not None:
            # 图生图 / 局部重绘：参考图与蒙版完整解码各只做一次（整批 count 共用），且放在
            # 加载模型之前——图片本身损坏/截断或蒙版为空时不必先下载、加载几十 GB 权重。
            reference_image = decode_reference_image(job.reference)
            has_mask = job.reference.get("mask_bytes") is not None
            # 带蒙版时 strength 上限是 inpaintMax（与提交期放行口径一致，不能在这里被
            # 重新钳回 img2img 的 max）。
            reference_strength = _coerce_strength(
                job.reference.get("strength"), has_mask=has_mask
            )
            if has_mask:
                # 蒙版对齐到参考图实际送入模型的宽高（解码后可能已缩小到 maxEdge）。
                mask_image = decode_mask_image(job.reference, getattr(reference_image, "size"))
                # 解码时已统计白色覆盖率：低于契约 minCoverage 的空蒙版在这里（加载模型前）
                # 抛 invalid_request；合法蒙版直接用该覆盖率挑羽化档位，不重复扫像素。
                coverage = getattr(mask_image, "_imagen_coverage", None)
                feathered = feather_mask_image(mask_image, coverage=coverage)
                if feathered is not mask_image:
                    close_fn = getattr(mask_image, "close", None)
                    if callable(close_fn):
                        try:
                            close_fn()
                        except Exception:  # pragma: no cover
                            pass
                    mask_image = feathered
                if coverage is not None:
                    radius = getattr(mask_image, "_imagen_feather_radius", None)
                    suffix = f" 羽化半径 {radius}px" if radius is not None else ""
                    log(f"[gen] inpaint 蒙版覆盖率 {coverage:.2%}{suffix}")
            # 解码完成后释放队列里保留的原始字节（job 公开视图不含参考图/蒙版）。
            JOB_STORE.clear_reference(job)
        elif job.reference_images is not None:
            # 原生参考生图：整批 count 共用同一列参考图，完整解码只做一次，且放在加载模型
            # 之前——图片损坏/截断时不必先下载、加载几十 GB 权重。
            reference_images = decode_reference_images(job.reference_images)
            JOB_STORE.clear_reference_images(job)
            for index, reference in enumerate(reference_images, start=1):
                source = getattr(reference, "_imagen_source_size", reference.size)
                log(
                    f"[gen] reference 参考图 {index} 解码完成："
                    f"{source[0]}x{source[1]} → {reference.size[0]}x{reference.size[1]}"
                )
        if job.control is not None:
            control_mode_label = job.control.get("mode")
            control_mode = job.control.get("mode_index")
            control_strength = job.control.get("strength")
            control_end = job.control.get("end")
            control_invert = job.control.get("invert") is True
            control_image = decode_control_image(job.control)
            JOB_STORE.clear_control(job)
            source = getattr(control_image, "_imagen_source_size", control_image.size)
            log(
                f"[gen] control {control_mode_label} 解码完成："
                f"{source[0]}x{source[1]} → {control_image.size[0]}x{control_image.size[1]}"
            )
        _release_video_backends_if_loaded()
        pipe, load_seconds = ensure_pipeline(job.pipeline)
        _raise_if_cancelled(job)
        JOB_STORE.record_loaded(job, load_seconds)
        _record_job_download(job)
        reset_peak_memory_stats()
        _set_job_phase(job, "running")
        with STATE_LOCK:
            STATE.last_active = time.time()
        # 步数节流：每 1 秒最多一次，最后一步（step == steps）不节流，保证收尾进度可见。
        step_clock = {"last": 0.0}

        def report_step(step: int, steps: int) -> None:
            now = time.time()
            if step < steps and now - step_clock["last"] < 1.0:
                return
            step_clock["last"] = now
            _update_job_step(job, step, steps)

        from worker.inference.preview import LatentPreview

        def report_preview(preview: dict) -> None:
            JOB_STORE.update_preview(job, preview)
            EVENTS.publish("job", {
                "id": job.job_id, "status": JOB_STATUS_RUNNING,
                "phase": "running", "preview": preview,
            })

        preview = LatentPreview(report_preview)
        hires_fix_kwargs = (
            {"hires_fix": job.hires_fix}
            if job.hires_fix is not None
            else {}
        )

        # 潜变量快照按 `<job_id>-<task_index>` 命名（见 `_LatentProbe`）。把 job 身份写进
        # 任务 dict，而不是给 run_tasks 加参数：后者的调用面被多个测试用显式签名替身覆盖，
        # 加参数等于改变它们的契约，而任务 dict 本来就是按任务变化的载荷载体。
        for task in job.tasks:
            task["job_id"] = job.job_id

        if reference_image is None and reference_images is None and control_image is None:
            results = run_tasks(
                pipe,
                job.tasks,
                on_progress=lambda partial: _update_job_progress(job, partial),
                on_step=report_step,
                on_preview=preview,
                cancel_check=lambda: _cancel_requested(job),
                **hires_fix_kwargs,
            )
        else:
            results = run_tasks(
                pipe,
                job.tasks,
                on_progress=lambda partial: _update_job_progress(job, partial),
                reference_image=reference_image,
                reference_strength=reference_strength,
                mask_image=mask_image,
                reference_images=reference_images,
                control_image=control_image,
                control_mode=control_mode,
                control_strength=control_strength,
                control_end=control_end,
                control_invert=control_invert,
                on_step=report_step,
                on_preview=preview,
                cancel_check=lambda: _cancel_requested(job),
                **hires_fix_kwargs,
            )
        _raise_if_cancelled(job)
        _set_job_phase(job, "finalizing")
        _record_job_resources(job)
        results = _attach_execution_report(job, results, spec=job.pipeline)
        results = _materialize(job, results)
        JOB_STORE.set_results(job, results)
        with STATE_LOCK:
            STATE.jobs_done += len(results)
        total = round(time.time() - started, 2)
        log(
            f"[job] {job.job_id} 完成：{len(results)} 张，总耗时 {total}s"
            f"（加载 {load_seconds}s）"
        )
        _finish_job(job, JOB_STATUS_DONE)
    except Exception as exc:  # noqa: BLE001 - 后台线程必须收住所有常规异常
        # 取消不是失败：保留已完成的图片，跳过错误分类 / 瞬态重试与 last_error 记账。
        if isinstance(exc, JobCancelled) or _cancel_requested(job):
            partial = list(job.results)
            if partial:
                try:
                    partial = _attach_execution_report(job, partial, spec=job.pipeline)
                    partial = _materialize(job, partial)
                    JOB_STORE.set_results(job, partial)
                except Exception:  # noqa: BLE001 - 取消收尾不能因为编码失败变成失败
                    partial = list(job.results)
            try:
                free_cuda_cache()
            except Exception:  # noqa: BLE001
                pass
            log(f"[job] {job.job_id} 已取消：提前中止当前张")
            _finish_job(job, JOB_STATUS_CANCELLED)
            return
        # GPU 算子（工坊后处理 / 图生 3D）的差异集中在可选依赖 / HF 权重加载：
        # 单独归因，文案写清缺什么、怎么装。
        if job.tool in GPU_OP_TOOLS:
            code, message = classify_workshop_failure(exc)
        else:
            code, message = classify_failure(exc)
        # OOM 与 GPU 算子失败都要主动清缓存：模型可能已上卡后失败，不能把显存留下。
        if code == "oom" or job.tool in GPU_OP_TOOLS:
            free_cuda_cache()
        record_error(code, message)
        log(f"[job] {job.job_id} 失败（{code}）：{message}")
        log(traceback.format_exc())
        _finish_job(job, JOB_STATUS_FAILED, {"code": code, "message": message})
    finally:
        # 取消会在采样回调里置 pipe._interrupt；下一任务复用同一管线前必须清零，
        # 否则 diffusers 会在第一步就停住。
        try:
            active_pipe = STATE.pipe
            if active_pipe is not None and getattr(active_pipe, "_interrupt", False):
                setattr(active_pipe, "_interrupt", False)
        except Exception:  # noqa: BLE001
            pass
        if reference_image is not None:
            close_fn = getattr(reference_image, "close", None)
            if callable(close_fn):
                try:
                    close_fn()
                except Exception:
                    pass
        if mask_image is not None:
            close_fn = getattr(mask_image, "close", None)
            if callable(close_fn):
                try:
                    close_fn()
                except Exception:
                    pass
        if reference_images is not None:
            for reference in reference_images:
                close_fn = getattr(reference, "close", None)
                if callable(close_fn):
                    try:
                        close_fn()
                    except Exception:
                        pass
        if control_image is not None:
            close_fn = getattr(control_image, "close", None)
            if callable(close_fn):
                try:
                    close_fn()
                except Exception:
                    pass
        try:
            GEN_LOCK.release()
        except RuntimeError:  # pragma: no cover - 理论上不会发生
            pass
        with STATE_LOCK:
            STATE.last_active = time.time()


def job_worker_loop() -> None:
    """常驻 worker：串行消费 JobStore 的队列（循环实现在 worker/jobs/runner.py）。"""
    job_runner.run_forever()


def start_job_worker() -> threading.Thread:
    return job_runner.start()


# ─────────────────────────────────────────────────────────────────────────────
# HTTP 服务
# ─────────────────────────────────────────────────────────────────────────────

# ── /health 快照（组装逻辑在 worker/observability/health.py） ─────────────────
#
# 字段组装、依赖版本快照与显存读取都搬进 observability/health.py；本文件只保留取样顺序：
# 先持 STATE_LOCK / BOOT_LOCK 取一份不可变快照（函数返回即释放），**再**取队列深度。
# 顺序不能反：`_finish_job` 的方向是 JOB_LOCK → STATE_LOCK，/health 若在持 STATE_LOCK 时
# 去拿 JOB_LOCK 就是反向嵌套（架构规格 §5.8，会死锁）。

from worker.observability.health import (  # noqa: E402
    HEALTH_VERSION_MODULES,
    build_payload as health_build_payload,
    clean_version as _clean_version,
    dependency_versions,
    execution_environment_payload,
    gpu_memory_payload,
    health_versions,
    snapshot_from as health_snapshot_from,
)
from worker.observability.capabilities import (  # noqa: E402
    capabilities_payload,
    hardware_payload,
    has_mesh3d_pbr_ops,
    mesh3d_capabilities,
    quantization_payload,
    spatial3dgs_capabilities,
    video_capabilities,
)
from worker.execution_report import execution_report_of_spec  # noqa: E402


# ─────────────────────────────────────────────────────────────────────────────
# 白盒因果差分（M5.2）：按需对已落盘的潜变量快照做单步 `Δε`
# ─────────────────────────────────────────────────────────────────────────────

# 快照 TTL：与 `causal_delta.DEFAULT_LATENTS_TTL_SEC` 一致（24 小时）。超过它视为过期，
# 路由层回 `latents_not_found` 而不是拿一份可能已被 prune 的半截文件去前向。
_ATTR_LATENTS_TTL_SEC = 86400.0


def _attr_latents_path(job_id: str, task_index: int, raw_path: str | None) -> str | None:
    """定位某个结果的快照文件：优先用结果里登记的路径，否则按约定重新拼。

    两条来源都要过同一道校验——``raw_path`` 是 worker 自己写的，但**请求体里的 jobId
    是外部输入**，所以最终路径必须落在缓存目录内且文件存在，否则一律当作没有快照。
    """
    from worker.attribution.causal_delta import probe_latent_path

    cache_dir = _latent_cache_dir()
    candidate = str(raw_path or "").strip()
    if candidate:
        resolved = os.path.realpath(candidate)
        cache_root = os.path.realpath(cache_dir)
        if not (resolved == cache_root or resolved.startswith(cache_root + os.sep)):
            return None
        return resolved if os.path.isfile(resolved) else None
    fallback = probe_latent_path(cache_dir, job_id, task_index)
    return str(fallback) if fallback.is_file() else None


def attribution_delta(payload: dict) -> dict:
    """``POST /attribution_delta``：对指定 job 的潜变量快照算 CFG 归一化因果贡献。

    请求体（宿主侧契约）::

        {jobId, taskIndex?, prompt, negativePrompt?, ablatedPrompts: string[], cfgScale}

    响应体::

        {ok: true, method, grid, degenerate, results: [{index, causal_score,
         early_score, mid_score, map_b64}]}

    错误：请求体非法 / 参数越界 → ``RequestError``（HTTP 400）；快照缺失或过期 →
    ``LatentsUnavailable``（HTTP 404 ``latents_not_found``）。**绝不因为一次诊断请求
    崩溃**：任何推理异常都归类成 ``RequestError`` 由路由层映射。
    """
    from worker.attribution.causal_delta import (
        MAX_ABLATED_PROMPTS,
        LatentsUnavailable,
        compute_causal_delta,
        load_probe_latents,
        prune_probe_latents,
    )

    if not isinstance(payload, dict):
        raise RequestError("请求体必须是 JSON 对象")
    raw_job_id = payload.get("jobId")
    if not isinstance(raw_job_id, str) or not raw_job_id.strip():
        raise RequestError("缺少 jobId")
    job_id = raw_job_id.strip()
    try:
        task_index = int(payload.get("taskIndex") or 0)
    except (TypeError, ValueError):
        raise RequestError("taskIndex 必须是整数") from None
    if task_index < 0:
        raise RequestError("taskIndex 不能为负数")
    prompt = payload.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise RequestError("prompt 必填")
    negative = payload.get("negativePrompt")
    if negative is not None and not isinstance(negative, str):
        raise RequestError("negativePrompt 必须是字符串")
    raw_ablated = payload.get("ablatedPrompts")
    if not isinstance(raw_ablated, list) or not raw_ablated:
        raise RequestError("ablatedPrompts 必须是非空数组")
    if len(raw_ablated) > MAX_ABLATED_PROMPTS:
        raise RequestError(f"ablatedPrompts 最多 {MAX_ABLATED_PROMPTS} 条")
    ablated: list[str] = []
    for index, item in enumerate(raw_ablated):
        if not isinstance(item, str) or not item.strip():
            raise RequestError(f"ablatedPrompts[{index}] 必须是非空字符串")
        ablated.append(item.strip())
    raw_cfg_scale = payload.get("cfgScale")
    try:
        cfg_scale = 1.0 if raw_cfg_scale is None else float(raw_cfg_scale)
    except (TypeError, ValueError):
        raise RequestError("cfgScale 必须是数字") from None
    if not math.isfinite(cfg_scale) or cfg_scale < 0.0:
        raise RequestError("cfgScale 必须是非负有限数字")

    job = JOB_STORE.get(job_id)
    if job is None:
        # 结果只存活 JOB_TTL_SEC；快照 TTL 更长，所以"快照还在、job 记录已淘汰"是可能的。
        # 没有 job 就无从得知该加载哪个管线，只能当作不可用。
        raise LatentsUnavailable(f"任务 {job_id} 已过期，无法定位其管线")
    raw_path = None
    raw_key = None
    results = list(job.results or [])
    if task_index < len(results) and isinstance(results[task_index], dict):
        raw_path = results[task_index].get("latentsPath")
        raw_key = results[task_index].get("latentsKey")
    # 零落盘：内存表优先；磁盘模式（或老结果）走文件。两条路径的 404 语义一致。
    snapshots = None
    if raw_key:
        from worker.attribution.causal_delta import load_memoized_probe_latents

        snapshots = load_memoized_probe_latents(str(raw_key))
        if snapshots is None:
            raise LatentsUnavailable("潜变量快照已过期（内存模式只保留最近 8 份）")
    else:
        latents_path = _attr_latents_path(job_id, task_index, raw_path)
        if latents_path is None:
            raise LatentsUnavailable(
                f"任务 {job_id} 的第 {task_index} 张没有可用的潜变量快照（未开启 probeLatents 或已过期）"
            )
        try:
            age = time.time() - os.path.getmtime(latents_path)
        except OSError:
            raise LatentsUnavailable("潜变量快照已不可读") from None
        if age > _ATTR_LATENTS_TTL_SEC:
            raise LatentsUnavailable("潜变量快照已过期")
        snapshots = load_probe_latents(latents_path)
    if not snapshots:
        raise LatentsUnavailable("潜变量快照为空")

    pipe, load_seconds_ignored = ensure_pipeline(job.pipeline)
    # 诊断前向和出图抢同一块显存：拿 GEN_LOCK 串行化，避免与排队中的 job 交错。
    GEN_LOCK.acquire()
    try:
        delta = compute_causal_delta(
            pipe=pipe,
            snapshots=snapshots,
            prompt=prompt.strip(),
            negative_prompt=str(negative or "").strip(),
            ablated_prompts=ablated,
            cfg_scale=cfg_scale,
        )
    except RuntimeError as exc:  # 缺 torch / numpy 或管线不支持
        raise RequestError(str(exc)) from None
    except ValueError as exc:
        raise RequestError(str(exc)) from None
    finally:
        GEN_LOCK.release()
    if not raw_key:
        pruned = prune_probe_latents(_latent_cache_dir())
        if pruned:
            log(f"[attr] 已清理 {pruned} 份过期潜变量快照")
    return {"ok": True, **delta}


def health_payload() -> dict:
    """``/health`` 响应体：先取样（锁即取即放），再取队列深度（见上面的锁顺序）。"""
    snapshot = health_snapshot_from(STATE, BOOT, state_lock=STATE_LOCK, boot_lock=BOOT_LOCK)
    with STATE_LOCK:
        plan = dict(STATE.execution_plan) if isinstance(STATE.execution_plan, dict) else None
        device = STATE.device
        cpu_offload_effective = STATE.cpu_offload_effective
    from worker.inference.quant_accel import probe_accel_capabilities
    from worker.inference.spatial3dgs import runtime_available as spatial3dgs_runtime_available
    from worker.inference.trellis2 import runtime_available as trellis2_runtime_available
    from worker.inference.video_runner import VIDEO_BACKENDS

    accel_caps = probe_accel_capabilities()
    accel_hw = accel_caps.get("hardware", {})
    accel_pkgs = accel_caps.get("packages", {})
    return health_build_payload(
        snapshot,
        version=protocol_version(),
        idle_timeout_sec=CONFIG.idle_timeout_sec,
        queue_depth=JOB_STORE.queue_depth(),
        capabilities=capabilities_payload(
            loaders=SUPPORTED_LOADERS,
            reference_loaders=SUPPORTED_REFERENCE_LOADERS,
            img2img_loaders=SUPPORTED_IMG2IMG_LOADERS,
            control_loaders=LOADERS.control_names(),
            inpaint_loaders=SUPPORTED_INPAINT_LOADERS,
            quantization=quantization_payload(),
            tools=("generate", "upscale", *WORKSHOP_TOOLS, MESH3D_TOOL, MESH3D_PAINT_TOOL, SPATIAL3DGS_TOOL, VIDEO_TOOL),
            worker_profile=CONFIG.worker_profile,
            # 只有 3d-devel 容器且预编译 custom_rasterizer 真实可探测时才声明 PBR，绝不虚标。
            mesh3d=mesh3d_capabilities(
                geometry=True,
                pbr=(CONFIG.worker_profile == "3d-devel" and has_mesh3d_pbr_ops()),
                trellis2=(CONFIG.worker_profile == "3d-devel" and trellis2_runtime_available()),
                # FlashVDM 只用一台 PyTorch 解码器（406 MB turbo VAE），与 3d-devel 扩展无关：
                # 只要 runtime 容器能跑 2mini，就能启用快抽。
                flash_vdm=True,
            ),
            spatial3dgs=spatial3dgs_capabilities(available=spatial3dgs_runtime_available()),
            video=video_capabilities(
                models=VIDEO_BACKENDS.list_models(),
                backends=VIDEO_BACKENDS.list_backends(),
                nvfp4_ready=bool(accel_hw.get("nvfp4")),
                sage_attention=bool(accel_pkgs.get("sageattention") and accel_hw.get("sage_attn")),
            ),
            e2ee=(E2EE.advertise() or {}).get("version"),
        ),
        hardware=hardware_payload(),
        # 阶段 0：模式/来源来自 CLI 或环境变量，effective 来自当前已加载管线（见 policy.py）。
        cpu_offload=cpu_offload_payload(effective=snapshot.cpu_offload_effective),
        execution_environment=execution_environment_payload(
            plan=plan, device=device, cpu_offload_effective=cpu_offload_effective,
            loaders=SUPPORTED_LOADERS, gpu_memory=gpu_memory_payload(),
        ),
        worker_profile=CONFIG.worker_profile,
        e2ee=E2EE.advertise(),
    )


# ─────────────────────────────────────────────────────────────────────────────
# HTTP 传输层（实现在 worker/transport/http_server.py）
#
# 路由分派、Bearer 鉴权与「异常 → 状态码」映射都搬进 transport/http_server.py；本文件
# 只保留**装配**：把持有者包成 lambda 交给 HttpApi，调用点才解析实现——这样单测的
# `mock.patch.object(d.JOB_STORE, "submit")` 之类的替换仍然生效（直接传绑定方法会把
# 构造时刻的实现绑死，断言会静默测到旧对象，见架构规格 §1.3.6）。
#
# 为什么 /health 的取样留在本文件：它拥有锁顺序（先持 STATE_LOCK 取快照，释放后再取
# 队列深度），是规格 §5.8 唯一方向的守卫点；单测按 `d.STATE_LOCK` /
# `d.JOB_STORE.queue_depth` 观察它，搬进 transport 会让这两个替换点静默失效。
# ─────────────────────────────────────────────────────────────────────────────

from worker.transport.http_server import (  # noqa: E402
    DaemonHandler,
    HttpApi,
    configure as configure_http_api,
    start_server as start_http_server_impl,
)
from worker.transport.e2ee import LazyE2ee  # noqa: E402

# E2EE 会话状态：token 由 Host 注入，所以这里只拿 getter；第一次握手/加密时才建密钥对。
E2EE = LazyE2ee(lambda: CONFIG.auth_token)

HTTP_API = HttpApi(
    config=CONFIG,
    state=STATE,
    state_lock=STATE_LOCK,
    request_body_limit=lambda: _request_body_limit(),
    health_payload=lambda: health_payload(),
    log_since=lambda since: log_since(since),
    get_job=lambda job_id: JOB_STORE.get(job_id),
    job_payload=lambda job: JOB_STORE.payload(job),
    submit_job=lambda *args, **kwargs: JOB_STORE.submit(*args, **kwargs),
    cancel_job=lambda job_id: JOB_STORE.cancel(job_id),
    validate_generate_spec=lambda spec: validate_generate_spec(spec),
    parse_reference_spec=lambda raw, pipeline_spec: parse_reference_spec(raw, pipeline_spec),
    parse_reference_images=lambda raw, pipeline_spec: parse_reference_images(raw, pipeline_spec),
    parse_control_spec=lambda raw: parse_control_spec(raw),
    parse_upscale_reference=lambda raw: parse_upscale_reference(raw),
    build_upscale_task=lambda width, height: build_upscale_task(width, height),
    normalize_job_id=lambda raw: normalize_job_id(raw),
    request_shutdown=lambda: request_shutdown(),
    cleanup_before_exit=lambda: _cleanup_before_exit(),
    mark_claimed=lambda: mark_claimed(),
    iso_time=lambda ts: iso_time(ts),
    version=lambda: VERSION,
    # 协议 v2：二进制产物与 SSE 事件流（旧 Host 不调用，不影响既有行为）。
    artifact=lambda job_id, index: artifact_file(JOB_STORE.get(job_id), index),
    # 阅后即焚：Host 校验 sha256 后释放远端内存；重复删除与过期任务都幂等。
    release_artifact=lambda job_id, index: release_artifact(job_id, index),
    release_job_artifacts=lambda job_id: release_job_artifacts(job_id),
    publish_event=lambda event, data: (EVENTS.publish(event, data), None)[1],
    events=EVENTS,
    # M5.2 白盒因果差分：宿主在复盘时按需触发，读的是生图期落盘的潜变量快照。
    attribution_delta=lambda payload: attribution_delta(payload),
    # 阶段 3：应用层 E2EE v1（未启用 / 缺 cryptography 时为 None 等价物）。
    e2ee=E2EE,
)
# 装配一次即可：handler 用类属性持有 api，之后每个连接读同一份（config / state 是活对象）。
configure_http_api(HTTP_API)


def start_http_server(port: int, host: str = "127.0.0.1") -> ThreadingHTTPServer:
    """监听并后台 serve（实现在 transport/http_server.py），server 句柄登记进 BOOT。

    ``host`` 只给长驻 WorkerServerApp 用（Docker 里需要 0.0.0.0）；daemon 走默认回环，
    行为与改造前完全一致。
    """
    return start_http_server_impl(port, boot=BOOT, boot_lock=BOOT_LOCK, host=host)


# ─────────────────────────────────────────────────────────────────────────────
# 隧道（cloudflared quick tunnel + 可配置备用通道）
#
# 实现已搬到 worker/infra/tunnel.py 的 TunnelSupervisor（二进制设置、通道计划、单次
# 尝试、常驻监管与指数退避重拉）。本文件只保留纯函数再导出与门面别名：下面这行 import
# 是 `normalize_tunnel_command` / `extract_tunnel_url` / 版本常量等旧取数点的出口，
# 其余 `run_*` / `spawn_*` / 下载辅助都只在 infra/tunnel.py 内部使用。
# P2.2：cloudflared 失败或超时后按 provider 计划尝试备用命令，成功后 provider='custom'。
# ─────────────────────────────────────────────────────────────────────────────

from tunnel import (  # noqa: E402
    CLOUDFLARED_DOWNLOAD_URL,
    CLOUDFLARED_PATH,
    CLOUDFLARED_SHA256,
    CLOUDFLARED_URL_RE,
    CLOUDFLARED_VERSION,
    DEFAULT_CUSTOM_URL_RE,
    TUNNEL_ANNOUNCE_SEC,
    TUNNEL_PROVIDERS,
    TUNNEL_RESTART_MAX_SEC,
    extract_tunnel_url,
    normalize_tunnel_command,
    terminate_tunnel_process,
)

from worker.infra.tunnel import TunnelBinary, TunnelSupervisor  # noqa: E402, F401

# 隧道生命周期的门面：boot / state 传活对象；三个回调都用 lambda——单测替换
# `daemon.publish_ready` / `daemon.fail_boot` 时，调用点才解析实现（§1.3.6）。
TUNNEL = TunnelSupervisor(
    config=CONFIG,
    boot=BOOT,
    boot_lock=BOOT_LOCK,
    state=STATE,
    state_lock=STATE_LOCK,
    publish_fn=lambda: publish_ready(),
    set_phase_fn=lambda phase, detail=None: set_phase(phase, detail),
    fail_boot_fn=lambda code, message, tunnel=False: fail_boot(code, message, tunnel=tunnel),
)

# 切片⑥f 删掉了这里原有的 13 个**别名**（ensure_cloudflared / start_tunnel /
# tunnel_monitor / _spawn_tunnel_process 等）。理由与缓存域相同：它们只是 `TUNNEL` 上
# 同名方法的转手，内部调用一律 `self.*`，替换别名不会改变行为却会让断言保持绿色。
# 现在隧道域只有 `TUNNEL` 一个入口；二进制参数（路径 / URL / SHA256 / 大小上限）改
# `TUNNEL.binary` 的字段，patch `daemon.CLOUDFLARED_*` 只改只读副本、不影响下载路径。


# `tunnel_boot`（拉起常驻监管线程）随进程生命周期搬到 worker/app.py 的
# `DaemonApp.tunnel_boot`；本文件末尾按 `tunnel_boot = APP.tunnel_boot` 保留同名属性。


# ─────────────────────────────────────────────────────────────────────────────
# 进程生命周期（实现在 worker/app.py）
#
# 启动顺序、信号、退出清理与空闲看门狗搬进 worker/app.py 的 DaemonApp；本文件只保留
# **装配点**：把上面的符号以 lambda 传进去（不是函数对象），这样单测
# `mock.patch.object(d, "install_dependencies")` / "ensure_pipeline" 在调用点仍然生效
# ——直接传函数会把构造时刻的实现绑死在实例上（架构规格 §1.3.6 的假绿陷阱）。
#
# 装配留在本文件的原因：本文件仍是入口模块——启动器按 `daemon.main` /
# `daemon.set_embedded_config` 取符号，test/kernel-package.mjs 按
# `daemon.EMBEDDED_CONFIG_B64` 验证注入落地。这三件事搬进 app.py 要同时改启动器与
# 打包测试，单列在架构规格 §2.1 的待推进项里（⑥f 只删转发层，不动入口符号）。
# ─────────────────────────────────────────────────────────────────────────────

from worker.app import GPU_UNAVAILABLE_MESSAGE, DaemonApp  # noqa: E402, F401
from worker.runtime_context import WorkerContext  # noqa: E402

WORKER_CONTEXT = WorkerContext(
    config=CONFIG,
    state=STATE,
    boot=BOOT,
    state_lock=STATE_LOCK,
    boot_lock=BOOT_LOCK,
    gen_lock=GEN_LOCK,
    load_config=lambda: load_config(),
    apply_hf_token=lambda: apply_hf_token(),
    auth_missing=lambda: auth_missing(),
    protocol_version=lambda: protocol_version(),
    install_stream_tee=lambda: install_stream_tee(),
    install_dependencies=lambda: install_dependencies(),
    ensure_pipeline=lambda spec: ensure_pipeline(spec),
    classify_failure=lambda exc, default="generation_failed": classify_failure(exc, default=default),
    free_cuda_cache=lambda: free_cuda_cache(),
    set_phase=lambda phase, detail=None: (
        set_phase(phase, detail),
        publish_stage(phase) if phase in ("booting", "installing", "loading", "ready") else None,
    )[0],
    fail_boot=lambda code, message: fail_boot(code, message),
    publish_ready=lambda: publish_ready(),
    active_job_count=lambda: JOB_STORE.active_count(),
    queue_depth=lambda: JOB_STORE.queue_depth(),
    start_http_server=lambda port: start_http_server(port),
    start_job_worker=lambda: start_job_worker(),
    tunnel_monitor=lambda port: TUNNEL.monitor(port),
    cleanup_before_exit=lambda: _cleanup_before_exit(),
    announce_interval_sec=TUNNEL_ANNOUNCE_SEC,
)

APP = DaemonApp.from_context(WORKER_CONTEXT)

# 入口符号：启动器与 `python worker/daemon.py` 都按模块属性取（main 必须可调用）。
runtime_boot = APP.runtime_boot
tunnel_boot = APP.tunnel_boot
main = APP.run


if __name__ == "__main__":
    main()
