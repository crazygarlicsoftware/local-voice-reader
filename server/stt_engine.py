"""Speech-to-text engine: wraps mlx-audio Whisper for transcribing reference
clips in Voice Studio (so users don't have to type the transcript by hand).

Loaded lazily on first use — most sessions create at most a few voices, so
there's no reason to hold this model resident from startup like the TTS one.
"""

from __future__ import annotations

import threading

DEFAULT_MODEL = "mlx-community/whisper-large-v3-turbo-asr-fp16"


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
        with self._lock:
            result = self._model.generate(audio_path, language=language)
        return result.text.strip()
