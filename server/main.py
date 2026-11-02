"""Reader TTS sidecar: FastAPI server wrapping mlx-audio Qwen3-TTS.

Run:
    .venv/bin/uvicorn main:app --host 127.0.0.1 --port 8865

The Electron main process spawns this, polls /health until model_loaded,
and kills it on quit.
"""

from __future__ import annotations

import os

# All models this app uses are already downloaded to the local Hugging Face cache.
# Without this, huggingface_hub still does an online HEAD request to check for
# updates on every load — if that stalls (flaky wifi, captive portal, etc.) the
# model load hangs indefinitely with no timeout and no visible error, so
# /health just sits at model_loaded: false forever. Must be set before any
# huggingface_hub/mlx_audio import happens (those happen lazily inside
# tts_engine/stt_engine, but set it here too so it's true for any import order).
os.environ.setdefault("HF_HUB_OFFLINE", "1")

import asyncio
import base64
import concurrent.futures
import hmac
import io
import ipaddress
import json
import logging
import re
import shutil
import signal
import subprocess
import tempfile
import threading
from contextlib import asynccontextmanager
from dataclasses import dataclass
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Callable, Literal

import soundfile as sf
from fastapi import APIRouter, FastAPI, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel, field_validator

from speak_scheduler import SpeakScheduler
from stt_engine import DEFAULT_MODEL as STT_MODEL
from stt_engine import STTEngine
from streaming_audio import OpusWebmEncoder, StreamingCapability
from synthesis_identity import IDENTITY_HEADER, encode_identity
from tts_engine import (
    DEFAULT_MODEL,
    MODEL_CHOICES,
    SUPPORTED_LANGS,
    ExpectedIdentity,
    GenerationParams,
    IdentityMismatch,
    ProfileConflict,
    TTSEngine,
    UnknownProfile,
    is_downloaded,
    resolve_profile,
)

# English text normalizer (TTS spoken-form expansion).
# Traceability: TASK-REQ4-RDQ-001 (language gate), TASK-NFRREL-RDQ-001 (fail-open).
# ART-1 local-first: normalizer is pure local text logic, zero network I/O
# (NFR-SEC-001). It is invoked ONLY from the synthesis path below, never from
# the render/display path (NFR-REL-002 / TASK-REQ6-RDQ-002: single call site).
import normalizer as _normalizer


def _setup_file_logging() -> None:
    """Write sidecar logs to READER_LOG_DIR. The Electron app sets it (it discards the
    sidecar's stdout/stderr); unset, e.g. under pytest, means no log file."""
    log_dir = os.environ.get("READER_LOG_DIR")
    if not log_dir:
        return
    try:
        Path(log_dir).mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(
            Path(log_dir) / "sidecar.log", maxBytes=5_000_000, backupCount=3
        )
    except OSError:
        return  # a log file must never stop the sidecar from starting
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    logging.getLogger("reader").setLevel(logging.INFO)
    # "uvicorn.error" carries startup messages and request tracebacks.
    for name in ("reader", "uvicorn.error"):
        logging.getLogger(name).addHandler(handler)


_setup_file_logging()

_APP_SUPPORT = Path.home() / "Library" / "Application Support"
APP_DIR = _APP_SUPPORT / "Local Voice Reader"

# One-time migration from the app's old name — moves voices/settings.json over
# so upgrading doesn't lose anything already created under the old folder.
_OLD_APP_DIR = _APP_SUPPORT / "Reader"
if _OLD_APP_DIR.is_dir() and not APP_DIR.exists():
    _OLD_APP_DIR.rename(APP_DIR)

VOICES_DIR = APP_DIR / "voices"
SETTINGS_PATH = APP_DIR / "settings.json"
REPO_TO_SIZE = {repo: size for size, repo in MODEL_CHOICES.items()}


