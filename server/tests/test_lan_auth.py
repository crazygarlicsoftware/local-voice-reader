"""LAN access authorization boundary (plan-secure-lan-access.md, server matrix).

Every test drives the real create_app() path (real NetworkAuthMiddleware, CORS and
routes) with the ASGI peer, Host, Origin and credential headers set explicitly.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import logging
from types import SimpleNamespace

import httpx
import numpy as np
import pytest
from starlette.requests import Request
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import main
from speak_scheduler import SpeakScheduler
from streaming_audio import OpusWebmEncoder
from tts_engine import TTSEngine

TOKEN = "T" * 43  # LAN token (base64url of 32 bytes is 43 chars)
SECRET = "S" * 43  # per-launch local client secret
INSTANCE = "instance-7f3a"
DEV_ORIGIN = "http://localhost:5173"
TRUSTED = (DEV_ORIGIN, "null", "file://")
LOCAL = ("127.0.0.1", 50000)
REMOTE = ("192.168.1.20", 50000)
LOCAL_BASE = "http://127.0.0.1:8865"


class FakeModel:
    sample_rate = 24000

    def generate(self, **kwargs):
        return iter([SimpleNamespace(audio=np.full(2400, 0.1, np.float32), sample_rate=24000)])


class Spy:
    """Wraps an engine method so a test can prove a route never ran."""

    def __init__(self, fn):
        self.fn = fn
        self.calls = 0

    def __call__(self, *args, **kwargs):
        self.calls += 1
        return self.fn(*args, **kwargs)


def _config(**overrides):
    values = dict(
        network_mode="lan", api_key=TOKEN, local_client_secret=SECRET,
        trusted_origins=TRUSTED, instance_id=INSTANCE,
    )
    values.update(overrides)
    return main.NetworkAuthConfig(**values)


@pytest.fixture()
def make_rig(tmp_path):
    executors = []

    def build(auth=None):
        root = tmp_path / f"rig{len(executors)}"
        engine = TTSEngine(root / "voices", model_repo="/Users/someone/models/private-model")
        engine._model = FakeModel()
        engine._release_mlx_memory = lambda: None
        staged = root / "staged"
        staged.mkdir(parents=True)
        (staged / "ref.wav").write_bytes(b"RIFF")
        voice = engine.commit_voice("Narrator", "hello", staged)
        spies = {}
        for name in ("synthesize_request", "delete_voice", "list_voices", "switch_model", "rename_voice"):
            spies[name] = Spy(getattr(engine, name))
            setattr(engine, name, spies[name])
        executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        executors.append(executor)
        app = main.create_app(
            engine=engine, scheduler=SpeakScheduler(), encoder_factory=OpusWebmEncoder,
            speak_executor=executor, auth=_config() if auth is None else auth,
        )
        return SimpleNamespace(app=app, engine=engine, voice=voice, spies=spies)

    yield build
    for executor in executors:
        executor.shutdown(wait=True)


@pytest.fixture()
def rig(make_rig):
    return make_rig()


def _with_peer(app, client):
    """Force the ASGI peer, including absent/garbage values ASGITransport can't express."""

    async def wrapped(scope, receive, send):
        scope = dict(scope)
        scope["client"] = client
        await app(scope, receive, send)

    return wrapped


def call(app, method, path, *, peer=LOCAL, base=LOCAL_BASE, headers=None, **kwargs):
    async def scenario():
        transport = httpx.ASGITransport(app=_with_peer(app, peer))
        async with httpx.AsyncClient(transport=transport, base_url=base) as client:
            return await client.request(method, path, headers=headers, **kwargs)

    return asyncio.run(scenario())


def speak_body(rig):
    return {"text": "Hello there.", "voice_id": rig.voice.id}


# --- configuration ---------------------------------------------------------


def test_env_defaults_are_loopback_without_credentials():
    cfg = main.auth_config_from_env({})
    assert cfg == main.NetworkAuthConfig()
    assert cfg.network_mode == "loopback" and cfg.port == 8865
    assert not cfg.lan_token_configured and cfg.local_client_secret is None
    assert cfg.trusted_origins == () and cfg.instance_id is None


def test_env_full_lan_config():
    cfg = main.auth_config_from_env({
        "READER_NETWORK_MODE": "lan",
        "READER_API_KEY": TOKEN,
        "READER_LOCAL_CLIENT_SECRET": SECRET,
        "READER_TRUSTED_ORIGINS": " http://localhost:5173 , null,,*,file://",
        "READER_INSTANCE_ID": INSTANCE,
        "READER_PORT": "9001",
    })
    assert cfg.network_mode == "lan" and cfg.lan_token_configured
    assert cfg.local_client_secret == SECRET and cfg.instance_id == INSTANCE
    assert cfg.trusted_origins == (DEV_ORIGIN, "null", "file://")  # "*" never widens CORS
    assert cfg.port == 9001
    assert cfg.loopback_authorities == {"127.0.0.1:9001", "localhost:9001", "[::1]:9001"}


@pytest.mark.parametrize("env", [
    {"READER_NETWORK_MODE": "lan"},
    {"READER_NETWORK_MODE": "lan", "READER_API_KEY": ""},
    {"READER_NETWORK_MODE": "lan", "READER_API_KEY": "short-weak-key"},
    {"READER_NETWORK_MODE": "lan", "READER_API_KEY": "k" * 31},
    {"READER_NETWORK_MODE": "wan"},
    {"READER_NETWORK_MODE": "LAN", "READER_API_KEY": TOKEN},
    {"READER_LOCAL_CLIENT_SECRET": "too-short-secret"},
    {"READER_PORT": "eighty"},
    {"READER_PORT": "0"},
    {"READER_PORT": "65536"},
])
def test_env_misconfiguration_fails_closed_without_echoing_secrets(env):
    with pytest.raises(ValueError) as exc:
        main.auth_config_from_env(env)
    for key in ("READER_API_KEY", "READER_LOCAL_CLIENT_SECRET"):
        if env.get(key):
            assert env[key] not in str(exc.value)


def test_weak_key_in_loopback_mode_is_ignored_so_remote_stays_rejected(make_rig):
    cfg = main.auth_config_from_env({"READER_API_KEY": "weak"})
    assert cfg.api_key is None and not cfg.lan_token_configured
    rig = make_rig(cfg)
    resp = call(rig.app, "GET", "/health", peer=REMOTE, base="http://192.168.1.5:8865",
                headers={"X-API-Key": "weak"})
    assert resp.status_code == 403


def test_weak_key_injected_directly_is_not_a_configured_token(make_rig):
    rig = make_rig(_config(api_key="x" * 31))
    resp = call(rig.app, "GET", "/health", peer=REMOTE, headers={"X-API-Key": "x" * 31})
    assert resp.status_code == 403


def test_auth_middleware_is_outermost(rig):
    assert rig.app.user_middleware[0].cls is main.NetworkAuthMiddleware
    assert rig.app.user_middleware[1].cls is main.CORSMiddleware


# --- peer classification ---------------------------------------------------


@pytest.mark.parametrize("client, expected", [
    (("127.0.0.1", 1), True),
    (("127.8.9.10", 1), True),
    (("::1", 1), True),
    (("::ffff:127.0.0.1", 1), True),  # IPv4-mapped loopback on a dual-stack socket
    (("192.168.1.20", 1), False),
    (("::ffff:192.168.1.20", 1), False),
    (("10.0.0.5", 1), False),  # the host's own LAN address is remote
    (("0.0.0.0", 1), False),
    (("fe80::1%en0", 1), False),
    (("testclient", 1), False),
    (("localhost", 1), False),  # never resolve names
    (("", 0), False),
    ((None, 0), False),
    ((), False),
    (None, False),
])
def test_peer_is_loopback(client, expected):
    assert main.peer_is_loopback(client) is expected


# --- loopback peers --------------------------------------------------------


