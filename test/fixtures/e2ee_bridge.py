"""E2EE v1 互通测试的 Python 端：逐行读 JSON 命令，把结果写到 stdout。

为什么是常驻进程而不是每条命令起一次 Python：密钥对与会话必须跨命令保持，
否则第二节的「同一会话加解密」每次都要重新握手，测不到真正的线缆契约。
"""

from __future__ import annotations

import base64
import json
import sys

from worker.transport import e2ee


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class Bridge:
    def __init__(self) -> None:
        self.server: e2ee.E2eeServer | None = None
        self.kid = ""

    def handle(self, command: dict) -> dict:
        op = command.get("op")
        if op == "init":
            self.server = e2ee.E2eeServer(str(command["token"]))
            return {"enabled": self.server.enabled, "advert": self.server.advertise()}
        if op == "handshake":
            assert self.server is not None
            self.kid = self.server.handshake(command["payload"])
            session = self.server.session(self.kid)
            return {"kid": self.kid, "c2s": session.c2s.hex(), "s2c": session.s2c.hex()}
        if op == "open_json":
            assert self.server is not None
            return self.server.open_json(
                command["envelope"], command["method"], command["route"], command.get("resource", "")
            )
        if op == "seal_json":
            assert self.server is not None
            return self.server.seal_json(
                self.kid,
                command["method"],
                command["route"],
                command["payload"],
                command.get("resource", ""),
            )
        if op == "seal_artifact":
            assert self.server is not None
            plain = base64.b64decode(command["plain"])
            job_id = command["jobId"]
            index = int(command["index"])
            plan = self.server.artifact_plan(self.kid, job_id, index, len(plain))
            salt = e2ee.unb64(plan["salt"], "salt", e2ee.NONCE_BYTES)
            out = bytearray()
            chunk = 0
            while chunk * e2ee.CHUNK_PLAIN < len(plain):
                piece = plain[chunk * e2ee.CHUNK_PLAIN : (chunk + 1) * e2ee.CHUNK_PLAIN]
                out += self.server.seal_chunk(self.kid, job_id, index, salt, chunk, piece, len(plain))
                chunk += 1
            return {
                "salt": plan["salt"],
                "total": plan["total"],
                "chunk": plan["chunk"],
                "data": base64.b64encode(bytes(out)).decode(),
            }
        if op == "ping":
            return {"ok": True}
        raise ValueError(f"unknown op {op!r}")


def main() -> int:
    bridge = Bridge()
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        try:
            emit({"ok": True, "result": bridge.handle(json.loads(text))})
        except Exception as exc:  # noqa: BLE001 - 测试桥把异常原样回传
            emit({"ok": False, "error": {"type": type(exc).__name__, "code": getattr(exc, "code", None), "message": str(exc)}})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