def _load_settings() -> dict:
    try:
        return json.loads(SETTINGS_PATH.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def _save_setting(key: str, value: str) -> None:
    settings = _load_settings()
    settings[key] = value
    APP_DIR.mkdir(parents=True, exist_ok=True)
    SETTINGS_PATH.write_text(json.dumps(settings, indent=2))


def _model_label(model_repo: str) -> str:
    """Friendly display name: the size key for a built-in model, else the folder name."""
    return REPO_TO_SIZE.get(model_repo) or Path(model_repo).name or model_repo


# Remembers the last model the user switched/downloaded to (built-in size or a
# custom local folder) across restarts, falling back to the built-in default.
_last_model_repo = _load_settings().get("model_repo", DEFAULT_MODEL)

engine = TTSEngine(VOICES_DIR, model_repo=_last_model_repo)
stt_engine = STTEngine()

# Single-threaded executor for TTS synthesis. This ensures only one call can be in-flight at a time,
# preventing MLX MPS memory from accumulating intermediate tensors across rapid sequential calls.
#
# It also has to be the ONLY thread that ever touches the TTS model: MLX binds its GPU
# command stream to whichever OS thread first uses it, so loading on one thread and
# generating on another raises "RuntimeError: There is no Stream(gpu, 0) in current
# thread." Every engine.load()/switch_model()/synthesize() call must go through this
# same executor, never the default `run_in_executor(None, ...)` pool.
_speak_executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
# Same constraint applies to the STT (Whisper) model, on its own thread.
_stt_executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
# On-screen reading jumps ahead of M4A export sections on that one thread.
_speak_scheduler = SpeakScheduler()


@dataclass
class AppDeps:
    """Everything the routes use that a test may want to replace with a fake."""

    engine: TTSEngine
    scheduler: SpeakScheduler
    encoder_factory: Callable[[int], OpusWebmEncoder]
    # The one thread that may touch the TTS model (see _speak_executor above).
    speak_executor: concurrent.futures.Executor
    capability: StreamingCapability | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    deps: AppDeps = app.state.deps
    loop = asyncio.get_event_loop()
    # Parent-death watchdog: started here (not at import) and only when the Electron
    # app passed READER_PARENT_PID, so importing main (tests, tools) starts no thread.
    # Started first, so a parent that dies during migration/startup is still noticed.
    watchdog_stop = threading.Event()
    start_parent_watchdog(getattr(app.state, "parent_pid", None), watchdog_stop)
    try:
        # Every voice needs a revision before any request can read one. This only
        # touches small meta.json files, so it's quick, but it takes the engine lock.
        await loop.run_in_executor(deps.speak_executor, deps.engine.migrate_voice_revisions)
        # Load the TTS model off the event loop so /health responds during startup.
        # STT loads lazily on first /transcribe call instead — it's used rarely
        # (once per new voice) and shouldn't slow down every app launch.
        loop.run_in_executor(deps.speak_executor, deps.engine.load)
        yield
    finally:
        watchdog_stop.set()


# ---------------------------------------------------------------------------
# Network authorization (plan-secure-lan-access.md, "FastAPI authorization design").
#
# Uvicorn owns socket binding, so this layer cannot know whether it is wildcard
# bound; it decides per request from the direct ASGI peer (proxy headers must
# stay disabled). Loopback peers are local clients; every other peer is remote
# and may only reach the inference allowlist with the LAN token (or, in LAN mode
# with READER_REQUIRE_API_KEY=0, without one). Token and secret values are never
# logged or returned.
# ---------------------------------------------------------------------------

_auth_log = logging.getLogger("reader.auth")

MIN_SECRET_LENGTH = 32
DEFAULT_PORT = 8865
LOCAL_CLIENT_HEADER = "x-reader-local-client"
API_KEY_HEADER = "x-api-key"
# Exact (method, scope path) pairs a remote peer may call with the LAN token.
# No prefixes, no normalization: "/speak/" and "/speak?x" handling is explicit.
REMOTE_ALLOWLIST: frozenset[tuple[str, str]] = frozenset(
    {("GET", "/health"), ("GET", "/voices"), ("POST", "/speak")}
)


@dataclass(frozen=True)
class NetworkAuthConfig:
    """Everything the auth middleware and /health need; injectable for tests."""

    network_mode: Literal["loopback", "lan"] = "loopback"
    # The LAN token. None (or anything shorter than MIN_SECRET_LENGTH) means no
    # token is configured, which rejects every remote request.
    api_key: str | None = None
    # False only for LAN mode with "Require token" off: remote peers skip the key
    # check (api_key is then ignored) and the route allowlist; every route is open.
    require_api_key: bool = True
    # Per-launch secret the Electron main process injects into renderer requests.
    local_client_secret: str | None = None
    # CORS only (response readability for the renderer); never an authorization input.
    trusted_origins: tuple[str, ...] = ()
    instance_id: str | None = None
    port: int = DEFAULT_PORT
    # Concurrent in-flight caps for authorized remote requests; loopback is never counted.
    remote_max_in_flight: int = 8
    remote_max_per_peer: int = 2
    # Remote POST /speak (synthesis + encode) in flight across all peers; part of the
    # total above, so the local app keeps most of the single synthesis thread.
    remote_max_speak_in_flight: int = 2
    # Total time a remote client has to deliver its request body (slow-body guard).
    remote_body_timeout_seconds: float = 10.0

    @property
    def lan_token_configured(self) -> bool:
        return bool(self.api_key) and len(self.api_key) >= MIN_SECRET_LENGTH

    @property
    def remote_access_enabled(self) -> bool:
        """Whether any remote peer can be authorized at all."""
        if self.require_api_key:
            return self.lan_token_configured
        return self.network_mode == "lan"

    @property
    def remote_auth_required(self) -> bool:
        """Whether a remote peer needs X-API-Key: false only for LAN with the key check off.

        Loopback mode rejects every remote peer, so it never offers keyless access even
        with READER_REQUIRE_API_KEY=0.
        """
        return self.require_api_key or self.network_mode != "lan"

    @property
    def loopback_authorities(self) -> frozenset[str]:
        return frozenset(f"{h}:{self.port}" for h in ("127.0.0.1", "localhost", "[::1]"))


def auth_config_from_env(env: dict[str, str] | None = None) -> NetworkAuthConfig:
    """Build the auth config from READER_* variables, failing closed on misconfiguration.

    Raises ValueError (so the sidecar refuses to start) when LAN mode lacks a strong
    token, the mode or port is invalid, or a local client secret is set but weak.
    Error messages never include secret values.
    """
    env = os.environ if env is None else env
    mode = (env.get("READER_NETWORK_MODE") or "loopback").strip()
    if mode not in ("loopback", "lan"):
        raise ValueError("READER_NETWORK_MODE must be 'loopback' or 'lan'")
    # Unset means "1" so standalone/legacy launches keep requiring the key; anything
    # but an exact "1"/"0" refuses to start rather than guessing.
    require_raw = env.get("READER_REQUIRE_API_KEY")
    if require_raw is None:
        require_raw = "1"
    if require_raw not in ("1", "0"):
        raise ValueError("READER_REQUIRE_API_KEY must be '1' or '0'")
    require_api_key = require_raw == "1"
    api_key = env.get("READER_API_KEY") or None
    if not require_api_key:
        api_key = None  # never used for auth with the key check off, so never held
    if api_key is not None and len(api_key) < MIN_SECRET_LENGTH:
        if mode == "lan":
            raise ValueError(
                f"READER_NETWORK_MODE=lan requires READER_API_KEY of at least {MIN_SECRET_LENGTH} characters"
            )
        api_key = None  # too weak to authorize anyone: remote requests are rejected
    if mode == "lan" and require_api_key and api_key is None:
        raise ValueError("READER_NETWORK_MODE=lan requires READER_API_KEY")
    secret = env.get("READER_LOCAL_CLIENT_SECRET") or None
    if secret is not None and len(secret) < MIN_SECRET_LENGTH:
        raise ValueError(f"READER_LOCAL_CLIENT_SECRET must be at least {MIN_SECRET_LENGTH} characters")
    origins = tuple(
        o for o in (part.strip() for part in (env.get("READER_TRUSTED_ORIGINS") or "").split(","))
        if o and o != "*"  # a wildcard would undo the narrowing; CORS stays exact-match only
    )
    port_raw = (env.get("READER_PORT") or str(DEFAULT_PORT)).strip()
    try:
        port = int(port_raw)
    except ValueError:
        raise ValueError("READER_PORT must be an integer") from None
    if not 0 < port < 65536:
        raise ValueError("READER_PORT must be between 1 and 65535")
    return NetworkAuthConfig(
        network_mode=mode,  # type: ignore[arg-type]
        api_key=api_key,
        require_api_key=require_api_key,
        local_client_secret=secret,
        trusted_origins=origins,
        instance_id=env.get("READER_INSTANCE_ID") or None,
        port=port,
    )


def peer_is_loopback(client) -> bool:
    """True only for a parseable loopback ASGI peer; anything else is remote."""
    if not client:
        return False
    try:
        ip = ipaddress.ip_address(client[0])
    except (TypeError, ValueError, IndexError):
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped  # ::ffff:127.0.0.1 is the IPv4 loopback seen on a dual-stack socket
    return ip.is_loopback


def _header_values(scope, name: bytes) -> list[bytes]:
    return [v for k, v in scope.get("headers") or () if k.lower() == name]


def _secret_matches(scope, header: str, secret: str | None) -> bool:
    """Constant-time match; duplicated headers never authorize."""
    if not secret:
        return False
    values = _header_values(scope, header.encode())
    return len(values) == 1 and hmac.compare_digest(values[0], secret.encode())


@dataclass(frozen=True)
class AuthDecision:
    allow: bool
    status: int = 200
    reason: str = ""


def authorize(scope, config: NetworkAuthConfig) -> AuthDecision:
    """The full per-request decision; see the plan's decision tree."""
    method = scope.get("method", "WEBSOCKET") if scope["type"] == "http" else "WEBSOCKET"
    path = scope.get("path", "")
    if peer_is_loopback(scope.get("client")):
        hosts = _header_values(scope, b"host")
        if len(hosts) != 1 or hosts[0].decode("latin-1").lower() not in config.loopback_authorities:
            return AuthDecision(False, 403, "host is not a loopback authority")
        if _secret_matches(scope, LOCAL_CLIENT_HEADER, config.local_client_secret):
            return AuthDecision(True)
        origins = [v.decode("latin-1") for v in _header_values(scope, b"origin")]
        if (
            method == "OPTIONS"
            and _header_values(scope, b"access-control-request-method")
            and len(origins) == 1
            and origins[0] in config.trusted_origins
        ):
            return AuthDecision(True)  # CORSMiddleware answers it; no route runs
        fetch_site = [v.decode("latin-1").lower() for v in _header_values(scope, b"sec-fetch-site")]
        if origins or any(v != "none" for v in fetch_site):
            return AuthDecision(False, 403, "browser request without local client credential")
        return AuthDecision(True)
    if not config.remote_access_enabled:
        return AuthDecision(False, 403, "remote access is not enabled")
    if not config.require_api_key:
        return AuthDecision(True)  # "Require token" off: every route is open to LAN peers
    if not _secret_matches(scope, API_KEY_HEADER, config.api_key):
        return AuthDecision(False, 401, "missing or invalid X-API-Key")
    if (method, path) not in REMOTE_ALLOWLIST:
        return AuthDecision(False, 403, "route is not available remotely")
    return AuthDecision(True)


_IPV6_PREFIX_MASK = ~((1 << 64) - 1) & ((1 << 128) - 1)


def _peer_key(client) -> str:
    """One counter per remote peer; never loopback. IPv4 (and IPv4-mapped IPv6) is
    keyed by address; other IPv6 by its /64, since one host can trivially rotate
    through the addresses of its prefix (privacy addresses, SLAAC)."""
    try:
        ip = ipaddress.ip_address(client[0])
    except (TypeError, ValueError, IndexError):
        return "?"
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return str(ip.ipv4_mapped)
        # int() drops any %zone, so link-local peers on one interface share a key too.
        return f"{ipaddress.IPv6Address(int(ip) & _IPV6_PREFIX_MASK)}/64"
    return str(ip)


class RemoteRequestLimiter:
    """Caps concurrent remote requests, in total, per peer, and remote /speak globally.

    Replaces uvicorn's --limit-concurrency, which counts every connection, so LAN
    peers could exhaust it and make uvicorn 503 the local app. Single event loop:
    no lock needed (acquire/release never await).
    """

    def __init__(self, max_in_flight: int, max_per_peer: int, max_speak: int = 2):
        self.max_in_flight = max_in_flight
        self.max_per_peer = max_per_peer
        self.max_speak = max_speak
        self.in_flight = 0
        self.speak_in_flight = 0
        self.per_peer: dict[str, int] = {}

    def try_acquire(self, peer: str, speak: bool = False) -> bool:
        if self.in_flight >= self.max_in_flight or self.per_peer.get(peer, 0) >= self.max_per_peer:
            return False
        if speak and self.speak_in_flight >= self.max_speak:
            return False
        self.in_flight += 1
        self.per_peer[peer] = self.per_peer.get(peer, 0) + 1
        if speak:
            self.speak_in_flight += 1
        return True

    def release(self, peer: str, speak: bool = False) -> None:
        if speak:
            self.speak_in_flight -= 1
        self.in_flight -= 1
        left = self.per_peer[peer] - 1
        if left:
            self.per_peer[peer] = left
        else:
            del self.per_peer[peer]


REMOTE_BUSY_RETRY_AFTER_SECONDS = 2


class NetworkAuthMiddleware:
    """Pure ASGI middleware; must be the outermost user middleware (added after CORS)."""

    def __init__(self, app, config: NetworkAuthConfig):
        self.app = app
        self.config = config
        self.limiter = RemoteRequestLimiter(
            config.remote_max_in_flight, config.remote_max_per_peer, config.remote_max_speak_in_flight
        )

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        decision = authorize(scope, self.config)
        if not decision.allow:
            # DEBUG (an unauthenticated LAN peer can trigger this at will, so it must not
            # flood the log). Method/path/reason only, never header values; %r keeps a
            # crafted path from forging log lines.
            _auth_log.debug(
                "rejected %r %r: %s", scope.get("method", scope["type"]), scope.get("path", ""), decision.reason
            )
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
                return
            await _send_json(send, decision.status, decision.reason)
            return
        local = peer_is_loopback(scope.get("client"))
        # Routes read this to decide what a remote caller may see or do; a missing
        # marker always means "remote".
        scope["reader.peer_is_loopback"] = local
        if local:
            await self.app(scope, receive, send)
            return
        # Authorized remote request: counted from here (rejections above are answered
        # at once without reading a body, so they hold nothing) until the app returns,
        # raises, or the client disconnects. Loopback is never counted, so LAN load
        # can never make the local app's requests fail.
        peer = _peer_key(scope.get("client"))
        # Remote synthesis is additionally capped globally (allowlist paths are exact).
        speak = scope["type"] == "http" and scope.get("method") == "POST" and scope.get("path") == "/speak"
        if not self.limiter.try_acquire(peer, speak):
            _auth_log.debug("remote request cap reached for a peer; answering 503")
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1013})  # try again later
                return
            await _send_json(
                send, 503, "too many concurrent remote requests",
                headers=[(b"retry-after", str(REMOTE_BUSY_RETRY_AFTER_SECONDS).encode())],
            )
            return
        try:
            if scope["type"] == "http":
                receive = await _buffer_remote_body(
                    scope, receive, send, timeout=self.config.remote_body_timeout_seconds
                )
                if receive is None:
                    return  # already answered (400/408/413) or the client is gone
            await self.app(scope, receive, send)
        finally:
            self.limiter.release(peer, speak)


