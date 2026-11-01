"""TTS engine: wraps mlx-audio Qwen3-TTS with a voice-profile library.

Voice profiles live on disk as one directory per voice:
    <voices_dir>/<voice_id>/ref.wav   - reference audio, 24 kHz mono WAV
    <voices_dir>/<voice_id>/meta.json - {"id", "name", "ref_text", "created", "revision"}

MLX generation is not thread-safe; all synthesis is serialized by a lock. The same lock
guards the voice registry, so a voice can't change under an in-flight generation.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from synthesis_identity import SynthesisIdentity

log = logging.getLogger("reader.tts")

MODEL_CHOICES = {
    "0.6B": "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-8bit",
    "1.7B": "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit",
}
DEFAULT_MODEL = MODEL_CHOICES["0.6B"]

# TODO: support loading GGUF-format models as an alternative to MLX weights.

# mlx-audio's Qwen3 wrapper expects ISO-ish lang codes; "auto" lets the model decide.
SUPPORTED_LANGS = {"auto", "en", "zh", "ja", "ko", "de", "fr", "ru", "pt", "es", "it"}

# Default sampling temperature for generation. The mlx-audio default (0.9) lets each
# independently-synthesized chunk roll its own prosody/emotion, which reads as the
# narrator's tone randomly shifting chunk-to-chunk on multi-chunk documents. Lower
# temperature trades a little expressiveness for a much steadier, more consistent voice.
DEFAULT_TEMPERATURE = 0.6

# Target RMS level (dBFS) chunks are normalized to before being returned, so
# consecutive chunks — each synthesized independently — don't vary in loudness
# in a way that reads as a tone/energy change between chunks.
TARGET_DBFS = -20.0

# Duration of the linear fade applied at the start/end of every chunk's audio,
# so back-to-back chunk playback doesn't click at the boundary.
FADE_SECONDS = 0.01


@dataclass(frozen=True)
class GenerationParams:
    temperature: float
    # None means "don't pass it; use the library default". The legacy path relies on this.
    top_k: int | None = None
    top_p: float | None = None
    repetition_penalty: float | None = None
    streaming_interval: float | None = None
    profile_id: str | None = None

    def model_kwargs(self) -> dict:
        kwargs = {"temperature": self.temperature}
        for name in ("top_k", "top_p", "repetition_penalty"):
            value = getattr(self, name)
            if value is not None:
                kwargs[name] = value
        return kwargs


# Frozen after release: changing a value means adding "consistent-v2", never editing v1.
NARRATION_PROFILES: dict[str, GenerationParams] = {
    "consistent-v1": GenerationParams(
        temperature=0.6, top_k=50, top_p=1.0, repetition_penalty=1.5,
        streaming_interval=0.64, profile_id="consistent-v1",
    ),
}


class UnknownProfile(ValueError):
    pass


class ProfileConflict(ValueError):
    pass


def resolve_profile(profile_id: str | None, temperature: float | None) -> GenerationParams:
    """The one place a request's profile/temperature become generation settings."""
    if profile_id is None:  # legacy: identical to the call made before profiles existed
        return GenerationParams(temperature=DEFAULT_TEMPERATURE if temperature is None else temperature)
    if profile_id not in NARRATION_PROFILES:
        raise UnknownProfile(profile_id)
    if temperature is not None:
        raise ProfileConflict("temperature cannot be combined with a profile")
    return NARRATION_PROFILES[profile_id]


@dataclass(frozen=True)
class ExpectedIdentity:
    """What the caller believes the model and voice are; checked under the engine lock."""

    model_repository: str
    voice_revision: str | None  # None only for legacy expected_model-only callers


class IdentityMismatch(Exception):
    def __init__(self, what: str):  # "model" | "voice"
        super().__init__(what)
        self.what = what


@dataclass(frozen=True)
class StreamStart:
    sample_rate: int
    identity: SynthesisIdentity | None = None  # filled in from Step 6


def is_local_model_path(model_repo: str) -> bool:
    """Mirrors mlx_audio's own local-path-vs-hub-repo heuristic (mlx_audio.utils
    ._is_local_path), so this agrees with what load_model() will actually do
    with the string — a repo id like "org/name" never matches this."""
    return model_repo.startswith((".", "/", "~")) or (
        len(model_repo) > 1 and model_repo[1] == ":"
    )


