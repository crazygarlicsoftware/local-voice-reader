import { IDENTITY_HEADER, decodeIdentityHeader, type SynthesisIdentity } from './synthesisIdentity'

const BASE = 'http://127.0.0.1:8865'

export interface Voice {
  id: string
  name: string
  ref_text: string
  created: number
  /** Changes when the audio behind this id changes (delete + recreate), never on rename. */
  revision: string
}

export interface DownloadProgress {
  repo: string
  downloaded_bytes: number
  total_bytes: number
}

export interface Health {
  model: string
  model_size: string
  model_choices: string[]
  model_loaded: boolean
  model_downloaded: boolean
  model_error: string | null
  download_progress: DownloadProgress | null
}

export async function health(): Promise<Health> {
  const res = await fetch(`${BASE}/health`)
  return res.json()
}

/** Switch the TTS model (e.g. "0.6B" or "1.7B"); blocks until the swap finishes.
 * Fails if that model isn't downloaded yet — use downloadModel() for that. */
export async function setModel(size: string): Promise<{ model: string; model_size: string }> {
  const res = await fetch(`${BASE}/model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ size })
  })
  if (!res.ok) throw new Error(`set model failed: ${res.status} ${await res.text()}`)
  return res.json()
}

/** Switch to a model already downloaded at an arbitrary local folder — no
 * network/download involved, mlx-audio loads local paths directly. */
export async function setModelPath(path: string): Promise<{ model: string; model_size: string }> {
  const res = await fetch(`${BASE}/model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path })
  })
  if (!res.ok) throw new Error(`set model failed: ${res.status} ${await res.text()}`)
  return res.json()
}

/** Download a model into the local cache and make it active. Blocks until done —
 * poll health() for download_progress to show live progress in the meantime. */
export async function downloadModel(size: string): Promise<void> {
  const res = await fetch(`${BASE}/model/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ size })
  })
  if (!res.ok) throw new Error(`download failed: ${res.status} ${await res.text()}`)
}

export async function listVoices(): Promise<Voice[]> {
  const res = await fetch(`${BASE}/voices`)
  const body = await res.json()
  return body.voices
}

export interface SpokenSection {
  /** Object URL for an <audio> element; the caller revokes it. */
  url: string
  /** What the server says it generated; null if the header is absent or malformed. */
  identity: SynthesisIdentity | null
}

/** Synthesize one section with the narration profile, pinned to the expected model and voice. */
export async function speak(
  text: string,
  requested: SynthesisIdentity,
  signal?: AbortSignal
): Promise<SpokenSection> {
  const res = await fetch(`${BASE}/speak`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      voice_id: requested.voiceId,
      language: requested.language,
      profile: requested.profileId,
      expected_model: requested.modelRepository,
      expected_voice_revision: requested.voiceRevision
    }),
    signal
  })
  if (!res.ok) throw new Error(`speak failed: ${res.status} ${await res.text()}`)
  const identity = decodeIdentityHeader(res.headers.get(IDENTITY_HEADER))
  const blob = await res.blob()
  return { url: URL.createObjectURL(blob), identity }
}

export async function createVoice(
  name: string,
  refText: string,
  audio: Blob,
  filename: string
): Promise<{ voice: Voice; preview_wav_base64: string | null }> {
  const form = new FormData()
  form.append('name', name)
  form.append('ref_text', refText)
  form.append('audio', audio, filename)
  const res = await fetch(`${BASE}/voices`, { method: 'POST', body: form })
  if (!res.ok) throw new Error(`create voice failed: ${res.status} ${await res.text()}`)
  return res.json()
}

export async function renameVoice(id: string, name: string): Promise<Voice> {
  const res = await fetch(`${BASE}/voices/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name })
  })
  if (!res.ok) throw new Error(`rename failed: ${res.status} ${await res.text()}`)
  const body = await res.json()
  return body.voice
}

export async function deleteVoice(id: string): Promise<void> {
  const res = await fetch(`${BASE}/voices/${id}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`delete failed: ${res.status}`)
}

/** Transcribe an audio clip (speech-to-text) — used to auto-fill the
 * reference transcript in Voice Studio instead of typing it by hand. */
export async function transcribe(audio: Blob, filename: string): Promise<string> {
  const form = new FormData()
  form.append('audio', audio, filename)
  const res = await fetch(`${BASE}/transcribe`, { method: 'POST', body: form })
  if (!res.ok) throw new Error(`transcribe failed: ${res.status} ${await res.text()}`)
  const body = await res.json()
  return body.text
}