# Remote abuse limits (local clients are unchanged). A /speak JSON body is a few KiB.
REMOTE_MAX_BODY_BYTES = 256 * 1024
# Bounds one remote synthesis (and its encode) so a LAN caller can't hold the single
# synthesis thread for minutes; local reading/export is unaffected.
REMOTE_MAX_TEXT_CHARS = 4000


async def _send_json(send, status: int, detail: str, headers: list[tuple[bytes, bytes]] | None = None) -> None:
    body = json.dumps({"detail": detail}).encode()
    await send({
        "type": "http.response.start",
        "status": status,
        "headers": [
            (b"content-type", b"application/json"),
            (b"content-length", str(len(body)).encode()),
            *(headers or ()),
        ],
    })
    await send({"type": "http.response.body", "body": body})


_CONTENT_LENGTH_RE = re.compile(rb"[0-9]{1,20}")


REMOTE_BODY_TIMEOUT_SECONDS = 10.0
_TOO_LARGE = object()


async def _buffer_remote_body(scope, receive, send, timeout: float = REMOTE_BODY_TIMEOUT_SECONDS):
    """Read a remote request body up to REMOTE_MAX_BODY_BYTES, answering 413 (and
    returning None) past it, whether or not Content-Length was declared; a duplicate
    or non-numeric Content-Length is a 400. The whole body must arrive within
    `timeout` seconds, else 408 (a slow-body client cannot hold a remote slot). A
    client that disconnects mid-body gets no response and the app never runs (None).
    Otherwise returns a receive callable that replays the body, then defers to the
    real one (so request.is_disconnected() keeps working)."""
    lengths = _header_values(scope, b"content-length")
    if lengths:
        if len(lengths) != 1 or not _CONTENT_LENGTH_RE.fullmatch(lengths[0]):
            await _send_json(send, 400, "invalid content-length")
            return None
        if int(lengths[0]) > REMOTE_MAX_BODY_BYTES:
            await _send_json(send, 413, "request body too large")
            return None

    async def read_all():
        chunks: list[bytes] = []
        size = 0
        while True:
            message = await receive()
            if message["type"] != "http.request":
                return None  # disconnected while sending the body: nobody to answer
            chunk = message.get("body", b"")
            size += len(chunk)
            if size > REMOTE_MAX_BODY_BYTES:
                return _TOO_LARGE
            chunks.append(chunk)
            if not message.get("more_body", False):
                return b"".join(chunks)

    try:
        body = await asyncio.wait_for(read_all(), timeout)
    except asyncio.TimeoutError:
        # The unread rest of the body makes the connection unusable: close it.
        await _send_json(send, 408, "request body timeout", headers=[(b"connection", b"close")])
        return None
    if body is None:
        return None
    if body is _TOO_LARGE:
        # Like the 408: the unread rest of the body makes the connection unusable.
        await _send_json(send, 413, "request body too large", headers=[(b"connection", b"close")])
        return None
    pending = {"type": "http.request", "body": body, "more_body": False}
    replayed = False

    async def replay():
        nonlocal replayed
        if not replayed:
            replayed = True
            return pending
        return await receive()

    return replay