def _repo_cache_dir(model_repo: str) -> Path:
    from huggingface_hub import constants

    return Path(constants.HF_HUB_CACHE) / f"models--{model_repo.replace('/', '--')}"


def is_downloaded(model_repo: str) -> bool:
    """Check without any network access — safe to call on every /health poll.

    A local path (already-downloaded model pointed to directly, e.g. on
    external storage) is "downloaded" iff that directory exists. Otherwise
    this is an HF repo id, checked against the local hub cache.
    """
    if is_local_model_path(model_repo):
        return Path(model_repo).expanduser().is_dir()

    from huggingface_hub import snapshot_download

    try:
        snapshot_download(model_repo, local_files_only=True)
        return True
    except Exception:
        return False


def downloaded_bytes(model_repo: str) -> int:
    """Best-effort bytes already on disk for this repo, including a partial download in progress."""
    root = _repo_cache_dir(model_repo)
    if not root.exists():
        return 0
    total = 0
    for p in root.rglob("*"):
        # Files can vanish/rename mid-walk while hf is downloading; skip them.
        try:
            if p.is_file() and not p.is_symlink():
                total += p.stat().st_size
        except OSError:
            continue
    return total


def _normalize_loudness(audio: np.ndarray, target_dbfs: float) -> np.ndarray:
    """Scale audio to a target RMS level so independently-synthesized chunks play
    back at a consistent perceived loudness instead of whatever level the model
    happened to generate. Silent/near-silent audio is left untouched."""
    rms = float(np.sqrt(np.mean(np.square(audio))))
    if rms < 1e-9:
        return audio
    target_rms = 10 ** (target_dbfs / 20)
    gain = target_rms / rms
    # Cap the gain so near-silent artifacts don't get blown up into loud noise.
    gain = min(gain, 10.0)
    return np.clip(audio * gain, -1.0, 1.0).astype(np.float32)


