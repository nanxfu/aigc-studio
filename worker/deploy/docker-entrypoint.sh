#!/bin/sh
# 容器入口：把「云厂商注入的环境变量」翻译成 worker_server 的参数。
#
# 为什么需要它（RunPod / Vast 等容器平台）：
#  - 平台通常只给环境变量，不保证能挂载 /run/secrets/worker-token；
#  - 网络卷/容器盘的挂载点经常是 root 所有（镜像以 root 运行即可写，见 Dockerfile 说明）；
#  - 启动命令应保持一条：`docker run -e AIGC_WORKER_TOKEN=... image`。
#
# 兼容旧用法：显式传 `--token-file /path` 时优先用参数；Docker Compose 的
# `/run/secrets/worker-token` 仍然有效。
set -eu

TOKEN_FILE="${AIGC_WORKER_TOKEN_FILE:-/run/secrets/worker-token}"
if [ ! -s "$TOKEN_FILE" ] && [ -n "${AIGC_WORKER_TOKEN:-}" ]; then
  # 平台只给环境变量：落到容器内 0600 临时文件，避免出现在进程参数里。
  TOKEN_FILE="/tmp/aigc-worker-token"
  umask 077
  printf '%s' "$AIGC_WORKER_TOKEN" > "$TOKEN_FILE"
  # 显式 chmod：文件若被上一次启动留下（同容器内重启），umask 不会改动已有权限。
  chmod 600 "$TOKEN_FILE" 2>/dev/null || true
fi

# 模型缓存目录：root 运行时可写任意挂载卷；显式 --user 覆盖成非 root 时仍可能写不进去，
# 这时回退 /tmp 并明确告警（不持久化，但至少不会因权限问题直接启动失败）。
if [ -n "${HF_HOME:-}" ]; then
  if ! mkdir -p "$HF_HOME" 2>/dev/null || [ ! -w "$HF_HOME" ]; then
    echo "[entrypoint] HF_HOME=$HF_HOME 不可写，回退到 /tmp/hf（本次不持久）" >&2
    HF_HOME=/tmp/hf
    export HF_HOME
    mkdir -p "$HF_HOME"
  fi
fi

# JIT 缓存（Phase 2）：Triton / TorchInductor / CUDA driver 在 import 时决定缓存目录，
# 所以必须在 exec python 之前写进环境。只在真正挂载的卷上启用——overlay 容器层与
# tmpfs 重启即失效，缓存写进去只会让镜像层变大。缓存目录再按 image fingerprint 分片，
# 镜像升级后不会命中旧 ABI 的 cubin。显式设置的环境变量与 AIGC_COMPILE_CACHE=off 优先。
if [ "$(printf '%s' "${AIGC_COMPILE_CACHE:-}" | tr '[:upper:]' '[:lower:]')" != "off" ]; then
  # 放在 HF_HOME 同卷：模型卷（RunPod /workspace、命名卷 /models/hf）本来就持久，
  # 而 /models 本身可能仍是容器 overlay 层，用它做挂载判定会误判为非持久。
  CACHE_ROOT="${AIGC_COMPILE_CACHE_DIR:-${HF_HOME:-/models/hf}/compile-cache}"
  CACHE_ENV_FILE=/tmp/aigc-compile-cache.env
  rm -f "$CACHE_ENV_FILE"
  if python3 /app/worker/infra/compile_cache.py \
      --root "$CACHE_ROOT" --mount-check "$CACHE_ROOT" --write-env "$CACHE_ENV_FILE" 2>/dev/null; then
    if [ -s "$CACHE_ENV_FILE" ]; then
      # shellcheck disable=SC1090
      . "$CACHE_ENV_FILE"
      echo "[entrypoint] JIT 缓存已落盘：triton=$TRITON_CACHE_DIR" >&2
    else
      echo "[entrypoint] 未检测到持久化挂载，跳过 JIT 缓存落盘" >&2
    fi
  else
    echo "[entrypoint] WARN JIT 缓存配置失败，继续用默认临时目录" >&2
  fi
fi

# 显存与下载策略：默认开启 hf_xet 高性能并发拉取以压低冷启动时间。
export HF_XET_HIGH_PERFORMANCE="${HF_XET_HIGH_PERFORMANCE:-1}"
echo "[entrypoint] cpu_offload=${AIGC_WORKER_CPU_OFFLOAD:-auto} hf_home=${HF_HOME:-unset} hf_xet=${HF_XET_HIGH_PERFORMANCE} triton_cache=${TRITON_CACHE_DIR:-unset} inductor_cache=${TORCHINDUCTOR_CACHE_DIR:-unset}" >&2

set -- --host "${AIGC_WORKER_HOST:-auto}" --port "${AIGC_WORKER_PORT:-8765}" --no-install "$@"
if [ -s "$TOKEN_FILE" ]; then
  set -- "$@" --token-file "$TOKEN_FILE"
fi
exec python3 /app/worker/worker_server.py "$@"
