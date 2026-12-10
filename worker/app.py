"""进程生命周期与组装：启动顺序、信号、退出清理与空闲看门狗。

为什么从 daemon.py 拆出来：daemon 的尾部（``main`` / ``runtime_boot`` / ``tunnel_boot`` /
信号处理 / 清理）是**进程编排**，与"怎么加载模型、怎么出图"无关；两者混在一起时，
调整启动顺序要读完整份守护进程，也无法在不拉起 torch 的前提下验证启动链路。

三段职责（对应 docs/REFACTOR_ARCHITECTURE_SPEC.md §2.1 的 ``app.py``）：

1. :meth:`DaemonApp.run` —— Composition Root 的执行体：读配置 → 安全闸门 → HTTP 先起 →
   worker → 隧道 → 运行时后台线程 → 主循环（会合点发布、周期重播、空闲看门狗、
   claim 看门狗）；
2. :meth:`DaemonApp.runtime_boot` —— GPU 探测 → 装依赖 → 可选预加载 → ``phase=ready``；
3. :meth:`DaemonApp.tunnel_boot` / :meth:`DaemonApp.install_signal_handlers` /
   模块级 :func:`log_environment` —— 只做"拉起与收尾"，不含业务分支。

**装配约定（为什么依赖全是 lambda）**：daemon.py 在文件末尾构造 :class:`DaemonApp`，
把本模块的符号作为依赖传进来。传 ``lambda: install_dependencies()`` 而不是
``install_dependencies`` 本身，是为了让单测的 ``mock.patch.object(daemon, ...)`` 在
调用点生效——直接传函数对象会把构造时刻的实现绑死在实例上，断言会静默测到旧对象
（架构规格 §1.3.6 / §5.10）。同理，本模块**不 import daemon**：反向导入会成环，
也会把"依赖哪来的"藏进 import 语句里。

**启动顺序不可调换**（每条都对应一次实测故障，见 daemon 顶部说明）：HTTP 必须早于
pip 安装与模型加载，否则 Kernel 排队 30 分钟后在装依赖期间完全不可观测；隧道与运行时
必须各自后台跑，主线程只负责会合点与看门狗。
"""

from __future__ import annotations

import os
import platform
import shutil
import threading
import time

from log_ring import log
from worker.bootstrap_env import configure_hf_download_acceleration
from worker.runtime_context import WorkerContext
from worker.text import short

# 运行时启动（GPU 探测 / 依赖 / 预加载）与失败文案抽到 worker/runtime.py，
# DaemonApp 与长驻 WorkerServerApp 共用同一段实现；这里 re-export 保持旧取数点不变。
from worker.runtime import GPU_UNAVAILABLE_MESSAGE, runtime_boot as run_runtime_boot  # noqa: E402, F401


def log_environment() -> None:
    """启动期一次性环境诊断：Python / 平台 / 关键目录剩余空间。"""
    log(f"[env] python={platform.python_version()} platform={platform.platform()}")
    for path in ("/kaggle/working", "/tmp", os.getcwd()):
        try:
            usage = shutil.disk_usage(path)
            log(f"[env] disk {path}: free={usage.free / 2**30:.1f}GiB total={usage.total / 2**30:.1f}GiB")
        except Exception:
            continue


