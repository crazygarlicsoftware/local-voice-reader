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
3. Click **Copy token** to put the access token on the clipboard, and give it
   to the client over a secure channel. The token is 43 characters
   (256 random bits). Reader never displays it.
4. The **Voice IDs** section lists each installed voice's `id` (selectable).
   Remote clients can't list voices themselves, so configure the client with
   one of these.

**Trusted networks only.** The service speaks plain HTTP: the text you send,
the audio returned, and the access token are not encrypted in transit.

**Regenerate token** (in Settings) replaces the token. Every client using the
old token stops working until it gets the new one. Turning LAN access off
keeps the token, so turning it back on doesn't break configured clients.

## Connection

- Base URL: `http://<host-ip>:8865` — use an address shown in Settings.
- Authentication: send `X-API-Key: <TOKEN>` on **every** request, including
  `/health`.
- Remote scope: only `GET /health` and `POST /speak` are available remotely.
  Every other route (voices, models, transcription, `/docs`, `/openapi.json`)
  returns `403` to remote callers, even with a valid token. Paths must match
  exactly: `/speak/` (trailing slash) is rejected.
- Responses from `/speak` contain raw audio bytes, not JSON.

## Check service status

```http
GET /health
X-API-Key: <TOKEN>
```

Example response (remote callers):

```json
{
  "status": "ok",
  "network_mode": "lan",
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
- `401 Unauthorized`: LAN access is enabled (a token is configured) but
  `X-API-Key` is missing or wrong
- `403 Forbidden`: a valid token was sent for a route that isn't available
  remotely (anything other than `GET /health` and `POST /speak`); or, as
  defense in depth, a remote request reached a service that has no token
  configured (see below)
- `404 Not Found`: unknown voice
- `408 Request Timeout`: a remote request body took longer than 10 seconds
- `413 Content Too Large`: body over 256 KiB or remote text over 4,000 characters
- `503 Service Unavailable`: TTS model is still loading, or the remote
  concurrency limit was reached (honor `Retry-After`)

FastAPI validation errors (including an invalid `voice_id`, or a `format`
other than `wav` / `opus`) use status `422` and return a JSON `detail` field.

When LAN access is enabled the token is checked before the route, so a request
without a valid token gets `401` whatever path it asks for. When LAN access is
off, the service listens on `127.0.0.1` only, so connections from other
devices are refused by the operating system and get no HTTP response at all.
If a remote request ever does reach a service without a configured token, it
gets `403` before any token check (defense in depth).

## Environment-managed mode (developers)

The legacy variables still work and take precedence over the Settings toggle.
When either is set, Settings shows the mode as managed by the environment and
its controls are disabled:

- `READER_HOST=0.0.0.0` requires `READER_API_KEY` of at least 32 characters;
  otherwise Reader refuses to start its service.
- `READER_HOST=127.0.0.1`, or `READER_API_KEY` without `READER_HOST`, means
  loopback only.
- Any other `READER_HOST` value is an error (no service starts).

```bash
# From app/. Generate a strong key; never use a placeholder.
READER_HOST=0.0.0.0 READER_API_KEY="$(openssl rand -base64 32)" npm run dev
```

**Breaking change:** the key no longer grants remote voice or model
administration. Remote callers get only `GET /health` and `POST /speak`, the
same as with the Settings toggle.
