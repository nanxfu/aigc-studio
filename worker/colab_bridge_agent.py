"""Colab 本机桥的容器内一端：把 comm 帧还原成对 127.0.0.1:<port> 的 HTTP 请求。

为什么单独一个文件、单独一个 Kernel（见 docs/plans/COLAB_LOCAL_BRIDGE_PLAN.md）：

- comm target 注册在内核进程里，而 daemon 是 Popen 起的独立进程，注册不进去；
- comm handler 跑在内核主事件循环上，一旦在里面做 HTTP 就掐住 30s 心跳，
  所以 handler 只入队，真正发请求的线程在池里。

数据面约束（Phase 0b 实测）：Colab runtimeProxy 不转发带 buffers 的 multipart
消息（文本帧后跟二进制帧会 1006 断开）。因此请求体/响应体一律 base64 字符串，
放在 `comm_msg.content.data` 里。

线程模型：
- 普通请求池 8，SSE 池 4，各自 `queue.Queue(maxsize=N)`；满即回 503，不排队；
- 每个请求一条短连接（`Connection: close`），发完即关，规避字节错位与 abort 污染；
- `req_abort` 对底层 socket 先 `shutdown(SHUT_RDWR)` 再 `close()`，让阻塞在
  `recv()` 的 SSE 线程立刻醒来。
"""

from __future__ import annotations

import base64
import binascii
import http.client
import queue
import socket
import threading
import time
import traceback

TARGET_NAME = "aigc.http_bridge"
PROTOCOL = 1

REQUEST_POOL_SIZE = 8
SSE_POOL_SIZE = 4
CONNECT_TIMEOUT_SEC = 30
READ_TIMEOUT_SEC = 300
DOWNSTREAM_CHUNK_BYTES = 1024 * 1024
# 上行分片等待空闲超时：Host 信用窗口内迟迟不来下一片时中止，避免工作线程永久挂住。
UPLOAD_IDLE_TIMEOUT_SEC = 60

_OPS_UPSTREAM = frozenset({"req_start", "req_body", "req_end", "req_abort"})


def _comm_manager():
    """ipykernel 的 comm manager 位置随版本变化：comm 包 / ipykernel.comm / 内核实例。"""
    try:
        from comm import get_comm_manager

        return get_comm_manager()
    except Exception:
        pass
    try:
        from ipykernel.comm import get_comm_manager

        return get_comm_manager()
    except Exception:
        pass
    from ipykernel.ipkernel import IPythonKernel

    return IPythonKernel.instance().comm_manager


class _Request:
    """一个在飞请求：请求体经有界队列交给工作线程，响应经 comm 回传。"""

    __slots__ = (
        "request_id",
        "method",
        "path",
        "headers",
        "content_length",
        "body",
        "aborted",
        "conn",
        "comm",
    )

    def __init__(self, comm, start):
        self.request_id = str(start.get("id") or "")
        self.method = str(start.get("method") or "GET").upper()
        self.path = str(start.get("path") or "/")
        self.headers = list(start.get("headers") or [])
        self.content_length = int(start.get("content_length") or 0)
        self.body = queue.Queue(maxsize=4)
        self.aborted = threading.Event()
        self.conn = None
        self.comm = comm