def test_loopback_cli_without_origin_gets_full_health(rig):
    resp = call(rig.app, "GET", "/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["network_mode"] == "lan"
    assert body["instance_id"] == INSTANCE
    assert body["model"] == "/Users/someone/models/private-model"


def test_loopback_cli_works_with_no_credentials_configured(make_rig):
    rig = make_rig(main.NetworkAuthConfig())
    resp = call(rig.app, "POST", "/speak", json=speak_body(rig))
    assert resp.status_code == 200
    health = call(rig.app, "GET", "/health").json()
    assert health["network_mode"] == "loopback" and health["instance_id"] is None


@pytest.mark.parametrize("base", [
    "http://127.0.0.1:8865", "http://localhost:8865", "http://[::1]:8865", "http://LOCALHOST:8865",
])
def test_loopback_host_authorities_are_accepted(rig, base):
    assert call(rig.app, "GET", "/health", base=base).status_code == 200


def test_ipv4_mapped_loopback_peer_is_local(rig):
    resp = call(rig.app, "GET", "/health", peer=("::ffff:127.0.0.1", 1))
    assert resp.status_code == 200 and resp.json()["instance_id"] == INSTANCE


@pytest.mark.parametrize("host", [
    "evil.example:8865",  # DNS rebinding: same-origin page, no Origin header
    "evil.example",
    "127.0.0.1",
    "localhost",
    "127.0.0.1:9999",
    "localhost.evil.example:8865",
    "127.0.0.1:8865.evil.example",
    "192.168.1.5:8865",
])
def test_loopback_with_foreign_host_is_rejected_before_routes(rig, host):
    for headers in ({"Host": host}, {"Host": host, "X-Reader-Local-Client": SECRET}):
        resp = call(rig.app, "POST", "/speak", json=speak_body(rig), headers=headers)
        assert resp.status_code == 403
        resp = call(rig.app, "DELETE", f"/voices/{rig.voice.id}", headers=headers)
        assert resp.status_code == 403
    assert rig.spies["synthesize_request"].calls == 0
    assert rig.spies["delete_voice"].calls == 0


def test_loopback_without_host_header_is_rejected(rig):
    async def scenario():
        sent = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            sent.append(message)

        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET",
            "scheme": "http", "path": "/health", "raw_path": b"/health", "query_string": b"",
            "root_path": "", "headers": [], "client": LOCAL, "server": ("127.0.0.1", 8865),
        }
        await rig.app(scope, receive, send)
        return sent

    assert asyncio.run(scenario())[0]["status"] == 403


def test_loopback_with_duplicate_host_headers_is_rejected(rig):
    decision = main.authorize(
        {"type": "http", "method": "GET", "path": "/health", "client": LOCAL,
         "headers": [(b"host", b"127.0.0.1:8865"), (b"host", b"evil.example:8865")]},
        _config(),
    )
    assert not decision.allow and decision.status == 403


@pytest.mark.parametrize("origin", ["https://evil.example", "null", "file://", DEV_ORIGIN])
def test_loopback_browser_origin_without_secret_is_rejected_before_routes(rig, origin):
    headers = {"Origin": origin}
    assert call(rig.app, "POST", "/speak", json=speak_body(rig), headers=headers).status_code == 403
    assert call(rig.app, "DELETE", f"/voices/{rig.voice.id}", headers=headers).status_code == 403
    assert call(rig.app, "GET", "/voices", headers=headers).status_code == 403
    assert rig.spies["synthesize_request"].calls == 0
    assert rig.spies["delete_voice"].calls == 0
    assert rig.spies["list_voices"].calls == 0


@pytest.mark.parametrize("origin", ["null", "file://", DEV_ORIGIN])
def test_loopback_trusted_origin_with_secret_is_allowed_and_readable(rig, origin):
    headers = {"Origin": origin, "X-Reader-Local-Client": SECRET}
    resp = call(rig.app, "POST", "/speak", json=speak_body(rig), headers=headers)
    assert resp.status_code == 200
    assert resp.headers["access-control-allow-origin"] == origin
    assert rig.spies["synthesize_request"].calls == 1


def test_valid_secret_allows_but_untrusted_origin_gets_no_cors_header(rig):
    headers = {"Origin": "https://evil.example", "X-Reader-Local-Client": SECRET}
    resp = call(rig.app, "GET", "/voices", headers=headers)
    assert resp.status_code == 200
    assert "access-control-allow-origin" not in resp.headers


def test_no_trusted_origins_means_no_cors_origins(make_rig):
    rig = make_rig(_config(trusted_origins=()))
    headers = {"Origin": DEV_ORIGIN, "X-Reader-Local-Client": SECRET}
    resp = call(rig.app, "GET", "/voices", headers=headers)
    assert resp.status_code == 200
    assert "access-control-allow-origin" not in resp.headers


@pytest.mark.parametrize("secret_headers", [
    {"X-Reader-Local-Client": "S" * 42},
    {"X-Reader-Local-Client": SECRET + "x"},
    {"X-Reader-Local-Client": ""},
    {"X-Reader-Local-Client": TOKEN},  # the LAN token is not the local secret
    {"X-Reader-Local-Client": b"\xfc" * 43},  # non-ASCII must not raise
])
def test_loopback_wrong_secret_is_rejected_when_browser_marked(rig, secret_headers):
    headers = {"Origin": DEV_ORIGIN, **secret_headers}
    assert call(rig.app, "DELETE", f"/voices/{rig.voice.id}", headers=headers).status_code == 403
    assert rig.spies["delete_voice"].calls == 0


def test_loopback_wrong_secret_without_browser_marks_is_a_cli_request(rig):
    resp = call(rig.app, "GET", "/voices", headers={"X-Reader-Local-Client": "wrong"})
    assert resp.status_code == 200


def test_duplicate_secret_headers_never_authorize():
    scope = {
        "type": "http", "method": "GET", "path": "/voices", "client": LOCAL,
        "headers": [(b"host", b"127.0.0.1:8865"), (b"origin", DEV_ORIGIN.encode()),
                    (b"x-reader-local-client", SECRET.encode()),
                    (b"x-reader-local-client", SECRET.encode())],
    }
    decision = main.authorize(scope, _config())
    assert not decision.allow and decision.status == 403


def test_secret_header_is_useless_when_no_secret_is_configured(make_rig):
    rig = make_rig(_config(local_client_secret=None))
    headers = {"Origin": DEV_ORIGIN, "X-Reader-Local-Client": ""}
    assert call(rig.app, "GET", "/voices", headers=headers).status_code == 403
    headers = {"Origin": DEV_ORIGIN, "X-Reader-Local-Client": SECRET}
    assert call(rig.app, "GET", "/voices", headers=headers).status_code == 403


@pytest.mark.parametrize("site", ["cross-site", "same-site", "same-origin", "CROSS-SITE"])
def test_loopback_fetch_metadata_without_secret_is_rejected(rig, site):
    resp = call(rig.app, "DELETE", f"/voices/{rig.voice.id}", headers={"Sec-Fetch-Site": site})
    assert resp.status_code == 403
    assert rig.spies["delete_voice"].calls == 0
    ok = call(rig.app, "GET", "/voices",
              headers={"Sec-Fetch-Site": site, "X-Reader-Local-Client": SECRET})
    assert ok.status_code == 200


def test_loopback_user_initiated_navigation_is_allowed(rig):
    assert call(rig.app, "GET", "/health", headers={"Sec-Fetch-Site": "none"}).status_code == 200


def _preflight(origin, method="POST"):
    return {
        "Origin": origin,
        "Access-Control-Request-Method": method,
        "Access-Control-Request-Headers": "content-type",
    }


@pytest.mark.parametrize("origin", TRUSTED)
def test_trusted_origin_preflight_is_answered_by_cors_without_route(rig, origin):
    resp = call(rig.app, "OPTIONS", f"/voices/{rig.voice.id}", headers=_preflight(origin, "DELETE"))
    assert resp.status_code == 200
    assert resp.headers["access-control-allow-origin"] == origin
    assert rig.spies["delete_voice"].calls == 0


@pytest.mark.parametrize("headers", [
    _preflight("https://evil.example"),
    _preflight("http://localhost:5174"),
    {"Origin": DEV_ORIGIN},  # OPTIONS that is not a preflight
])
def test_untrusted_or_non_preflight_options_is_rejected(rig, headers):
    assert call(rig.app, "OPTIONS", "/speak", headers=headers).status_code == 403


def test_trusted_preflight_still_needs_a_loopback_host(rig):
    headers = {**_preflight(DEV_ORIGIN), "Host": "evil.example:8865"}
    assert call(rig.app, "OPTIONS", "/speak", headers=headers).status_code == 403


# --- remote peers ----------------------------------------------------------


def test_remote_without_configured_token_is_rejected_everywhere(make_rig):
    rig = make_rig(_config(network_mode="loopback", api_key=None))
    for method, path in (("GET", "/health"), ("POST", "/speak"), ("GET", "/voices")):
        for key in (None, TOKEN, ""):
            headers = {"X-API-Key": key} if key is not None else None
            resp = call(rig.app, method, path, peer=REMOTE, headers=headers,
                        json=speak_body(rig) if method == "POST" else None)
            assert resp.status_code == 403
    assert rig.spies["synthesize_request"].calls == 0


@pytest.mark.parametrize("headers", [None, {"X-API-Key": ""}, {"X-API-Key": "wrong"},
                                     {"X-API-Key": TOKEN[:-1]}, {"X-API-Key": TOKEN + "x"},
                                     {"X-API-Key": b"\xfc" * 43}, {"X-Reader-Local-Client": SECRET}])
def test_remote_health_without_valid_token_is_401(rig, headers):
    assert call(rig.app, "GET", "/health", peer=REMOTE, headers=headers).status_code == 401


