# ─────────────────────────────────────────────────────────────────────────────
# pipeline_loader：共享依赖安装、调度器、Diffusers 构建入口与签名过滤（单份源码）
#
# 维护约定：
# 1. 本模块随 worker/ 整包进 Kernel 源码包（Batch 0 起不再有 @@INLINE 拼接）；
#    daemon 与 tools/payload/verify-model.py 都以扁平导入 `from pipeline_loader import …`
#    取同一份实现——两条 sys.path（仓库根 + worker/）由启动器与单测共同满足。
# 2. 具体的 sdxl / sdxl-lora / flux2 分支在 `worker/inference/loaders/diffusers.py`；
#    本模块的 `load_diffusers_pipeline` 只是按名字分派的兼容入口（打包清单与验证脚本
#    按文件名钉住了它，见 test/check-verify-model.mjs）。
# 3. 模块顶层只 import 标准库（inspect / os / sys），不在模块加载期触发 torch /
#    diffusers 等重库，保证 daemon 与 payload 隔离导入自检可通过。
# 4. 禁止与 daemon.py / verify-model.py / anima_runtime.py 顶层符号冲突。
# ─────────────────────────────────────────────────────────────────────────────

import inspect
import os
import shutil
import sys

# ── 依赖分层（Phase 1） ────────────────────────────────────────────────────────
#
# 核心必装集：任何扩散会话都要，缺一不可。
#   diffusers / transformers / accelerate / peft。
# 按需扩展集：只由「实际要跑的 loader / 算子」决定，不再随每次冷启动无条件安装
#   （Colab 基线里这 3 个包占 ~21.6s 的 pip 时间，其中 kornia/gguf 对多数文生图模型
#    完全用不到）。
#   - gguf==0.19.0：只有 `sdxl-gguf` / `quantization.scheme=gguf` / `ggufFile` 需要；
#   - kornia / timm：只有工坊 / 3D 类伪 loader 需要（BiRefNet remote code 与
#     Apple SHARP 3DGS）；文生图预加载一律不装。
PIP_INSTALL_CORE = ("diffusers", "transformers", "accelerate", "peft")
PIP_INSTALL_OPTIONAL = ("kornia", "timm", "gguf==0.19.0")
PIP_INSTALL = PIP_INSTALL_CORE

# 工坊 / 3D 伪 loader（真源在 worker/transport/validator.py，这里只按名字判定，
# 不反向 import 协议层：validator 会连带拉起参考图编解码模块）。测试
# test_cold_start_phase1.py 断言这两组常量与 validator 逐字一致。
WORKSHOP_EXTRA_LOADERS = ("workshop", "mesh3d", "mesh3d-paint", "spatial3dgs")
WORKSHOP_EXTRA_PACKAGES = ("kornia", "timm")

# torchao 冲突下限：diffusers 0.43 的 TorchAoConfig 走 `torchao.core.config` 与
# `torchao.prototype.safetensors`（>=0.16.0 才有）。低于该版本的预装包（Kaggle 镜像
# 自带 0.10.0）会在 `import diffusers` 阶段撞 C++ ABI；达到下限的版本必须保留——
# 视频镜像的 NVFP4 档位依赖它（见 docs/plans/LTX25_MATRIX_AND_5090_PLAN.md）。
TORCHAO_CONFLICT_BELOW = "0.16.0"
PIP_UNINSTALL = ("torchao",)

# When a maintained plan is active, every package it names becomes an exact
# constraint instead of a floating reinstall.  Otherwise a dynamic host's
# ``pip install -U`` can silently move a verified plan to a newer engine.
PINNED_DEPENDENCY_PACKAGES = ("torch", "torchvision", "transformers", "accelerate", "peft", "diffusers")


