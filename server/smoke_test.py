"""M0 smoke test: verify Qwen3-TTS voice clone works on this machine (MPS).

Loads the local 0.6B-Base model, clones a voice from Qwen's sample clip,
and reports timing (real-time factor) to decide default model + lookahead.

Usage: .venv/bin/python smoke_test.py [--model 1.7B]
"""

import argparse
import os
import sys
import time
from pathlib import Path

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

import soundfile as sf
import torch
from qwen_tts import Qwen3TTSModel

MODELS_DIR = os.environ.get("QWEN_TTS_MODELS_DIR", str(Path.home() / "ComfyUI" / "models" / "qwen-tts"))

REF_AUDIO = "https://qianwen-res.oss-cn-beijing.aliyuncs.com/Qwen3-TTS-Repo/clone.wav"
REF_TEXT = (
    "Okay. Yeah. I resent you. I love you. I respect you. "
    "But you know what? You blew it! And thanks to you."
)
TEST_TEXT = (
    "This is a smoke test for the Reader application. "
    "If you can hear this sentence clearly, voice cloning works on this machine."
)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="0.6B", choices=["0.6B", "1.7B"])
    args = parser.parse_args()

    model_path = f"{MODELS_DIR}/Qwen3-TTS-12Hz-{args.model}-Base"
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    print(f"model:  {model_path}")
    print(f"device: {device}")

    t0 = time.perf_counter()
    model = Qwen3TTSModel.from_pretrained(
        model_path,
        device_map=device,
        dtype=torch.bfloat16,
    )
    t_load = time.perf_counter() - t0
    print(f"load:   {t_load:.1f}s")

    t0 = time.perf_counter()
    prompt = model.create_voice_clone_prompt(ref_audio=REF_AUDIO, ref_text=REF_TEXT)
    t_prompt = time.perf_counter() - t0
    print(f"prompt: {t_prompt:.1f}s")

    t0 = time.perf_counter()
    wavs, sr = model.generate_voice_clone(
        text=TEST_TEXT,
        language="English",
        voice_clone_prompt=prompt,
    )
    t_gen = time.perf_counter() - t0

    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "smoke_out.wav")
    sf.write(out, wavs[0], sr)
    audio_s = len(wavs[0]) / sr
    print(f"gen:    {t_gen:.1f}s for {audio_s:.1f}s audio  (RTF {t_gen / audio_s:.2f}x)")
    print(f"wrote:  {out}")

    if t_gen / audio_s > 1.0:
        print("note: slower than real-time; lookahead buffering required (planned).")
    sys.exit(0)


if __name__ == "__main__":
    main()
