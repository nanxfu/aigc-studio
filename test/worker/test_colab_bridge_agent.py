"""Colab 本机桥的容器内 agent（worker/colab_bridge_agent.py）。

不起 ipykernel：用假 comm 直接驱动 agent，起一个真 HTTP 服务当 Worker，验证
请求/响应往返、Range、SSE 切块、abort 与池满。这正是 Phase 0b 证否二进制 buffers
之后唯一可用的传输形态（纯文本 + base64）。

运行：python test/worker/test_colab_bridge_agent.py
"""

from __future__ import annotations

import base64
import json
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))

import colab_bridge_agent as bridge  # noqa: E402


class _Worker(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *_args):  # noqa: ANN002
        pass

    def _send(self, status, body, content_type="application/json", extra=None):
        # 用例会在中途 abort，写入失败是预期路径：吞掉断连异常，别污染测试输出。
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            for key, value in (extra or {}).items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_GET(self):  # noqa: N802
        if self.path.startswith("/artifact"):
            blob = bytes((index * 7 + 13) % 256 for index in range(3 * 1024 * 1024))
            self._send(200, blob, "application/octet-stream")
            return
        if self.path.startswith("/events"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            for index in range(3):
                self.wfile.write(f'id: {index}\ndata: {{"n":{index}}}\n\n'.encode())
                self.wfile.flush()
                time.sleep(0.02)
            return
        self._send(200, json.dumps({"ok": True, "path": self.path}).encode())

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        body = json.dumps({"ok": True, "bytes": len(raw)}).encode()
        self._send(202, body)


class _FakeComm:
    def __init__(self):
        self.fn = None
        self.msgs = []

    def on_msg(self, fn):
        self.fn = fn

    def send(self, payload):
        self.msgs.append(payload)

    def push(self, data):
        self.fn({"content": {"data": data}})

    def wait_for(self, op, request_id, timeout=8.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            hits = [item for item in self.msgs if item.get("op") == op and item.get("id") == request_id]
            if hits:
                return hits[-1]
            time.sleep(0.02)
        return None


class ColabBridgeAgentTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Worker)
        cls.server.daemon_threads = True
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()

    def setUp(self) -> None:
        self.agent = bridge.ColabBridgeAgent(self.port, log=lambda _message: None)
        # 跳过 comm manager 注册（本机没有 ipykernel），直接起线程池。
        for index in range(bridge.REQUEST_POOL_SIZE):
            self.agent._spawn(self.agent._request_worker, f"req-{index}")
        for index in range(bridge.SSE_POOL_SIZE):
            self.agent._spawn(self.agent._sse_worker, f"sse-{index}")
        self.comm = _FakeComm()
        self.agent._on_open(self.comm, {})

    def tearDown(self) -> None:
        self.agent._stop.set()

    def _start(self, request_id, method, path, headers=None, length=0):
        self.comm.push({
            "op": "req_start",
            "id": request_id,
            "method": method,
            "path": path,
            "headers": headers or [],
            "content_length": length,
        })

    def test_comm_open_replies_ready(self) -> None:
        self.assertEqual(self.comm.msgs[0]["op"], "bridge_ready")

    def test_get_roundtrip_and_content_length(self) -> None:
        self._start("r1", "GET", "/health")
        self.comm.push({"op": "req_end", "id": "r1", "bytes": 0})
        head = self.comm.wait_for("resp_head", "r1")
        self.assertIsNotNone(head)
        self.assertEqual(head["status"], 200)
        body = self.comm.wait_for("resp_body", "r1")
        self.assertEqual(json.loads(base64.b64decode(body["data"]))["path"], "/health")
        end = self.comm.wait_for("resp_end", "r1")
        self.assertEqual(end["bytes"], len(base64.b64decode(body["data"])))

    def test_post_body_chunks_and_acks_after_send(self) -> None:
        payload = b'{"prompt":"' + b"x" * (700 * 1024) + b'"}'
        self._start("r2", "POST", "/generate", length=len(payload))
        offset = 0
        seq = 0
        while offset < len(payload):
            part = payload[offset:offset + bridge.DOWNSTREAM_CHUNK_BYTES]
            self.comm.push({
                "op": "req_body",
                "id": "r2",
                "seq": seq,
                "data": base64.b64encode(part).decode("ascii"),
            })
            offset += len(part)
            seq += 1
        self.comm.push({"op": "req_end", "id": "r2", "bytes": len(payload)})
        head = self.comm.wait_for("resp_head", "r2")
        self.assertEqual(head["status"], 202)
        body = self.comm.wait_for("resp_body", "r2")
        self.assertEqual(json.loads(base64.b64decode(body["data"]))["bytes"], len(payload))
        acks = [item for item in self.comm.msgs if item.get("op") == "req_ack" and item.get("id") == "r2"]
        self.assertEqual(sorted(item["seq"] for item in acks), list(range(seq)))

    def test_artifact_streams_in_bounded_chunks(self) -> None:
        self._start("r3", "GET", "/artifact?id=job&index=0")
        self.comm.push({"op": "req_end", "id": "r3", "bytes": 0})
        end = self.comm.wait_for("resp_end", "r3", timeout=15)
        self.assertIsNotNone(end)
        chunks = [item for item in self.comm.msgs if item.get("op") == "resp_body" and item.get("id") == "r3"]
        total = sum(len(base64.b64decode(item["data"])) for item in chunks)
        self.assertEqual(total, 3 * 1024 * 1024)
        self.assertEqual(end["bytes"], total)
        # 分块而不是一次性 3MB：每块不超过 1MB
        self.assertTrue(all(len(base64.b64decode(item["data"])) <= bridge.DOWNSTREAM_CHUNK_BYTES for item in chunks))

    def test_sse_blocks_forwarded_verbatim(self) -> None:
        self._start("r4", "GET", "/events", headers=[["accept", "text/event-stream"]])
        self.comm.push({"op": "req_end", "id": "r4", "bytes": 0})
        deadline = time.time() + 10
        while time.time() < deadline:
            blocks = [item for item in self.comm.msgs if item.get("op") == "sse_chunk" and item.get("id") == "r4"]
            if len(blocks) >= 3:
                break
            time.sleep(0.02)
        text = "".join(item["text"] for item in blocks)
        self.assertIn('id: 0\n', text)
        self.assertIn('"n":2', text)
        # 原样转发：保留 SSE 字段，不做二次解析
        self.assertEqual(text.count("\n\n"), 3)

    def test_abort_releases_request(self) -> None:
        self._start("r5", "POST", "/generate", length=10)
        self.comm.push({"op": "req_abort", "id": "r5"})
        time.sleep(0.3)
        self.assertEqual(self.agent._request("r5"), None)

    def test_invalid_base64_chunk_aborts_with_400(self) -> None:
        self._start("r7", "POST", "/generate", length=16)
        self.comm.push({"op": "req_body", "id": "r7", "seq": 0, "data": "!!!not-base64!!!"})
        error = self.comm.wait_for("resp_error", "r7")
        self.assertIsNotNone(error, "非法 base64 必须显式报错，不能静默丢弃")
        self.assertEqual(error["status"], 400)
        self.assertEqual(error["code"], "invalid_body_chunk")

    def test_body_length_mismatch_returns_400(self) -> None:
        payload = b"0123456789"
        # 声明 20 字节但只发 10 字节：必须在 req_end 处被发现
        self._start("r8", "POST", "/generate", length=20)
        self.comm.push({"op": "req_body", "id": "r8", "seq": 0, "data": base64.b64encode(payload).decode("ascii")})
        self.comm.push({"op": "req_end", "id": "r8", "bytes": 20})
        error = self.comm.wait_for("resp_error", "r8")
        self.assertIsNotNone(error, "字节数不符必须报错")
        self.assertEqual(error["status"], 400)
        self.assertEqual(error["code"], "body_length_mismatch")

    def test_upload_idle_timeout_aborts_request(self) -> None:
        original = bridge.UPLOAD_IDLE_TIMEOUT_SEC
        bridge.UPLOAD_IDLE_TIMEOUT_SEC = 0.2
        try:
            # 声明 100 字节，只发 10 字节且不发 req_end：靠空闲超时收尾
            self._start("r9", "POST", "/generate", length=100)
            self.comm.push({
                "op": "req_body",
                "id": "r9",
                "seq": 0,
                "data": base64.b64encode(b"0123456789").decode("ascii"),
            })
            error = self.comm.wait_for("resp_error", "r9", timeout=10)
            self.assertIsNotNone(error, "上行空闲超时必须中止请求")
            self.assertEqual(error["status"], 400)
            self.assertEqual(error["code"], "upload_stalled")
        finally:
            bridge.UPLOAD_IDLE_TIMEOUT_SEC = original

    def test_reply_is_serialized_by_lock(self) -> None:
        """comm.send 由多线程并发调用：断言它始终在锁内执行。"""
        active = []
        overlap = []

        class SlowComm(_FakeComm):
            def send(self, payload):
                active.append(1)
                if len(active) > 1:
                    overlap.append(1)
                time.sleep(0.002)
                super().send(payload)
                active.pop()

        agent = bridge.ColabBridgeAgent(self.port, log=lambda _message: None)
        agent.comm = SlowComm()
        barrier = threading.Barrier(8)

        def worker():
            barrier.wait()
            for _ in range(20):
                agent._reply({"op": "req_ack", "id": "x", "protocol": 1, "seq": 0})

        threads = [threading.Thread(target=worker) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(overlap, [], "comm.send 并发重叠：说明锁没生效")

    def test_pool_full_returns_503(self) -> None:
        # 用 0 长度槽位的哨兵队列模拟满：maxsize=1 且先塞一个
        self.agent.request_queue = bridge.queue.Queue(maxsize=1)
        self.agent.request_queue.put_nowait(object())
        self._start("r6", "GET", "/health")
        error = self.comm.wait_for("resp_error", "r6")
        self.assertIsNotNone(error)
        self.assertEqual(error["status"], 503)


if __name__ == "__main__":
    unittest.main()
