"""Speech-to-text engine: wraps mlx-audio Whisper for transcribing reference
clips in Voice Studio (so users don't have to type the transcript by hand).

Loaded lazily on first use — most sessions create at most a few voices, so
there's no reason to hold this model resident from startup like the TTS one.
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

DEFAULT_MODEL = "mlx-community/whisper-large-v3-turbo-asr-fp16"

_VIDEO_EXTENSIONS = {".mp4", ".mov", ".avi", ".mkv", ".webm", ".flv", ".wmv", ".m4v"}


def _is_video(path: Path) -> bool:
    return path.suffix.lower() in _VIDEO_EXTENSIONS


def _extract_audio(video_path: Path) -> Path:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise RuntimeError("ffmpeg not found on PATH — required for video audio extraction")
    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
    tmp.close()
    tmp_path = Path(tmp.name)
    subprocess.run(
        # -y: the temp file already exists (NamedTemporaryFile created it);
        # without it ffmpeg refuses to overwrite yet still exits 0.
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
         "-i", str(video_path),
         "-vn", "-acodec", "pcm_s16le", "-ar", "16000", "-ac", "1",
         str(tmp_path)],
        check=True,
        capture_output=True,
    )
    return tmp_path


class STTEngine:
    def __init__(self, model_repo: str = DEFAULT_MODEL):
        self.model_repo = model_repo
        self._model = None
        self._lock = threading.Lock()

    @property
    def loaded(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        with self._lock:
            if self._model is None:
                from mlx_audio.stt.utils import load_model

                self._model = load_model(self.model_repo)

    def transcribe(self, audio_path: str, language: str | None = None) -> str:
        self.load()
        path = Path(audio_path)
        cleanup: Path | None = None
        try:
            if _is_video(path):
                cleanup = _extract_audio(path)
                audio_file: str = str(cleanup)
            else:
                audio_file = audio_path
            with self._lock:
                result = self._model.generate(audio_file, language=language)
            return result.text.strip()
        finally:
            if cleanup is not None:
                cleanup.unlink(missing_ok=True)