def request_is_local(request: Request) -> bool:
    """Set by NetworkAuthMiddleware; absent means remote."""
    return request.scope.get("reader.peer_is_loopback") is True


# ---------------------------------------------------------------------------
# Parent-death watchdog. The Electron main process passes READER_PARENT_PID; if it
# dies without killing us (crash, SIGKILL), a LAN-bound sidecar must not live on.
# ---------------------------------------------------------------------------

PARENT_POLL_SECONDS = 2.0
PARENT_GONE_GRACE_SECONDS = 5.0


def parent_alive(expected_pid: int, *, getppid=os.getppid, kill=os.kill) -> bool:
    """False once we were reparented or the expected parent no longer exists."""
    if getppid() != expected_pid:
        return False
    try:
        kill(expected_pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # exists, owned by someone else (cannot happen for our parent, but be safe)
    except OSError:
        return False
    return True


def parse_parent_pid(raw: str | None) -> int | None:
    if not raw:
        return None
    try:
        pid = int(raw.strip())
    except ValueError:
        _auth_log.warning("ignoring invalid READER_PARENT_PID")
        return None
    return pid if pid > 1 else None


def _exit_for_parent_death() -> None:
    _auth_log.warning("parent process is gone; shutting down")
    # Graceful first (uvicorn handles SIGTERM), then a hard exit if that stalls.
    threading.Timer(PARENT_GONE_GRACE_SECONDS, lambda: os._exit(1)).start()
    os.kill(os.getpid(), signal.SIGTERM)


def watch_parent(
    expected_pid: int,
    *,
    is_alive: Callable[[int], bool] = parent_alive,
    on_gone: Callable[[], None] = _exit_for_parent_death,
    interval: float = PARENT_POLL_SECONDS,
    stop=None,
) -> None:
    """Poll until the parent is gone (then call on_gone once) or `stop` is set."""
    stop = stop or threading.Event()
    while not stop.is_set():
        if not is_alive(expected_pid):
            on_gone()
            return
        stop.wait(interval)


def start_parent_watchdog(raw_pid: str | None, stop: threading.Event | None = None):
    pid = parse_parent_pid(raw_pid)
    if pid is None:
        return None
    thread = threading.Thread(
        target=watch_parent, args=(pid,), kwargs={"stop": stop}, name="reader-parent-watchdog", daemon=True
    )
    thread.start()
    return thread


router = APIRouter()


def _wav_bytes(audio, sr) -> bytes:
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV", subtype="PCM_16")
    return buf.getvalue()


# Opus at 24kbps mono is a well-known sweet spot for speech — near-transparent
# quality at roughly 5-10% of the 16-bit PCM WAV size, which matters here since
# the output crosses the network to Discord rather than staying on localhost.
_OPUS_BITRATE = "24k"


def _encoded_bytes(audio, sr, fmt: str) -> tuple[bytes, str]:
    wav_bytes = _wav_bytes(audio, sr)
    if fmt == "wav":
        return wav_bytes, "audio/wav"
    if fmt == "opus":
        try:
            proc = subprocess.run(
                [
                    "ffmpeg", "-hide_banner", "-loglevel", "error",
                    "-f", "wav", "-i", "pipe:0",
                    "-c:a", "libopus", "-b:a", _OPUS_BITRATE, "-vn",
                    "-f", "ogg", "pipe:1",
                ],
                input=wav_bytes,
                capture_output=True,
                check=True,
            )
        except FileNotFoundError:
            raise HTTPException(500, "ffmpeg not found on PATH — required for format=opus")
        except subprocess.CalledProcessError as e:
            raise HTTPException(500, f"ffmpeg opus encode failed: {e.stderr.decode(errors='replace')[:200]}")
        return proc.stdout, "audio/ogg"
    raise HTTPException(400, f"unknown format: {fmt!r}, choices: wav, opus")


REMOTE_MODEL_ERROR = "model failed to load"
_health_log = logging.getLogger("reader.health")


@router.get("/health")
def health(request: Request):
    engine = request.app.state.deps.engine
    # Skip the cache scan once actually loaded — no need to re-check on every poll.
    downloaded = engine.loaded or is_downloaded(engine.model_repo)
    auth: NetworkAuthConfig = request.app.state.auth
    # Set by NetworkAuthMiddleware; absent means "treat as remote" (redacted).
    local = request_is_local(request)
    model_error = engine.model_error
    if local:
        model_size = _model_label(engine.model_repo)
    else:
        # A custom model's folder name and a load error's text can both carry local
        # paths; remote callers get only a known size or "custom", and a fixed error.
        model_size = REPO_TO_SIZE.get(engine.model_repo, "custom")
        model_error = REMOTE_MODEL_ERROR if model_error else None
    try:
        download_progress = engine.download_progress()
    except Exception:
        # Best-effort cache scan (files can vanish mid-download); a failure here must
        # not 500 /health, which the app reads as lost sidecar ownership.
        _health_log.debug("download_progress failed", exc_info=True)
        download_progress = None
    body = {
        "status": "ok",
        "network_mode": auth.network_mode,
        # Whether remote callers need X-API-Key (true unless keyless LAN); a boolean
        # only, never the key.
        "auth_required": auth.remote_auth_required,
        "model_size": model_size,
        "model_choices": list(MODEL_CHOICES.keys()),
        "model_loaded": engine.loaded,
        "model_downloaded": downloaded,
        "model_error": model_error,
        "download_progress": download_progress,
        "stt_model": STT_MODEL,
        "stt_loaded": stt_engine.loaded,
    }
    if local:
        # The model may be a local filesystem path; the instance id proves sidecar
        # ownership to the Electron main process. Neither is shown to remote callers.
        body["model"] = engine.model_repo
        body["instance_id"] = auth.instance_id
    return body


class ModelRequest(BaseModel):
    size: str | None = None
    path: str | None = None


def _resolve_model_repo(req: ModelRequest) -> str:
    if req.path:
        p = Path(req.path).expanduser()
        if not p.is_dir():
            raise HTTPException(400, f"not a directory: {req.path}")
        return str(p)
    if req.size:
        repo = MODEL_CHOICES.get(req.size)
        if repo is None:
            raise HTTPException(
                400, f"unknown model size: {req.size!r}, choices: {list(MODEL_CHOICES)}"
            )
        return repo
    raise HTTPException(400, "must provide either 'size' or 'path'")


@router.post("/model")
async def set_model(req: ModelRequest, request: Request):
    deps = request.app.state.deps
    engine = deps.engine
    repo = _resolve_model_repo(req)
    # Must run on _speak_executor (same thread as load/synthesize — see comment
    # above its definition). TTSEngine's own lock also serializes this against
    # /speak so no request can hit a half-swapped model. switch_model loads the
    # new model before discarding the old one, so a failure here leaves the
    # previously working model in place.
    try:
        await asyncio.get_event_loop().run_in_executor(deps.speak_executor, engine.switch_model, repo)
    except Exception as e:
        raise HTTPException(500, f"could not load {repo}: {e}")
    _save_setting("model_repo", engine.model_repo)
    return {"model": engine.model_repo, "model_size": _model_label(engine.model_repo), "model_loaded": engine.loaded}


@router.post("/model/download")
async def download_model(req: ModelRequest, request: Request):
    deps = request.app.state.deps
    engine = deps.engine
    if req.path:
        raise HTTPException(400, "a local path is already on disk — use /model to switch to it directly")
    if not req.size:
        raise HTTPException(400, "must provide 'size'")
    repo = MODEL_CHOICES.get(req.size)
    if repo is None:
        raise HTTPException(400, f"unknown model size: {req.size!r}, choices: {list(MODEL_CHOICES)}")
    # Runs on _speak_executor too — download_model() ends by calling switch_model(),
    # which touches MLX and must run on that same thread (see comment above it).
    try:
        await asyncio.get_event_loop().run_in_executor(deps.speak_executor, engine.download_model, repo)
    except Exception as e:
        raise HTTPException(500, f"could not download {repo}: {e}")
    _save_setting("model_repo", engine.model_repo)
    return {"model": engine.model_repo, "model_size": _model_label(engine.model_repo), "model_loaded": engine.loaded}


class SpeakRequest(BaseModel):
    text: str
    voice_id: str
    language: str = "auto"
    # Legacy knob; None means the engine default. Can't be combined with `profile`.
    temperature: float | None = None
    # A frozen narration profile (e.g. "consistent-v1"). None keeps the legacy call.
    profile: str | None = None
    # Validated before any synthesis work; opus for anything crossing the network.
    format: Literal["wav", "opus"] = "wav"
    # "background" is for M4A export: it waits until on-screen reading is idle.
    priority: Literal["interactive", "background"] = "interactive"
    # Export sends the model it started with, so one file never mixes two models.
    expected_model: str | None = None
    # Required (with expected_model) whenever `profile` is set.
    expected_voice_revision: str | None = None

    @field_validator("voice_id")
    @classmethod
    def _voice_id_is_a_plain_name(cls, v: str) -> str:
        if not is_valid_voice_id(v):
            raise ValueError("voice_id must be a plain voice id")
        return v


# A voice id is one directory name under VOICES_DIR. commit_voice() makes
# [a-z0-9-]+ ids; this also admits hand-made folders (A-Z, '_', '.') but never a
# path separator, a leading dot ("." / ".." / hidden), NUL, or anything absolute.
_VOICE_ID_RE = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}")
_voices_log = logging.getLogger("reader.voices")