def pipeline_dependency_packages(spec: dict | None) -> tuple[str, ...]:
    """Explicit, plan-owned dependency requirements; never replace the global baseline.

    Exact ``version`` pins are used by image-backed containers.  Dynamic
    environments may declare ``{"minVersion": "x.y.z"}`` instead; inventing an
    exact pin there would reject a newer compatible build reported by /health.
    """
    import re

    pins = (spec or {}).get("dependencyVersions", {})
    if not isinstance(pins, dict):
        raise ValueError("pipeline.dependencyVersions 必须是对象")
    allowed = {"torch", "torchvision", "transformers", "accelerate", "peft", "diffusers"}
    requirements: list[str] = []
    for name, requirement in pins.items():
        if name not in allowed:
            raise ValueError("pipeline.dependencyVersions 包含不支持的包")
        if isinstance(requirement, str):
            if not re.fullmatch(r"\d+(?:\.\d+)+", requirement):
                raise ValueError("pipeline.dependencyVersions 包含非固定版本")
            requirements.append(f"{name}=={requirement}")
            continue
        if not isinstance(requirement, dict):
            raise ValueError("pipeline.dependencyVersions 条目必须是版本字符串或对象")
        exact = requirement.get("version")
        minimum = requirement.get("minVersion")
        if isinstance(exact, str) and re.fullmatch(r"\d+(?:\.\d+)+", exact) and minimum is None:
            requirements.append(f"{name}=={exact}")
        elif isinstance(minimum, str) and re.fullmatch(r"\d+(?:\.\d+)+", minimum) and exact is None:
            requirements.append(f"{name}>={minimum}")
        else:
            raise ValueError("pipeline.dependencyVersions 条目必须且只能声明 version 或 minVersion")
    return tuple(requirements)


def maintained_dependency_constraints(spec: dict | None) -> tuple[str, ...]:
    """Exact pins for every dependency a maintained plan relies on.

    The plan names the engine version and often a paired torch family.  The
    remaining packages are automatically upgraded by ``PIP_INSTALL``; constrain
    them too so a container that claims to be image-pinned cannot drift at boot.
    """
    spec = spec or {}
    pins = spec.get("dependencyVersions") or {}
    if not isinstance(pins, dict):
        raise ValueError("pipeline.dependencyVersions 必须是对象")
    manifest = spec.get("maintainedPlan")
    if not isinstance(manifest, dict):
        return ()
    engine = manifest.get("engine")
    if engine != "diffusers":
        return ()
    versions = dict(pins)
    if isinstance(manifest.get("version"), str):
        versions.setdefault("diffusers", manifest["version"])
    requirements = list(pipeline_dependency_packages({"dependencyVersions": versions}))
    return tuple(requirements)


def pip_env() -> dict[str, str]:
    """构建非交互 pip 子进程环境变量。"""
    env = dict(os.environ)
    env.setdefault("PIP_DISABLE_PIP_VERSION_CHECK", "1")
    env.setdefault("PIP_NO_INPUT", "1")
    return env


def _declares_gguf(spec: dict) -> bool:
    """该 spec 是否真的会用到 ``gguf``：loader 名、量化 scheme、GGUF 权重文件名。"""
    loader = str(spec.get("loader") or "").strip().lower()
    if loader == "sdxl-gguf" or loader.startswith("video"):
        # video-* 与伪 loader ``video`` 的权重走 Q4_K_M / Q8_0 的 .gguf 文件
        # （见 worker/inference/video_wan22.py 与 video_ltx25.py），缺包即加载失败。
        return True
    if bool(spec.get("ggufFile")):
        return True
    quant = spec.get("quantization")
    if isinstance(quant, dict) and str(quant.get("scheme") or "").strip().lower() == "gguf":
        return True
    assets = spec.get("videoAssets")
    if isinstance(assets, dict):
        for key in ("highNoiseTransformer", "lowNoiseTransformer", "textEncoder"):
            block = assets.get(key)
            if isinstance(block, dict) and str(block.get("file") or "").lower().endswith(".gguf"):
                return True
    return False


def optional_dependency_packages(spec: dict | None) -> tuple[str, ...]:
    """按模型加载器 / 算子返回按需依赖（不再无条件随每次冷启动安装）。

    判定规则（全部来自 spec 本身，不看环境）：

    - ``gguf==0.19.0``：``sdxl-gguf``、``video*``、``quantization.scheme=gguf``、
      顶层 ``ggufFile``，或 ``videoAssets`` 里出现 ``.gguf`` 权重；
    - ``kornia`` / ``timm``：工坊与 3D 类伪 loader。BiRefNet 的 remote code 与
      Apple SHARP 3DGS 都直接 import 它们（``worker/local_workshop.py`` 的探针为此
      显式断言），文生图 / 图生图公共路径完全用不到。

    返回顺序固定：先 gguf 再 kornia/timm，便于日志与测试逐字断言。
    """
    if not isinstance(spec, dict):
        return ()
    packages: list[str] = []
    if _declares_gguf(spec):
        packages.append("gguf==0.19.0")
    loader = str(spec.get("loader") or "").strip().lower()
    if loader in WORKSHOP_EXTRA_LOADERS:
        packages.extend(WORKSHOP_EXTRA_PACKAGES)
    return tuple(packages)


