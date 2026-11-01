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
(`python3 -m uvicorn main:app --host 127.0.0.1 --port 8865 --no-proxy-headers`)
and waits for the model to load (green "ready" dot, ~15 s first time). The
sidecar writes its log to `server/logs/` in dev (`~/Library/Logs/` when packaged).

The app only uses a sidecar it spawned itself. If another process (for example
a manually started `uvicorn`) already holds port 8865, Reader does not reuse or
kill it: Settings reports the conflict, and Reader starts its own sidecar
automatically once the port is free. Each launch gives its sidecar a secret
that the app window's requests carry; a manually started server doesn't have
it, so the app window can't use one.

Running the server by hand still works for scripts and `curl` on the same Mac:

```bash
cd server
.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8865 --no-proxy-headers
```

Local requests are allowed without a token when they come from a
non-browser client (no `Origin`, no cross-site `Sec-Fetch-Site`) and use a
loopback `Host` (`127.0.0.1:8865`, `localhost:8865`, or `[::1]:8865`). Requests
from browser pages are rejected, so websites you open can't reach the service.

### LAN access (e.g. for a remote worker to call `/speak`)

Off by default. Open **Settings** in the top bar and turn on **Allow access
from local network**:

- Reader restarts its sidecar on `0.0.0.0:8865`, which is every IPv4
  interface (VPNs included), and shows **Listening on LAN** only after it
  confirms the new process runs in that mode. Settings lists each interface's
  URL.
- The first time you turn it on, Reader generates a 256-bit access token and
  stores it encrypted with the macOS keychain (Electron `safeStorage`) in
  `lan-access.json` under the app's user-data folder. The plaintext token is
  never written to disk or shown in the window. **Copy token** puts it on the
  clipboard; **Regenerate token** replaces it, and existing clients stop
  working. Turning LAN access off keeps the token for next time.
- Remote callers must send `X-API-Key: <token>` on every request, including
  `/health`, and can only call `GET /health` and `POST /speak`. Every other
  route returns 403 remotely. Settings lists the voice IDs that `/speak`
  needs. See [CLIENT_API.md](CLIENT_API.md).
- **Trusted networks only:** plain HTTP does not encrypt text, audio, or the
  token.
- You can't change the setting while narration exports are running. Changing
  it stops playback, because the service restarts.
- If secure storage is unavailable or the settings file is corrupt, Reader
  starts local-only and Settings explains why. LAN access is never on without a
  usable token.

Legacy environment configuration still works and overrides the Settings
toggle, which then shows the mode as environment-managed:
`READER_HOST=0.0.0.0` requires `READER_API_KEY` of at least 32 characters
(otherwise no sidecar starts), and `READER_HOST=127.0.0.1` or a key alone
means loopback only. Remote callers have the same limited routes either way:
the key no longer grants remote voice or model administration.

```bash
READER_HOST=0.0.0.0 READER_API_KEY="$(openssl rand -base64 32)" npm run dev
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

     Each voice is a folder there whose `meta.json` `id` is its folder name.
     Voices created in the app always get a valid id. If you add a voice folder
     by hand, its id must be 1–128 characters of `A-Z a-z 0-9 . _ -`, must not
     start with `.`, and must not contain `..` (no spaces or slashes).
     Voices with any other id are left out of the voice list (logged at DEBUG)
     because `/speak` would reject them.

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