class ColabBridgeAgent:
    def __init__(self, port: int, log=print):
        self.port = int(port)
        self.log = log
        self.requests: dict = {}
        self.lock = threading.Lock()
        self.request_queue = queue.Queue(maxsize=REQUEST_POOL_SIZE)
        self.sse_queue = queue.Queue(maxsize=SSE_POOL_SIZE)
        self.comm = None
        self._stop = threading.Event()
        self._threads = []
        # ipykernel 的底层 ZMQ socket 非线程安全：请求池与 SSE 池会并发回帧，
        # 必须串行化 comm.send，否则偶发帧交错或内核侧断言失败。
        self._send_lock = threading.Lock()

    # ---------------------------------------------------------------- 生命周期

    def start(self) -> None:
        for index in range(REQUEST_POOL_SIZE):
            self._spawn(self._request_worker, f"bridge-req-{index}")
        for index in range(SSE_POOL_SIZE):
            self._spawn(self._sse_worker, f"bridge-sse-{index}")
        _comm_manager().register_target(TARGET_NAME, self._on_open)
        self.log(f"[bridge] target {TARGET_NAME} 已注册，转发到 127.0.0.1:{self.port}")

    def _spawn(self, target, name: str) -> None:
        thread = threading.Thread(target=target, name=name, daemon=True)
        thread.start()
        self._threads.append(thread)

    # -------------------------------------------------------------- comm 入口

    def _on_open(self, comm, _open_msg) -> None:
        self.comm = comm
        comm.on_msg(lambda msg: self._on_msg(comm, msg))
        self._reply({"op": "bridge_ready", "protocol": PROTOCOL, "port": self.port})

    def _on_msg(self, comm, msg) -> None:
        data = (msg.get("content") or {}).get("data") or {}
        op = data.get("op")
        if op not in _OPS_UPSTREAM:
            return
        try:
            if op == "req_start":
                self._on_start(comm, data)
            elif op == "req_body":
                self._on_body(data)
            elif op == "req_end":
                self._on_end(data)
            elif op == "req_abort":
                self._on_abort(data)
        except Exception as exc:  # noqa: BLE001 - 单帧失败不能拖垮 comm
            self.log(f"[bridge] 帧处理失败 op={op}：{type(exc).__name__}: {exc}")
            traceback.print_exc()

    def _on_start(self, comm, data) -> None:
        request = _Request(comm, data)
        if not request.request_id:
            return
        with self.lock:
            self.requests[request.request_id] = request
        pool = self.sse_queue if _is_stream_request(request) else self.request_queue
        try:
            pool.put_nowait(request)
        except queue.Full:
            with self.lock:
                self.requests.pop(request.request_id, None)
            self._reply({
                "op": "resp_error",
                "id": request.request_id,
                "protocol": PROTOCOL,
                "status": 503,
                "code": "bridge_pool_full",
                "message": "容器内桥线程池已满，请稍后重试",
            })

    def _on_body(self, data) -> None:
        request = self._request(data.get("id"))
        if request is None:
            return
        try:
            # validate=True：默认的 validate=False 会**静默丢弃**非 base64 字符，
            # 把一段垃圾解成空字节，Host 侧只会看到"请求体少了一截"。
            chunk = base64.b64decode(str(data.get("data") or ""), validate=True)
        except (binascii.Error, ValueError):
            # 静默丢弃会让 Host 永远等不到 ack，最后表现成"生成超时"；直接中止并报错。
            request.aborted.set()
            self._send_error(request, 400, "invalid_body_chunk", "请求体分片不是合法 base64", force=True)
            return
        # 只入队、不回执：回执必须等工作线程 sendall 成功后再发（Q34）。
        # 这里绝不阻塞——本方法跑在内核 comm 线程上，一旦阻塞会掐住 30s 心跳。
        # 队列满说明 Host 的信用窗口算错了（窗口与 maxsize 必须同尺寸）；丢掉这一片
        # 后让请求失败，比卡死内核心跳好。
        try:
            request.body.put_nowait((int(data.get("seq") or 0), chunk))
        except queue.Full:
            request.aborted.set()
            self._send_error(request, 502, "bridge_overrun", "请求体分片超过内部队列容量", force=True)

    def _on_end(self, data) -> None:
        request = self._request(data.get("id"))
        if request is None:
            return
        try:
            request.body.put_nowait(None)
        except queue.Full:
            request.aborted.set()

    def _on_abort(self, data) -> None:
        request = self._request(data.get("id"))
        if request is None:
            return
        request.aborted.set()
        _shutdown_socket(request)

    def _request(self, request_id):
        with self.lock:
            return self.requests.get(str(request_id or ""))

    def _finish(self, request: _Request) -> None:
        with self.lock:
            self.requests.pop(request.request_id, None)
        _shutdown_socket(request)

    # ------------------------------------------------------------------ 回帧

    def _reply(self, payload: dict) -> None:
        comm = self.comm
        if comm is None:
            return
        with self._send_lock:
            try:
                comm.send(payload)
            except Exception as exc:  # noqa: BLE001 - 内核关闭时 comm.send 会抛
                self.log(f"[bridge] 回帧失败：{type(exc).__name__}: {exc}")

    # ------------------------------------------------------------- 工作线程

    def _request_worker(self) -> None:
        while not self._stop.is_set():
            request = self.request_queue.get()
            try:
                self._serve(request, stream=False)
            except Exception as exc:  # noqa: BLE001
                self._send_error(request, 502, "bridge_request_failed", f"{type(exc).__name__}: {exc}")
            finally:
                self._finish(request)
                self.request_queue.task_done()

    def _sse_worker(self) -> None:
        while not self._stop.is_set():
            request = self.sse_queue.get()
            try:
                self._serve(request, stream=True)
            except Exception as exc:  # noqa: BLE001
                self._send_error(request, 502, "bridge_request_failed", f"{type(exc).__name__}: {exc}")
            finally:
                self._finish(request)
                self.sse_queue.task_done()

    # ------------------------------------------------------------- 真转发

    def _serve(self, request: _Request, *, stream: bool) -> None:
        conn = None
        try:
            conn = self._connect(request)
            if request.aborted.is_set():
                return
            self._send_head(conn, request)
            if not self._send_body(conn, request):
                return
            if request.aborted.is_set():
                return
            response = conn.getresponse()
            self._reply({
                "op": "resp_head",
                "id": request.request_id,
                "protocol": PROTOCOL,
                "status": response.status,
                "method": request.method,
                "headers": [[str(k), str(v)] for k, v in response.getheaders()],
            })
            if stream:
                self._stream_chunks(request, response)
            else:
                self._buffered_body(request, response)
        except _UpstreamClosed as exc:
            if not self._recover_response(conn, request):
                if not request.aborted.is_set():
                    self._send_error(request, 502, "bridge_upstream_closed", str(exc))
        except (BrokenPipeError, ConnectionResetError, socket.timeout, OSError) as exc:
            # Worker 在读请求体前发现超限会回 400 并断连；先尝试读回它写出的响应，
            # 读不到才当 502（Q18 的补充约束）。
            if not self._recover_response(conn, request):
                if not request.aborted.is_set():
                    self._send_error(request, 502, "bridge_upstream_closed", f"{type(exc).__name__}: {exc}")
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def _connect(self, request: _Request):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=CONNECT_TIMEOUT_SEC)
        conn.connect()
        request.conn = conn
        conn.sock.settimeout(READ_TIMEOUT_SEC)
        return conn

    def _send_head(self, conn, request: _Request) -> None:
        # 方法必须按 req_start.method 透传：/artifact、/health 是 GET，/generate 才是 POST。
        conn.putrequest(request.method, request.path, skip_accept_encoding=True, skip_host=True)
        conn.putheader("Host", f"127.0.0.1:{self.port}")
        for index in range(0, len(request.headers) - 1, 2):
            name = str(request.headers[index])
            value = str(request.headers[index + 1])
            if name.lower() in ("content-length", "connection", "transfer-encoding", "host"):
                continue
            conn.putheader(name, value)
        # 只在确实有请求体时带 Content-Length：Worker 的 _read_json 只认它。
        if request.content_length > 0:
            conn.putheader("Content-Length", str(request.content_length))
        conn.putheader("Connection", "close")
        conn.endheaders()

    def _send_body(self, conn, request: _Request) -> bool:
        """把请求体分片按时序写进上游 socket。

        返回 False 表示请求已被 abort；返回 None 表示字节数不符（调用方回 400）。
        """
        sent = 0
        idle_deadline = time.time() + UPLOAD_IDLE_TIMEOUT_SEC
        while True:
            if request.aborted.is_set():
                return False
            try:
                chunk = request.body.get(timeout=1.0)
            except queue.Empty:
                if request.content_length and sent >= request.content_length:
                    break
                if time.time() > idle_deadline:
                    self._send_error(
                        request, 400, "upload_stalled",
                        f"等待请求体分片超时（{UPLOAD_IDLE_TIMEOUT_SEC}s，已收 {sent}/{request.content_length}B）",
                        force=True,
                    )
                    return False
                continue
            if chunk is None:
                break
            seq, payload = chunk
            conn.sock.sendall(payload)
            sent += len(payload)
            idle_deadline = time.time() + UPLOAD_IDLE_TIMEOUT_SEC
            # sendall 返回即回执：这是真实的 TCP 级背压，Host 靠它回收信用窗口。
            self._reply({
                "op": "req_ack",
                "id": request.request_id,
                "protocol": PROTOCOL,
                "seq": seq,
            })
        # Q21：req_end 到达后必须与 Content-Length 精确对齐；不等会让下一个请求错位，
        # 而 Worker 是 HTTP/1.0 短连，错位只会表现为莫名其妙的 400。
        if request.content_length and sent != request.content_length:
            self._send_error(
                request, 400, "body_length_mismatch",
                f"请求体字节数不符：声明 {request.content_length} 实收 {sent}",
                force=True,
            )
            return False
        return True

    def _buffered_body(self, request: _Request, response) -> None:
        total = 0
        while not request.aborted.is_set():
            chunk = response.read(DOWNSTREAM_CHUNK_BYTES)
            if not chunk:
                break
            total += len(chunk)
            self._reply({
                "op": "resp_body",
                "id": request.request_id,
                "protocol": PROTOCOL,
                "data": base64.b64encode(chunk).decode("ascii"),
                "final": False,
            })
        self._reply({
            "op": "resp_end",
            "id": request.request_id,
            "protocol": PROTOCOL,
            "bytes": total,
        })

    def _stream_chunks(self, request: _Request, response) -> None:
        # /events 没有 Content-Length：按 \n\n 切块整块转发，不做第二遍 SSE 解析。
        reader = _BlockReader(request, response)
        while not request.aborted.is_set():
            block = reader.read_block()
            if block is None:
                break
            if not block:
                continue
            self._reply({
                "op": "sse_chunk",
                "id": request.request_id,
                "protocol": PROTOCOL,
                "text": block.decode("utf-8", errors="replace"),
            })
        if not request.aborted.is_set():
            self._reply({"op": "resp_end", "id": request.request_id, "protocol": PROTOCOL})

    def _recover_response(self, conn, request: _Request) -> bool:
        if conn is None or request.aborted.is_set():
            return False
        try:
            response = conn.getresponse()
            body = response.read()
        except Exception:
            return False
        headers = [[str(k), str(v)] for k, v in response.getheaders()]
        if not _has_content_length(headers):
            headers.append(["content-length", str(len(body))])
        self._reply({
            "op": "resp_head",
            "id": request.request_id,
            "protocol": PROTOCOL,
            "status": response.status,
            "method": request.method,
            "headers": headers,
        })
        if body:
            self._reply({
                "op": "resp_body",
                "id": request.request_id,
                "protocol": PROTOCOL,
                "data": base64.b64encode(body).decode("ascii"),
                "final": True,
            })
        self._reply({
            "op": "resp_end",
            "id": request.request_id,
            "protocol": PROTOCOL,
            "bytes": len(body),
        })
        return True

    def _send_error(self, request: _Request, status: int, code: str, message: str, *, force: bool = False) -> None:
        # 主动中止（abort / 校验失败）时也要能把原因告诉 Host：force=True 跳过 aborted 检查。
        if request.aborted.is_set() and not force:
            return
        self._reply({
            "op": "resp_error",
            "id": request.request_id,
            "protocol": PROTOCOL,
            "status": status,
            "code": code,
            "message": message[:500],
        })