def test_remote_duplicate_api_key_headers_are_401():
    scope = {
        "type": "http", "method": "GET", "path": "/health", "client": REMOTE,
        "headers": [(b"x-api-key", TOKEN.encode()), (b"x-api-key", TOKEN.encode())],
    }
    assert main.authorize(scope, _config()).status == 401


def test_remote_health_with_token_is_redacted(rig):
    resp = call(rig.app, "GET", "/health", peer=REMOTE, base="http://192.168.1.5:8865",
                headers={"X-API-Key": TOKEN})
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok" and body["network_mode"] == "lan"
    assert "model" not in body and "instance_id" not in body
    # model_size is only the display label (folder basename); the full path never leaves.
    assert "/Users/someone" not in resp.text and INSTANCE not in resp.text


def test_remote_speak_with_token_reaches_the_route(rig):
    resp = call(rig.app, "POST", "/speak", peer=REMOTE, json=speak_body(rig),
                headers={"X-API-Key": TOKEN})
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "audio/wav"
    assert rig.spies["synthesize_request"].calls == 1


def test_remote_voices_with_token_reaches_the_read_only_route(rig):
    resp = call(rig.app, "GET", "/voices", peer=REMOTE, headers={"X-API-Key": TOKEN})
    assert resp.status_code == 200
    assert [voice["id"] for voice in resp.json()["voices"]] == [rig.voice.id]
    assert rig.spies["list_voices"].calls == 1


@pytest.mark.parametrize("path", ["/health?verbose=1", "/health?x=/voices"])
def test_remote_query_strings_do_not_change_allowlist(rig, path):
    assert call(rig.app, "GET", path, peer=REMOTE, headers={"X-API-Key": TOKEN}).status_code == 200


def test_remote_voices_query_string_still_allowed(rig):
    resp = call(rig.app, "GET", "/voices?/health", peer=REMOTE, headers={"X-API-Key": TOKEN})
    assert resp.status_code == 200


def test_remote_speak_query_string_still_allowed(rig):
    resp = call(rig.app, "POST", "/speak?priority=x", peer=REMOTE, json=speak_body(rig),
                headers={"X-API-Key": TOKEN})
    assert resp.status_code == 200


NOT_REMOTE = [
    ("GET", "/model"),
    ("POST", "/model"),
    ("POST", "/model/download"),
    ("POST", "/voices"),
    ("PATCH", "/voices/{voice}"),
    ("DELETE", "/voices/{voice}"),
    ("POST", "/transcribe"),
    ("GET", "/docs"),
    ("GET", "/redoc"),
    ("GET", "/openapi.json"),
    ("GET", "/future/route"),
    ("POST", "/speak/"),  # trailing slash is not normalized
    ("POST", "/speak/stream"),  # never exposed implicitly
    ("POST", "//speak"),
    ("POST", "/SPEAK"),
    ("GET", "/health/"),
    ("GET", "/speak"),  # method mismatch
    ("POST", "/health"),
    ("HEAD", "/health"),
    ("OPTIONS", "/speak"),
    ("PUT", "/speak"),
]


@pytest.mark.parametrize("method, path", NOT_REMOTE)
def test_remote_with_token_cannot_reach_non_allowlisted_routes(rig, method, path):
    path = path.format(voice=rig.voice.id)
    resp = call(rig.app, method, path, peer=REMOTE, headers={"X-API-Key": TOKEN},
                json={"size": "small", "name": "x"} if method in ("POST", "PATCH") else None)
    assert resp.status_code == 403
    assert all(spy.calls == 0 for spy in rig.spies.values())


@pytest.mark.parametrize("method, path", [("POST", "/model"), ("GET", "/future/route"),
                                          ("POST", "/speak/"), ("DELETE", "/voices/x")])
def test_remote_unauthenticated_non_allowlisted_is_401_before_allowlist(rig, method, path):
    assert call(rig.app, method, path, peer=REMOTE).status_code == 401


def test_spoofed_local_headers_do_not_make_a_remote_peer_local(rig):
    spoof = {
        "Host": "127.0.0.1:8865",
        "Origin": DEV_ORIGIN,
        "X-Forwarded-For": "127.0.0.1",
        "X-Real-IP": "127.0.0.1",
        "Forwarded": "for=127.0.0.1",
        "X-Reader-Local-Client": SECRET,
    }
    assert call(rig.app, "GET", "/voices", peer=REMOTE, headers=spoof).status_code == 401
    resp = call(rig.app, "GET", "/voices", peer=REMOTE, headers={**spoof, "X-API-Key": TOKEN})
    assert resp.status_code == 200
    health = call(rig.app, "GET", "/health", peer=REMOTE, headers={**spoof, "X-API-Key": TOKEN})
    assert health.status_code == 200 and "instance_id" not in health.json()
    assert rig.spies["list_voices"].calls == 1


@pytest.mark.parametrize("peer", [None, ("testclient", 50000), ("", 0), ("not-an-ip", 1), ()])
def test_missing_or_malformed_peer_fails_closed(make_rig, peer):
    no_token = make_rig(_config(api_key=None, network_mode="loopback"))
    assert call(no_token.app, "GET", "/health", peer=peer).status_code == 403
    rig = make_rig()
    assert call(rig.app, "GET", "/health", peer=peer).status_code == 401
    assert call(rig.app, "GET", "/voices", peer=peer, headers={"X-API-Key": TOKEN}).status_code == 200
    health = call(rig.app, "GET", "/health", peer=peer, headers={"X-API-Key": TOKEN})
    assert health.status_code == 200 and "model" not in health.json()


def test_host_lan_address_as_peer_is_remote(rig):
    resp = call(rig.app, "GET", "/voices", peer=("10.0.0.5", 1), base="http://10.0.0.5:8865")
    assert resp.status_code == 401


def test_health_without_middleware_marker_is_redacted(rig):
    """Defense in depth: if the auth marker is ever missing, /health assumes remote."""
    request = Request({"type": "http", "method": "GET", "path": "/health", "headers": [],
                       "client": LOCAL, "app": rig.app})
    body = main.health(request)
    assert body["network_mode"] == "lan"
    assert "model" not in body and "instance_id" not in body


def test_remote_websocket_is_closed_with_policy_violation(rig):
    with TestClient(rig.app, base_url="http://192.168.1.5:8865", client=REMOTE) as client:
        with pytest.raises(WebSocketDisconnect) as exc:
            with client.websocket_connect("/speak", headers={"X-API-Key": TOKEN}):
                pass
    assert exc.value.code == 1008


def test_lifespan_passes_through_the_auth_middleware(rig):
    with TestClient(rig.app, base_url=LOCAL_BASE, client=LOCAL) as client:
        assert client.get("/health").status_code == 200


# --- secrets never leak ------------------------------------------------------


def test_token_and_secret_never_appear_in_responses_or_logs(rig, caplog):
    caplog.set_level(logging.DEBUG)
    responses = [
        call(rig.app, "GET", "/health"),
        call(rig.app, "GET", "/health", peer=REMOTE, headers={"X-API-Key": TOKEN}),
        call(rig.app, "GET", "/health", peer=REMOTE, headers={"X-API-Key": TOKEN[:-1]}),
        call(rig.app, "GET", "/voices", peer=REMOTE, headers={"X-API-Key": TOKEN}),
        call(rig.app, "POST", "/speak", peer=REMOTE, json=speak_body(rig), headers={"X-API-Key": TOKEN}),
        call(rig.app, "GET", "/voices", headers={"Origin": DEV_ORIGIN, "X-Reader-Local-Client": SECRET}),
        call(rig.app, "GET", "/voices", headers={"Origin": DEV_ORIGIN, "X-Reader-Local-Client": SECRET[:-1]}),
        call(rig.app, "GET", "/voices", headers={"Host": "evil.example:8865", "X-Reader-Local-Client": SECRET}),
        call(rig.app, "GET", "/openapi.json"),
    ]
    assert any(r.status_code in (401, 403) for r in responses)
    assert any("rejected" in rec.getMessage() for rec in caplog.records)
    for resp in responses:
        dump = resp.text + repr(dict(resp.headers))
        assert TOKEN not in dump and SECRET not in dump
        assert TOKEN[:-1] not in dump and SECRET[:-1] not in dump
    assert TOKEN[:-1] not in caplog.text and SECRET[:-1] not in caplog.text


# --- remote redaction and abuse limits (remediation S1-S8) -------------------

PRIVATE = "/Users/someone"


def _remote_speak(rig, body=None, **kwargs):
    return call(rig.app, "POST", "/speak", peer=REMOTE, json=speak_body(rig) if body is None else body,
                headers={"X-API-Key": TOKEN, **kwargs.pop("headers", {})}, **kwargs)