def is_valid_voice_id(voice_id: str) -> bool:
    return _VOICE_ID_RE.fullmatch(voice_id) is not None and ".." not in voice_id


def _require_voice_id(voice_id: str) -> None:
    if not is_valid_voice_id(voice_id):
        raise HTTPException(400, "invalid voice id")


@dataclass(frozen=True)
class PreparedSpeak:
    synth_text: str  # normalized text for the model (display text is never touched)
    voice_id: str
    language: str  # the exact language passed to the model
    params: GenerationParams
    expected: ExpectedIdentity | None
    priority: str


def _error(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status, {"code": code, "message": message})


def prepare_speak_request(req, deps: AppDeps, *, streaming: bool) -> PreparedSpeak:
    """Validation and text preparation shared by /speak and /speak/stream.

    Runs on the event loop, so it never takes the engine lock (golden rule 2). It is
    not where model/voice identity is enforced: the engine re-checks both under the
    lock, right before generating.
    """
    engine = deps.engine
    if not engine.loaded:
        raise HTTPException(503, "model still loading")
    if not req.text.strip():
        raise HTTPException(400, "empty text")

    if streaming and req.profile is None:
        raise _error(422, "missing_profile", "streaming requires a narration profile")
    try:
        params = resolve_profile(req.profile, req.temperature)
    except UnknownProfile:
        raise _error(422, "unknown_profile", f"unknown narration profile: {req.profile!r}")
    except ProfileConflict as e:
        raise _error(422, "profile_conflict", str(e))

    pinned = streaming or req.profile is not None
    if pinned and (req.expected_model is None or req.expected_voice_revision is None):
        raise _error(
            422, "missing_expected_identity",
            "profile requests must send expected_model and expected_voice_revision",
        )
    if req.expected_voice_revision is not None and req.expected_model is None:
        raise _error(
            422, "missing_expected_identity", "expected_voice_revision requires expected_model"
        )
    expected = None
    if req.expected_model is not None:
        expected = ExpectedIdentity(req.expected_model, req.expected_voice_revision)

    language = req.language
    if language not in SUPPORTED_LANGS:
        if pinned:
            raise _error(422, "unsupported_language", f"unsupported language: {req.language!r}")
        language = "auto"  # legacy: today's quiet fallback

    if not engine.voice_exists_unlocked(req.voice_id):
        raise HTTPException(404, f"'unknown voice: {req.voice_id}'")

    # TASK-REQ4-RDQ-001 (US-REQ4-01 / AC-01..02): the English text normalizer is
    # applied only when the detected/selected language is 'en' or 'auto'; for any
    # other language the source text is passed to synthesis unchanged. The
    # displayed text (req.text) is never modified — only the text handed to the
    # synthesizer may be normalized (TASK-REQ6-RDQ-001 / US-REQ6-01 / AC-01).
    # The gate reads the requested language, so a legacy unsupported language
    # still skips normalization even though the model gets "auto".
    #
    # TASK-NFRREL-RDQ-001 (NFR-REL-001 / DEC-OQ-001): fail-open wrapper. The
    # normalize() call is wrapped so that on ANY exception it falls back to the
    # original, un-normalized text and synthesis always proceeds. The normalizer
    # is pure local logic (no network, ART-1), so a timeout is not expected; the
    # wrapper exists so a future normalizer regression cannot block speech.
    synth_text = req.text
    if req.language in ("en", "auto"):
        try:
            synth_text = _normalizer.normalize(req.text)
        except Exception:
            synth_text = req.text

    return PreparedSpeak(
        synth_text=synth_text,
        voice_id=req.voice_id,
        language=language,
        params=params,
        expected=expected,
        priority=req.priority,
    )


