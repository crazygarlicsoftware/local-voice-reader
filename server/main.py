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
import io
import json
import shutil
import subprocess
import tempfile
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Literal

import soundfile as sf
from fastapi import APIRouter, FastAPI, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel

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
    # Every voice needs a revision before any request can read one. This only
    # touches small meta.json files, so it's quick, but it takes the engine lock.
    await loop.run_in_executor(deps.speak_executor, deps.engine.migrate_voice_revisions)
    # Load the TTS model off the event loop so /health responds during startup.
    # STT loads lazily on first /transcribe call instead — it's used rarely
    # (once per new voice) and shouldn't slow down every app launch.
    loop.run_in_executor(deps.speak_executor, deps.engine.load)
    yield


# Set READER_HOST=0.0.0.0 (see app/src/main/index.ts) to expose this sidecar
# to the LAN. When doing that, also set READER_API_KEY so callers must send
# a matching X-API-Key header; /health stays open (no audio/voice data) so
# local polling keeps working either way. Unset = no auth, loopback-only.
_API_KEY = os.environ.get("READER_API_KEY")


async def _require_api_key(request, call_next):
    if _API_KEY and request.url.path != "/health":
        if request.headers.get("x-api-key") != _API_KEY:
            return Response(status_code=401, content="missing or invalid X-API-Key")
    return await call_next(request)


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


@router.get("/health")
def health(request: Request):
    engine = request.app.state.deps.engine
    # Skip the cache scan once actually loaded — no need to re-check on every poll.
    downloaded = engine.loaded or is_downloaded(engine.model_repo)
    return {
        "status": "ok",
        "model": engine.model_repo,
        "model_size": _model_label(engine.model_repo),
        "model_choices": list(MODEL_CHOICES.keys()),
        "model_loaded": engine.loaded,
        "model_downloaded": downloaded,
        "model_error": engine.model_error,
        "download_progress": engine.download_progress(),
        "stt_model": STT_MODEL,
        "stt_loaded": stt_engine.loaded,
    }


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
    format: str = "wav"  # "wav" or "opus" — opus for anything crossing the network
    # "background" is for M4A export: it waits until on-screen reading is idle.
    priority: Literal["interactive", "background"] = "interactive"
    # Export sends the model it started with, so one file never mixes two models.
    expected_model: str | None = None
    # Required (with expected_model) whenever `profile` is set.
    expected_voice_revision: str | None = None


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
    content, media_type = _encoded_bytes(audio, sr, req.format)
    headers = {IDENTITY_HEADER: encode_identity(identity)} if identity is not None else None
    return Response(content=content, media_type=media_type, headers=headers)


@router.get("/voices")
def list_voices(request: Request):
    engine = request.app.state.deps.engine
    # Plain def: FastAPI runs it in a worker thread, so waiting on the engine
    # lock (held for a whole streamed section) doesn't block the event loop.
    return {"voices": [v.to_public() for v in engine.list_voices()]}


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
) -> FastAPI:
    app = FastAPI(title="Reader TTS sidecar", lifespan=lifespan)
    app.state.deps = AppDeps(
        engine=engine,
        scheduler=scheduler,
        encoder_factory=encoder_factory,
        speak_executor=speak_executor,
        capability=capability,
    )
    # The Electron renderer runs on a different origin than this sidecar
    # (http://localhost:5173 in dev, file:// in prod), so browser fetches are
    # cross-origin. Without CORS headers the renderer gets "Failed to fetch".
    # CORS is a browser-side check only — it does nothing against non-browser
    # LAN clients (e.g. a remote worker calling /speak directly), so it's not
    # what gates network exposure here; READER_API_KEY above is.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
        # Without this the renderer can't read the identity header cross-origin.
        expose_headers=[IDENTITY_HEADER],
    )
    app.middleware("http")(_require_api_key)
    app.include_router(router)
    return app


app = create_app(
    engine=engine,
    scheduler=_speak_scheduler,
    encoder_factory=OpusWebmEncoder,
    speak_executor=_speak_executor,
)
