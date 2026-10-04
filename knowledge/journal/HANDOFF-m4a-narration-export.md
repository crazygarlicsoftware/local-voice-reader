---
type: journal-entry
title: "Handoff — full-document M4A narration export"
timestamp: 2026-10-04T00:00:00-07:00
status: verified
---

# Handoff — finish and verify M4A narration export

## User request

Add a way to open or paste a Markdown document, read the entire document with
the selected cloned voice, and save the complete narration as an M4A file.

## Current state

The feature is implemented but needs final integration-test/debug and a manual
Electron smoke test before it should be called complete.

`cd app && npm run typecheck` passes as of this handoff.

Do not discard or rewrite the existing dirty worktree. It contains substantial
pre-existing user work, including changes to `README.md`, `app/package.json`,
`app/src/main/index.ts`, `server/main.py`, `server/stt_engine.py`, and
`server/tts_engine.py`. The M4A work intentionally touches some of the same
files, so isolate edits by inspecting diffs rather than reverting whole files.

## M4A implementation added

- `app/src/main/narrationExport.ts`
  - validates the export request;
  - checks for `ffmpeg` before starting synthesis;
  - calls the local `/speak` endpoint sequentially for every document chunk;
  - writes WAV chunks into a temporary directory beside the chosen destination;
  - concatenates them in document order and encodes compressed 64 kbps mono AAC
    in an M4A container (about 29 MB per hour);
  - applies the selected playback speed with `atempo`;
  - publishes the final file only after successful encoding;
  - removes temporary files on success, failure, or cancellation;
  - preserves an existing destination when export fails or is cancelled.
- `app/src/shared/narrationExport.ts` defines typed IPC requests, results, and
  progress events.
- `app/src/main/index.ts` adds save-dialog, export, progress, and cancellation
  IPC handling. It forwards `READER_API_KEY` when configured.
- `app/src/preload/index.ts` exposes the export IPC methods to the renderer.
- `app/src/renderer/src/hooks/useNarrationExport.ts` owns renderer export state.
- `app/src/renderer/src/App.tsx` adds **Export M4A…**, progress, success/error
  reporting, and cancellation. It pauses playback and locks document/voice/model
  controls while exporting.
- `app/src/renderer/src/components/Transport.tsx` supports locking reset and
  playback-speed controls during an export.
- `app/src/renderer/src/hooks/usePlayer.ts` now synchronously clears the live
  playing flag when paused and stops queued prefetch after pause. This prevents
  playback prefetch from competing with full-document export.
- `app/src/renderer/src/assets/main.css` styles the export status UI.
- `README.md` documents M4A export and its `ffmpeg` requirement.

The export uses the selected voice, language, and playback speed. Playback
volume intentionally does not affect the saved file.

## Verification still needed

Integration coverage was added at `app/tests/narrationExport.test.mjs` and the
script `npm run test:export` was added to `app/package.json`. The tests cover:

- every chunk sent in order with the selected voice/language;
- a valid compressed mono AAC/M4A result at no more than 70 kbps, with
  speed-adjusted duration;
- distinct generated tones remaining in source order;
- cleanup and preservation of an existing destination on synthesis failure;
- cancellation during synthesis and encoding;
- missing `ffmpeg`;
- invalid audio/encoding failure.

On the current host, running the test suite under Homebrew Node `v25.2.1`
crashed inside Node with:

```
Assertion failed: (env_->execution_async_id()) == (0)
node::InternalCallbackScope::Close()
```

The crash occurred after the tests started, including when the TypeScript module
was transformed to ESM first. The implementation was subsequently changed to
cancel the encoder with an explicit `SIGTERM` rather than passing `signal` to
`child_process.spawn`, but Node 25 still crashed in the same internal callback
assertion. The available `node@24` Homebrew path also resolves to the Node 25.2.1
binary. Rerun the suite using a real Node 22 or 24 installation and isolate the
tests if it still fails there.

After automated tests pass:

1. Run `cd app && npm run typecheck` again.
2. Run the Electron app with a loaded voice and a short Markdown document.
3. Export at 1× and a non-1× speed.
4. Confirm the save dialog defaults to the document basename plus `.m4a`.
5. Play the output and confirm the first and last sections are present.
6. Start a longer export, cancel it, and confirm no partial file is published.
7. Check UI layout at the app's minimum window size.

## Review concerns

- Verify that `ffmpeg` and `ffprobe` are available in the intended packaged-app
  environment. The application adds `/opt/homebrew/bin` and `/usr/local/bin` to
  the encoder PATH, but `ffmpeg` is not bundled.
- The final `rename()` relies on normal macOS replacement behavior when the
  chosen destination already exists. Exercise that path manually.
- The tests use Vite's `transformWithEsbuild` to load the TypeScript module from
  a plain Node test. Keep this only if it is stable on the supported Node line.
- Prettier was launched just before interruption. Inspect the feature files and
  rerun formatting if necessary.

## Suggested continuation prompt

> Continue the M4A narration export from
> `knowledge/journal/HANDOFF-m4a-narration-export.md`. Preserve all unrelated
> dirty-worktree changes. Diagnose the Node 25 integration-test crash, get
> `npm run test:export` and `npm run typecheck` passing, perform a short Electron
> smoke test, and fix any issues found. Do not revert whole files that contained
> pre-existing changes.

## Verification — 2026-10-04 06:00

- `npm run test:export` passes 6/6 on Node 22.22.3 and 10/10 repeated runs on
  Node 25.2.1; the earlier Node 25 crash no longer reproduces.
- `npm run typecheck` passes; feature files pass Prettier.
- Electron smoke test against the real sidecar (Cassandra voice): save dialog
  defaults to `<document basename>.m4a`; 1× and 1.5× exports produce AAC mono
  ~64 kbps; Whisper transcript of the 1× file contains the first through last
  sections in order; a missing `.m4a` extension is appended; cancelling leaves
  no temp folder and an existing file untouched; exporting over an existing file
  replaces it; voice/language/model/speed controls lock during export; layout is
  intact at the 800×560 minimum window size.
- Not checked: packaged-app `ffmpeg` availability. The dev app hung on quit when
  quit was triggered through the debugger, so this was not reproduced through a
  normal Cmd+Q.