def _identity_changed(e: IdentityMismatch) -> HTTPException:
    if e.what == "model":
        message = "The voice model changed during export. Export again to use the new model."
    else:
        message = "The voice changed since this request was made. Try again to use the current voice."
    return _error(409, "identity_changed", message)


@router.post("/speak")
async def speak(req: SpeakRequest, request: Request):
    deps = request.app.state.deps
    local = request_is_local(request)
    if not local:
        # Identity pinning compares against the local model path / voice revision; a
        # remote caller must not learn either from match/mismatch answers.
        if req.profile is not None or req.expected_model is not None or req.expected_voice_revision is not None:
            raise _error(400, "remote_identity_unsupported",
                         "profile and expected_* fields are not available to remote clients")
        if len(req.text) > REMOTE_MAX_TEXT_CHARS:
            raise _error(413, "text_too_long", f"text is limited to {REMOTE_MAX_TEXT_CHARS} characters")
        # Remote work never jumps ahead of on-screen reading.
        req = req.model_copy(update={"priority": "background"})
    prepared = prepare_speak_request(req, deps, streaming=False)

    scheduler = deps.scheduler
    gate = scheduler.background() if prepared.priority == "background" else scheduler.interactive()
    try:
        async with gate:
            # A cancelled export may have given up while it waited its turn.
            if prepared.priority == "background" and await request.is_disconnected():
                return Response(status_code=499)
            # The engine checks the expected model/voice under its lock on this
            # thread, the same one switch_model runs on, right before generating.
            audio, sr, identity = await asyncio.get_event_loop().run_in_executor(
                deps.speak_executor,
                deps.engine.synthesize_request,
                prepared.synth_text,
                prepared.voice_id,
                prepared.language,
                prepared.params,
                prepared.expected,
            )
    except IdentityMismatch as e:
        raise _identity_changed(e)
    except KeyError as e:
        raise HTTPException(404, str(e))
    # WAV packing and the ffmpeg opus subprocess are blocking: keep them off the event
    # loop so one (possibly remote) encode never stalls the local app's requests.
    content, media_type = await run_in_threadpool(_encoded_bytes, audio, sr, req.format)
    # The identity names the model repository (a full path for a custom model): local only.
    headers = {IDENTITY_HEADER: encode_identity(identity)} if identity is not None and local else None
    return Response(content=content, media_type=media_type, headers=headers)


