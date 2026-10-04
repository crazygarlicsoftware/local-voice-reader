---
type: bundle-index
---
# knowledge/ — OKF memory bundle

This directory is the durable memory of the sdlc_ai system, stored as
[Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md)
(OKF): one concept per markdown file, a mandatory `type:` frontmatter field,
relationships expressed as plain markdown links — no database; `grep` and a
text editor are the query tools.

## Bundle contents
- `gates/`       — `type: gate-record` (stage gate decisions)
- `decisions/`   — `type: decision`
- `constraints/` — `type: constraint`
- `preferences/` — `type: preference`
- `lessons/`     — `type: lesson`
- `journal/`     — `type: journal-entry`

See `log.md` for update history. The only exception to "everything durable
lives here as OKF" is `artifacts/run.json`, which is machine run *state*,
not knowledge.
