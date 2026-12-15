"""E2EE v1 传输层：真实回环 HTTP 上的握手、JSON 信封、SSE 与分块产物。

为什么不用 mock handler：加密是**端到端**属性，任何一层「假装加密」都可能让
测试变绿而线上泄露。这里起真 socket，用 Python 客户端完整走一遍握手与解密，
断言线上字节确实是密文。
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

from support import DaemonUnitTest, d, worker_http

try:  # 缺 cryptography 时整组 SKIP，而不是 ERROR
    from worker.transport import e2ee as e2ee_mod

    HAS_CRYPTO = e2ee_mod._load_backend() is not None
except Exception:  # noqa: BLE001
    e2ee_mod = None
    HAS_CRYPTO = False

TOKEN = "e2ee-test-token-0123456789"


class Peer:
    """测试用 Host 端：生成密钥对、握手并加解密。"""

    def __init__(self, token: str = TOKEN) -> None:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

        self.token = token
        self.private = X25519PrivateKey.generate()
        self.public_raw = self.private.public_key().public_bytes(
            encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw
        )
        self.kid = ""
        self.c2s = b""
        self.s2c = b""

    def handshake_body(self) -> dict:
        import hmac

        sig = hmac.new(
            self.token.encode(), e2ee_mod.HOST_SIG_PREFIX + self.public_raw, hashlib.sha256
        ).digest()
        return {
            "version": "v1",
            "pub": base64.b64encode(self.public_raw).decode(),
            "sig": base64.b64encode(sig).decode(),
        }

    def adopt(self, kid: str, worker_pub_raw: bytes) -> None:
        from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PublicKey

        self.kid = kid
        shared = self.private.exchange(X25519PublicKey.from_public_bytes(worker_pub_raw))
        self.c2s, self.s2c = e2ee_mod.derive_keys(shared, self.token, kid)

    def seal(self, method: str, route: str, payload: dict, resource: str = "") -> dict:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        iv = os.urandom(12)
        raw = json.dumps(payload, ensure_ascii=False).encode()
        sealed = AESGCM(self.c2s).encrypt(iv, raw, e2ee_mod.json_aad(method, route, self.kid, resource))
        return {
            "e2ee": "v1",
            "kid": self.kid,
            "iv": base64.b64encode(iv).decode(),
            "tag": base64.b64encode(sealed[-16:]).decode(),
            "ct": base64.b64encode(sealed[:-16]).decode(),
        }

    def open(self, envelope: dict, method: str, route: str, resource: str = "") -> dict:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        iv = base64.b64decode(envelope["iv"])
        sealed = base64.b64decode(envelope["ct"]) + base64.b64decode(envelope["tag"])
        raw = AESGCM(self.s2c).decrypt(iv, sealed, e2ee_mod.json_aad(method, route, self.kid, resource))
        return json.loads(raw)

    def decrypt_artifact(self, blob: bytes, job_id: str, index: int, plain_len: int, salt_b64: str) -> bytes:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        salt = base64.b64decode(salt_b64)
        cipher = AESGCM(self.s2c)
        out = bytearray()
        cursor = 0
        chunk = e2ee_mod.CHUNK_PLAIN
        chunk_index = 0
        while cursor < len(blob):
            plain_len_here = min(chunk, plain_len - chunk_index * chunk)
            sealed_len = plain_len_here + 16
            piece = blob[cursor : cursor + sealed_len]
            is_last = plain_len_here + chunk_index * chunk >= plain_len
            out += cipher.decrypt(
                e2ee_mod.chunk_nonce(salt, chunk_index),
                piece,
                e2ee_mod.artifact_aad(self.kid, job_id, index, chunk_index, is_last),
            )
            cursor += sealed_len
            chunk_index += 1
        return bytes(out)


@unittest.skipUnless(HAS_CRYPTO, "需要 cryptography")
class HttpE2eeTest(DaemonUnitTest):
    """真实回环：握手、/job 加密、分块产物、require 模式与负例。"""

    def setUp(self) -> None:
        super().setUp()
        from worker.jobs.models import Job

        self.temp_dir = tempfile.mkdtemp(prefix="aigc-e2ee-http-")
        self.payload = bytes(range(256)) * 32
        self.payload_path = os.path.join(self.temp_dir, "0.png")
        with open(self.payload_path, "wb") as handle:
            handle.write(self.payload)
        self.sha = hashlib.sha256(self.payload).hexdigest()
        self.job = Job(
            job_id="job-e2ee",
            model_id="org/model",
            pipeline={"loader": "sdxl"},
            tasks=[{"name": "01"}],
            result_mode="binary",
        )
        self.job.results = [
            {"index": 0, "bytes": len(self.payload), "sha256": self.sha, "media_type": "image/png"}
        ]
        d.CONFIG.auth_token = TOKEN
        # /generate 的门是 phase == ready；其它用例（/job、/artifact）不依赖它。
        d.STATE.phase = "ready"
        self.server_e2ee = e2ee_mod.E2eeServer(TOKEN, "require")
        self.api = worker_http.HttpApi(
            config=d.CONFIG,
            state=d.STATE,
            state_lock=d.STATE_LOCK,
            request_body_limit=lambda: 1024 * 1024,
            health_payload=lambda: {
                "status": "ok",
                "phase": "ready",
                "e2ee": self.server_e2ee.advertise(),
            },
            log_since=lambda since: ([], 0),
            get_job=lambda job_id: self.job if job_id == "job-e2ee" else None,
            job_payload=lambda job: {"job_id": job.job_id, "status": "done", "secret": "内部字段"},
            submit_job=lambda *args, **kwargs: (self.job, True),
            validate_generate_spec=lambda spec: (
                {"loader": "sdxl"},
                "org/model",
                [{"name": "01"}],
                "generate",
            ),
            parse_reference_spec=lambda raw, pipeline: None,
            parse_reference_images=lambda raw, pipeline: None,
            parse_upscale_reference=lambda raw: None,
            build_upscale_task=lambda width, height: {},
            normalize_job_id=lambda raw: raw or "job-e2ee",
            request_shutdown=lambda: None,
            cleanup_before_exit=lambda: None,
            mark_claimed=lambda: None,
            iso_time=lambda ts: "2026-12-10T00:00:00Z",
            version=lambda: "2.0.0",
            artifact=lambda job_id, index: (
                {
                    "path": self.payload_path,
                    "bytes": len(self.payload),
                    "sha256": self.sha,
                    "media_type": "image/png",
                }
                if job_id == "job-e2ee" and index == 0
                else None
            ),
            e2ee=self.server_e2ee,
        )
        self.patch = mock.patch.object(worker_http.DaemonHandler, "api", self.api)
        self.patch.start()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), worker_http.DaemonHandler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.patch.stop()
        shutil.rmtree(self.temp_dir, ignore_errors=True)
        super().tearDown()

    def _request(self, path, *, method="GET", headers=None, body=None):  # noqa: ANN001
        url = f"http://127.0.0.1:{self.port}{path}"
        request = urllib.request.Request(url, data=body, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, dict(response.headers), response.read()
        except urllib.error.HTTPError as error:
            return error.code, dict(error.headers), error.read()

    def _auth(self, extra=None):  # noqa: ANN001
        headers = {"Authorization": f"Bearer {TOKEN}"}
        headers.update(extra or {})
        return headers

    def _headers(self, peer: Peer, extra=None) -> dict:  # noqa: ANN001
        return self._auth({"X-AIGC-E2EE": "v1", "X-AIGC-E2EE-Kid": peer.kid, **(extra or {})})

    def _handshake(self) -> Peer:
        peer = Peer()
        status, _headers, body = self._request(
            "/e2ee/handshake",
            method="POST",
            headers=self._auth({"Content-Type": "application/json"}),
            body=json.dumps(peer.handshake_body()).encode(),
        )
        self.assertEqual(status, 200, body)
        payload = json.loads(body)
        peer.adopt(payload["kid"], base64.b64decode(self.server_e2ee.advertise()["pub"]))
        return peer

    def test_health_advertises_public_key(self) -> None:
        status, _headers, body = self._request("/health", headers=self._auth())
        self.assertEqual(status, 200)
        advert = json.loads(body)["e2ee"]
        self.assertEqual(advert["version"], "v1")
        self.assertEqual(len(base64.b64decode(advert["pub"])), 32)

    def test_handshake_rejects_bad_signature(self) -> None:
        peer = Peer()
        body = peer.handshake_body()
        body["sig"] = base64.b64encode(b"\x00" * 32).decode()
        status, _headers, response = self._request(
            "/e2ee/handshake",
            method="POST",
            headers=self._auth({"Content-Type": "application/json"}),
            body=json.dumps(body).encode(),
        )
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(response)["error"]["code"], "e2ee_sig_invalid")

    def test_job_response_is_encrypted(self) -> None:
        peer = self._handshake()
        status, headers, body = self._request("/job?id=job-e2ee", headers=self._headers(peer))
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-AIGC-E2EE"), "v1")
        envelope = json.loads(body)
        self.assertEqual(envelope["e2ee"], "v1")
        self.assertNotIn("内部字段".encode(), body)
        opened = peer.open(envelope, "GET", "/job", "job-e2ee")
        self.assertEqual(opened["secret"], "内部字段")

    def test_artifact_chunks_decrypt_and_range_aligns(self) -> None:
        peer = self._handshake()
        plain_len = len(self.payload)
        status, headers, body = self._request("/artifact?id=job-e2ee&index=0", headers=self._headers(peer))
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-AIGC-E2EE-Plain-Bytes"), str(plain_len))
        self.assertEqual(headers.get("X-AIGC-E2EE-Chunk"), str(e2ee_mod.CHUNK_PLAIN))
        recovered = peer.decrypt_artifact(body, "job-e2ee", 0, plain_len, headers["X-AIGC-E2EE-Salt"])
        self.assertEqual(hashlib.sha256(recovered).hexdigest(), self.sha)

        # 未对齐的 Range 起点不能回显超出请求范围的数据：应当回 200 全量。
        # （RFC 7233 允许服务端忽略 Range；Host 的续传本来就只发块边界偏移。）
        status, headers, body = self._request(
            "/artifact?id=job-e2ee&index=0",
            headers=self._headers(peer, {"Range": "bytes=5-"}),
        )
        self.assertEqual(status, 200, body)
        self.assertNotIn("Content-Range", headers)
        self.assertEqual(len(body), len(self.payload) + 16)

    def test_aligned_range_returns_partial(self) -> None:
        peer = self._handshake()
        block = e2ee_mod.CHUNK_PLAIN + 16
        # 造一个两块以上的产物：块边界处的 Range 必须是 206 且从该块开始
        big = bytes(range(256)) * (2 * 1024 * 2) + b"\x00" * 8
        with open(self.payload_path, "wb") as handle:
            handle.write(big)
        self.job.results = [
            {"index": 0, "bytes": len(big), "sha256": hashlib.sha256(big).hexdigest(), "media_type": "image/png"}
        ]
        status, headers, _body = self._request(
            "/artifact?id=job-e2ee&index=0",
            headers=self._headers(peer, {"Range": f"bytes={block}-"}),
        )
        self.assertEqual(status, 206)
        self.assertTrue(headers.get("Content-Range", "").startswith(f"bytes {block}-"))

    def test_plaintext_generate_is_rejected_in_require_mode(self) -> None:
        status, _headers, body = self._request(
            "/generate",
            method="POST",
            headers=self._auth({"Content-Type": "application/json"}),
            body=json.dumps({"pipeline": {}, "tasks": [{"prompt": "明文"}]}).encode(),
        )
        self.assertEqual(status, 426)
        self.assertEqual(json.loads(body)["error"]["code"], "e2ee_required")

    def test_plaintext_sensitive_routes_are_rejected_in_require_mode(self) -> None:
        """没有请求体的路由也要拦：否则 curl 一个 GET 就能拿到明文。"""
        for path in ("/job?id=job-e2ee", "/artifact?id=job-e2ee&index=0", "/events"):
            status, _headers, body = self._request(path, headers=self._auth())
            self.assertEqual(status, 426, path)
            self.assertEqual(json.loads(body)["error"]["code"], "e2ee_required", path)

    def test_encrypted_generate_round_trip(self) -> None:
        peer = self._handshake()
        envelope = peer.seal("POST", "/generate", {"pipeline": {}, "tasks": [{"prompt": "密文"}]})
        status, _headers, body = self._request(
            "/generate",
            method="POST",
            headers=self._headers(peer, {"Content-Type": "application/json"}),
            body=json.dumps(envelope).encode(),
        )
        self.assertEqual(status, 202, body)
        self.assertNotIn("密文".encode(), body)
        opened = peer.open(json.loads(body), "POST", "/generate")
        self.assertEqual(opened["job_id"], "job-e2ee")

    def test_tampered_envelope_is_rejected(self) -> None:
        peer = self._handshake()
        envelope = peer.seal("POST", "/generate", {"pipeline": {}, "tasks": [{"prompt": "x"}]})
        raw = bytearray(base64.b64decode(envelope["ct"]))
        raw[0] ^= 0xFF
        envelope["ct"] = base64.b64encode(bytes(raw)).decode()
        status, _headers, body = self._request(
            "/generate",
            method="POST",
            headers=self._headers(peer, {"Content-Type": "application/json"}),
            body=json.dumps(envelope).encode(),
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"]["code"], "e2ee_decrypt_failed")

    def test_unknown_kid_asks_for_rehandshake(self) -> None:
        peer = self._handshake()
        peer.kid = "00000000"
        status, _headers, body = self._request("/job?id=job-e2ee", headers=self._headers(peer))
        self.assertEqual(status, 409)
        self.assertEqual(json.loads(body)["error"]["code"], "e2ee_rehandshake")

    def test_events_rejects_unknown_kid_before_streaming(self) -> None:
        from dataclasses import replace

        peer = self._handshake()
        peer.kid = "00000000"
        with mock.patch.object(worker_http.DaemonHandler, "api", replace(self.api, events=object())):
            status, _headers, body = self._request("/events", headers=self._headers(peer))
        self.assertEqual(status, 409)
        self.assertEqual(json.loads(body)["error"]["code"], "e2ee_rehandshake")

    def test_mismatched_header_and_envelope_kid_is_rejected(self) -> None:
        peer = self._handshake()
        other = self._handshake()
        envelope = peer.seal("POST", "/generate", {"pipeline": {}, "tasks": [{"prompt": "x"}]})
        status, _headers, body = self._request(
            "/generate",
            method="POST",
            headers=self._headers(other, {"Content-Type": "application/json"}),
            body=json.dumps(envelope).encode(),
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"]["code"], "e2ee_invalid")


@unittest.skipUnless(HAS_CRYPTO, "需要 cryptography")
class ReadyCapabilityParityTest(unittest.TestCase):
    """启动 ready 行与 /health 必须是同一份能力口径。

    Host 在拿到 ready 时会直接判断该不该握手；ready 缺 ``e2ee`` 而 /health 有，
    等于让「先读 ready」的路径永远走明文。
    """

    def test_ready_capabilities_match_health(self) -> None:
        from worker.observability.capabilities import capabilities_payload

        server = e2ee_mod.E2eeServer(TOKEN)
        version = (server.advertise() or {}).get("version")
        self.assertEqual(version, "v1")
        payload = capabilities_payload(
            loaders=("sdxl",),
            reference_loaders=(),
            img2img_loaders=(),
            control_loaders=(),
            inpaint_loaders=(),
            quantization=(),
            worker_profile="runtime",
            e2ee=version,
        )
        self.assertEqual(payload.get("e2ee"), "v1")
        self.assertIs(payload.get("zero_disk"), True)

    def test_disabled_worker_omits_e2ee(self) -> None:
        from worker.observability.capabilities import capabilities_payload

        off = e2ee_mod.E2eeServer(TOKEN, "off")
        payload = capabilities_payload(
            loaders=("sdxl",),
            reference_loaders=(),
            img2img_loaders=(),
            control_loaders=(),
            inpaint_loaders=(),
            quantization=(),
            worker_profile="runtime",
            e2ee=(off.advertise() or {}).get("version"),
        )
        self.assertNotIn("e2ee", payload)


@unittest.skipUnless(HAS_CRYPTO, "需要 cryptography")
class SessionTableTest(unittest.TestCase):
    def test_session_table_is_bounded(self) -> None:
        server = e2ee_mod.E2eeServer(TOKEN)
        kids = []
        for _ in range(e2ee_mod.MAX_SESSIONS + 3):
            kids.append(server.handshake(Peer().handshake_body()))
        self.assertEqual(server.session_count(), e2ee_mod.MAX_SESSIONS)
        with self.assertRaises(e2ee_mod.E2eeError) as ctx:
            server.session(kids[0])
        self.assertEqual(ctx.exception.code, "e2ee_rehandshake")

    def test_off_mode_advertises_nothing(self) -> None:
        server = e2ee_mod.E2eeServer(TOKEN, "off")
        self.assertFalse(server.enabled)
        self.assertIsNone(server.advertise())

    def test_off_mode_refuses_handshake(self) -> None:
        server = e2ee_mod.E2eeServer(TOKEN, "off")
        with self.assertRaises(e2ee_mod.E2eeError) as ctx:
            server.handshake(Peer().handshake_body())
        self.assertEqual(ctx.exception.code, "e2ee_disabled")

    def test_lazy_server_rebuilds_when_token_changes(self) -> None:
        """Host 重新下发 token 时必须换密钥对：旧 kid 在新凭据下不可再用。"""
        token = {"value": TOKEN}
        lazy = e2ee_mod.LazyE2ee(lambda: token["value"])
        first = lazy.advertise()
        token["value"] = f"{TOKEN}-rotated"
        second = lazy.advertise()
        self.assertNotEqual(first["pub"], second["pub"])

    def test_require_without_token_fails_fast(self) -> None:
        # 没有 token 就没有公钥鉴权锚点：require 必须拒绝启动，而不是「加密但可被替换」。
        with self.assertRaises(RuntimeError):
            e2ee_mod.E2eeServer("", "require")

    def test_mode_parsing_falls_back_to_auto(self) -> None:
        self.assertEqual(e2ee_mod.mode_from_env("bogus"), "auto")
        self.assertEqual(e2ee_mod.mode_from_env("REQUIRE"), "require")
        self.assertEqual(e2ee_mod.mode_from_env("off"), "off")


if __name__ == "__main__":
    unittest.main()