def _force_identity(rig, monkeypatch):
    """Make even a legacy request return an identity naming the private model path, so
    header omission is tested independently of the remote identity-field rejection."""
    from synthesis_identity import SynthesisIdentity

    real = rig.engine.synthesize_request

    def with_identity(*args, **kwargs):
        audio, sr, _ = real(*args, **kwargs)
        return audio, sr, SynthesisIdentity(
            language="en", model_repository=rig.engine.model_repo, profile_id="consistent-v1",
            voice_id=rig.voice.id, voice_revision=rig.voice.revision,
        )

    monkeypatch.setattr(rig.engine, "synthesize_request", with_identity)


def test_local_speak_carries_the_identity_header(rig, monkeypatch):
    _force_identity(rig, monkeypatch)
    resp = call(rig.app, "POST", "/speak", json=speak_body(rig))
    assert resp.status_code == 200
    from synthesis_identity import decode_identity

    assert decode_identity(resp.headers[main.IDENTITY_HEADER]).model_repository.startswith(PRIVATE)


@pytest.mark.parametrize("peer", [REMOTE, None])
def test_remote_speak_omits_identity_header_and_paths(rig, monkeypatch, peer):
    _force_identity(rig, monkeypatch)
    resp = call(rig.app, "POST", "/speak", peer=peer, json=speak_body(rig), headers={"X-API-Key": TOKEN})
    assert resp.status_code == 200
    assert main.IDENTITY_HEADER.lower() not in resp.headers
    assert PRIVATE not in repr(dict(resp.headers))
    assert PRIVATE.encode() not in resp.content


def test_remote_health_redacts_path_bearing_model_error(rig):
    rig.engine.model_error = f"[Errno 2] No such file: '{PRIVATE}/models/private-model/config.json'"
    remote = call(rig.app, "GET", "/health", peer=REMOTE, headers={"X-API-Key": TOKEN})
    assert remote.json()["model_error"] == main.REMOTE_MODEL_ERROR
    assert PRIVATE not in remote.text and "private-model" not in remote.text
    local = call(rig.app, "GET", "/health")
    assert local.json()["model_error"] == rig.engine.model_error


def test_remote_health_model_error_is_null_without_error(rig):
    rig.engine.model_error = None
    assert call(rig.app, "GET", "/health", peer=REMOTE, headers={"X-API-Key": TOKEN}).json()["model_error"] is None


def test_remote_health_reports_custom_model_size(rig):
    remote = call(rig.app, "GET", "/health", peer=REMOTE, headers={"X-API-Key": TOKEN}).json()
    assert remote["model_size"] == "custom"
    assert call(rig.app, "GET", "/health").json()["model_size"] == "private-model"


def test_remote_health_reports_known_model_size(rig):
    size, repo = next(iter(main.MODEL_CHOICES.items()))
    rig.engine.model_repo = repo
    remote = call(rig.app, "GET", "/health", peer=REMOTE, headers={"X-API-Key": TOKEN}).json()
    assert remote["model_size"] == size


@pytest.mark.parametrize("extra", [
    {"expected_model": PRIVATE + "/models/private-model"},
    {"expected_model": "/elsewhere"},
    {"expected_voice_revision": "abc"},
    {"profile": "consistent-v1"},
    {"profile": "consistent-v1", "expected_model": "/x", "expected_voice_revision": "r"},
])
def test_remote_identity_fields_are_rejected_generically(rig, extra):
    resp = _remote_speak(rig, {**speak_body(rig), **extra})
    assert resp.status_code == 400
    assert resp.json()["detail"]["code"] == "remote_identity_unsupported"
    assert PRIVATE not in resp.text
    assert rig.spies["synthesize_request"].calls == 0


def test_remote_identity_rejection_is_identical_for_match_and_mismatch(rig):
    match = _remote_speak(rig, {**speak_body(rig), "expected_model": rig.engine.model_repo})
    mismatch = _remote_speak(rig, {**speak_body(rig), "expected_model": "/nope"})
    assert (match.status_code, match.text) == (mismatch.status_code, mismatch.text)


def test_remote_body_over_limit_is_413_by_content_length(rig):
    body = b'{"text": "' + b"a" * (main.REMOTE_MAX_BODY_BYTES + 1) + b'", "voice_id": "x"}'
    resp = call(rig.app, "POST", "/speak", peer=REMOTE, content=body,
                headers={"X-API-Key": TOKEN, "Content-Type": "application/json"})
    assert resp.status_code == 413
    assert rig.spies["synthesize_request"].calls == 0


def test_remote_chunked_body_over_limit_is_413(rig):
    async def chunks():
        yield b'{"text": "'
        for _ in range(main.REMOTE_MAX_BODY_BYTES // 4096 + 2):
            yield b"a" * 4096
        yield b'", "voice_id": "x"}'

    resp = call(rig.app, "POST", "/speak", peer=REMOTE, content=chunks(),
                headers={"X-API-Key": TOKEN, "Content-Type": "application/json"})
    assert resp.status_code == 413
    assert rig.spies["synthesize_request"].calls == 0


def test_local_body_over_remote_limit_is_still_accepted(rig):
    big = "Hello there. " * (main.REMOTE_MAX_BODY_BYTES // 13 + 10)
    resp = call(rig.app, "POST", "/speak", json={"text": big, "voice_id": rig.voice.id})
    assert resp.status_code == 200


def test_remote_text_over_limit_is_413(rig):
    resp = _remote_speak(rig, {"text": "a" * (main.REMOTE_MAX_TEXT_CHARS + 1), "voice_id": rig.voice.id})
    assert resp.status_code == 413
    assert rig.spies["synthesize_request"].calls == 0
    ok = _remote_speak(rig, {"text": "a" * main.REMOTE_MAX_TEXT_CHARS, "voice_id": rig.voice.id})
    assert ok.status_code == 200


class RecordingScheduler(SpeakScheduler):
    def __init__(self):
        super().__init__()
        self.used = []

    def interactive(self):
        self.used.append("interactive")
        return super().interactive()

    def background(self):
        self.used.append("background")
        return super().background()


def test_remote_speak_is_forced_to_background_priority(rig):
    rig.app.state.deps.scheduler = RecordingScheduler()
    assert _remote_speak(rig, {**speak_body(rig), "priority": "interactive"}).status_code == 200
    assert call(rig.app, "POST", "/speak", json={**speak_body(rig), "priority": "interactive"}).status_code == 200
    assert rig.app.state.deps.scheduler.used == ["background", "interactive"]


@pytest.mark.parametrize("voice_id", [
    "../etc", "..", ".", "a/b", "a\\b", "/abs", "C:\\x", "v\x00", "", ".hidden", "a/../b", "x..y",
    "a" * 129, "voice\n",
])
def test_speak_rejects_traversal_voice_ids_without_touching_disk(rig, monkeypatch, voice_id):
    touched = []
    monkeypatch.setattr(rig.engine, "voice_exists_unlocked", lambda v: touched.append(v) or True)
    for peer, headers in ((LOCAL, None), (REMOTE, {"X-API-Key": TOKEN})):
        resp = call(rig.app, "POST", "/speak", peer=peer, headers=headers,
                    json={"text": "hi", "voice_id": voice_id})
        assert 400 <= resp.status_code < 500
    assert touched == []
    assert rig.spies["synthesize_request"].calls == 0


@pytest.mark.parametrize("voice_id", ["narrator", "narrator-1a2b3c", "Cassandra2", "my_voice", "v1.2"])
def test_valid_voice_id_formats_are_accepted(voice_id):
    assert main.is_valid_voice_id(voice_id)


@pytest.mark.parametrize("voice_id", ["..", "%2e%2e", "a..b", ".x"])
def test_voice_routes_reject_bad_path_ids(rig, voice_id):
    assert call(rig.app, "DELETE", f"/voices/{voice_id}").status_code in (400, 404)
    assert call(rig.app, "PATCH", f"/voices/{voice_id}", json={"name": "n"}).status_code in (400, 404)
    assert rig.spies["delete_voice"].calls == 0 and rig.spies["rename_voice"].calls == 0


def _raw_request(app, method, path, client):
    async def scenario():
        sent = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            sent.append(message)

        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
            "scheme": "http", "path": path, "raw_path": path.encode(), "query_string": b"",
            "root_path": "", "headers": [(b"host", b"192.168.1.5:8865")], "client": client,
            "server": ("192.168.1.5", 8865),
        }
        await app(scope, receive, send)
        return sent

    return asyncio.run(scenario())


def test_rejections_log_at_debug_with_repr_path(rig, caplog):
    caplog.set_level(logging.INFO, logger="reader.auth")
    call(rig.app, "GET", "/voices", peer=REMOTE)
    assert not [r for r in caplog.records if "rejected" in r.getMessage()]
    caplog.clear()
    caplog.set_level(logging.DEBUG, logger="reader.auth")
    sent = _raw_request(rig.app, "GET", "/voices\r\nFAKE LOG LINE", REMOTE)
    assert sent[0]["status"] == 401
    records = [r for r in caplog.records if "rejected" in r.getMessage()]
    assert records and all(r.levelno == logging.DEBUG for r in records)
    message = records[0].getMessage()
    assert "\n" not in message and "\r" not in message and "'/voices\\r\\nFAKE LOG LINE'" in message


# --- parent-death watchdog (S8) ----------------------------------------------


def test_parent_alive_detection():
    def gone(pid, sig):
        raise ProcessLookupError

    def ok(pid, sig):
        return None

    assert main.parent_alive(42, getppid=lambda: 42, kill=ok)
    assert not main.parent_alive(42, getppid=lambda: 1, kill=ok)  # reparented to launchd
    assert not main.parent_alive(42, getppid=lambda: 42, kill=gone)


@pytest.mark.parametrize("raw, expected", [(None, None), ("", None), ("abc", None), ("0", None),
                                           ("1", None), ("-5", None), (" 4242 ", 4242)])
def test_parse_parent_pid(raw, expected):
    assert main.parse_parent_pid(raw) == expected


def test_watch_parent_calls_on_gone_once_when_parent_dies():
    states = iter([True, True, False])
    checked, gone = [], []
    main.watch_parent(7, is_alive=lambda pid: checked.append(pid) or next(states),
                      on_gone=lambda: gone.append(1), interval=0)
    assert checked == [7, 7, 7] and gone == [1]


def test_watch_parent_stops_without_exiting_when_told():
    import threading

    stop = threading.Event()
    stop.set()
    gone = []
    main.watch_parent(7, is_alive=lambda pid: False, on_gone=lambda: gone.append(1), stop=stop)
    assert gone == []


def test_no_watchdog_without_parent_pid():
    assert main.start_parent_watchdog(None) is None
    assert main.start_parent_watchdog("garbage") is None


# --- round 2 remediation -----------------------------------------------------
# R2-1: remote-only concurrent request cap (replaces uvicorn --limit-concurrency).

REMOTE_B = ("192.168.1.21", 50001)
REMOTE_C = ("192.168.1.22", 50002)


def _raw_scope(client, *, method="GET", path="/health", headers=()):
    local = main.peer_is_loopback(client)
    host = b"127.0.0.1:8865" if local else b"192.168.1.5:8865"
    hdrs = [(b"host", host)]
    if not local:
        hdrs.append((b"x-api-key", TOKEN.encode()))
    hdrs.extend(headers)
    return {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
        "scheme": "http", "path": path, "raw_path": path.encode(), "query_string": b"",
        "root_path": "", "headers": hdrs, "client": client, "server": ("192.168.1.5", 8865),
    }


async def _empty_body():
    return {"type": "http.request", "body": b"", "more_body": False}


async def _drive(app, scope, receive=_empty_body):
    sent = []

    async def send(message):
        sent.append(message)

    await app(scope, receive, send)
    return sent


class GateApp:
    """Inner ASGI app that holds every request until released."""

    def __init__(self):
        self.entered = 0
        self.release = None
        self.fail = False

    async def __call__(self, scope, receive, send):
        self.release = self.release or asyncio.Event()
        self.entered += 1
        await self.release.wait()
        if self.fail:
            raise RuntimeError("route blew up")
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})