def detect_uv_bin() -> str | None:
    """探测环境中可用的 uv 可执行文件；不存在时返回 None（回退 pip）。"""
    return (os.environ.get("AIGC_STUDIO_UV_PATH") or "").strip() or shutil.which("uv")


def uv_needs_system_flag() -> bool:
    """uv 是否要给 ``--system``：只有**非虚拟环境**的系统解释器才需要。

    ``uv pip install --python <venv>/bin/python --system`` 会直接报
    ``No system Python installation found``——Kaggle / Colab 的系统解释器要这个标志，
    而 AutoDL 的 conda 环境、本机 venv 与 Colab 的 ``/content/.venv`` 都不能带。
    判定与 pip 自己的口径一致：``sys.prefix == sys.base_prefix`` 且没有 ``CONDA_PREFIX``。
    """
    if os.environ.get("CONDA_PREFIX"):
        return False
    return sys.prefix == sys.base_prefix


def _uv_argv(uv_bin: str, action: str) -> list[str]:
    """``uv pip <action> --python <sys.executable>``（按环境决定是否附 ``--system``）。"""
    argv = [uv_bin, "pip", action, "--python", sys.executable]
    if uv_needs_system_flag():
        argv.append("--system")
    return argv


def pip_uninstall_argv(
    packages: tuple[str, ...] | list[str] | None = None,
    *,
    use_uv: bool | None = None,
) -> list[str]:
    """返回卸载冲突预装包（默认 torchao）的 argv；存在 uv 时优先走 uv pip uninstall。"""
    targets = PIP_UNINSTALL if packages is None else tuple(packages)
    uv_bin = None if use_uv is False else detect_uv_bin()
    if uv_bin:
        return [*_uv_argv(uv_bin, "uninstall"), *targets]
    return [sys.executable, "-m", "pip", "uninstall", "-y", "-q", *targets]


def pip_install_argv(
    constraints_path: str | None = None,
    *,
    extra_packages=(),
    packages: tuple[str, ...] | list[str] | None = None,
    upgrade: bool = False,
    use_uv: bool | None = None,
) -> list[str]:
    """返回安装依赖的 argv：优先 uv pip install，不可用时回退 pip；默认不加 -U。"""
    uv_bin = None if use_uv is False else detect_uv_bin()
    if uv_bin:
        argv = _uv_argv(uv_bin, "install")
    else:
        argv = [sys.executable, "-m", "pip", "install", "--progress-bar", "off"]
    if upgrade:
        argv.append("-U")
    if constraints_path:
        argv.extend(["-c", constraints_path])
    argv.extend(PIP_INSTALL if packages is None else packages)
    argv.extend(extra_packages)
    return argv


def pip_fallback_argv(argv: list[str]) -> list[str] | None:
    """把一条 uv argv 换成等价的 ``python -m pip`` argv；本来就不是 uv 时返回 None。

    用途：``uv`` 存在但不可用（镜像里是 pipx 装的老版本、pip 配置把索引锁死、
    ``--system`` 与解释器不匹配……）时，安装与卸载都要能平稳退回标准 pip，
    而不是把整次会话判成 ``dependency_install_failed``。参数顺序保持语义等价：
    ``-U`` / ``-c <path>`` / 包列表原样搬过去，只替换可执行前缀。
    """
    if not argv:
        return None
    action = argv[2] if len(argv) > 2 else ""
    if len(argv) < 3 or argv[1] != "pip" or action not in ("install", "uninstall"):
        return None
    rest: list[str] = []
    index = 3
    while index < len(argv):
        item = argv[index]
        if item in ("--python", "-p", "--system"):
            index += 2 if item in ("--python", "-p") else 1
            continue
        rest.append(item)
        index += 1
    if action == "uninstall":
        return [sys.executable, "-m", "pip", "uninstall", "-y", "-q", *rest]
    return [sys.executable, "-m", "pip", "install", "--progress-bar", "off", *rest]


def _loader_short(exc: BaseException, limit: int = 600) -> str:
    text = f"{type(exc).__name__}: {exc}"
    return " ".join(text.split())[:limit]


