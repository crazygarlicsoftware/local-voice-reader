import { useRef, useState } from 'react'
import { createVoice, deleteVoice, renameVoice, transcribe, type Voice } from '../lib/tts'
import { encodeWav } from '../lib/wav'

type AudioSource =
  | { kind: 'file'; blob: Blob; name: string }
  | { kind: 'recording'; blob: Blob; name: string }

export function VoiceStudio({
  voices,
  onChanged,
  serverReady
}: {
  voices: Voice[]
  onChanged: () => void
  serverReady: boolean
}): React.JSX.Element {
  const [name, setName] = useState('')
  const [transcript, setTranscript] = useState('')
  const [source, setSource] = useState<AudioSource | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')

  const recorderRef = useRef<{
    ctx: AudioContext
    stream: MediaStream
    node: ScriptProcessorNode
    samples: Float32Array[]
  } | null>(null)

  const autoTranscribe = async (src: AudioSource): Promise<void> => {
    setTranscribing(true)
    setError(null)
    try {
      const text = await transcribe(src.blob, src.name)
      setTranscript(text)
    } catch (e) {
      // Non-fatal: user can still type the transcript manually.
      setError(`auto-transcribe failed (type it manually): ${e}`)
    } finally {
      setTranscribing(false)
    }
  }

  const pickFile = async (): Promise<void> => {
    const picked = await window.api.pickAudio()
    if (!picked) return
    const bytes = Uint8Array.from(atob(picked.dataBase64), (c) => c.charCodeAt(0))
    const src: AudioSource = {
      kind: 'file',
      blob: new Blob([bytes]),
      name: picked.path.split('/').pop() ?? 'audio'
    }
    setSource(src)
    setTranscript('')
    autoTranscribe(src)
  }

  const startRecording = async (): Promise<void> => {
    setError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const ctx = new AudioContext({ sampleRate: 24000 })
      const src = ctx.createMediaStreamSource(stream)
      const node = ctx.createScriptProcessor(4096, 1, 1)
      const samples: Float32Array[] = []
      node.onaudioprocess = (e) => samples.push(new Float32Array(e.inputBuffer.getChannelData(0)))
      src.connect(node)
      node.connect(ctx.destination)
      recorderRef.current = { ctx, stream, node, samples }
      setRecording(true)
    } catch (e) {
      setError(`microphone unavailable: ${e}`)
    }
  }

  const stopRecording = (): void => {
    const rec = recorderRef.current
    if (!rec) return
    rec.node.disconnect()
    rec.stream.getTracks().forEach((t) => t.stop())
    const sampleRate = rec.ctx.sampleRate
    rec.ctx.close()
    recorderRef.current = null
    setRecording(false)
    const total = rec.samples.reduce((a, s) => a + s.length, 0)
    const all = new Float32Array(total)
    let off = 0
    for (const s of rec.samples) {
      all.set(s, off)
      off += s.length
    }
    const src: AudioSource = { kind: 'recording', blob: encodeWav(all, sampleRate), name: 'recording.wav' }
    setSource(src)
    setTranscript('')
    autoTranscribe(src)
  }

  const submit = async (): Promise<void> => {
    if (!source || !name.trim() || !transcript.trim()) return
    setBusy(true)
    setError(null)
    setPreviewUrl(null)
    try {
      const res = await createVoice(name.trim(), transcript.trim(), source.blob, source.name)
      if (res.preview_wav_base64) {
        const bytes = Uint8Array.from(atob(res.preview_wav_base64), (c) => c.charCodeAt(0))
        setPreviewUrl(URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })))
      }
      setName('')
      setTranscript('')
      setSource(null)
      onChanged()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const startRename = (v: Voice): void => {
    setRenamingId(v.id)
    setRenameDraft(v.name)
  }

  const saveRename = async (): Promise<void> => {
    const id = renamingId
    const next = renameDraft.trim()
    setRenamingId(null)
    if (!id || !next || next === voices.find((v) => v.id === id)?.name) return
    try {
      await renameVoice(id, next)
      onChanged()
    } catch (e) {
      setError(String(e))
    }
  }

  const remove = async (id: string): Promise<void> => {
    if (!confirm('Delete this voice?')) return
    await deleteVoice(id)
    onChanged()
  }

  return (
    <main className="studio">
      <section className="studio-create">
        <h2>Create a voice</h2>
        <p className="hint">
          Provide 3–15 seconds of clean speech. The transcript is auto-generated from it via
          speech-to-text — check it over and fix anything it missed before creating the voice.
        </p>
        <input
          placeholder="Voice name (e.g. My voice)"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <div className="audio-row">
          <button onClick={pickFile} disabled={recording}>
            Choose audio file…
          </button>
          {!recording ? (
            <button onClick={startRecording}>● Record mic</button>
          ) : (
            <button className="recording" onClick={stopRecording}>
              ■ Stop recording
            </button>
          )}
          {source && <span className="file-name">{source.name}</span>}
        </div>
        <div className="transcript-row">
          <textarea
            placeholder={
              transcribing ? 'Transcribing…' : 'Transcript of the audio snippet…'
            }
            value={transcript}
            onChange={(e) => setTranscript(e.target.value)}
            disabled={transcribing}
          />
          {source && (
            <button
              className="link retranscribe"
              onClick={() => autoTranscribe(source)}
              disabled={transcribing}
              title="Re-run speech-to-text on this audio"
            >
              {transcribing ? '…' : '↻ re-transcribe'}
            </button>
          )}
        </div>
        <button
          className="primary"
          onClick={submit}
          disabled={busy || transcribing || !serverReady || !source || !name.trim() || !transcript.trim()}
        >
          {busy ? 'Creating & generating preview…' : 'Create voice'}
        </button>
        {previewUrl && (
          <div className="preview">
            <span>Preview:</span>
            <audio controls src={previewUrl} />
          </div>
        )}
        {error && <div className="error-bar">{error}</div>}
      </section>

      <section className="studio-list">
        <h2>Saved voices</h2>
        {voices.length === 0 && <p className="hint">No voices yet.</p>}
        <ul>
          {voices.map((v) => (
            <li key={v.id}>
              <div>
                {renamingId === v.id ? (
                  <input
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={saveRename}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur()
                      if (e.key === 'Escape') setRenamingId(null)
                    }}
                  />
                ) : (
                  <strong>{v.name}</strong>
                )}
                <span className="voice-ref">“{v.ref_text.slice(0, 80)}…”</span>
              </div>
              <div>
                <button className="link" onClick={() => startRename(v)}>
                  rename
                </button>
                <button className="link" onClick={() => remove(v.id)}>
                  delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>
    </main>
  )
}