def _limited(inner, **limits):
    return main.NetworkAuthMiddleware(inner, _config(**limits))


async def _settle():
    for _ in range(5):
        await asyncio.sleep(0)


def test_remote_cap_per_peer_global_and_loopback_exempt():
    async def scenario():
        gate = GateApp()
        gate.release = asyncio.Event()
        mw = _limited(gate, remote_max_in_flight=3, remote_max_per_peer=2)
        held = [asyncio.create_task(_drive(mw, _raw_scope(REMOTE))) for _ in range(2)]
        await _settle()
        assert gate.entered == 2
        # Third from the same peer: per-peer cap.
        busy = await _drive(mw, _raw_scope(REMOTE))
        assert busy[0]["status"] == 503
        assert (b"retry-after", b"2") in busy[0]["headers"]
        # The IPv4-mapped spelling of the same peer is the same peer.
        mapped = await _drive(mw, _raw_scope(("::ffff:192.168.1.20", 5)))
        assert mapped[0]["status"] == 503
        held.append(asyncio.create_task(_drive(mw, _raw_scope(REMOTE_B))))
        await _settle()
        assert gate.entered == 3
        # Another peer, under its own per-peer cap, hits the global cap.
        assert (await _drive(mw, _raw_scope(REMOTE_C)))[0]["status"] == 503
        # Unauthenticated requests are answered 401, never counted or 503'd.
        anon = _raw_scope(REMOTE_C)
        anon["headers"] = [(b"host", b"192.168.1.5:8865")]
        assert (await _drive(mw, anon))[0]["status"] == 401
        # Loopback is never counted, even with the remote cap exhausted.
        local = [asyncio.create_task(_drive(mw, _raw_scope(LOCAL))) for _ in range(5)]
        await _settle()
        assert gate.entered == 8
        assert mw.limiter.in_flight == 3
        gate.release.set()
        results = await asyncio.gather(*held, *local)
        assert all(r[0]["status"] == 200 for r in results)
        assert mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}
        # Capacity is back.
        assert (await _drive(mw, _raw_scope(REMOTE)))[0]["status"] == 200

    asyncio.run(scenario())


def test_remote_cap_slots_are_released_on_error_cancel_and_disconnect():
    async def scenario():
        gate = GateApp()
        gate.release = asyncio.Event()
        mw = _limited(gate, remote_max_in_flight=8, remote_max_per_peer=1)
        # Exception from the route.
        gate.fail = True
        gate.release.set()
        with pytest.raises(RuntimeError):
            await _drive(mw, _raw_scope(REMOTE))
        assert mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}
        # Cancellation while the route runs (e.g. server shutdown / client gone).
        gate.fail = False
        gate.release = asyncio.Event()
        task = asyncio.create_task(_drive(mw, _raw_scope(REMOTE)))
        await _settle()
        assert mw.limiter.in_flight == 1
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}

        # Disconnect while the body is still arriving.
        async def disconnects():
            return {"type": "http.disconnect"}

        sent = await _drive(mw, _raw_scope(REMOTE, method="POST", path="/speak"), disconnects)
        assert sent == []
        assert mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}
        # The peer's single slot is usable again.
        gate.release.set()
        assert (await _drive(mw, _raw_scope(REMOTE)))[0]["status"] == 200

    asyncio.run(scenario())


def test_remote_cap_defaults():
    cfg = main.NetworkAuthConfig()
    assert (cfg.remote_max_in_flight, cfg.remote_max_per_peer) == (8, 2)


# R2-3: raw-ASGI body buffering edge cases.


def _body_receiver(*messages):
    queue = list(messages)
    calls = []

    async def receive():
        calls.append(1)
        if queue:
            return queue.pop(0)
        return {"type": "http.disconnect"}

    receive.calls = calls
    return receive


def _post(headers=()):
    return _raw_scope(REMOTE, method="POST", path="/speak", headers=headers)


@pytest.mark.parametrize("lengths", [
    [b"5", b"5"], [b"5", b"6"], [b"abc"], [b"-1"], [b"+5"], [b" 5"], [b"5.0"], [b""], [b"1" * 30],
])
def test_remote_invalid_or_duplicate_content_length_is_400(lengths):
    gate = GateApp()
    mw = _limited(gate)
    receive = _body_receiver({"type": "http.request", "body": b"hello", "more_body": False})
    sent = asyncio.run(_drive(mw, _post([(b"content-length", v) for v in lengths]), receive))
    assert sent[0]["status"] == 400
    assert gate.entered == 0 and receive.calls == []
    assert mw.limiter.in_flight == 0


def test_remote_declared_content_length_over_limit_is_413_without_reading():
    gate = GateApp()
    mw = _limited(gate)
    receive = _body_receiver()
    big = str(main.REMOTE_MAX_BODY_BYTES + 1).encode()
    sent = asyncio.run(_drive(mw, _post([(b"content-length", big)]), receive))
    assert sent[0]["status"] == 413
    assert gate.entered == 0 and receive.calls == []


def test_remote_true_chunked_overflow_is_413_and_stops_reading():
    gate = GateApp()
    mw = _limited(gate)
    chunk = b"a" * 65536
    endless = [{"type": "http.request", "body": chunk, "more_body": True}] * 100
    receive = _body_receiver(*endless)
    sent = asyncio.run(_drive(mw, _post(), receive))
    assert sent[0]["status"] == 413
    assert gate.entered == 0
    assert len(receive.calls) == main.REMOTE_MAX_BODY_BYTES // len(chunk) + 1
    assert mw.limiter.in_flight == 0