@router.get("/voices")
def list_voices(request: Request):
    engine = request.app.state.deps.engine
    # Plain def: FastAPI runs it in a worker thread, so waiting on the engine
    # lock (held for a whole streamed section) doesn't block the event loop.
    voices = []
    for v in engine.list_voices():
        # /speak and the voice routes reject such ids, so never offer them in the UI.
        if not isinstance(v.id, str) or not is_valid_voice_id(v.id):
            _voices_log.debug("skipping voice with an unusable id %r", v.id)
            continue
        voices.append(v.to_public())
    return {"voices": voices}


PREVIEW_TEXT = "Hello! This is a preview of your new custom voice. How does it sound?"


@router.post("/voices")
async def create_voice(
    request: Request,
    name: str = Form(...),
    ref_text: str = Form(...),
    audio: UploadFile = None,
):
    deps = request.app.state.deps
    engine = deps.engine
    if audio is None:
        raise HTTPException(400, "audio file required")
    if not engine.loaded:
        raise HTTPException(503, "model still loading")

    suffix = Path(audio.filename or "ref.wav").suffix or ".wav"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(await audio.read())
        tmp_path = Path(tmp.name)
    staged: Path | None = None
    try:
        # ffmpeg runs without the engine lock; only the registry write takes it.
        staged = await run_in_threadpool(engine.convert_reference_audio, tmp_path)
        profile = await asyncio.get_event_loop().run_in_executor(
            deps.speak_executor, engine.commit_voice, name, ref_text, staged
        )
    except subprocess.CalledProcessError as e:
        raise HTTPException(400, f"could not convert audio: {e.stderr.decode()[:200]}")
    finally:
        tmp_path.unlink(missing_ok=True)
        if staged is not None:
            shutil.rmtree(staged, ignore_errors=True)

    # Synthesize a short preview so the UI can play it before the user commits.
    try:
        wav, sr = await asyncio.get_event_loop().run_in_executor(
            deps.speak_executor, engine.synthesize, PREVIEW_TEXT, profile.id, "auto"
        )
        preview_b64 = base64.b64encode(_wav_bytes(wav, sr)).decode()
    except Exception:
        preview_b64 = None

    return {"voice": profile.to_public(), "preview_wav_base64": preview_b64}


