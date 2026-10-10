# Local Voice Reader

Local text-to-speech reading app. Paste text or open a Markdown/text file and it
reads aloud in a custom voice cloned from a short audio snippet — fully on-device,
no cloud calls. The TTS/STT backend today is Qwen3-TTS + Whisper running on MLX
(Apple Silicon); GGUF support is planned as an additional backend (see Stack), so
the app isn't meant to stay MLX-only long-term.

**Platform: macOS (Apple Silicon) only, tested.** The TTS/STT stack (MLX) and
voice-file conversion (`afconvert`, a macOS system tool) are both macOS-specific
today — Windows and Linux are untested and not currently supported.

## Run (dev)

```bash
cd app
npm run dev
```

That's it — the Electron main process auto-spawns the Python TTS sidecar
(`server/.venv/bin/uvicorn main:app --port 8865`) and waits for the model to load
(green "ready" dot, ~15 s first time).

To run the sidecar manually instead (e.g. to watch its logs):

```bash
cd server
.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8865
```

The app reuses an already-running sidecar rather than spawning a second one.

### LAN access (e.g. for a remote worker to call `/speak`)

By default the sidecar binds to loopback only. Set `READER_HOST=0.0.0.0` (and
`READER_API_KEY=<a secret>`, so remote callers must send a matching
`X-API-Key` header — every route except `/health` requires it once set)
before launching:

```bash
READER_HOST=0.0.0.0 READER_API_KEY=changeme npm run dev
```

`POST /speak` accepts `"format": "opus"` (alongside the default `"wav"`) —
transcodes via `ffmpeg`/`libopus` at 24kbps mono, ~8-10% of the WAV size,
worth using for anything sent over the network (e.g. to Discord) instead of
played back locally. Requires `ffmpeg` on `PATH` (`brew install ffmpeg`).

## Packaged build

`npm run build:mac` (in `app/`) bundles `server/` — code and its `.venv` —
into the packaged app via `extraResources` in `electron-builder.yml`, so the
built app auto-starts its own sidecar the same way `npm run dev` does. This
only works for building and running on this same Mac: the venv's `python3` is
a symlink to a uv-managed interpreter outside the project, so the packaged
app isn't portable to another machine as-is.

## Usage

- **Reader tab** — paste text/markdown or *Open .md / .txt…*, press play.
  Click any sentence to jump there, or click-drag the progress bar to scrub.
  Space = play/pause, ←/→ = skip chunk. Speed (0.5–2×, pitch-preserving) and
  volume in the transport bar; **✕** next to the chunk counter clears the
  current document (and the draft text) to start over.
- **Export narration** — open a document (or paste text and press *Read this*),
  select a voice, then click **Export M4A…** and choose a save location. Exports
  every section from the beginning using the selected language and playback
  speed, even if playback is paused or partway through. Progress and cancellation
  are available; playback pauses during export. The file is saved only after all
  sections and encoding succeed. The output is compressed 64 kbps mono AAC
  (about 29 MB per hour) in an M4A container. Requires `ffmpeg` on `PATH`
  (`brew install ffmpeg`). Playback volume does not affect the exported audio.
- **Voices tab** — create a cloned voice, two ways:
  1. **Upload a recording** — *Choose audio file…* (wav/mp3/m4a/aac/flac/ogg).
  2. **Record live in-app** — *● Record mic* to start, *■ Stop recording* to
     finish (3–15 s of clean speech works best either way).

     Either way: the transcript is auto-filled via speech-to-text (Whisper —
     runs locally, works reliably on clean 3–15 s clips) — check it over, fix
     anything it missed (or hit *↻ re-transcribe*), give it a name, then
     *Create voice*. A preview plays before you rely on it. Voices persist in
     `Library/Application Support/Reader/voices/` under your home directory.

## Model management

The topbar has a model-size dropdown (0.6B / 1.7B) plus a *Browse…* button:

- Picking a size that isn't downloaded yet shows a banner with a **Download
  model** button (live progress, real byte counts) instead of hanging silently.
- *Browse…* opens a native folder picker to point at a model you've already
  downloaded elsewhere on disk — no re-download, mlx-audio loads local paths
  directly.
- Whichever model you last used (built-in size or custom path) is remembered
  across restarts, in `Library/Application Support/Reader/settings.json`
  under your home directory.

## Stack

- Electron + electron-vite + React (app/)
- Python 3.12 FastAPI sidecar (server/, uv-managed venv)
- TTS: `mlx-audio` running Qwen3-TTS, MLX 8-bit quantized —
  `mlx-community/Qwen3-TTS-12Hz-0.6B-Base-8bit` (default, ~0.7× real-time on
  Apple Silicon) or `...-1.7B-Base-8bit`; weights cached under the standard
  Hugging Face cache directory (`.cache/huggingface` in your home directory)
- STT: `mlx-audio` running `mlx-community/whisper-large-v3-turbo-asr-fp16`
  (lazy-loaded on first use, ~1–2s per clip once warm)
- GGUF backend: not yet implemented (TODO in `server/tts_engine.py`) —
  MLX is the only working path today, kept as a separate concern from the
  app's model-selection UI so a second backend can slot in later

## E2E check

```bash
cd app && npm run typecheck
node drive.mjs   # playwright-driven: loads text, plays, screenshots to /tmp/shots
```

Note: `drive.mjs` unsets `ELECTRON_RUN_AS_NODE`, which IDE-embedded shells may set.

## Server smoke tests

```bash
cd server
.venv/bin/python smoke_test.py          # PyTorch/MPS baseline (slow, reference only)
curl http://127.0.0.1:8865/health       # sidecar + model status
```

## License

MIT — see [LICENSE](LICENSE). Third-party dependencies and models (Qwen3-TTS,
Whisper, Electron, React, FastAPI, etc.) keep their own licenses regardless —
all permissive (MIT/Apache-2.0/BSD/ISC), none copyleft.