def test_remote_disconnect_during_buffering_runs_nothing_and_sends_nothing():
    gate = GateApp()
    mw = _limited(gate)
    receive = _body_receiver(
        {"type": "http.request", "body": b'{"text": ', "more_body": True},
        {"type": "http.disconnect"},
    )
    sent = asyncio.run(_drive(mw, _post(), receive))
    assert sent == [] and gate.entered == 0
    assert mw.limiter.in_flight == 0


class BodyThenDisconnectApp:
    """Reads the replayed body through Starlette, then checks is_disconnected()."""

    def __init__(self):
        self.body = None
        self.disconnected = None

    async def __call__(self, scope, receive, send):
        request = Request(scope, receive)
        self.body = await request.body()
        self.disconnected = await request.is_disconnected()
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})


def test_is_disconnected_works_after_replay():
    payload = b'{"text": "hi", "voice_id": "v"}'
    # The client goes away after sending its body: the app sees it.
    inner = BodyThenDisconnectApp()
    receive = _body_receiver(
        {"type": "http.request", "body": payload[:5], "more_body": True},
        {"type": "http.request", "body": payload[5:], "more_body": False},
        {"type": "http.disconnect"},
    )
    headers = [(b"content-length", str(len(payload)).encode())]
    sent = asyncio.run(_drive(_limited(inner), _post(headers), receive))
    assert sent[0]["status"] == 200
    assert inner.body == payload and inner.disconnected is True

    # The client is still connected (receive would block): False, and no hang.
    inner = BodyThenDisconnectApp()
    replayed = []

    async def still_connected():
        if not replayed:
            replayed.append(1)
            return {"type": "http.request", "body": payload, "more_body": False}
        await asyncio.Event().wait()

    async def bounded():
        return await asyncio.wait_for(_drive(_limited(inner), _post(), still_connected), 5)

    sent = asyncio.run(bounded())
    assert sent[0]["status"] == 200
    assert inner.body == payload and inner.disconnected is False


# R2-5: unusable voice folders are not offered.


def test_list_voices_skips_ids_that_fail_the_validator(rig, caplog):
    import json as _json

    for folder, voice_id in (("bad voice", "bad voice"), ("dots", "a..b"), ("slash", "x/y")):
        vdir = rig.engine.voices_dir / folder
        vdir.mkdir()
        (vdir / "meta.json").write_text(_json.dumps(
            {"id": voice_id, "name": "N", "ref_text": "t", "created": 0, "revision": "r"}
        ))
    caplog.set_level(logging.DEBUG, logger="reader.voices")
    resp = call(rig.app, "GET", "/voices")
    assert resp.status_code == 200
    assert [v["id"] for v in resp.json()["voices"]] == [rig.voice.id]
    skipped = [r for r in caplog.records if r.name == "reader.voices"]
    assert len(skipped) == 3 and all(r.levelno == logging.DEBUG for r in skipped)


# R2-6: format is validated before synthesis.


@pytest.mark.parametrize("fmt", ["mp3", "WAV", "", "ogg"])
def test_speak_rejects_unknown_format_before_synthesis(rig, fmt):
    for peer, headers in ((LOCAL, None), (REMOTE, {"X-API-Key": TOKEN})):
        resp = call(rig.app, "POST", "/speak", peer=peer, headers=headers,
                    json={**speak_body(rig), "format": fmt})
        assert resp.status_code == 422
    assert rig.spies["synthesize_request"].calls == 0


def test_speak_wav_format_still_works(rig):
    resp = call(rig.app, "POST", "/speak", json={**speak_body(rig), "format": "wav"})
    assert resp.status_code == 200 and resp.headers["content-type"] == "audio/wav"


# R2-8: the parent watchdog starts in lifespan, never at import.


def test_importing_main_starts_no_watchdog_thread():
    import os
    import subprocess
    import sys
    from pathlib import Path

    code = (
        "import threading, main\n"
        "print(sorted(t.name for t in threading.enumerate() if t.name == 'reader-parent-watchdog'))\n"
    )
    env = {**os.environ, "READER_PARENT_PID": str(os.getpid())}
    env.pop("READER_NETWORK_MODE", None)
    env.pop("READER_API_KEY", None)
    out = subprocess.run(
        [sys.executable, "-c", code], cwd=Path(main.__file__).parent, env=env,
        capture_output=True, text=True, timeout=120,
    )
    assert out.returncode == 0, out.stderr[-2000:]
    assert out.stdout.strip().splitlines()[-1] == "[]"


def test_lifespan_starts_and_stops_the_watchdog_only_with_a_parent_pid(rig, monkeypatch):
    import threading

    calls = []

    def fake_watch(pid, *, stop=None, **kwargs):
        calls.append((pid, stop))
        stop.wait(10)

    monkeypatch.setattr(main, "watch_parent", fake_watch)
    with TestClient(rig.app, base_url=LOCAL_BASE, client=LOCAL):
        pass
    assert calls == []  # no READER_PARENT_PID

    rig.app.state.parent_pid = "4242"
    with TestClient(rig.app, base_url=LOCAL_BASE, client=LOCAL):
        for _ in range(100):
            if calls:
                break
            threading.Event().wait(0.01)
        assert len(calls) == 1 and calls[0][0] == 4242
        assert not calls[0][1].is_set()
    assert calls[0][1].is_set(), "lifespan shutdown stops the watchdog"


# --- round 3 remediation -----------------------------------------------------
# R3-2: remote body deadline and IPv6 /64 peer keys.


def test_remote_slow_body_is_408_and_releases_the_slot():
    async def scenario():
        gate = GateApp()
        mw = _limited(gate, remote_max_per_peer=1, remote_body_timeout_seconds=0.05)
        sent_first = []

        async def trickle():
            # Each chunk arrives quickly, but the body never finishes: the total
            # deadline (not a per-read idle timeout) must fire.
            if not sent_first:
                sent_first.append(1)
                return {"type": "http.request", "body": b"{", "more_body": True}
            await asyncio.sleep(0.01)
            return {"type": "http.request", "body": b" ", "more_body": True}

        sent = await asyncio.wait_for(_drive(mw, _post(), trickle), 5)
        assert sent[0]["status"] == 408
        assert (b"connection", b"close") in sent[0]["headers"]
        assert gate.entered == 0
        assert mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}
        assert mw.limiter.speak_in_flight == 0
        # The peer's single slot is usable again.
        gate.release = asyncio.Event()
        gate.release.set()
        assert (await _drive(mw, _raw_scope(REMOTE)))[0]["status"] == 200

    asyncio.run(scenario())


def test_remote_body_timeout_default_and_fast_body_unaffected():
    assert main.NetworkAuthConfig().remote_body_timeout_seconds == 10.0
    inner = BodyThenDisconnectApp()
    payload = b'{"text": "hi"}'
    receive = _body_receiver({"type": "http.request", "body": payload, "more_body": False})
    sent = asyncio.run(_drive(_limited(inner, remote_body_timeout_seconds=0.5), _post(), receive))
    assert sent[0]["status"] == 200 and inner.body == payload


@pytest.mark.parametrize("address, key", [
    ("192.168.1.20", "192.168.1.20"),
    ("::ffff:192.168.1.20", "192.168.1.20"),
    ("2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"),
    ("2001:db8:1:2::1", "2001:db8:1:2::/64"),
    ("2001:db8:1:3::1", "2001:db8:1:3::/64"),
    ("fe80::1%en0", "fe80::/64"),
    ("garbage", "?"),
])
def test_peer_key_folds_ipv6_to_its_64(address, key):
    assert main._peer_key((address, 1)) == key


def test_ipv6_peers_in_one_64_share_the_per_peer_cap():
    async def scenario():
        gate = GateApp()
        gate.release = asyncio.Event()
        mw = _limited(gate, remote_max_in_flight=8, remote_max_per_peer=2)
        held = [
            asyncio.create_task(_drive(mw, _raw_scope((f"2001:db8:1:2::{i}", 5))))
            for i in (1, 2)
        ]
        await _settle()
        assert gate.entered == 2
        # A third address from the same /64 is the same peer.
        assert (await _drive(mw, _raw_scope(("2001:db8:1:2::99", 5))))[0]["status"] == 503
        # Another /64 is a different peer.
        held.append(asyncio.create_task(_drive(mw, _raw_scope(("2001:db8:1:3::1", 5)))))
        await _settle()
        assert gate.entered == 3
        gate.release.set()
        await asyncio.gather(*held)
        assert mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}

    asyncio.run(scenario())


# R3-3: remote /speak must not stall the local app.