class DaemonApp:
    """守护进程的生命周期编排器：唯一持有"启动顺序"与"退出条件"的地方。

    构造函数即依赖清单——凡是跨模块协作者都以关键字传入，本类不读任何模块级全局。
    需要"每次都取最新实现"的协作者（安装依赖、加载管线、发布 ready……）由调用方包成
    lambda 传入，理由见模块头「装配约定」。
    """

    def __init__(
        self,
        *,
        config,  # noqa: ANN001 - DaemonConfig（活对象）
        state,  # noqa: ANN001 - RuntimeState
        boot,  # noqa: ANN001 - BootState
        state_lock,  # noqa: ANN001
        boot_lock,  # noqa: ANN001
        gen_lock,  # noqa: ANN001 - 生成串行锁：看门狗用它判断"正在出图"
        load_config,  # noqa: ANN001 - Callable[[], DaemonConfig]
        apply_hf_token,  # noqa: ANN001 - Callable[[], bool]
        auth_missing,  # noqa: ANN001 - Callable[[], bool]
        protocol_version,  # noqa: ANN001 - Callable[[], str]
        install_stream_tee,  # noqa: ANN001 - Callable[[], None]
        install_dependencies,  # noqa: ANN001 - Callable[[], None]
        ensure_pipeline,  # noqa: ANN001 - Callable[[dict], tuple]
        classify_failure,  # noqa: ANN001 - Callable[..., tuple[str, str]]
        free_cuda_cache,  # noqa: ANN001 - Callable[[], None]
        set_phase,  # noqa: ANN001 - Callable[[str, str | None], None]
        fail_boot,  # noqa: ANN001 - Callable[[str, str], None]
        publish_ready,  # noqa: ANN001 - Callable[[], None]
        active_job_count,  # noqa: ANN001 - Callable[[], int]
        queue_depth,  # noqa: ANN001 - Callable[[], int]
        start_http_server,  # noqa: ANN001 - Callable[[int], object]
        start_job_worker,  # noqa: ANN001 - Callable[[], object]
        tunnel_monitor,  # noqa: ANN001 - Callable[[int], None]
        cleanup_before_exit,  # noqa: ANN001 - Callable[[], None]
        announce_interval_sec: float,
        poll_interval_sec: float = 2.0,
        report_interval_sec: float = 30.0,
        exit_fn=os._exit,  # noqa: ANN001 - 单测替换成记录函数
        clock=time.time,  # noqa: ANN001
        thread_factory=None,  # noqa: ANN001 - Callable[[Callable, str], object] | None
    ) -> None:
        self._config = config
        self._state = state
        self._boot = boot
        self._state_lock = state_lock
        self._boot_lock = boot_lock
        self._gen_lock = gen_lock
        self._load_config = load_config
        self._apply_hf_token = apply_hf_token
        self._auth_missing = auth_missing
        self._protocol_version = protocol_version
        self._install_stream_tee = install_stream_tee
        self._install_dependencies = install_dependencies
        self._ensure_pipeline = ensure_pipeline
        self._classify_failure = classify_failure
        self._free_cuda_cache = free_cuda_cache
        self._set_phase = set_phase
        self._fail_boot = fail_boot
        self._publish_ready = publish_ready
        self._active_job_count = active_job_count
        self._queue_depth = queue_depth
        self._start_http_server = start_http_server
        self._start_job_worker = start_job_worker
        self._tunnel_monitor = tunnel_monitor
        self._cleanup_before_exit = cleanup_before_exit
        self._announce_interval_sec = announce_interval_sec
        self._poll_interval_sec = poll_interval_sec
        self._report_interval_sec = report_interval_sec
        self._exit_fn = exit_fn
        self._clock = clock
        self._thread_factory = thread_factory
        # 退出闸门：信号 / /shutdown / 空闲 / claim 超时是四条独立路径，可能同时到。
        # 真正的 exit_fn 是 os._exit（第一次就结束了进程），但单测把它换成记录函数，
        # 这里必须保证重复调用只落一次，否则「一次退出」的断言会被竞态带偏。
        self._exit_lock = threading.Lock()
        self._exited = False

    @classmethod
    def from_context(cls, ctx: WorkerContext) -> DaemonApp:
        """从显式 `WorkerContext` dataclass 构造 DaemonApp（Wave 3.2）。"""
        configure_hf_download_acceleration()
        return cls(
            config=ctx.config,
            state=ctx.state,
            boot=ctx.boot,
            state_lock=ctx.state_lock,
            boot_lock=ctx.boot_lock,
            gen_lock=ctx.gen_lock,
            load_config=ctx.load_config,
            apply_hf_token=ctx.apply_hf_token,
            auth_missing=ctx.auth_missing,
            protocol_version=ctx.protocol_version,
            install_stream_tee=ctx.install_stream_tee,
            install_dependencies=ctx.install_dependencies,
            ensure_pipeline=ctx.ensure_pipeline,
            classify_failure=ctx.classify_failure,
            free_cuda_cache=ctx.free_cuda_cache,
            set_phase=ctx.set_phase,
            fail_boot=ctx.fail_boot,
            publish_ready=ctx.publish_ready,
            active_job_count=ctx.active_job_count,
            queue_depth=ctx.queue_depth,
            start_http_server=ctx.start_http_server,
            start_job_worker=ctx.start_job_worker,
            tunnel_monitor=ctx.tunnel_monitor,
            cleanup_before_exit=ctx.cleanup_before_exit,
            announce_interval_sec=ctx.announce_interval_sec,
            poll_interval_sec=ctx.poll_interval_sec,
            report_interval_sec=ctx.report_interval_sec,
            exit_fn=ctx.exit_fn,
            clock=ctx.clock,
            thread_factory=ctx.thread_factory,
        )

    # ---- 线程 ----

    def _spawn(self, target, name: str):  # noqa: ANN001, ANN202
        """拉起后台线程；``thread_factory`` 存在时交给它（单测用来只记录不真跑）。"""
        factory = self._thread_factory
        if factory is not None:
            return factory(target, name)
        thread = threading.Thread(target=target, name=name, daemon=True)
        thread.start()
        return thread

    # ---- 退出 ----

    def _terminate(self, code: int) -> None:
        """进程退出的唯一闸门：所有退出路径都走这里，重复调用只执行第一次。

        调用方负责先做清理（:meth:`_cleanup_before_exit` 本身幂等）；本方法只管
        「退出码只落一次」。真实运行时 ``exit_fn`` 是 ``os._exit``，第二次调用不可能
        发生；单测替换成记录函数后，这个闸门保证竞态用例可以断言恰好一次退出。
        """
        with self._exit_lock:
            if self._exited:
                return
            self._exited = True
        self._exit_fn(code)

    def _claim_timeout_sec(self) -> int:
        """claim 看门狗时限（秒）；<= 0 或缺失视为关闭（配置层已归一为正整数）。"""
        try:
            value = int(getattr(self._config, "claim_timeout_sec", 0))
        except (TypeError, ValueError):
            return 0
        return value if value > 0 else 0

    # ---- 组装入口：启动顺序 ----

    def _bound_port(self, server) -> int:  # noqa: ANN001
        """HTTP server 实际监听的端口；port=0 时以 socket 读回值为准。

        测试替身会返回 None（只记录调用），此时沿用配置端口，保证启动顺序断言不受影响。
        """
        address = getattr(server, "server_address", None)
        if isinstance(address, tuple) and len(address) >= 2:
            try:
                return int(address[1])
            except (TypeError, ValueError):
                pass
        return int(self._config.port)

    def _tunnel_mode(self) -> str:
        return str(getattr(self._config, "tunnel_mode", "cloudflare") or "cloudflare")

    def run(self) -> None:
        """进程主入口：装配顺序即故障史（见模块头），返回时已完成退出清理。"""
        self._install_stream_tee()
        self.install_signal_handlers()
        with self._state_lock:
            self._state.started_at = self._clock()
            self._state.last_active = self._state.started_at

        log("=" * 72)
        log(f"imagen 远端 Daemon v{self._protocol_version()} 启动")
        try:
            # 原地回填模块级 CONFIG：不能写成 `CONFIG = load_config()`，各协作者读的是
            # 同一个对象，重新绑定会让它们继续看旧配置（架构规格 §5.9）。
            self._load_config()
        except SystemExit as exc:
            log(f"[config] {exc}")
            self._terminate(2)
            return
        log_environment()
        # P1.2：HF_TOKEN 必须在任何下载/加载之前写好（gated 仓库与匿名限流都依赖它）。
        self._apply_hf_token()

        # 0) 安全闸门：没有 auth_token 且没有显式允许无鉴权 → 拒绝对外服务（不发布 ready）。
        if self._auth_missing():
            message = "未配置 auth_token 且未开启 allow_no_auth，拒绝以无鉴权模式对外提供服务"
            log(f"[boot] {message}")
            self._fail_boot("unauthorized", message)
            self._terminate(4)
            return

        # 1) HTTP 先起来：Host 靠 /health 判断 phase，不依赖模型是否加载完。
        try:
            server = self._start_http_server(self._config.port)
        except Exception as exc:
            log(f"[http] 端口 {self._config.port} 监听失败：{short(exc)}")
            self._terminate(3)
            return
        # port=0 时由内核分配：实际端口是唯一权威，既要写进 BOOT 供 /health 与 ready 上报，
        # 也要传给隧道监管（cloudflared 仍按真实端口起隧道）。
        actual_port = self._bound_port(server)

        # 1.5) 异步 job worker：常驻线程串行消费 /generate 入队的任务。
        #      放在 HTTP 之后启动，这样即使首图加载慢，Host 的 /health 也一直可用。
        self._start_job_worker()

        # 2) 数据面：none 直接复用本机回环（Host 经 Colab runtimeProxy 转进来），不下载
        #    cloudflared、不起任何隧道子进程；cloudflare 走原有监管线程。
        if self._tunnel_mode() == "none":
            with self._boot_lock:
                self._boot.tunnel_url = f"http://127.0.0.1:{actual_port}"
                self._boot.tunnel_provider = "colab_local"
                self._boot.tunnel_state = "up"
                self._boot.tunnel_port = actual_port
            log(f"[tunnel] tunnel_mode=none：跳过隧道监管，Host 经本机回环直连端口 {actual_port}")
        else:
            with self._boot_lock:
                self._boot.tunnel_port = actual_port
            self.tunnel_boot(actual_port)
        self._spawn(self.runtime_boot, "runtime-boot")

        # 3) 主线程：会合点发布 + 周期性重播 + 空闲看门狗。
        self._main_loop()
        self._cleanup_before_exit()

    def _main_loop(self) -> None:
        """会合点发布与空闲看门狗，直到 ``BOOT.stop_event`` 被置位。"""
        last_report = 0.0
        last_announce = self._clock()
        while not self._boot.stop_event.wait(self._poll_interval_sec):
            now = self._clock()

            should_publish = False
            with self._boot_lock:
                if self._boot.tunnel_url and not self._boot.published_ready:
                    self._boot.published_ready = True
                    should_publish = True
                tunnel_url = self._boot.tunnel_url
                tunnel_provider = self._boot.tunnel_provider
            if should_publish:
                self._publish_ready()

            # P0.2：每 TUNNEL_ANNOUNCE_SEC 秒重播一次 ready，Host 心跳丢失后可重新会合。
            if tunnel_url and now - last_announce >= self._announce_interval_sec:
                last_announce = now
                log(
                    f"[tunnel] 周期重播 ready（通道 {tunnel_provider or 'unknown'}，"
                    f"间隔 {int(self._announce_interval_sec)}s）"
                )
                self._spawn(self._publish_ready, "announce-ready")

            with self._state_lock:
                last_active = self._state.last_active
                started_at = self._state.started_at
                phase = self._state.phase
                jobs_done = self._state.jobs_done

            # claim 看门狗：启动后一直没有人带正确 Token 来接管，说明 Host 已放弃这个
            # Kernel（排队超时 / 强制重排 / 推送失败）。这时候不退出就会空转到
            # idle_timeout_sec（默认 1800s）才释放 GPU，因此到点直接走与空闲退出相同的
            # 清理路径。与空闲看门狗不同，这里不排除 bootstrapping：没有人等结果的
            # 启动期（装依赖 / 预加载）没有保护价值，越早释放越好。
            claim_timeout = self._claim_timeout_sec()
            if (
                claim_timeout
                and not self._boot.claim_event.is_set()
                and now - started_at >= claim_timeout
            ):
                log(
                    f"[claim] 启动 {int(now - started_at)}s 内未收到任何带 Token 的 Host 请求"
                    f"（claim_timeout={claim_timeout}s），退出进程释放 GPU 配额"
                )
                self._cleanup_before_exit()
                self._terminate(0)
                return

            idle = now - last_active
            busy = self._active_job_count() > 0 or self._gen_lock.locked()
            # 启动阶段（装依赖/预加载）不参与空闲退出：Host 可能把 idle_timeout 调得很短，
            # 但首轮加载本来就要几分钟。失败进入 error 后照样会被看门狗收走。
            bootstrapping = phase in ("booting", "installing", "loading")
            if not busy and not bootstrapping and idle >= self._config.idle_timeout_sec:
                log(f"[idle] 空闲 {int(idle)}s ≥ {self._config.idle_timeout_sec}s，退出进程释放 GPU 配额")
                self._cleanup_before_exit()
                self._terminate(0)
                return

            if now - last_report >= self._report_interval_sec:
                last_report = now
                log(
                    f"[alive] phase={phase} idle={int(idle)}s jobs={jobs_done} "
                    f"queue={self._queue_depth()} tunnel={'ok' if tunnel_url else 'pending'}"
                )

    # ---- 运行时启动 ----

    def runtime_boot(self) -> None:
        """后台线程：探测 GPU → 装依赖 →（可选）预加载模型 → phase=ready。

        实现已抽到 ``worker/runtime.py``（与长驻 WorkerServerApp 共用）；这里只传入
        本实例持有的协作者，保留 ``DaemonApp.runtime_boot`` 这个调用点与单测观测点。
        """
        run_runtime_boot(
            config=self._config,
            state=self._state,
            state_lock=self._state_lock,
            gen_lock=self._gen_lock,
            install_dependencies=self._install_dependencies,
            ensure_pipeline=self._ensure_pipeline,
            classify_failure=self._classify_failure,
            free_cuda_cache=self._free_cuda_cache,
            fail_boot=self._fail_boot,
            set_phase=self._set_phase,
            log_fn=log,
            short_fn=short,
        )

    # ---- 隧道 ----

    def tunnel_boot(self, port: int) -> None:
        """启动常驻隧道监管线程（不阻塞 HTTP 服务与运行时启动）。"""
        with self._boot_lock:
            self._boot.tunnel_state = "starting"
        log("[tunnel] 启动隧道监管（cloudflared 优先，失败自动重拉）")
        self._spawn(lambda: self._tunnel_monitor(port), "tunnel-monitor")

    # ---- 信号 ----

    def install_signal_handlers(self) -> None:
        """SIGTERM / SIGINT 走与 /shutdown 相同的清理路径（幂等，可重复调用）。"""

        def _bye(signum, _frame):  # noqa: ANN001
            log(f"[signal] 收到信号 {signum}，退出进程")
            self._cleanup_before_exit()
            self._terminate(0)

        try:
            import signal

            for sig in (signal.SIGTERM, signal.SIGINT):
                try:
                    signal.signal(sig, _bye)
                except Exception:
                    pass
        except Exception:
            pass