class _UpstreamClosed(Exception):
    """/events 的上游在流中途断开。"""


class _BlockReader:
    """/events 的 `\\n\\n` 切块读取器：只按边界切，不解释 SSE 字段。

    必须读 `response.fp` 而不是裸 socket：`getresponse()` 已经把响应头之后的数据
    预读进缓冲，直接 `recv` 会跳过它们（表现为一条 SSE 都收不到）。
    """

    def __init__(self, request: _Request, response):
        self.request = request
        self.reader = response.fp
        self.buffer = b""

    def read_block(self):
        deadline = time.time() + READ_TIMEOUT_SEC
        while True:
            for boundary in (b"\n\n", b"\r\n\r\n"):
                index = self.buffer.find(boundary)
                if index >= 0:
                    block = self.buffer[: index + len(boundary)]
                    self.buffer = self.buffer[index + len(boundary):]
                    return block
            if time.time() > deadline or self.request.aborted.is_set():
                return None
            try:
                # read1 只返回到手的数据，不会为凑满长度而阻塞。
                chunk = self.reader.read1(65536)
            except socket.timeout:
                # 15s 心跳之外的静默不算结束：继续等，直到真正的读超时。
                continue
            except OSError:
                return None
            if not chunk:
                return self.buffer or None
            self.buffer += chunk


def _shutdown_socket(request: _Request) -> None:
    conn = request.conn
    sock = getattr(conn, "sock", None)
    if sock is None:
        return
    try:
        # SHUT_RDWR 让阻塞在 recv() 的 SSE 线程立刻醒来（Q26 补充约束）。
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    try:
        sock.close()
    except OSError:
        pass


def _has_content_length(headers) -> bool:
    return any(str(item[0]).lower() == "content-length" for item in headers)


def _is_stream_request(request: _Request) -> bool:
    path = request.path.split("?", 1)[0]
    return path.rstrip("/") == "/events"


def start(port: int, log=print) -> ColabBridgeAgent:
    agent = ColabBridgeAgent(port, log=log)
    agent.start()
    return agent


if __name__ == "__main__":
    import sys

    target_port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    start(target_port)
    print("BRIDGE_AGENT_READY", flush=True)
    while True:
        time.sleep(3600)