class RenameVoiceRequest(BaseModel):
    name: str


@router.patch("/voices/{voice_id}")
async def rename_voice(voice_id: str, req: RenameVoiceRequest, request: Request):
    _require_voice_id(voice_id)
    deps = request.app.state.deps
    name = req.name.strip()
    if not name:
        raise HTTPException(400, "name must not be empty")
    profile = await asyncio.get_event_loop().run_in_executor(
        deps.speak_executor, deps.engine.rename_voice, voice_id, name
    )
    if profile is None:
        raise HTTPException(404, "no such voice")
    return {"voice": profile.to_public()}


@router.delete("/voices/{voice_id}")
async def delete_voice(voice_id: str, request: Request):
    _require_voice_id(voice_id)
    deps = request.app.state.deps
    deleted = await asyncio.get_event_loop().run_in_executor(
        deps.speak_executor, deps.engine.delete_voice, voice_id
    )
    if not deleted:
        raise HTTPException(404, "no such voice")
    return {"deleted": voice_id}


@router.post("/transcribe")
async def transcribe(audio: UploadFile = None, language: str | None = Form(None)):
    """Transcribe an audio clip — used by Voice Studio to auto-fill the
    reference transcript instead of the user typing it by hand."""
    if audio is None:
        raise HTTPException(400, "audio file required")

    suffix = Path(audio.filename or "clip.wav").suffix or ".wav"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(await audio.read())
        tmp_path = Path(tmp.name)
    try:
        text = await asyncio.get_event_loop().run_in_executor(
            _stt_executor, stt_engine.transcribe, str(tmp_path), language or None
        )
    except Exception as e:
        raise HTTPException(500, f"transcription failed: {e}")
    finally:
        tmp_path.unlink(missing_ok=True)

    return {"text": text}


def create_app(
    *,
    engine: TTSEngine,
    scheduler: SpeakScheduler,
    encoder_factory: Callable[[int], OpusWebmEncoder],
    speak_executor: concurrent.futures.Executor,
    capability: StreamingCapability | None = None,
    auth: NetworkAuthConfig | None = None,
    parent_pid: str | None = None,
) -> FastAPI:
    """`auth` defaults to a loopback-only config with no LAN token and no local client
    secret (remote peers always rejected); the module-level app reads the environment.
    `parent_pid` (raw READER_PARENT_PID) enables the parent-death watchdog in lifespan."""
    auth = NetworkAuthConfig() if auth is None else auth
    app = FastAPI(title="Reader TTS sidecar", lifespan=lifespan)
    app.state.parent_pid = parent_pid
    app.state.deps = AppDeps(
        engine=engine,
        scheduler=scheduler,
        encoder_factory=encoder_factory,
        speak_executor=speak_executor,
        capability=capability,
    )
    app.state.auth = auth
    # The Electron renderer runs on a different origin than this sidecar
    # (http://localhost:5173 in dev, file:// in prod), so browser fetches are
    # cross-origin and need CORS headers to be readable. CORS only controls
    # readability in a browser; NetworkAuthMiddleware is what authorizes requests,
    # so allow_origins is just the exact READER_TRUSTED_ORIGINS list.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(auth.trusted_origins),
        allow_methods=["*"],
        allow_headers=["*"],
        # Without this the renderer can't read the identity header cross-origin.
        expose_headers=[IDENTITY_HEADER],
    )
    # Added last so it is outermost: nothing (CORS, redirect_slashes, routes) runs
    # for a request this rejects.
    app.add_middleware(NetworkAuthMiddleware, config=auth)
    app.include_router(router)
    return app


_auth_config = auth_config_from_env()
_auth_log.info(
    "network mode %s; LAN token required: %s; LAN token configured: %s; local client secret configured: %s",
    _auth_config.network_mode,
    _auth_config.require_api_key,
    _auth_config.lan_token_configured,
    _auth_config.local_client_secret is not None,
)

app = create_app(
    engine=engine,
    scheduler=_speak_scheduler,
    encoder_factory=OpusWebmEncoder,
    speak_executor=_speak_executor,
    auth=_auth_config,
    parent_pid=os.environ.get("READER_PARENT_PID"),
)
