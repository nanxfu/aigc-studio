"""应用层端到端加密（E2EE v1）：X25519 + HKDF-SHA256 + AES-256-GCM。

为什么需要这一层：HTTPS / WebSocket / Colab Comm 只保证「到中转网关」这一段，
Google Colab Proxy、Salad Container Gateway、Cloudflare Quick Tunnel、第三方
Nginx / FRP 反代都在两端之间持有明文。用户 Prompt、参考图与产物一旦穿过这些
网关就等同于公开。这里在应用层再加一层，网关只剩密文。

**为什么不是 TLS / 为什么 auth_token 不直接当密钥**：auth_token 是长期凭据，
网关见过它（注入配置、日志、URL 都可能带上）。拿它直接派生对称密钥等于把历史
流量全部暴露给拿到 token 的人。这里每次会话生成临时 X25519 密钥对，用 token
只做**公钥鉴权**（HMAC 绑定公钥），共享密钥由双方 DH 得到——token 泄露也解不开
历史会话（前向保密）。

**这条线防不住什么**：推理期间拥有宿主 root 的物理机主可以直接 dump 进程内存。
消费级 GPU 没有 TEE，这一点写进 docs 说明，不在本模块的能力范围内。

模块边界：本文件只做密码学与线缆格式，不碰 HTTP 分派（在 transport/http_server.py）。
``cryptography`` 懒加载——Colab / Kaggle 的干净环境可能没有它，缺库时 ``auto``
模式必须能降级启动，不能因为缺一个可选依赖就把 Worker 炸掉。
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

from log_ring import log

PROTOCOL = "v1"
MODE_ENV = "AIGC_WORKER_E2EE"

HEADER_PROTOCOL = "X-AIGC-E2EE"
HEADER_KID = "X-AIGC-E2EE-Kid"
HEADER_SALT = "X-AIGC-E2EE-Salt"
HEADER_CHUNK = "X-AIGC-E2EE-Chunk"
HEADER_PLAIN_BYTES = "X-AIGC-E2EE-Plain-Bytes"

# 1 MiB 明文块：8 KiB 会让 40 MB 视频产生 5000 次 AESGCM 调用与 5000 个 AAD 串，
# 16 MiB 又让「断线续传向下对齐」丢掉太多已下载字节。1 MiB 是两者的中间点。
CHUNK_PLAIN = 1024 * 1024
TAG_BYTES = 16
NONCE_BYTES = 12
KEY_BYTES = 32

# 会话表上限：Handshake 每次生成新 kid，Host 重连/重试频繁时旧 kid 必须被淘汰，
# 否则内存随连接次数线性增长。8 个足够覆盖「新会话已建立、旧下载仍在续传」的窗口。
MAX_SESSIONS = 8

# Host 默认 30 分钟重建会话；Worker 侧留更长窗口，避免 Host 还在用旧 kid 时被判未知。
SESSION_TTL_SEC = 45 * 60

WORKER_SIG_PREFIX = b"aigc-e2ee-v1:worker:"
HOST_SIG_PREFIX = b"aigc-e2ee-v1:host:"


class E2eeError(Exception):
    """可映射为 HTTP 状态码的 E2EE 错误。

    ``status`` 直接给 handler 用：``409 e2ee_rehandshake`` 让 Host 重建会话，
    ``400 e2ee_required`` / ``426`` 表示 require 模式拒绝明文。
    """

    def __init__(self, code: str, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def mode_from_env(value: str | None = None) -> str:
    """``auto`` / ``require`` / ``off``；无法识别的值按 ``auto`` 处理。

    不在这里抛错：拼错一个环境变量不应该让 Worker 起不来，``auto`` 是最安全的
    默认（有库就加密，没库就降级并 WARN）。
    """
    raw = (os.environ.get(MODE_ENV, "") if value is None else value).strip().lower()
    if raw in ("require", "off", "auto"):
        return raw
    if raw:
        log(f"[e2ee] WARN 无法识别 {MODE_ENV}={raw!r}，按 auto 处理")
    return "auto"


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def unb64(text: str, what: str, expected: int | None = None) -> bytes:
    try:
        raw = base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError, TypeError) as exc:
        raise E2eeError("e2ee_invalid", f"{what} 不是合法 base64") from exc
    if expected is not None and len(raw) != expected:
        raise E2eeError("e2ee_invalid", f"{what} 长度应为 {expected} 字节，实际 {len(raw)}")
    return raw


def derive_keys(shared: bytes, auth_token: str, kid: str) -> tuple[bytes, bytes]:
    """从 DH 共享秘密派生上下行两把独立密钥。

    上下行分离不是为了性能，而是为了 nonce 唯一：两端都用 counter / 随机 IV，
    同一个 key 下出现重复 (key, nonce) 会直接摧毁 GCM 的保密性。分两把 key 之后，
    即使两端各自独立生成 IV 也不会撞。
    """
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF

    salt = hashlib.sha256(auth_token.encode("utf-8")).digest()
    kid_bytes = kid.encode("ascii")

    def expand(label: bytes) -> bytes:
        return HKDF(
            algorithm=hashes.SHA256(),
            length=KEY_BYTES,
            salt=salt,
            info=b"aigc-e2ee-v1:" + label + b":" + kid_bytes,
        ).derive(shared)

    return expand(b"c2s"), expand(b"s2c")


def json_aad(method: str, route: str, kid: str, resource: str = "") -> bytes:
    """JSON 信封的 AAD：``METHOD:规范路由[:资源标识]:kid``。

    为什么用**规范路由**而不是 ``self.path``：Worker 可能挂在反代子路径下
    （``/worker/job``），也可能被代理剥掉前缀，两端对「线上路径」的认知会分叉，
    一旦分叉所有请求都解密失败。路由在这里是固定常量（``/job`` / ``/generate``），
    代理如何改写都不影响。

    带查询参数的资源（``/job?id=``）把 id 拼进来，避免同一路由下把 A 任务的历史
    响应重放给 B 任务。``/generate`` 的 jobId 在明文体内，响应也回写 job_id，不需要。
    """
    resource_part = f":{resource}" if resource else ""
    return f"{method.upper()}:{route}:{kid}{resource_part}".encode("utf-8")


def chunk_nonce(salt: bytes, index: int) -> bytes:
    """第 ``index`` 块的 nonce = salt XOR big-endian12(index)。"""
    if index < 0 or index >= 1 << 96:
        raise E2eeError("e2ee_invalid", "分块序号越界")
    counter = index.to_bytes(NONCE_BYTES, "big")
    return bytes(a ^ b for a, b in zip(salt, counter))


def artifact_aad(kid: str, job_id: str, index: int, chunk_index: int, is_last: bool) -> bytes:
    """``:final`` 后缀防截断：攻击者删掉末块后，新末块的 AAD 与原末块不同。"""
    suffix = ":final" if is_last else ""
    return f"artifact:{kid}:{job_id}:{index}:{chunk_index}{suffix}".encode("utf-8")


def artifact_salt(s2c_key: bytes, job_id: str, index: int) -> bytes:
    """按 ``(kid, job_id, index)`` 稳定派生的 12 字节盐。

    确定性派生而不是随机存储：Range 续传必须拿到与首块相同的盐，而 Worker 不想
    为每个产物再存一份元数据（内存池的预算要留给载荷本身）。
    """
    mac = hmac.new(s2c_key, f"artifact-salt:{job_id}:{index}".encode("utf-8"), hashlib.sha256)
    return mac.digest()[:NONCE_BYTES]


def ciphertext_length(plain_len: int, chunk: int = CHUNK_PLAIN) -> int:
    """分块加密后的总字节数（每块 +16 字节 tag，末块可能不满）。"""
    if plain_len <= 0:
        return 0
    full, rem = divmod(plain_len, chunk)
    total = full * (chunk + TAG_BYTES)
    if rem:
        total += rem + TAG_BYTES
    return total


def chunk_plain_length(plain_len: int, index: int, chunk: int = CHUNK_PLAIN) -> int:
    return max(0, min(chunk, plain_len - index * chunk))


def _load_backend():  # noqa: ANN202 - 返回模块元组，类型注解没有收益
    try:
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    except Exception:  # noqa: BLE001 - 缺库 / 编译损坏都按不可用处理
        return None
    return {
        "hashes": hashes,
        "serialization": serialization,
        "x25519_private": X25519PrivateKey,
        "x25519_public": X25519PublicKey,
        "aesgcm": AESGCM,
        "hkdf": HKDF,
    }


@dataclass
class Session:
    kid: str
    c2s: bytes
    s2c: bytes
    created_at: float


class E2eeServer:
    """单进程 E2EE 服务端状态：临时密钥对 + 有界会话表。

    线程模型：HTTP 是 ``ThreadingHTTPServer``，握手与加解密可能并发。会话表整体
    受一把锁保护；AESGCM 实例每次现建（底层 OpenSSL context 的构造成本远低于锁竞争）。
    """

    def __init__(self, auth_token: str, mode: str | None = None) -> None:
        self.mode = mode_from_env(mode)
        self.enabled = False
        self._lock = threading.Lock()
        self._sessions: OrderedDict[str, Session] = OrderedDict()
        self._priv = None
        self._pub_raw = b""
        self._sig = ""
        self._backend: dict[str, Any] | None = None

        if self.mode == "off":
            log("[e2ee] 已关闭（AIGC_WORKER_E2EE=off）")
            return
        if not auth_token:
            # 没有 token 就没有鉴权锚点，公钥可以被任意替换，加密只剩心理安慰。
            if self.mode == "require":
                raise RuntimeError("AIGC_WORKER_E2EE=require 需要 auth_token")
            log("[e2ee] WARN 未配置 auth_token，E2EE 不可用")
            return
        backend = _load_backend()
        if backend is None:
            if self.mode == "require":
                raise RuntimeError(
                    "AIGC_WORKER_E2EE=require 但当前解释器没有 cryptography；"
                    "请安装 cryptography 或改用 AIGC_WORKER_E2EE=auto"
                )
            log("[e2ee] WARN 未安装 cryptography，E2EE 降级为明文（auto 模式）")
            return

        self._backend = backend
        self._auth_token = auth_token
        private = backend["x25519_private"].generate()
        self._priv = private
        self._pub_raw = private.public_key().public_bytes(
            encoding=backend["serialization"].Encoding.Raw,
            format=backend["serialization"].PublicFormat.Raw,
        )
        self._sig = _b64(
            hmac.new(
                auth_token.encode("utf-8"), WORKER_SIG_PREFIX + self._pub_raw, hashlib.sha256
            ).digest()
        )
        self.enabled = True
        log(f"[e2ee] 已启用 {PROTOCOL}（X25519 + HKDF-SHA256 + AES-256-GCM）")

    # ---- 对外能力描述 ----

    def advertise(self) -> dict | None:
        """``/health.e2ee``；未启用时返回 None（Host 据此保持明文协议）。"""
        if not self.enabled:
            return None
        return {"version": PROTOCOL, "pub": _b64(self._pub_raw), "sig": self._sig}

    @property
    def require(self) -> bool:
        return self.mode == "require"

    def _crypto(self) -> dict[str, Any]:
        """已启用的密码学后端；未启用时是调用方漏了 ``enabled`` 判断。"""
        if self._backend is None:
            raise E2eeError("e2ee_disabled", "该 Worker 未启用 E2EE", status=404)
        return self._backend

    # ---- 握手 ----

    def handshake(self, payload: dict) -> str:
        if not self.enabled:
            raise E2eeError("e2ee_disabled", "该 Worker 未启用 E2EE", status=404)
        if not isinstance(payload, dict) or payload.get("version") != PROTOCOL:
            raise E2eeError("e2ee_invalid", "握手版本不匹配")
        peer_pub = unb64(str(payload.get("pub") or ""), "pub", 32)
        sig = str(payload.get("sig") or "")
        expected = _b64(
            hmac.new(
                self._auth_token.encode("utf-8"), HOST_SIG_PREFIX + peer_pub, hashlib.sha256
            ).digest()
        )
        if not hmac.compare_digest(sig, expected):
            # 走到这里说明公钥不是持有 auth_token 的一方生成的：中间人替换，或 Host
            # 用了别的 token。两者都不能继续，否则把会话交给攻击者。
            raise E2eeError("e2ee_sig_invalid", "Host 公钥签名校验失败", status=403)
        backend = self._crypto()
        if self._priv is None:  # pragma: no cover - enabled 为真时必然已建密钥
            raise E2eeError("e2ee_disabled", "该 Worker 未启用 E2EE", status=404)
        shared = self._priv.exchange(backend["x25519_public"].from_public_bytes(peer_pub))
        kid = os.urandom(4).hex()
        c2s, s2c = derive_keys(shared, self._auth_token, kid)
        with self._lock:
            self._sessions[kid] = Session(kid=kid, c2s=c2s, s2c=s2c, created_at=time.time())
            while len(self._sessions) > MAX_SESSIONS:
                self._sessions.popitem(last=False)
        log(f"[e2ee] 会话建立 kid={kid}")
        return kid

    def session(self, kid: str) -> Session:
        if not self.enabled:
            raise E2eeError("e2ee_disabled", "该 Worker 未启用 E2EE", status=404)
        normalized = str(kid or "").strip()
        now = time.time()
        with self._lock:
            found = self._sessions.get(normalized)
            if found is None or now - found.created_at > SESSION_TTL_SEC:
                if found is not None:
                    self._sessions.pop(normalized, None)
                raise E2eeError(
                    "e2ee_rehandshake", "会话不存在或已过期，请重新握手", status=409
                )
            self._sessions.move_to_end(normalized)
            return found

    # ---- JSON 信封 ----

    def seal_json(self, kid: str, method: str, route: str, payload: dict, resource: str = "") -> dict:
        session = self.session(kid)
        iv = os.urandom(NONCE_BYTES)
        cipher = self._crypto()["aesgcm"](session.s2c)
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        sealed = cipher.encrypt(iv, raw, json_aad(method, route, session.kid, resource))
        return {
            "e2ee": PROTOCOL,
            "kid": session.kid,
            "iv": _b64(iv),
            "tag": _b64(sealed[-TAG_BYTES:]),
            "ct": _b64(sealed[:-TAG_BYTES]),
        }

    def open_json(self, envelope: dict, method: str, route: str, resource: str = "") -> dict:
        if not isinstance(envelope, dict):
            raise E2eeError("e2ee_invalid", "加密信封不是对象")
        kid = str(envelope.get("kid") or "").strip()
        if envelope.get("e2ee") != PROTOCOL:
            raise E2eeError("e2ee_invalid", "加密信封版本不匹配")
        session = self.session(kid)
        iv = unb64(str(envelope.get("iv") or ""), "iv", NONCE_BYTES)
        tag = unb64(str(envelope.get("tag") or ""), "tag", TAG_BYTES)
        ciphertext = unb64(str(envelope.get("ct") or ""), "ct")
        try:
            raw = self._crypto()["aesgcm"](session.c2s).decrypt(
                iv, ciphertext + tag, json_aad(method, route, session.kid, resource)
            )
        except Exception as exc:  # noqa: BLE001 - InvalidTag 是唯一预期异常，其余同样按解密失败
            raise E2eeError("e2ee_decrypt_failed", f"请求体解密失败：{type(exc).__name__}") from exc
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise E2eeError("e2ee_invalid", "解密后的请求体不是合法 JSON") from exc
        if not isinstance(parsed, dict):
            raise E2eeError("e2ee_invalid", "解密后的请求体不是 JSON 对象")
        return parsed

    # ---- /artifact 分块 ----

    def artifact_plan(self, kid: str, job_id: str, index: int, plain_len: int) -> dict:
        session = self.session(kid)
        salt = artifact_salt(session.s2c, job_id, index)
        return {
            "kid": session.kid,
            "salt": _b64(salt),
            "chunk": CHUNK_PLAIN,
            "total": ciphertext_length(plain_len),
        }

    def seal_chunk(
        self,
        kid: str,
        job_id: str,
        index: int,
        salt: bytes,
        chunk_index: int,
        plain: bytes,
        plain_len: int,
    ) -> bytes:
        """加密一块明文；``is_last`` 由整份明文长度决定，而不是靠块大小猜。"""
        session = self.session(kid)
        is_last = (chunk_index + 1) * CHUNK_PLAIN >= plain_len
        cipher = self._crypto()["aesgcm"](session.s2c)
        return cipher.encrypt(
            chunk_nonce(salt, chunk_index),
            plain,
            artifact_aad(session.kid, job_id, index, chunk_index, is_last),
        )

    # ---- 自检 / 测试辅助 ----

    def session_count(self) -> int:
        with self._lock:
            return len(self._sessions)

    def clear_sessions(self) -> None:
        with self._lock:
            self._sessions.clear()


class LazyE2ee:
    """延迟按当前 token 建 ``E2eeServer`` 的代理。

    为什么不能启动时直接建：auth_token 由 Host 注入（``apply_config`` 可能晚于
    import），而 Worker 的 ``/health`` 在未注入 token 时也必须可答。代理让「第一次
    真正用到 E2EE」的时机同时成为「读取最终 token」的时机；token 变化（Host 重新
    下发）时重建密钥对，旧会话自然失效——那正是我们想要的：换了凭据就该换会话。
    """

    def __init__(self, token_getter, mode: str | None = None) -> None:  # noqa: ANN001
        self._token_getter = token_getter
        self._mode = mode_from_env(mode)
        self._server: E2eeServer | None = None
        self._token = None
        self._lock = threading.Lock()

    def server(self) -> E2eeServer:
        token = str(self._token_getter() or "")
        with self._lock:
            if self._server is None or token != self._token:
                self._server = E2eeServer(token, self._mode)
                self._token = token
            return self._server

    @property
    def enabled(self) -> bool:
        return self.server().enabled

    @property
    def require(self) -> bool:
        return self.server().require

    def advertise(self) -> dict | None:
        return self.server().advertise()

    def handshake(self, payload: dict) -> str:
        return self.server().handshake(payload)

    def session(self, kid: str) -> Session:
        return self.server().session(kid)

    def open_json(self, envelope: dict, method: str, route: str, resource: str = "") -> dict:
        return self.server().open_json(envelope, method, route, resource)

    def seal_json(self, kid: str, method: str, route: str, payload: dict, resource: str = "") -> dict:
        return self.server().seal_json(kid, method, route, payload, resource)

    def artifact_plan(self, kid: str, job_id: str, index: int, plain_len: int) -> dict:
        return self.server().artifact_plan(kid, job_id, index, plain_len)

    def seal_chunk(
        self,
        kid: str,
        job_id: str,
        index: int,
        salt: bytes,
        chunk_index: int,
        plain: bytes,
        plain_len: int,
    ) -> bytes:
        return self.server().seal_chunk(kid, job_id, index, salt, chunk_index, plain, plain_len)