def test_remote_speak_global_cap_is_separate_from_the_total_cap():
    async def scenario():
        gate = GateApp()
        gate.release = asyncio.Event()
        mw = _limited(gate, remote_max_in_flight=8, remote_max_per_peer=8)
        assert main.NetworkAuthConfig().remote_max_speak_in_flight == 2
        speak = [
            asyncio.create_task(_drive(mw, _raw_scope(peer, method="POST", path="/speak")))
            for peer in (REMOTE, REMOTE_B)
        ]
        await _settle()
        assert gate.entered == 2 and mw.limiter.speak_in_flight == 2
        # A third /speak from yet another device: 503 + Retry-After, the body is never read.
        receive = _body_receiver()
        busy = await _drive(mw, _raw_scope(REMOTE_C, method="POST", path="/speak"), receive)
        assert busy[0]["status"] == 503
        assert (b"retry-after", b"2") in busy[0]["headers"]
        assert receive.calls == []
        assert mw.limiter.in_flight == 2
        # Non-speak remote requests still have room under the total cap.
        health = asyncio.create_task(_drive(mw, _raw_scope(REMOTE_C)))
        await _settle()
        assert gate.entered == 3
        # Loopback /speak is never counted.
        local = asyncio.create_task(_drive(mw, _raw_scope(LOCAL, method="POST", path="/speak")))
        await _settle()
        assert gate.entered == 4 and mw.limiter.speak_in_flight == 2
        gate.release.set()
        await asyncio.gather(*speak, health, local)
        assert mw.limiter.in_flight == 0 and mw.limiter.speak_in_flight == 0
        assert mw.limiter.per_peer == {}
        # Capacity is back.
        ok = await _drive(mw, _raw_scope(REMOTE_C, method="POST", path="/speak"))
        assert ok[0]["status"] == 200

    asyncio.run(scenario())


def test_remote_speak_slot_is_released_when_the_body_is_rejected():
    gate = GateApp()
    mw = _limited(gate, remote_max_speak_in_flight=1)
    big = str(main.REMOTE_MAX_BODY_BYTES + 1).encode()
    sent = asyncio.run(_drive(mw, _post([(b"content-length", big)]), _body_receiver()))
    assert sent[0]["status"] == 413
    assert mw.limiter.speak_in_flight == 0 and mw.limiter.in_flight == 0


def test_remote_text_cap_is_4000():
    assert main.REMOTE_MAX_TEXT_CHARS == 4000


def test_speak_encode_runs_off_the_event_loop(rig, monkeypatch):
    import threading

    entered = threading.Event()
    release = threading.Event()
    encode_threads = []
    real_encode = main._encoded_bytes

    def slow_encode(audio, sr, fmt):
        encode_threads.append(threading.current_thread())
        entered.set()
        # Bounded so a regression fails instead of hanging the suite.
        assert release.wait(5), "the event loop was blocked while encoding"
        return real_encode(audio, sr, fmt)

    monkeypatch.setattr(main, "_encoded_bytes", slow_encode)

    async def scenario():
        transport = httpx.ASGITransport(app=_with_peer(rig.app, LOCAL))
        async with httpx.AsyncClient(transport=transport, base_url=LOCAL_BASE) as client:
            speaking = asyncio.create_task(client.post("/speak", json=speak_body(rig)))
            for _ in range(500):
                if entered.is_set():
                    break
                await asyncio.sleep(0.01)
            assert entered.is_set()
            # While the encode is in progress, the loop still answers the local app.
            health = await asyncio.wait_for(client.get("/health"), 2)
            assert health.status_code == 200
            assert not speaking.done()
            release.set()
            resp = await asyncio.wait_for(speaking, 5)
            assert resp.status_code == 200 and resp.headers["content-type"] == "audio/wav"
            return threading.current_thread()

    loop_thread = asyncio.run(scenario())
    assert encode_threads and encode_threads[0] is not loop_thread


def test_speak_encode_errors_still_surface(rig, monkeypatch):
    def broken(audio, sr, fmt):
        raise main.HTTPException(500, "ffmpeg not found on PATH — required for format=opus")

    monkeypatch.setattr(main, "_encoded_bytes", broken)
    resp = call(rig.app, "POST", "/speak", json={**speak_body(rig), "format": "opus"})
    assert resp.status_code == 500 and "ffmpeg" in resp.json()["detail"]


# R3-4: the parent watchdog starts before anything else in lifespan.


def test_lifespan_starts_the_watchdog_before_voice_migration(rig, monkeypatch):
    order = []
    real_migrate = rig.engine.migrate_voice_revisions

    def fake_start(raw_pid, stop=None):
        order.append(("watchdog", raw_pid))
        return None

    def migrate():
        order.append(("migrate", None))
        return real_migrate()

    monkeypatch.setattr(main, "start_parent_watchdog", fake_start)
    rig.engine.migrate_voice_revisions = migrate
    rig.app.state.parent_pid = "4242"
    with TestClient(rig.app, base_url=LOCAL_BASE, client=LOCAL):
        pass
    assert order == [("watchdog", "4242"), ("migrate", None)]


def test_lifespan_stops_the_watchdog_when_migration_fails(rig, monkeypatch):
    stops = []

    def fake_start(raw_pid, stop=None):
        stops.append(stop)

    def migrate():
        raise RuntimeError("migration blew up")

    monkeypatch.setattr(main, "start_parent_watchdog", fake_start)
    rig.engine.migrate_voice_revisions = migrate
    rig.app.state.parent_pid = "4242"
    with pytest.raises(RuntimeError):
        with TestClient(rig.app, base_url=LOCAL_BASE, client=LOCAL):
            pass
    assert len(stops) == 1 and stops[0].is_set()


# --- round 4 remediation -----------------------------------------------------
# R4-1: a file vanishing mid-download must not 500 loopback /health.


def test_downloaded_bytes_skips_a_file_that_vanishes_mid_walk(tmp_path, monkeypatch):
    import pathlib

    import tts_engine

    root = tmp_path / "models--x--y"
    (root / "blobs").mkdir(parents=True)
    (root / "blobs" / "keep").write_bytes(b"a" * 10)
    gone = root / "blobs" / "partial.incomplete"
    gone.write_bytes(b"b" * 99)
    monkeypatch.setattr(tts_engine, "_repo_cache_dir", lambda repo: root)
    real_is_file = pathlib.Path.is_file

    def is_file_then_vanish(self, *args, **kwargs):
        result = real_is_file(self, *args, **kwargs)
        if self.name == "partial.incomplete" and self.exists():
            self.unlink()  # hf renamed/removed it between the walk and the stat
        return result

    monkeypatch.setattr(pathlib.Path, "is_file", is_file_then_vanish)
    assert tts_engine.downloaded_bytes("x/y") == 10
    assert not gone.exists()


def test_loopback_health_stays_200_when_download_progress_raises(rig, caplog):
    def broken():
        raise FileNotFoundError("blob vanished")

    rig.engine.download_progress = broken
    caplog.set_level(logging.DEBUG, logger="reader.health")
    resp = call(rig.app, "GET", "/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["download_progress"] is None and body["instance_id"] == INSTANCE
    logged = [r for r in caplog.records if r.name == "reader.health"]
    assert logged and all(r.levelno == logging.DEBUG for r in logged)
    remote = call(rig.app, "GET", "/health", peer=REMOTE, headers={"X-API-Key": TOKEN})
    assert remote.status_code == 200 and remote.json()["download_progress"] is None


# R4-3: a streamed oversized body closes the connection, like the 408.


def test_remote_streamed_overflow_413_closes_the_connection():
    gate = GateApp()
    mw = _limited(gate)
    chunk = b"a" * 65536
    receive = _body_receiver(*[{"type": "http.request", "body": chunk, "more_body": True}] * 100)
    sent = asyncio.run(_drive(mw, _post(), receive))
    assert sent[0]["status"] == 413
    assert (b"connection", b"close") in sent[0]["headers"]
    assert mw.limiter.speak_in_flight == 0 and mw.limiter.in_flight == 0


# R4-4: the remote /speak counter returns to 0 on every exit path.


def test_remote_speak_counter_released_when_the_app_raises():
    gate = GateApp()
    gate.fail = True
    gate.release = asyncio.Event()
    gate.release.set()
    mw = _limited(gate, remote_max_speak_in_flight=1)
    receive = _body_receiver({"type": "http.request", "body": b"{}", "more_body": False})
    with pytest.raises(RuntimeError):
        asyncio.run(_drive(mw, _post(), receive))
    assert gate.entered == 1
    assert mw.limiter.speak_in_flight == 0 and mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}


def test_remote_speak_counter_released_on_bad_content_length():
    gate = GateApp()
    mw = _limited(gate, remote_max_speak_in_flight=1)
    sent = asyncio.run(_drive(mw, _post([(b"content-length", b"abc")]), _body_receiver()))
    assert sent[0]["status"] == 400 and gate.entered == 0
    assert mw.limiter.speak_in_flight == 0 and mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}