def is_oom_error(exc: BaseException) -> bool:
    """判断异常是否属于显存/内存不足（OOM 不做 variant 回退重试，直接上抛）。"""
    name = type(exc).__name__
    text = f"{name}: {exc}".lower()
    return (
        name in ("OutOfMemoryError", "CudaOutOfMemoryError")
        or "out of memory" in text
        or "insufficient memory" in text
        or "cuda error: out of memory" in text
    )


def is_gated_repo_error(exc: BaseException) -> bool:
    """判断异常是否来自 Hugging Face 受限仓库（gated / 未同意许可 / Token 无权限）。

    这类错误不会因为换 variant 重试而变好：立即停止重试并把原始原因抛给上层，
    避免第二次尝试用「不是本地目录 / 不是有效模型 id」覆盖掉真正的 401 授权信息。
    """
    name = type(exc).__name__
    text = f"{name}: {exc}".lower()
    return (
        "gated" in text
        or "access to model" in text
        or "is restricted" in text
        or ("private repository" in text and "huggingface" in text)
        or ("401 client error" in text and "huggingface" in text)
        or ("403 client error" in text and "huggingface" in text)
    )


# ── 调度器配方表 ───────────────────────────────────────────────────────
#
# 每种 `pipeline.scheduler.type` 一条配方：diffusers 类名 + 由 spec 生成 kwargs 与日志正文。
# 改成表驱动是为了符合开闭原则：新增调度器只加一行，不用在五个分支后面继续 elif。
# 注意 `dpmpp-sde-karras` 映射的是 **Singlestep**（历史行为，与 2m 的 Multistep 不同），
# 这不是笔误，改动会让出图结果变化。

def _euler_recipe(spec: dict) -> tuple[dict, str]:
    spacing = str(spec.get("timestepSpacing") or "trailing")
    return {"timestep_spacing": spacing}, f"EulerDiscreteScheduler(timestep_spacing={spacing})"


def _constant_recipe(message: str, **kwargs):  # noqa: ANN003 - 参数即 from_config 的 kwargs
    """固定 kwargs 的配方：绝大多数调度器只会换类名，不读 spec。"""

    def build(_spec: dict) -> tuple[dict, str]:
        return dict(kwargs), message

    return build


_SCHEDULER_RECIPES = {
    "euler": ("EulerDiscreteScheduler", _euler_recipe),
    "euler-a": ("EulerAncestralDiscreteScheduler", _constant_recipe("EulerAncestralDiscreteScheduler")),
    "dpmpp-sde-karras": (
        "DPMSolverSinglestepScheduler",
        _constant_recipe(
            "DPMSolverSinglestepScheduler(use_karras_sigmas=True, algorithm_type=sde-dpmsolver++)",
            use_karras_sigmas=True,
            algorithm_type="sde-dpmsolver++",
        ),
    ),
    "dpmpp-2m-karras": (
        "DPMSolverMultistepScheduler",
        _constant_recipe(
            "DPMSolverMultistepScheduler(use_karras_sigmas=True)",
            use_karras_sigmas=True,
        ),
    ),
    "dpmpp-2m-sde-karras": (
        "DPMSolverMultistepScheduler",
        _constant_recipe(
            "DPMSolverMultistepScheduler(use_karras_sigmas=True, algorithm_type=sde-dpmsolver++)",
            use_karras_sigmas=True,
            algorithm_type="sde-dpmsolver++",
        ),
    ),
    "lcm": ("LCMScheduler", _constant_recipe("LCMScheduler")),
}


def _scheduler_class(name: str):  # noqa: ANN202 - 返回 diffusers 的调度器类
    """按名字取 diffusers 类；diffusers 仍是函数内延迟导入（Kernel 启动时先装依赖）。"""
    import diffusers

    return getattr(diffusers, name)


def apply_scheduler(pipe, pipeline_spec: dict, default_type: str = "", *, log=print) -> None:  # noqa: ANN001
    """按 pipeline.scheduler 配置（或 default_type）替换管线调度器。"""
    scheduler_spec = pipeline_spec.get("scheduler")
    if not scheduler_spec and not default_type:
        return
    spec = scheduler_spec or {}
    scheduler_type = str(spec.get("type") or default_type).strip().lower()
    if not scheduler_type:
        return
    recipe = _SCHEDULER_RECIPES.get(scheduler_type)
    if recipe is None:
        log(f"[load] 未识别的 scheduler.type={scheduler_type}，沿用底座默认调度器")
        return
    class_name, build = recipe
    kwargs, message = build(spec)
    pipe.scheduler = _scheduler_class(class_name).from_config(pipe.scheduler.config, **kwargs)
    log(f"[load] 调度器 {message}")


