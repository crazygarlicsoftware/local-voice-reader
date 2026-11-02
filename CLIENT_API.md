# Reader TTS API

Client integration contract for calling the Reader TTS sidecar from another
device on your network.

## Enable LAN access

Remote access is off by default. On the Mac running Reader:

1. Open **Settings** in the top bar and turn on **Allow access from local
   network**. Reader restarts its service; wait for **Listening on LAN**.
2. The panel lists every URL other devices can use, one per network interface
   (`http://<host-ip>:8865`). Reader listens on all IPv4 interfaces, including
   VPNs and secondary adapters. Addresses can change when the Mac reconnects;
   check the panel again if a client can't connect.
3. Decide whether clients need a key. **Require token** (under the LAN toggle)
   is **off by default**: any device on your network can then call every
   route (including voice, model, and transcription administration) without a
   key, and Settings shows a warning saying so. Turn **Require token** on to
   make every remote request send the access token and to restrict remote
   callers to `GET /health`, `GET /voices`, and `POST /speak`. Then click **Copy token** to put it on the clipboard and give
   it to the client over a secure channel. The token is 43 characters
   (256 random bits). Reader never displays it. **Copy token** and
   **Regenerate token** only appear while **Require token** is on.
4. The **Voice IDs** section lists each installed voice's `id` (selectable).
   Authenticated remote clients can also discover them with `GET /voices`.

**Trusted networks only.** The service speaks plain HTTP: the text you send,
the audio returned, and the access token are not encrypted in transit.

**Regenerate token** (in Settings) replaces the token. Every client using the
old token stops working until it gets the new one. Turning LAN access off, or
turning **Require token** off, keeps the token, so turning either back on
doesn't break configured clients. That includes a token the system keychain
can't read right now: with **Require token** off it is kept as stored. Turning
**Require token** on creates a token if none exists yet (or none is readable).
Changing it while the service runs on the LAN restarts the service. If the
running service doesn't match the saved setting, Settings shows a notice.

## Connection

- Base URL: `http://<host-ip>:8865` — use an address shown in Settings.
- Authentication: only when **Require token** is on, send `X-API-Key: <TOKEN>`
  on **every** request, including `/health`. With it off (the default) no key
  is needed and any `X-API-Key` header is ignored. Clients that always send
  the header work either way. `GET /health` reports `"auth_required": true`
  or `false` (never the key itself); it is `false` only when the service is on
  the LAN with **Require token** off.
- Remote scope with **Require token** on: only `GET /health`, read-only
  `GET /voices`, and `POST /speak` are available remotely. Voice mutations,
  models, transcription, `/docs`, and `/openapi.json` return `403` even with a
  valid token. Paths must match exactly: `/speak/` (trailing slash) is rejected.
- Remote scope with **Require token** off: every route (any method,
  including WebSockets) is open to remote callers. There is no route
  restriction.
- Responses from `/speak` contain raw audio bytes, not JSON.

## Check service status

```http
GET /health
X-API-Key: <TOKEN>
```

(Omit `X-API-Key` when **Require token** is off. The same applies to every
example below.)

Example response (remote callers):

```json
{
  "status": "ok",
  "network_mode": "lan",
  "auth_required": false,
  "model_size": "0.6B",
  "model_choices": ["0.6B", "1.7B"],
  "model_loaded": true,
  "model_downloaded": true,
  "model_error": null,
  "download_progress": null,
  "stt_model": "...",
  "stt_loaded": false
}
```

Wait until `model_loaded` is `true` before requesting speech. Remote responses
are redacted, because these can contain local filesystem paths:

- `model` and `instance_id` are omitted.
- `model_size` is a built-in size (such as `0.6B`) or `"custom"` for a model
  loaded from a local folder.
- `model_error` is `null`, or the fixed string `"model failed to load"`; the
  detailed error is only shown on the Mac running Reader.

```bash
curl -H "X-API-Key: <TOKEN>" "http://<host-ip>:8865/health"
```

## Generate speech

```http
POST /speak
Content-Type: application/json
X-API-Key: <TOKEN>
```

Request body:

```json
{
  "text": "Text to read aloud.",
  "voice_id": "VOICE_ID",
  "language": "en",
  "format": "opus"
}
```

Fields:

| Field | Required | Description |
| --- | --- | --- |
| `text` | Yes | Non-empty text to synthesize; at most 4,000 characters for remote callers. |
| `voice_id` | Yes | A voice ID copied from Reader's Settings → Voice IDs. |
| `language` | No | Defaults to `auto`. |
| `format` | No | `wav` (default) or `opus`. Use `opus` over the LAN. |
| `priority` | No | Ignored for remote callers (always `background`). |

Supported languages are `auto`, `en`, `zh`, `ja`, `ko`, `de`, `fr`, `ru`,
`pt`, `es`, and `it`.

### Remote limits

These apply only to callers on other devices; Reader's own app is unaffected.

- **Body size:** the request body may be at most 256 KiB (262,144 bytes),
  whether or not `Content-Length` is sent; larger bodies get `413`. A
  duplicate or non-numeric `Content-Length` gets `400`. The whole body must
  arrive within 10 seconds of the request being accepted; a slower body gets
  `408` and the connection is closed.
- **Text length:** at most 4,000 characters of `text`; longer gets `413`
  (`detail.code` = `text_too_long`). Split long documents into sections of a
  few paragraphs and request them one after another.