def test_remote_speak_counter_released_on_disconnect_mid_body():
    gate = GateApp()
    mw = _limited(gate, remote_max_speak_in_flight=1)
    receive = _body_receiver(
        {"type": "http.request", "body": b'{"text": ', "more_body": True},
        {"type": "http.disconnect"},
    )
    sent = asyncio.run(_drive(mw, _post(), receive))
    assert sent == [] and gate.entered == 0
    assert mw.limiter.speak_in_flight == 0 and mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}


# --- "Require token" off (READER_REQUIRE_API_KEY=0) --------------------------


def _open_config(**overrides):
    return _config(api_key=None, require_api_key=False, **overrides)


@pytest.fixture()
def open_rig(make_rig):
    return make_rig(_open_config())


def test_require_api_key_defaults_to_on():
    assert main.NetworkAuthConfig().require_api_key is True
    assert main.auth_config_from_env({}).require_api_key is True
    cfg = main.auth_config_from_env({"READER_NETWORK_MODE": "lan", "READER_API_KEY": TOKEN})
    assert cfg.require_api_key is True and cfg.remote_access_enabled
    explicit = main.auth_config_from_env(
        {"READER_NETWORK_MODE": "lan", "READER_API_KEY": TOKEN, "READER_REQUIRE_API_KEY": "1"})
    assert explicit == cfg


def test_require_off_lan_needs_no_key_and_ignores_a_provided_one():
    cfg = main.auth_config_from_env({"READER_NETWORK_MODE": "lan", "READER_REQUIRE_API_KEY": "0"})
    assert cfg.network_mode == "lan" and cfg.require_api_key is False
    assert cfg.api_key is None and cfg.remote_access_enabled
    for key in (TOKEN, "weak"):  # even a weak one: never used, so never an error
        with_key = main.auth_config_from_env(
            {"READER_NETWORK_MODE": "lan", "READER_REQUIRE_API_KEY": "0", "READER_API_KEY": key})
        assert with_key == cfg


def test_require_off_in_loopback_mode_still_rejects_remote(make_rig):
    cfg = main.auth_config_from_env({"READER_REQUIRE_API_KEY": "0"})
    assert cfg.network_mode == "loopback" and not cfg.remote_access_enabled
    rig = make_rig(_config(network_mode="loopback", api_key=None, require_api_key=False))
    for headers in (None, {"X-API-Key": TOKEN}):
        assert call(rig.app, "GET", "/health", peer=REMOTE, headers=headers).status_code == 403
    assert call(rig.app, "GET", "/health").status_code == 200


def test_require_off_in_loopback_mode_reports_auth_required(make_rig):
    # Keyless access only exists in LAN mode, so /health must not claim it elsewhere.
    cfg = main.auth_config_from_env({"READER_REQUIRE_API_KEY": "0"})
    assert cfg.remote_auth_required is True
    rig = make_rig(_config(network_mode="loopback", api_key=None, require_api_key=False))
    assert call(rig.app, "GET", "/health").json()["auth_required"] is True
    assert _open_config().remote_auth_required is False


@pytest.mark.parametrize("value", ["", "true", "false", "yes", "2", " 1", "0 ", "01", "on"])
def test_bogus_require_api_key_value_refuses_to_start(value):
    for env in ({"READER_REQUIRE_API_KEY": value},
                {"READER_NETWORK_MODE": "lan", "READER_API_KEY": TOKEN, "READER_REQUIRE_API_KEY": value}):
        with pytest.raises(ValueError, match="READER_REQUIRE_API_KEY") as exc:
            main.auth_config_from_env(env)
        assert TOKEN not in str(exc.value)


def test_require_off_remote_health_without_key_is_200_and_redacted(open_rig):
    for headers in (None, {"X-API-Key": "anything"}, {"X-API-Key": TOKEN}):
        resp = call(open_rig.app, "GET", "/health", peer=REMOTE, base="http://192.168.1.5:8865",
                    headers=headers)
        assert resp.status_code == 200
        body = resp.json()
        assert body["network_mode"] == "lan" and body["auth_required"] is False
        assert "model" not in body and "instance_id" not in body
        assert PRIVATE not in resp.text and INSTANCE not in resp.text


def test_auth_required_is_reported_without_the_key(rig):
    local = call(rig.app, "GET", "/health").json()
    remote = call(rig.app, "GET", "/health", peer=REMOTE, headers={"X-API-Key": TOKEN})
    assert local["auth_required"] is True and remote.json()["auth_required"] is True
    assert TOKEN not in remote.text


def test_require_off_remote_speak_works_without_key(open_rig):
    resp = call(open_rig.app, "POST", "/speak", peer=REMOTE, json=speak_body(open_rig))
    assert resp.status_code == 200
    assert open_rig.spies["synthesize_request"].calls == 1


def test_require_off_remote_speak_is_still_validated(open_rig):
    too_long = {"text": "a" * (main.REMOTE_MAX_TEXT_CHARS + 1), "voice_id": open_rig.voice.id}
    assert call(open_rig.app, "POST", "/speak", peer=REMOTE, json=too_long).status_code == 413
    ident = call(open_rig.app, "POST", "/speak", peer=REMOTE,
                 json={**speak_body(open_rig), "expected_model": "/x"})
    assert ident.status_code == 400
    assert ident.json()["detail"]["code"] == "remote_identity_unsupported"
    bad_voice = call(open_rig.app, "POST", "/speak", peer=REMOTE, json={"text": "hi", "voice_id": "../etc"})
    assert 400 <= bad_voice.status_code < 500
    big = b'{"text": "' + b"a" * (main.REMOTE_MAX_BODY_BYTES + 1) + b'", "voice_id": "x"}'
    over = call(open_rig.app, "POST", "/speak", peer=REMOTE, content=big,
                headers={"Content-Type": "application/json"})
    assert over.status_code == 413
    assert open_rig.spies["synthesize_request"].calls == 0


@pytest.mark.parametrize("method, path", NOT_REMOTE)
def test_require_off_every_route_is_authorized_for_remote(method, path):
    # "Require token" off means fully open: the route allowlist does not apply.
    scope = _raw_scope(REMOTE, method=method, path=path.format(voice="v"))
    scope["headers"] = [(b"host", b"192.168.1.5:8865")]  # no key at all
    assert main.authorize(scope, _open_config()) == main.AuthDecision(True)
    assert main.authorize(scope, _config()).allow is False  # token on still restricts


def test_require_off_remote_websocket_is_authorized():
    scope = {**_raw_scope(REMOTE), "type": "websocket"}
    assert main.authorize(scope, _open_config()).allow is True
    with_key = {**_raw_scope(REMOTE), "type": "websocket"}
    assert main.authorize(with_key, _config()).status == 403


def test_require_off_remote_get_voices_is_allowed(open_rig):
    resp = call(open_rig.app, "GET", "/voices", peer=REMOTE, base="http://192.168.1.5:8865")
    assert resp.status_code == 200
    assert call(open_rig.app, "GET", "/openapi.json", peer=REMOTE).status_code == 200


def test_token_on_remote_get_voices_is_allowed(rig):
    resp = call(rig.app, "GET", "/voices", peer=REMOTE, headers={"X-API-Key": TOKEN})
    assert resp.status_code == 200


def test_require_off_spoofed_local_headers_stay_remote(open_rig):
    spoof = {"Host": "127.0.0.1:8865", "Origin": DEV_ORIGIN, "X-Forwarded-For": "127.0.0.1",
             "X-Reader-Local-Client": SECRET}
    assert call(open_rig.app, "GET", "/voices", peer=REMOTE, headers=spoof).status_code == 200
    health = call(open_rig.app, "GET", "/health", peer=REMOTE, headers=spoof)
    assert health.status_code == 200 and "instance_id" not in health.json()


def test_require_off_loopback_behavior_is_unchanged(open_rig):
    assert call(open_rig.app, "GET", "/voices").status_code == 200
    assert call(open_rig.app, "GET", "/voices", headers={"Origin": DEV_ORIGIN}).status_code == 403
    assert call(open_rig.app, "GET", "/voices", headers={"Host": "evil.example:8865"}).status_code == 403


def test_require_off_remote_caps_still_apply():
    async def scenario():
        gate = GateApp()
        gate.release = asyncio.Event()
        mw = main.NetworkAuthMiddleware(gate, _open_config(remote_max_in_flight=3, remote_max_per_peer=1))
        anon = _raw_scope(REMOTE)
        anon["headers"] = [(b"host", b"192.168.1.5:8865")]
        held = asyncio.create_task(_drive(mw, anon))
        await _settle()
        assert gate.entered == 1
        assert (await _drive(mw, dict(anon)))[0]["status"] == 503
        gate.release.set()
        assert (await held)[0]["status"] == 200
        assert mw.limiter.in_flight == 0 and mw.limiter.per_peer == {}

    asyncio.run(scenario())
