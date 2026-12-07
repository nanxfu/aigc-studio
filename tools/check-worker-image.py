#!/usr/bin/env python3
"""Worker 镜像基线一致性检查（GPU 运行时基线阶段 0）。

目的：把「Dockerfile 的 base / 运行用户 / 版本断言」与「requirements-gpu.txt 的锁定版本」
放在一起校验，避免出现下面这类静默漂移：

- 有人把 base 换回 Ubuntu（Python 3.10）但忘了改依赖断言 → 构建期才炸；
- 有人把 diffusers 升到 0.44 但 Dockerfile 断言还写着 0.43.0 → CI 构建失败却看不出原因；
- 有人为了修权限把 `USER worker` 加回来 → RunPod /workspace 挂载卷写不进去，
  运行时静默回退 /tmp/hf，容器盘被权重写爆；
- 有人在海外部署示例里塞回 `HF_ENDPOINT=hf-mirror.com` → 跨太平洋回源拉权重。

本脚本只做**一致性**校验，不判断版本号"是否最新"：版本选择由
docs/GPU_RUNTIME_BASELINE_PLAN.md 决定，改版本请同时改三处（base tag / 断言 / 依赖清单）。

用法：
    python tools/check-worker-image.py
    python tools/check-worker-image.py --quiet   # 只输出失败项与结论

退出码：0 通过，1 校验失败，2 文件缺失。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCKERFILE = ROOT / "worker" / "deploy" / "Dockerfile"
DOCKERFILE_3D = ROOT / "worker" / "deploy" / "Dockerfile.3d"
DOCKERFILE_3D_SLIM = ROOT / "worker" / "deploy" / "Dockerfile.3d-slim"
DOCKERFILE_TRELLIS2 = ROOT / "worker" / "deploy" / "Dockerfile.trellis2"
DOCKERFILE_VIDEO = ROOT / "worker" / "deploy" / "Dockerfile.video"
REQUIREMENTS = ROOT / "worker" / "requirements-gpu.txt"
REQUIREMENTS_3D = ROOT / "worker" / "requirements-gpu-3d.txt"
REQUIREMENTS_WORKSHOP = ROOT / "worker" / "requirements-gpu-workshop.txt"
REQUIREMENTS_VIDEO = ROOT / "worker" / "requirements-gpu-video.txt"
ENTRYPOINT = ROOT / "worker" / "deploy" / "docker-entrypoint.sh"
START_CONTAINER = ROOT / "worker" / "deploy" / "start-container.sh"
COMPILE_CACHE = ROOT / "worker" / "infra" / "compile_cache.py"
DEPS_FINGERPRINT = ROOT / "worker" / "deploy" / "deps_fingerprint.py"
REQUIREMENTS_TRELLIS2 = ROOT / "worker" / "requirements-gpu-trellis2.txt"
COMPOSE = ROOT / "worker" / "deploy" / "docker-compose.yml"
DOCKERIGNORE = ROOT / ".dockerignore"

# base tag 必须同时体现 torch 与 CUDA 版本：torch 从 tag 推导，CUDA 从 Dockerfile 断言读取。
BASE_TAG_RE = re.compile(r"pytorch/pytorch:(?P<torch>\d+\.\d+\.\d+)-cuda(?P<cuda>\d+\.\d+)-cudnn\d+-runtime")
BASE_TAG_3D_RE = re.compile(r"pytorch/pytorch:(?P<torch>\d+\.\d+\.\d+)-cuda(?P<cuda>\d+\.\d+)-cudnn\d+-devel")
PIN_RE = re.compile(r"^(?P<name>[A-Za-z0-9_.-]+)\s*==\s*(?P<version>[^\s;#]+)", re.MULTILINE)
# Dockerfile 断言写法：assert diffusers.__version__ == '0.43.0'
ASSERT_VERSION_RE = re.compile(r"assert\s+(?P<module>[A-Za-z_][A-Za-z0-9_]*)\.__version__\.startswith\('(?P<version>[^']+)'\)|assert\s+(?P<module2>[A-Za-z_][A-Za-z0-9_]*)\.__version__\s*==\s*'(?P<version2>[^']+)'")
ASSERT_CUDA_RE = re.compile(r"assert\s+torch\.version\.cuda\s*==\s*'(?P<cuda>[^']+)'")
ASSERT_PYTHON_RE = re.compile(r"sys\.version_info\[:2\]\s*==\s*\(3,\s*11\)")

# requirements 里的发行名 → Dockerfile 断言里用的模块名（两者不一定同名）。
MODULE_ALIASES = {
    "torch": "torch",
    "torchvision": "torchvision",
    "diffusers": "diffusers",
    "transformers": "transformers",
    "accelerate": "accelerate",
    "peft": "peft",
    "huggingface-hub": "huggingface_hub",
    "safetensors": "safetensors",
    "pillow": "PIL",
}
# 必须精确锁定的包：推理栈主版本 + 已知良好组合（LKGR）。统一用 `-` 归一（pip 不区分
# `huggingface_hub` 与 `huggingface-hub`，脚本里只认一种写法，避免同一包两份键）。
REQUIRED_PINS = ("torch", "torchvision", "diffusers", "transformers", "accelerate", "peft", "huggingface-hub")
REQUIRED_3D_PINS = ("trimesh", "scikit-image", "opencv-python-headless", "omegaconf", "fast-simplification")
REQUIRED_3D_IMPORTS = ("trimesh", "skimage", "cv2", "omegaconf", "fast_simplification")

# Phase 2：工坊运行期依赖必须烘进镜像，且每个 Dockerfile 都要真的安装它。
REQUIRED_WORKSHOP_PINS = ("omegaconf", "opencv-python-headless", "scipy", "vtracer")
REQUIRED_VIDEO_PINS = ("imageio-ffmpeg", "av", "sageattention")
REQUIRED_VIDEO_IMPORTS = ("imageio_ffmpeg", "av", "sageattention")
# 真机核查过的 PyPI 可用版本（2026-12-07）：av 的 14.3.0 从未发布；14.4.0 只发
# sdist（无 cp311 manylinux wheel），在 cu124 runtime 镜像里会走源码编译并失败；
# sageattention==1.0.6 为纯 Triton py3-none-any wheel（零 nvcc 编译依赖）。
VIDEO_PYPI_VERIFIED = {"imageio-ffmpeg": "0.6.0", "av": "14.2.0", "sageattention": "1.0.6"}
WORKSHOP_DOCKERFILES = {
    "deploy/Dockerfile": DOCKERFILE,
    "deploy/Dockerfile.3d": DOCKERFILE_3D,
    "deploy/Dockerfile.3d-slim": DOCKERFILE_3D_SLIM,
    "deploy/Dockerfile.trellis2": DOCKERFILE_TRELLIS2,
    "deploy/Dockerfile.video": DOCKERFILE_VIDEO,
}

failures: list[str] = []
notes: list[str] = []


def fail(message: str) -> None:
    failures.append(message)


def read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError as exc:
        print(f"[worker-image] 读取失败 {path}：{exc}", file=sys.stderr)
        raise SystemExit(2) from None


def parse_pins(text: str) -> dict[str, str]:
    """解析 `pkg==ver`（忽略注释行）；同一包出现多次时后者覆盖前者并记一条 note。"""
    pins: dict[str, str] = {}
    for match in PIN_RE.finditer(text):
        name = match.group("name").lower().replace("_", "-")
        version = match.group("version")
        if name in pins and pins[name] != version:
            notes.append(f"依赖清单里 {name} 出现了两个版本（{pins[name]} → {version}），以最后一条为准")
        pins[name] = version
    return pins


def check_base_image(dockerfile: str, *, pattern=BASE_TAG_RE, label="Dockerfile", kind="runtime") -> str | None:
    arg = re.search(r"^ARG\s+BASE_IMAGE=(?P<value>\S+)", dockerfile, re.MULTILINE)
    if not arg:
        fail(f"{label} 缺少 `ARG BASE_IMAGE=...`：CI 需要按 digest 覆盖基础镜像")
        return None
    if "FROM ${BASE_IMAGE}" not in dockerfile:
        fail(f"{label} 的 FROM 必须引用 ${{BASE_IMAGE}}，否则 --build-arg 固定 digest 无效")
    tag = arg.group("value")
    match = pattern.search(tag)
    if not match:
        fail(
            f"{label} 基础镜像 {tag!r} 不是预期的 pytorch {kind} 形态"
            f"（应为 pytorch/pytorch:<torch>-cuda<cuda>-cudnn<N>-{kind}）"
        )
        return None
    return match.group("torch")


def check_root_user(dockerfile: str) -> None:
    """云端镜像必须以 root 运行（规划 §12 决策 2）。"""
    if re.search(r"^USER\s+(?!root\b)\S+", dockerfile, re.MULTILINE):
        fail(
            "Dockerfile 出现非 root 的 USER：RunPod /workspace 挂载卷属主是 root:root，"
            "非 root 用户会静默回退 /tmp/hf 并写爆容器盘"
        )
    if re.search(r"^USER\s+root\b", dockerfile, re.MULTILINE):
        notes.append("Dockerfile 显式写了 USER root（等价于默认，不影响构建）")


def check_python_assertion(dockerfile: str) -> None:
    if not ASSERT_PYTHON_RE.search(dockerfile):
        fail("Dockerfile 缺少 Python 3.11 构建期断言（基础层被替换时要立刻失败）")


def check_pins(pins: dict[str, str]) -> None:
    for name in REQUIRED_PINS:
        if name not in pins:
            fail(f"requirements-gpu.txt 未精确锁定 {name}（缺少 `{name}==<version>`）")
    for name in ("torch", "torchvision"):
        version = pins.get(name)
        if version and "+cu124" not in version:
            fail(f"{name} 必须锁定 cu124 轮子（收到 {name}=={version}，应为 `{name}==<version>+cu124`）")
    if any(name.startswith("nvidia-") for name in pins):
        notes.append("依赖清单里出现 nvidia-* 包：CUDA 运行库应由基础镜像提供，单独安装会重复占体积")


def check_assertions(
    dockerfile: str,
    pins: dict[str, str],
    base_torch: str | None,
    *,
    expected_cuda: str = "12.4",
    pin_overrides: dict[str, str] | None = None,
) -> None:
    """Dockerfile 的版本断言必须与 requirements 的锁定值一致（两边不许各说各话）。"""
    effective_pins = dict(pins)
    if pin_overrides:
        effective_pins.update(pin_overrides)
    asserted: dict[str, str] = {}
    for match in ASSERT_VERSION_RE.finditer(dockerfile):
        module = match.group("module") or match.group("module2")
        version = match.group("version") or match.group("version2")
        asserted[module] = version
    if not asserted:
        fail("Dockerfile 缺少依赖版本断言（torch / diffusers / transformers 至少要断言）")
        return
    for name, module in MODULE_ALIASES.items():
        pinned = effective_pins.get(name)
        if not pinned:
            continue
        if module not in asserted:
            if name in REQUIRED_PINS:
                fail(f"Dockerfile 缺少 {name} 的版本断言：构建期无法确认 pip 没换版本")
            continue
        expected = pinned.split("+")[0]
        if asserted[module] != expected:
            fail(
                f"{name} 版本不一致：requirements={pinned}，Dockerfile 断言={asserted[module]}"
            )
    if base_torch and "torch" in effective_pins and effective_pins["torch"].split("+")[0] != base_torch:
        fail(f"基础镜像 torch={base_torch} 与 requirements torch={effective_pins['torch']} 不一致（会触发重装）")
    cuda = ASSERT_CUDA_RE.search(dockerfile)
    if not cuda:
        fail(f"Dockerfile 缺少 `torch.version.cuda` 断言：无法确认装的是 cu{expected_cuda.replace('.', '')} 轮子")
    elif cuda.group("cuda") != expected_cuda:
        fail(f"Dockerfile 断言的 CUDA 版本是 {cuda.group('cuda')}，基线要求 {expected_cuda}")


def check_video_assertions(dockerfile_video: str, pins_video: dict[str, str]) -> None:
    """视频镜像的断言必须覆盖它自己那份 requirements 锁定的版本。

    这里只校验"两边一致"，不发网络请求；但两次真机都验证过：锁一个 PyPI 上不存在的
    版本（如 av==14.3.0）时，Dockerfile 断言写得再一致也救不了 pip 解析。所以下面
    额外把已核查过的可用版本记成基线，漂移时给出明确提示。
    """
    asserted = {
        match.group("name"): match.group("version")
        for match in re.finditer(
            r"assert\s+md\.version\('(?P<name>[^']+)'\)\s*==\s*'(?P<version>[^']+)'",
            dockerfile_video,
        )
    }
    for name in REQUIRED_VIDEO_PINS:
        pinned = pins_video.get(name)
        if not pinned:
            continue
        actual = asserted.get(name)
        if actual is None:
            fail(f"Dockerfile.video 缺少 {name} 的 importlib.metadata 版本断言")
            continue
        if actual != pinned:
            fail(f"{name} 版本不一致：requirements-video={pinned}，Dockerfile.video 断言={actual}")
    for name, known_ok in VIDEO_PYPI_VERIFIED.items():
        pinned = pins_video.get(name)
        if pinned and pinned != known_ok:
            fail(
                f"{name}=={pinned} 不在已核查的 PyPI 可用版本基线（{name}=={known_ok}）；"
                "改版本前先确认该版本真实存在并能安装"
            )


def check_entrypoint(entrypoint: str) -> None:
    if "AIGC_WORKER_TOKEN" not in entrypoint:
        fail("入口脚本没有处理 AIGC_WORKER_TOKEN（RunPod / Vast 只给环境变量）")
    if "--token-file" not in entrypoint:
        fail("入口脚本没有把 Token 落成 --token-file（值会出现在进程参数里）")
    if "--no-install" not in entrypoint:
        fail("入口脚本没有传 --no-install：容器每次启动都会重新 pip 安装")


MIRROR_RE = re.compile(r"HF_ENDPOINT\s*[:=]\s*[\"']?https?://hf-mirror", re.IGNORECASE)


def _strip_comments(text: str) -> str:
    """去掉整行注释（Dockerfile / shell / YAML 都是 `#`）：只校验真正会生效的配置。

    注释里出现 `HF_ENDPOINT=hf-mirror.com` 是**说明不要这么配**，不能被当成违规。
    """
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))


def check_no_mirror(texts: dict[str, str]) -> None:
    for label, text in texts.items():
        if MIRROR_RE.search(_strip_comments(text)):
            fail(f"{label} 把 HF_ENDPOINT 指到了 hf-mirror.com：海外节点（RunPod / Vast）不应使用国内镜像源")


def check_dockerignore(text: str) -> None:
    for entry in ("node_modules", "models", "release", ".git"):
        if entry not in text:
            fail(f".dockerignore 未排除 {entry}：构建上下文会带上无关内容（镜像层与上传时间都会变大）")
    if re.search(r"^worker/?$", text, re.MULTILINE):
        fail(".dockerignore 把 worker/ 排除了：镜像里将没有代码")


def check_3d_image(dockerfile_3d: str, requirements_3d: str, base_pins: dict[str, str]) -> None:
    """校验独立 3D devel 镜像基线，避免与 2D 锁定版本或依赖约束漂移。"""
    pins_3d = parse_pins(requirements_3d)
    for name in REQUIRED_3D_PINS:
        if name not in pins_3d:
            fail(f"requirements-gpu-3d.txt 未精确锁定 {name}（缺少 `{name}==<version>`）")
    if any(name.startswith("nvidia-") for name in pins_3d):
        notes.append("requirements-gpu-3d.txt 里出现 nvidia-* 包：CUDA 运行库应由基础镜像提供")

    base_torch_3d = check_base_image(
        dockerfile_3d, pattern=BASE_TAG_3D_RE, label="Dockerfile.3d", kind="devel"
    )
    if re.search(r"^USER\s+(?!root\b)\S+", dockerfile_3d, re.MULTILINE):
        fail("Dockerfile.3d 出现非 root 的 USER：挂载卷属主是 root:root，非 root 用户会写不进缓存")
    if not ASSERT_PYTHON_RE.search(dockerfile_3d):
        fail("Dockerfile.3d 缺少 Python 3.11 构建期断言")
    if "AIGC_WORKER_PROFILE=3d-devel" not in dockerfile_3d:
        fail("Dockerfile.3d 缺少 AIGC_WORKER_PROFILE=3d-devel 环境变量声明")
    if not re.search(r"pip install[^\n]*requirements-gpu\.txt[^\n]*requirements-gpu-3d\.txt", dockerfile_3d):
        fail("Dockerfile.3d 应在同一条 pip install 中联合解析 requirements-gpu.txt 与 requirements-gpu-3d.txt")
    check_assertions(dockerfile_3d, base_pins, base_torch_3d)
    for mod in REQUIRED_3D_IMPORTS:
        if mod not in dockerfile_3d:
            fail(f"Dockerfile.3d 构建期导入断言缺少 3D 依赖 {mod}")


def check_video_image(dockerfile_video: str, requirements_video: str, base_pins: dict[str, str]) -> None:
    """校验开源视频轻量镜像基线（零 ComfyUI / runtime 无 nvcc / 精确锁版本）。"""
    pins_video = parse_pins(requirements_video)
    for name in REQUIRED_VIDEO_PINS:
        if name not in pins_video:
            fail(f"requirements-gpu-video.txt 未精确锁定 {name}（缺少 `{name}==<version>`）")
    if "comfyui" in _strip_comments(dockerfile_video).lower() or "comfyui" in _strip_comments(requirements_video).lower():
        fail("视频 Worker 镜像违背零 ComfyUI 红线：禁止引入 ComfyUI 或 custom_nodes")

    base_torch_video = check_base_image(
        dockerfile_video, pattern=BASE_TAG_RE, label="Dockerfile.video", kind="runtime"
    )
    if re.search(r"^USER\s+(?!root\b)\S+", dockerfile_video, re.MULTILINE):
        fail("Dockerfile.video 出现非 root 的 USER：挂载卷属主是 root:root，非 root 用户会写不进缓存")
    if not ASSERT_PYTHON_RE.search(dockerfile_video):
        fail("Dockerfile.video 缺少 Python 3.11 构建期断言")
    if "AIGC_WORKER_PROFILE=video-runtime" not in dockerfile_video:
        fail("Dockerfile.video 缺少 AIGC_WORKER_PROFILE=video-runtime 环境变量声明")
    if "requirements-gpu-video.txt" not in dockerfile_video:
        fail("Dockerfile.video 未安装 requirements-gpu-video.txt")
    # 视频镜像已升至 PyTorch 2.7.1 + CUDA 12.8 以支持 Blackwell (sm_120: RTX 5090 / PRO 6000)
    check_assertions(
        dockerfile_video,
        base_pins,
        base_torch_video,
        expected_cuda="12.8",
        pin_overrides={"torch": "2.7.1+cu128", "torchvision": "0.22.1+cu128"},
    )
    for mod in REQUIRED_VIDEO_IMPORTS:
        if mod not in dockerfile_video:
            fail(f"Dockerfile.video 构建期导入断言缺少视频依赖 {mod}")


def check_workshop_baked(dockerfiles: dict[str, str], requirements_workshop: str) -> None:
    """Phase 2：工坊按需依赖必须锁定并烘进每个云镜像。

    否则第一次 remove-bg / pbr / depth 任务会在推理中途跑 pip，把「拉完即推理」
    变成不可预期的联网等待。
    """
    pins = parse_pins(requirements_workshop)
    for name in REQUIRED_WORKSHOP_PINS:
        if name not in pins:
            fail(f"requirements-gpu-workshop.txt 未精确锁定 {name}（缺少 `{name}==<version>`）")
    for label, text in dockerfiles.items():
        if "requirements-gpu-workshop.txt" not in text:
            fail(f"{label} 未安装 requirements-gpu-workshop.txt：工坊依赖会退回运行期在线安装")


def check_compile_cache_wiring(compile_cache: str, entrypoint: str, start_container: str) -> None:
    """缓存变量必须在 import torch 前写入，且必须有指纹分片。"""
    for variable in ("TRITON_CACHE_DIR", "TORCHINDUCTOR_CACHE_DIR"):
        if variable not in compile_cache:
            fail(f"compile_cache.py 未处理 {variable}")
    if "image_fingerprint" not in compile_cache:
        fail("compile_cache.py 缺少 image_fingerprint：镜像升级后会命中旧 ABI 的 cubin")
    if "compile_cache.py" not in entrypoint:
        fail("docker-entrypoint.sh 未调用 compile_cache.py：容器内首次 Triton JIT 不会落盘")
    if "compile_cache.py" not in start_container:
        fail("start-container.sh 未调用 compile_cache.py：租用容器重启后仍会重新 JIT")


def check_start_container_fingerprint(start_container: str) -> None:
    """依赖指纹必须覆盖清单 + 解释器，并在安装后复核。"""
    required = (
        "deps_fingerprint.py",
        "verify --requirements",
        "check-torch",
        "--marker",
        "--skip-marker",
        "uv pip install",
        "requirements-gpu-workshop.txt",
    )
    for needle in required:
        if needle not in start_container:
            fail(f"start-container.sh 缺少 {needle!r}：依赖跳过或 uv 回退不完整")


def check_deps_fingerprint_script(text: str) -> None:
    """指纹算法必须包含 torch 版本与文件内容，否则镜像升级后可能误跳过。"""
    for needle in ("torch=", "_file_digest", "version=", "importlib.metadata", "torch_floor_problem"):
        if needle not in text:
            fail(f"deps_fingerprint.py 缺失 {needle!r}：指纹不足以识别镜像/清单变化")


def verify_pypi_wheels(pins: dict[str, str], *, label: str) -> None:
    """可选联网校验：确认锁定版本在 PyPI 真实存在，且提供 Linux x86_64 cp311/通用 wheel。

    避免 `av==14.3.0`（不存在）或 `av==14.4.0`（仅 sdist 无 cp311 manylinux wheel）
    在镜像构建期才暴露。
    """
    for name, version in sorted(pins.items()):
        # torch/torchvision 带 +cu124 来自 PyTorch 专有源，跳过 PyPI 官方源检查
        if "+cu" in version:
            continue
        url = f"https://pypi.org/pypi/{name}/{version}/json"
        try:
            with urllib.request.urlopen(url, timeout=15) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            fail(f"[{label}] PyPI 上不存在 {name}=={version}（HTTP {exc.code}）")
            continue
        except OSError as exc:
            fail(f"[{label}] 查询 PyPI {name}=={version} 失败：{exc}")
            continue

        urls = data.get("urls") or []
        wheels = [u.get("filename", "") for u in urls if u.get("packagetype") == "bdist_wheel"]
        if not wheels:
            fail(f"[{label}] {name}=={version} 在 PyPI 上没有任何 wheel（仅 sdist，runtime 镜像无编译链）")
            continue

        def compatible(fname: str) -> bool:
            low = fname.lower()
            if "none-any.whl" in low:
                return True
            linux_ok = ("manylinux" in low or "linux_x86_64" in low) and "x86_64" in low
            py_ok = ("cp311" in low) or ("abi3" in low) or ("py3" in low)
            return linux_ok and py_ok

        if not any(compatible(f) for f in wheels):
            fail(
                f"[{label}] {name}=={version} 缺少 Linux x86_64 cp311/abi3/py3 wheel"
                f"（现有 {len(wheels)} 个 wheel 均不匹配，runtime 镜像会退回源码编译）"
            )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="校验 Worker 镜像基线与依赖锁定是否自洽")
    parser.add_argument("--quiet", action="store_true", help="只输出失败项与结论")
    parser.add_argument(
        "--verify-pypi",
        action="store_true",
        help="联网查询 PyPI 确认视频/工坊锁定版本存在且具备 Linux x86_64 cp311 wheel",
    )
    options = parser.parse_args(argv)

    dockerfile = read(DOCKERFILE)
    dockerfile_3d = read(DOCKERFILE_3D)
    requirements = read(REQUIREMENTS)
    requirements_3d = read(REQUIREMENTS_3D)
    requirements_workshop = read(REQUIREMENTS_WORKSHOP)
    dockerfile_video = read(DOCKERFILE_VIDEO)
    requirements_video = read(REQUIREMENTS_VIDEO)
    entrypoint = read(ENTRYPOINT)
    start_container = read(START_CONTAINER)
    compile_cache = read(COMPILE_CACHE)
    deps_fingerprint = read(DEPS_FINGERPRINT)
    compose = read(COMPOSE)
    dockerignore = read(DOCKERIGNORE)
    workshop_dockerfiles = {
        label: read(path) for label, path in WORKSHOP_DOCKERFILES.items()
    }

    pins = parse_pins(requirements)
    base_torch = check_base_image(dockerfile)
    check_root_user(dockerfile)
    check_python_assertion(dockerfile)
    check_pins(pins)
    check_assertions(dockerfile, pins, base_torch)
    check_entrypoint(entrypoint)
    check_3d_image(dockerfile_3d, requirements_3d, pins)
    check_video_image(dockerfile_video, requirements_video, pins)
    check_video_assertions(dockerfile_video, parse_pins(requirements_video))
    check_workshop_baked(workshop_dockerfiles, requirements_workshop)
    if options.verify_pypi:
        verify_pypi_wheels(parse_pins(requirements_video), label="requirements-gpu-video.txt")
        verify_pypi_wheels(parse_pins(requirements_workshop), label="requirements-gpu-workshop.txt")
    check_compile_cache_wiring(compile_cache, entrypoint, start_container)
    check_start_container_fingerprint(start_container)
    check_deps_fingerprint_script(deps_fingerprint)
    check_no_mirror(
        {
            "deploy/Dockerfile": dockerfile,
            "deploy/Dockerfile.3d": dockerfile_3d,
            "deploy/Dockerfile.3d-slim": workshop_dockerfiles["deploy/Dockerfile.3d-slim"],
            "deploy/Dockerfile.trellis2": workshop_dockerfiles["deploy/Dockerfile.trellis2"],
            "deploy/Dockerfile.video": dockerfile_video,
            "deploy/docker-entrypoint.sh": entrypoint,
            "deploy/start-container.sh": start_container,
            "deploy/docker-compose.yml": compose,
        }
    )
    check_dockerignore(dockerignore)

    if not options.quiet:
        print("[worker-image] 当前基线：")
        print(f"  base      = {base_torch and 'pytorch/pytorch:' + base_torch + '-cuda12.4-cudnn9-runtime'}")
        for name in REQUIRED_PINS:
            print(f"  {name:<16}= {pins.get(name, '(未锁定)')}")
        for note in notes:
            print(f"  note: {note}")

    if failures:
        print("[worker-image] 检查失败：", file=sys.stderr)
        for line in failures:
            print(f"  - {line}", file=sys.stderr)
        return 1
    print(
        f"[worker-image] OK 检查项通过（锁定 {len(REQUIRED_PINS)} 个核心依赖 + "
        f"{len(REQUIRED_3D_PINS)} 个 3D 依赖 + {len(REQUIRED_WORKSHOP_PINS)} 个工坊依赖 + "
        f"{len(REQUIRED_VIDEO_PINS)} 个视频依赖）"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
