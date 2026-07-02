"""Reader TTS sidecar: FastAPI server wrapping mlx-audio Qwen3-TTS.

Run:
    .venv/bin/uvicorn main:app --host 127.0.0.1 --port 8765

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
import subprocess
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path

import soundfile as sf
from fastapi import FastAPI, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel

from stt_engine import DEFAULT_MODEL as STT_MODEL
from stt_engine import STTEngine
from tts_engine import DEFAULT_MODEL, MODEL_CHOICES, TTSEngine, is_downloaded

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


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Load the TTS model off the event loop so /health responds during startup.
    # STT loads lazily on first /transcribe call instead — it's used rarely
    # (once per new voice) and shouldn't slow down every app launch.
    asyncio.get_event_loop().run_in_executor(_speak_executor, engine.load)
    yield


app = FastAPI(title="Reader TTS sidecar", lifespan=lifespan)

# The Electron renderer runs on a different origin than this sidecar
# (http://localhost:5173 in dev, file:// in prod), so browser fetches are
# cross-origin. Without CORS headers the renderer gets "Failed to fetch".
# The sidecar binds to 127.0.0.1 only, so allowing all origins is safe here.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def _wav_bytes(audio, sr) -> bytes:
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV", subtype="PCM_16")
    return buf.getvalue()


@app.get("/health")
def health():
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


@app.post("/model")
async def set_model(req: ModelRequest):
    repo = _resolve_model_repo(req)
    # Must run on _speak_executor (same thread as load/synthesize — see comment
    # above its definition). TTSEngine's own lock also serializes this against
    # /speak so no request can hit a half-swapped model. switch_model loads the
    # new model before discarding the old one, so a failure here leaves the
    # previously working model in place.
    try:
        await asyncio.get_event_loop().run_in_executor(_speak_executor, engine.switch_model, repo)
    except Exception as e:
        raise HTTPException(500, f"could not load {repo}: {e}")
    _save_setting("model_repo", engine.model_repo)
    return {"model": engine.model_repo, "model_size": _model_label(engine.model_repo), "model_loaded": engine.loaded}


@app.post("/model/download")
async def download_model(req: ModelRequest):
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
        await asyncio.get_event_loop().run_in_executor(_speak_executor, engine.download_model, repo)
    except Exception as e:
        raise HTTPException(500, f"could not download {repo}: {e}")
    _save_setting("model_repo", engine.model_repo)
    return {"model": engine.model_repo, "model_size": _model_label(engine.model_repo), "model_loaded": engine.loaded}


class SpeakRequest(BaseModel):
    text: str
    voice_id: str
    language: str = "auto"


@app.post("/speak")
async def speak(req: SpeakRequest):
    if not engine.loaded:
        raise HTTPException(503, "model still loading")
    if not req.text.strip():
        raise HTTPException(400, "empty text")
    try:
        audio, sr = await asyncio.get_event_loop().run_in_executor(
            _speak_executor, engine.synthesize, req.text, req.voice_id, req.language
        )
    except KeyError as e:
        raise HTTPException(404, str(e))
    return Response(content=_wav_bytes(audio, sr), media_type="audio/wav")


@app.get("/voices")
def list_voices():
    return {"voices": [v.to_public() for v in engine.list_voices()]}


PREVIEW_TEXT = "Hello! This is a preview of your new custom voice. How does it sound?"


@app.post("/voices")
async def create_voice(
    name: str = Form(...),
    ref_text: str = Form(...),
    audio: UploadFile = None,
):
    if audio is None:
        raise HTTPException(400, "audio file required")
    if not engine.loaded:
        raise HTTPException(503, "model still loading")

    suffix = Path(audio.filename or "ref.wav").suffix or ".wav"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(await audio.read())
        tmp_path = Path(tmp.name)
    try:
        profile = engine.create_voice(name, ref_text, tmp_path)
    except subprocess.CalledProcessError as e:
        raise HTTPException(400, f"could not convert audio: {e.stderr.decode()[:200]}")
    finally:
        tmp_path.unlink(missing_ok=True)

    # Synthesize a short preview so the UI can play it before the user commits.
    try:
        wav, sr = await asyncio.get_event_loop().run_in_executor(
            _speak_executor, engine.synthesize, PREVIEW_TEXT, profile.id, "auto"
        )
        preview_b64 = base64.b64encode(_wav_bytes(wav, sr)).decode()
    except Exception:
        preview_b64 = None

    return {"voice": profile.to_public(), "preview_wav_base64": preview_b64}


@app.delete("/voices/{voice_id}")
def delete_voice(voice_id: str):
    if not engine.delete_voice(voice_id):
        raise HTTPException(404, "no such voice")
    return {"deleted": voice_id}


@app.post("/transcribe")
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