- **Priority:** remote requests always run at `background` priority, so they
  wait while Reader is reading on screen. `priority` is accepted but ignored.
- **No identity pinning:** `profile`, `expected_model`, and
  `expected_voice_revision` are rejected with `400`
  (`detail.code` = `remote_identity_unsupported`), whatever their values.
  Use the legacy request (text, voice, language, format) only. Remote
  responses never include the `X-Reader-Synthesis-Identity` header.
- **Voice ID format:** 1–128 characters of `A-Z a-z 0-9 . _ -`, not starting
  with `.` and never containing `..`. Anything else (path separators,
  absolute paths, NUL) gets `422` without touching the voice library.
- **Concurrency:** at most 8 remote requests in flight at once across all
  devices, at most 2 per device (IPv4 address, or IPv6 `/64` prefix), and at
  most 2 `POST /speak` requests in flight across all devices. More get `503`
  with a `Retry-After` header (seconds); wait and retry. Reader's own app is never
  counted against these limits. Idle keep-alive connections are closed after
  5 seconds.

A successful response is:

- `200 OK`
- `Content-Type: audio/ogg` when `format` is `opus`
- `Content-Type: audio/wav` when `format` is `wav`
- Raw audio bytes in the response body

### curl example

```bash
curl \
  -X POST \
  "http://<host-ip>:8865/speak" \
  -H "X-API-Key: <TOKEN>" \
  -H "Content-Type: application/json" \
  --data '{
    "text": "Hello from Reader.",
    "voice_id": "VOICE_ID",
    "language": "en",
    "format": "opus"
  }' \
  --output speech.ogg
```

### JavaScript example (Node or another server-side client)

```js
const baseUrl = "http://<host-ip>:8865"; // from Reader's Settings
const token = process.env.READER_TOKEN; // from Settings → Copy token
const voiceId = process.env.READER_VOICE_ID; // from Settings → Voice IDs

const health = await fetch(`${baseUrl}/health`, {
  headers: { "X-API-Key": token }
});
if (!health.ok) throw new Error(`${health.status}: ${await health.text()}`);
if (!(await health.json()).model_loaded) throw new Error("model still loading");

const speech = await fetch(`${baseUrl}/speak`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-API-Key": token },
  body: JSON.stringify({
    text: "Hello from Reader.",
    voice_id: voiceId,
    language: "en",
    format: "opus"
  })
});
if (!speech.ok) throw new Error(`${speech.status}: ${await speech.text()}`);

const audio = Buffer.from(await speech.arrayBuffer()); // Ogg/Opus bytes
```

Browser pages on other origins can't use the API: Reader only sends CORS
headers for its own app window.

## Errors

- `400 Bad Request`: empty text, identity-pinning fields sent remotely, a
  duplicate or non-numeric `Content-Length`, or another invalid request
- `401 Unauthorized`: LAN access and **Require token** are on, but
  `X-API-Key` is missing or wrong (never returned while **Require token** is off)
- `403 Forbidden`: with **Require token** on, a valid token was sent for a
  route that isn't available remotely (anything other than `GET /health`,
  `GET /voices`, and `POST /speak`); or, as
  defense in depth, a remote request reached a service that has no token
  configured (see below)
- `404 Not Found`: unknown voice
- `408 Request Timeout`: a remote request body took longer than 10 seconds
- `413 Content Too Large`: body over 256 KiB or remote text over 4,000 characters
- `503 Service Unavailable`: TTS model is still loading, or the remote
  concurrency limit was reached (honor `Retry-After`)

FastAPI validation errors (including an invalid `voice_id`, or a `format`
other than `wav` / `opus`) use status `422` and return a JSON `detail` field.

When LAN access and **Require token** are on, the token is checked before the
route, so a request without a valid token gets `401` whatever path it asks
for. With **Require token** off there is no key check and no route
restriction: every route answers. The remote limits above still apply. When LAN access is
off, the service listens on `127.0.0.1` only, so connections from other
devices are refused by the operating system and get no HTTP response at all.
If a remote request ever does reach a service without a configured token, it
gets `403` before any token check (defense in depth).

## Environment-managed mode (developers)

The legacy variables still work and take precedence over the Settings toggle.
When either is set, Settings shows the mode as managed by the environment and
its controls are disabled:

- `READER_HOST=0.0.0.0` requires `READER_API_KEY` of at least 32 characters;
  otherwise Reader refuses to start its service. This path always requires
  the key; **Require token** doesn't apply to it.
- `READER_HOST=127.0.0.1`, or `READER_API_KEY` without `READER_HOST`, means
  loopback only.
- Any other `READER_HOST` value is an error (no service starts).

```bash
# From app/. Generate a strong key; never use a placeholder.
READER_HOST=0.0.0.0 READER_API_KEY="$(openssl rand -base64 32)" npm run dev
```

**Breaking change:** the key no longer grants remote voice or model
administration. Remote callers get only `GET /health`, read-only `GET /voices`,
and `POST /speak`, the same as with the Settings toggle and **Require token** on.

### Running the sidecar directly

`server/main.py` reads `READER_REQUIRE_API_KEY` (`1` or `0`). Unset means `1`,
so a standalone or legacy launch with `READER_NETWORK_MODE=lan` still needs
`READER_API_KEY` (at least 32 characters). With `0` in LAN mode, remote
requests skip the key check, and `READER_API_KEY` is neither required nor
used, and the route allowlist doesn't apply: every route is open to remote
peers. The remote limits still apply. Any other
value stops the service from starting.