def from_pretrained_with_variant_fallback(
    factory,
    base: str,
    kwargs: dict,
    loader: str,
    *,
    log=print,  # noqa: ANN001
    error_cls=RuntimeError,  # noqa: ANN001
):
    """fp16 变体缺失时回退到默认权重；OOM 不重试，直接抛给上层分类。"""
    attempts = [dict(kwargs)]
    if kwargs.get("variant"):
        attempts.append({k: v for k, v in kwargs.items() if k != "variant"})
    last: Exception | None = None
    for index, attempt in enumerate(attempts, start=1):
        try:
            log(
                f"[load] from_pretrained({base}) 第 {index} 次："
                f"variant={attempt.get('variant')} device_map={attempt.get('device_map')}"
            )
            return factory.from_pretrained(base, **attempt)
        except Exception as exc:  # noqa: BLE001
            last = exc
            if is_oom_error(exc):
                raise
            # 受限仓库重试也不会变好，且第二次尝试的错误会把真正的 401 盖掉：
            # 立刻用第一次的原始原因收口，让 Host 能识别成 model_gated。
            if is_gated_repo_error(exc):
                raise error_cls(f"{loader} 加载 {base} 失败：{_loader_short(exc)}") from exc
            log(f"[load] 第 {index} 次加载失败：{_loader_short(exc)}")
    raise error_cls(f"{loader} 加载 {base} 失败：{_loader_short(last) if last else '未知原因'}")


def load_diffusers_pipeline(
    pipeline_spec: dict,
    *,
    base_source: str | None = None,
    local_lora_weight: str | None = None,
    on_lora_download=None,  # noqa: ANN001
    log=print,  # noqa: ANN001
    error_cls=RuntimeError,  # noqa: ANN001
    request_error_cls=ValueError,  # noqa: ANN001
):
    """按 loader 名分派到 ``worker/inference/loaders/`` 的策略实现（兼容入口）。

    只做"构建"、不做"准备"：调用方（``tools/payload/verify-model.py``）已自行下载权重，
    预挂载解析 / 磁盘预检 / 预下载属于 daemon 的完整加载路径（``ModelLoader.load``）。

    为什么保留本函数而不是让调用方直接 import 注册表：打包清单（``scripts/package.mjs``）
    与 ``test/check-verify-model.mjs`` 都按文件名钉住了它，payload 也从这里导入；换入口要
    同批改打包器与验证脚本，不混在加载器搬迁里做。
    """
    from worker.inference.registry import default_registry

    loader = default_registry().require_diffusers(
        pipeline_spec.get("loader"), error_cls=request_error_cls
    )
    return loader.construct(
        pipeline_spec,
        source=base_source or str(pipeline_spec.get("base") or ""),
        local_lora_weight=local_lora_weight,
        on_lora_download=on_lora_download,
        log=log,
        error_cls=error_cls,
        request_error_cls=request_error_cls,
    )


def pipe_signature_params(pipe) -> set[str]:  # noqa: ANN001
    """读取 pipe.__call__ 的形参集合；无法内省时返回空集合。"""
    try:
        return set(inspect.signature(pipe.__call__).parameters.keys())
    except Exception:
        return set()


def filter_call_kwargs(
    call_kwargs: dict,
    sig_params: set[str],
    *,
    negative_prompt: str = "",
    cfg: float | None = 0.0,
) -> dict:
    """按 __call__ 签名过滤入参，并仅在支持 negative_prompt 且 CFG 有效时注入负向词。"""
    kwargs = dict(call_kwargs)
    uses_true_cfg = "true_cfg_scale" in sig_params and "guidance_scale" not in sig_params
    if uses_true_cfg and "guidance_scale" in kwargs:
        raw_cfg = kwargs.pop("guidance_scale")
        kwargs["true_cfg_scale"] = max(1.0, float(raw_cfg if raw_cfg is not None else 1.0))
    neg_threshold = 1.0 if uses_true_cfg else 0.0
    if (
        negative_prompt
        and "negative_prompt" in sig_params
        and cfg is not None
        and float(cfg) > neg_threshold
    ):
        kwargs["negative_prompt"] = negative_prompt
    if sig_params:
        kwargs = {k: v for k, v in kwargs.items() if k in sig_params}
    return kwargs