def _apply_fade(audio: np.ndarray, sr: int, fade_seconds: float) -> np.ndarray:
    """Linear fade-in/out at the edges of a chunk so back-to-back chunk playback
    doesn't click at the boundary."""
    fade_len = min(int(sr * fade_seconds), len(audio) // 2)
    if fade_len <= 0:
        return audio
    audio = audio.copy()
    ramp = np.linspace(0.0, 1.0, fade_len, dtype=np.float32)
    audio[:fade_len] *= ramp
    audio[-fade_len:] *= ramp[::-1]
    return audio


def _atomic_write_json(path: Path, data: dict) -> None:
    """Write JSON so readers only ever see the old file or the complete new one."""
    tmp = path.with_name(path.name + ".tmp")
    try:
        with open(tmp, "w") as f:
            json.dump(data, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


@dataclass
class VoiceProfile:
    id: str
    name: str
    ref_text: str
    created: float
    ref_wav: Path
    # Changes whenever the reference audio/text behind this id changes (delete +
    # recreate), never on rename. Empty only for a voice not yet migrated.
    revision: str = ""

    def to_public(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "ref_text": self.ref_text,
            "created": self.created,
            "revision": self.revision,
        }


class TTSEngine:
    def __init__(self, voices_dir: Path, model_repo: str = DEFAULT_MODEL):
        self.voices_dir = voices_dir
        self.voices_dir.mkdir(parents=True, exist_ok=True)
        self.model_repo = model_repo
        self._model = None
        self._lock = threading.Lock()
        self._synthesis_count = 0
        # Set by load()/switch_model() on failure so /health can show a real reason
        # instead of leaving the UI on an unexplained "loading model…" forever —
        # the initial load() call is fire-and-forget from main.py's lifespan, so its
        # exception is otherwise silently dropped.
        self.model_error: str | None = None
        self._download_lock = threading.Lock()
        # Set while a download is in flight so /health can report progress.
        self.download_state: dict | None = None

    # -- model ---------------------------------------------------------------

    def load(self) -> None:
        """Load the MLX model (idempotent). Takes a few seconds."""
        with self._lock:
            if self._model is not None:
                return
            try:
                self._load_locked()
                self.model_error = None
            except Exception as e:
                self.model_error = str(e)
                raise

    def switch_model(self, model_repo: str) -> None:
        """Swap to a different model repo, blocking until the new one is ready.

        Shares the synthesis lock so an in-flight /speak call finishes first
        and no request can run against a half-swapped model. Loads the new
        model before discarding the old one, so a failed switch (e.g. model
        not downloaded, offline) leaves the previous working model in place
        instead of killing the engine.
        """
        from mlx_audio.tts.utils import load_model

        with self._lock:
            if model_repo == self.model_repo and self._model is not None:
                return
            started = time.monotonic()
            new_model = load_model(model_repo)
            self._model = new_model
            log.info("model switched: %s in %.1fs", model_repo, time.monotonic() - started)
            self.model_repo = model_repo
            self.model_error = None

    def download_model(self, model_repo: str) -> None:
        """Fetch a model's weights into the local HF cache, then make it active.

        huggingface_hub reads HF_HUB_OFFLINE into a module constant once, at
        import time (main.py sets it before any HF import specifically so
        load() can't hang trying to phone home on flaky wifi). Downloading on
        demand needs to bypass that for the scope of this call.
        """
        from huggingface_hub import HfApi, constants, snapshot_download

        with self._download_lock:
            prev_offline = constants.HF_HUB_OFFLINE
            constants.HF_HUB_OFFLINE = False
            try:
                total = sum(
                    (s.size or 0)
                    for s in HfApi().model_info(model_repo, files_metadata=True).siblings
                )
                self.download_state = {"repo": model_repo, "total_bytes": total}
                snapshot_download(model_repo)
            finally:
                constants.HF_HUB_OFFLINE = prev_offline
                self.download_state = None
        self.switch_model(model_repo)

    def download_progress(self) -> dict | None:
        state = self.download_state
        if state is None:
            return None
        return {
            "repo": state["repo"],
            "downloaded_bytes": downloaded_bytes(state["repo"]),
            "total_bytes": state["total_bytes"],
        }

    def _load_locked(self) -> None:
        from mlx_audio.tts.utils import load_model

        started = time.monotonic()
        self._model = load_model(self.model_repo)
        log.info("model loaded: %s in %.1fs", self.model_repo, time.monotonic() - started)

    @property
    def loaded(self) -> bool:
        return self._model is not None

    def warm_up(self) -> None:
        """Run one tiny generation so first user request isn't slow."""
        voices = self.list_voices()
        if voices:
            self.synthesize("Ready.", voices[0].id, "en")

    # -- voice library -------------------------------------------------------

    def list_voices(self) -> list[VoiceProfile]:
        with self._lock:
            return self._list_voices_locked()

    def _list_voices_locked(self) -> list[VoiceProfile]:
        profiles = []
        for meta_path in sorted(self.voices_dir.glob("*/meta.json")):
            try:
                meta = json.loads(meta_path.read_text())
                profiles.append(
                    VoiceProfile(
                        id=meta["id"],
                        name=meta["name"],
                        ref_text=meta["ref_text"],
                        created=meta["created"],
                        ref_wav=meta_path.parent / "ref.wav",
                        revision=meta.get("revision", ""),
                    )
                )
            except (json.JSONDecodeError, KeyError, TypeError, AttributeError):
                continue
        return profiles

    def get_voice(self, voice_id: str) -> VoiceProfile | None:
        with self._lock:
            return self._get_voice_locked(voice_id)

    def _get_voice_locked(self, voice_id: str) -> VoiceProfile | None:
        for p in self._list_voices_locked():
            if p.id == voice_id:
                return p
        return None

    def migrate_voice_revisions(self) -> None:
        """Give every voice saved before revisions existed one. Idempotent."""
        with self._lock:
            for meta_path in sorted(self.voices_dir.glob("*/meta.json")):
                try:
                    meta = json.loads(meta_path.read_text())
                except (OSError, json.JSONDecodeError):
                    continue
                if not isinstance(meta, dict) or meta.get("revision"):
                    continue
                meta["revision"] = uuid.uuid4().hex
                _atomic_write_json(meta_path, meta)

    # Registering a voice is two calls so ffmpeg never runs while holding the lock:
    # convert_reference_audio() (any thread), then commit_voice() (on _speak_executor).

    def convert_reference_audio(self, audio_path: Path) -> Path:
        """Extract the audio track of any audio or video file (wav/mp3/m4a/mp4/mov/...)
        to 24 kHz mono 16-bit WAV in a new temporary directory.

        Takes no lock, so it can run in any thread. Returns the staged directory,
        which holds ref.wav; the caller removes it once commit_voice() is done.
        """
        staged = Path(tempfile.mkdtemp(prefix="voice-"))
        try:
            subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error",
                 "-i", str(audio_path),
                 "-vn", "-acodec", "pcm_s16le", "-ar", "24000", "-ac", "1",
                 str(staged / "ref.wav")],
                check=True,
                capture_output=True,
            )
        except BaseException:
            shutil.rmtree(staged, ignore_errors=True)
            raise
        return staged

    def commit_voice(self, name: str, ref_text: str, staged_dir: Path) -> VoiceProfile:
        """Move a staged ref.wav into the library under a fresh id and revision.

        Runs on _speak_executor under the lock, so it can't race a generation
        reading the same voice.
        """
        with self._lock:
            voice_id = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "voice"
            # A directory without meta.json (e.g. an interrupted create) still blocks the id.
            if (self.voices_dir / voice_id).exists():
                voice_id = f"{voice_id}-{uuid.uuid4().hex[:6]}"
            vdir = self.voices_dir / voice_id
            vdir.mkdir(parents=True)
            ref_wav = vdir / "ref.wav"
            shutil.move(str(staged_dir / "ref.wav"), ref_wav)  # staged dir may be on another volume
            meta = {
                "id": voice_id,
                "name": name,
                "ref_text": ref_text,
                "created": time.time(),
                "revision": uuid.uuid4().hex,
            }
            _atomic_write_json(vdir / "meta.json", meta)
            return VoiceProfile(ref_wav=ref_wav, **meta)

    def rename_voice(self, voice_id: str, name: str) -> VoiceProfile | None:
        """Change a voice's display name; its id, directory and revision stay the same."""
        with self._lock:
            meta_path = self.voices_dir / voice_id / "meta.json"
            if not meta_path.exists():
                return None
            meta = json.loads(meta_path.read_text())
            meta["name"] = name
            _atomic_write_json(meta_path, meta)
            return self._get_voice_locked(voice_id)

    def voice_exists_unlocked(self, voice_id: str) -> bool:
        """Lock-free hint for a quick 404 from async code. Never authoritative: the
        voice is looked up again under the lock right before generation."""
        return (self.voices_dir / voice_id / "meta.json").is_file()

    def delete_voice(self, voice_id: str) -> bool:
        with self._lock:
            vdir = self.voices_dir / voice_id
            if not (vdir / "meta.json").exists():
                return False
            for f in vdir.iterdir():
                f.unlink()
            vdir.rmdir()
            return True

    # -- synthesis -----------------------------------------------------------

    def synthesize(
        self,
        text: str,
        voice_id: str,
        language: str = "auto",
        temperature: float = DEFAULT_TEMPERATURE,
    ) -> tuple[np.ndarray, int]:
        """Generate speech for one text chunk. Returns (float32 audio, sample_rate).

        Legacy entry point (voice preview, warm-up); /speak uses synthesize_request().
        """
        audio, sr, _ = self.synthesize_request(
            text, voice_id, language, resolve_profile(None, temperature)
        )
        return audio, sr

    def synthesize_request(
        self,
        text: str,
        voice_id: str,
        language: str,
        params: GenerationParams,
        expected=None,
    ) -> tuple[np.ndarray, int, "SynthesisIdentity | None"]:
        """Generate one complete section. Returns (float32 audio, sample_rate, identity).

        Must run on _speak_executor. Raises IdentityMismatch before generating if the
        model or voice no longer matches `expected`. identity is None for legacy
        (profile-less) requests, which carry no identity header.
        """
        if self._model is None:
            raise RuntimeError("model not loaded")
        if language not in SUPPORTED_LANGS:
            language = "auto"

        with self._lock:
            voice = self._get_voice_locked(voice_id)
            if voice is None:
                raise KeyError(f"unknown voice: {voice_id}")
            identity = self._check_identity_locked(voice, language, params, expected)
            started = time.monotonic()
            segments = list(
                self._model.generate(
                    text=text,
                    lang_code=language,
                    ref_audio=str(voice.ref_wav),
                    ref_text=voice.ref_text,
                    **params.model_kwargs(),
                )
            )
            if not segments:
                raise RuntimeError("model produced no audio")
            sr = segments[0].sample_rate

            # Copy all numpy arrays to CPU memory while still holding the lock.
            # This is critical — without it, intermediate MLX tensors pile up in GPU/executor
            # memory because MPS doesn't release them immediately after generation completes.
            cpu_audio = [np.array(s.audio, dtype=np.float32, copy=True) for s in segments]
            del segments  # free MLX tensor references while lock still held

        audio = np.concatenate(cpu_audio).astype(np.float32)
        audio = _normalize_loudness(audio, TARGET_DBFS)
        audio = _apply_fade(audio, sr, FADE_SECONDS)
        log.info(
            "section: %d chars -> %.1fs audio in %.1fs",
            len(text), audio.shape[0] / sr, time.monotonic() - started,
        )

        # Clear MPS memory pool between synthesis calls. MLX keeps freed blocks in its internal
        # memory pool and doesn't release them back to macOS until forced, which causes progressive
        # slowdown after ~4 sequential synthesis calls as intermediate tensors pile up before any
        # can be fully reclaimed by the OS.
        time.sleep(0.1)  # allow MPS scheduler to flush pending operations
        self._release_mlx_memory()

        return audio, sr, identity

    def _check_identity_locked(
        self,
        voice: VoiceProfile,
        language: str,
        params: GenerationParams,
        expected: ExpectedIdentity | None,
    ) -> SynthesisIdentity | None:
        """The real model/voice identity check. Caller holds self._lock, on the same
        thread as switch_model, so nothing can change between this and generation."""
        if expected is not None:
            if expected.model_repository != self.model_repo:
                raise IdentityMismatch("model")
            if expected.voice_revision is not None and expected.voice_revision != voice.revision:
                raise IdentityMismatch("voice")
        if params.profile_id is None:
            return None  # legacy responses carry no identity header
        return SynthesisIdentity(
            language=language,
            model_repository=self.model_repo,
            profile_id=params.profile_id,
            voice_id=voice.id,
            voice_revision=voice.revision,
        )

    def stream_synthesize(self, text, voice_id, language, params, sink, stop, on_started,
                          *, expected=None) -> None:
        """Stream one section. MUST run on _speak_executor (golden rule 1).

        sink.put(pcm) -> bool hands a packet to the event loop and returns False once the
        stream was stopped. stop is a threading.Event. on_started(StreamStart) is called
        exactly once, before the first packet.
        """
        if self._model is None:
            raise RuntimeError("model not loaded")
        with self._lock:  # held for the whole stream (Design §5.4)
            if stop.is_set():
                return  # cancelled while queued behind another stream: skip prefill entirely
            voice = self._get_voice_locked(voice_id)
            if voice is None:
                raise KeyError(f"unknown voice: {voice_id}")
            # Step 6 adds the expected-identity check here, still under the lock.
            gen = self._model.generate(
                text=text, lang_code=language,
                ref_audio=str(voice.ref_wav), ref_text=voice.ref_text,
                stream=True, streaming_interval=params.streaming_interval,
                **params.model_kwargs(),
            )
            started = time.monotonic()
            samples = 0
            try:
                on_started(StreamStart(sample_rate=self._model.sample_rate))
                for result in gen:
                    if stop.is_set():
                        break
                    # (Codex note) copy into CPU-owned memory while the lock is held
                    pcm = np.array(result.audio, dtype=np.float32, copy=True)
                    del result
                    samples += pcm.shape[0]
                    if not sink.put(pcm):
                        break
            finally:
                log.info(
                    "stream section: %d chars -> %.1fs audio in %.1fs%s",
                    len(text), samples / self._model.sample_rate, time.monotonic() - started,
                    " (stopped)" if stop.is_set() else "",
                )
                gen.close()  # no-op if finished; runs the library's cleanup if we stopped early
                decoder = getattr(getattr(self._model, "speech_tokenizer", None), "decoder", None)
                if decoder is not None and hasattr(decoder, "reset_streaming_state"):
                    decoder.reset_streaming_state()  # the library skips this on early close
                self._release_mlx_memory()

    def _release_mlx_memory(self) -> None:
        import gc
        import mlx.core as mx
        gc.collect()
        # Peak covers everything since the last release, i.e. the section just
        # generated (the lock serializes sections). Cache is what clear_cache frees.
        log.info(
            "mlx memory: peak %.2f GB, cache %.2f GB, active %.2f GB",
            mx.get_peak_memory() / 1e9, mx.get_cache_memory() / 1e9,
            mx.get_active_memory() / 1e9,
        )
        mx.clear_cache()
        mx.reset_peak_memory()
