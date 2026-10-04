import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { chunkText } from './lib/chunker'
import {
  downloadModel,
  health,
  listVoices,
  setModel,
  setModelPath,
  type DownloadProgress,
  type Voice
} from './lib/tts'
import { usePlayer } from './hooks/usePlayer'
import { useNarrationExport } from './hooks/useNarrationExport'
import { VoiceStudio } from './components/VoiceStudio'
import { Transport } from './components/Transport'

type View = 'reader' | 'voices'

const LANGS = ['auto', 'en', 'zh', 'ja', 'ko', 'de', 'fr', 'ru', 'pt', 'es', 'it']

const fmtSize = (bytes: number): string => {
  const gb = bytes / 1e9
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${(bytes / 1e6).toFixed(0)} MB`
}

export default function App(): React.JSX.Element {
  const [view, setView] = useState<View>('reader')
  const [serverReady, setServerReady] = useState(false)
  const [voices, setVoices] = useState<Voice[]>([])
  const [voiceId, setVoiceId] = useState<string | null>(null)
  const [language, setLanguage] = useState('auto')
  const [modelSize, setModelSize] = useState<string | null>(null)
  const [modelChoices, setModelChoices] = useState<string[]>([])
  const [modelSwitching, setModelSwitching] = useState(false)
  const [modelDownloaded, setModelDownloaded] = useState(true)
  const [modelError, setModelError] = useState<string | null>(null)
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null)
  const [downloading, setDownloading] = useState(false)

  const [draft, setDraft] = useState('')
  const [docName, setDocName] = useState<string | null>(null)
  const [chunks, setChunks] = useState<string[]>([])

  const player = usePlayer(chunks, voiceId, language)
  const narration = useNarrationExport()
  const activeChunkRef = useRef<HTMLSpanElement | null>(null)

  const refreshVoices = useCallback(async () => {
    try {
      const vs = await listVoices()
      setVoices(vs)
      setVoiceId((cur) => (cur && vs.some((v) => v.id === cur) ? cur : (vs[0]?.id ?? null)))
    } catch {
      /* server not up yet */
    }
  }, [])

  // Polls forever (not just until first ready) so a mid-session model download/switch
  // or failure is reflected live, instead of freezing the UI at whatever state it was
  // in when the app first became ready.
  useEffect(() => {
    let stop = false
    let wasLoaded = false
    const poll = async (): Promise<void> => {
      while (!stop) {
        try {
          const h = await health()
          setModelChoices(h.model_choices)
          setModelSize(h.model_size)
          setModelDownloaded(h.model_downloaded)
          setModelError(h.model_error)
          setDownloadProgress(h.download_progress)
          setServerReady(h.model_loaded)
          if (h.model_loaded && !wasLoaded) refreshVoices()
          wasLoaded = h.model_loaded
        } catch {
          /* retry */
        }
        await new Promise((r) => setTimeout(r, 1500))
      }
    }
    poll()
    return () => {
      stop = true
    }
  }, [refreshVoices])

  const startDownload = async (size: string): Promise<void> => {
    setDownloading(true)
    try {
      await downloadModel(size)
    } catch (e) {
      window.alert(`Could not download the ${size} model: ${e instanceof Error ? e.message : e}`)
    } finally {
      setDownloading(false)
    }
  }

  const changeModel = async (size: string): Promise<void> => {
    setModelSwitching(true)
    try {
      await setModel(size)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setModelSwitching(false)
      if (window.confirm(`Could not switch to the ${size} model:\n${msg}\n\nDownload it now?`)) {
        void startDownload(size)
      }
      return
    }
    setModelSwitching(false)
  }

  const browseForModel = async (): Promise<void> => {
    const path = await window.api.pickModelFolder()
    if (!path) return
    setModelSwitching(true)
    try {
      await setModelPath(path)
    } catch (e) {
      window.alert(`Could not load model from ${path}: ${e instanceof Error ? e.message : e}`)
    } finally {
      setModelSwitching(false)
    }
  }

  useEffect(() => {
    activeChunkRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [player.index])

  const loadDraft = (): void => {
    const looksLikeMarkdown = /(^|\n)#{1,6}\s|\*\*|\[.+\]\(.+\)|```/.test(draft)
    setChunks(chunkText(draft, looksLikeMarkdown))
    setDocName('pasted text')
  }

  const openFile = async (): Promise<void> => {
    const file = await window.api.openFile()
    if (!file) return
    const isMd = /\.(md|markdown)$/i.test(file.path)
    setDraft(file.content)
    setChunks(chunkText(file.content, isMd))
    setDocName(file.path.split('/').pop() ?? file.path)
  }

  const resetDoc = (): void => {
    setChunks([])
    setDocName(null)
    setDraft('')
  }

  // Queues the export and returns at once; reading continues and takes priority.
  const exportDocument = (): void => {
    if (!voiceId) return
    void narration.enqueue({
      chunks,
      voiceId,
      language,
      rate: player.rate,
      documentName: docName ?? 'narration'
    })
  }

  // Space toggles playback; arrows skip chunks (unless typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) return
      if (e.code === 'Space' && chunks.length) {
        e.preventDefault()
        player.toggle()
      } else if (e.code === 'ArrowRight' && chunks.length) {
        player.next()
      } else if (e.code === 'ArrowLeft' && chunks.length) {
        player.prev()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [player, chunks.length])

  const statusLabel = useMemo(() => {
    if (downloadProgress) {
      const pct = downloadProgress.total_bytes
        ? Math.round((downloadProgress.downloaded_bytes / downloadProgress.total_bytes) * 100)
        : 0
      return `downloading ${modelSize} model… ${pct}%`
    }
    if (modelSwitching) return 'switching model…'
    if (!serverReady && !modelDownloaded) return `${modelSize ?? 'model'} not downloaded`
    if (!serverReady && modelError) return 'model failed to load'
    if (!serverReady) return 'loading model…'
    if (!voices.length) return 'no voices yet — create one'
    return 'ready'
  }, [
    serverReady,
    voices.length,
    modelSwitching,
    downloadProgress,
    modelSize,
    modelDownloaded,
    modelError
  ])

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-name">Local Voice Reader</span>
          <span className={`status-dot ${serverReady ? 'ok' : 'wait'}`} title={statusLabel} />
          <span className="status-label">{statusLabel}</span>
        </div>
        <nav className="tabs">
          <button className={view === 'reader' ? 'active' : ''} onClick={() => setView('reader')}>
            Reader
          </button>
          <button
            className={view === 'voices' ? 'active' : ''}
            onClick={() => setView('voices')}
          >
            Voices
          </button>
        </nav>
        <div className="voice-select">
          <select
            value={voiceId ?? ''}
            onChange={(e) => setVoiceId(e.target.value || null)}
            disabled={!voices.length}
          >
            {!voices.length && <option value="">no voices</option>}
            {voices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
          <select value={language} onChange={(e) => setLanguage(e.target.value)}>
            {LANGS.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
          <select
            value={modelSize ?? ''}
            onChange={(e) => changeModel(e.target.value)}
            disabled={!modelChoices.length || modelSwitching || narration.active}
            title={
              narration.active ? 'Model is locked until exports finish' : 'TTS model size'
            }
          >
            {modelSize && !modelChoices.includes(modelSize) && (
              <option value={modelSize}>{modelSize} (custom)</option>
            )}
            {modelChoices.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          <button
            onClick={browseForModel}
            disabled={modelSwitching || narration.active}
            title="Use a model folder already downloaded elsewhere on disk"
          >
            Browse…
          </button>
        </div>
      </header>

      {!serverReady && (downloadProgress || !modelDownloaded || modelError) && (
        <div className="model-banner">
          {downloadProgress ? (
            <span>
              Downloading {modelSize} model — {fmtSize(downloadProgress.downloaded_bytes)} /{' '}
              {fmtSize(downloadProgress.total_bytes)}
            </span>
          ) : !modelDownloaded ? (
            <>
              <span>The {modelSize} model isn&apos;t downloaded yet.</span>
              <button
                onClick={() => modelSize && startDownload(modelSize)}
                disabled={downloading || !modelSize}
              >
                Download model
              </button>
            </>
          ) : (
            <>
              <span>Model failed to load: {modelError}</span>
              <button
                onClick={() => modelSize && startDownload(modelSize)}
                disabled={downloading || !modelSize}
              >
                Retry download
              </button>
            </>
          )}
        </div>
      )}

      {(narration.jobs.length > 0 || narration.enqueueError) && (
        <section className="export-tray" aria-label="M4A exports">
          {narration.enqueueError && (
            <div className="export-job export-error" role="alert">
              <span className="export-message">{narration.enqueueError}</span>
              <button onClick={narration.clearEnqueueError} title="Dismiss">
                ✕
              </button>
            </div>
          )}
          {narration.jobs.map((job) => (
            <div
              key={job.id}
              className={`export-job ${job.status === 'error' ? 'export-error' : ''}`}
              role="status"
            >
              <span className="export-name">{job.documentName}</span>
              <span className="export-message">
                {job.status === 'queued'
                  ? 'Waiting to export…'
                  : job.status === 'running'
                    ? !job.progress
                      ? 'Starting export…'
                      : job.progress.phase === 'encoding'
                        ? 'Saving M4A…'
                        : `Generating ${job.progress.completed} / ${job.progress.total} sections`
                    : job.status === 'saved'
                      ? `Saved to ${job.destination}`
                      : job.status === 'error'
                        ? job.message
                        : 'Export cancelled.'}
              </span>
              {job.status === 'running' && job.progress && (
                <progress
                  max={job.progress.total}
                  value={job.progress.completed}
                  aria-label={`Export progress for ${job.documentName}`}
                />
              )}
              {job.status === 'queued' || job.status === 'running' ? (
                <button onClick={() => narration.cancel(job.id)}>Cancel</button>
              ) : (
                <button onClick={() => narration.dismiss(job.id)} title="Dismiss">
                  ✕
                </button>
              )}
            </div>
          ))}
        </section>
      )}

      {view === 'voices' ? (
        <VoiceStudio voices={voices} onChanged={refreshVoices} serverReady={serverReady} />
      ) : chunks.length === 0 ? (
        <main className="input-view">
          <textarea
            placeholder="Paste text or markdown here…"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="input-actions">
            <button className="primary" onClick={loadDraft} disabled={!draft.trim()}>
              Read this
            </button>
            <button onClick={openFile}>Open .md / .txt…</button>
          </div>
        </main>
      ) : (
        <main className="doc-view">
          <div className="doc-header">
            <span className="doc-name">{docName}</span>
            <span className="doc-meta">{chunks.length} chunks</span>
            <button
              className="export-button"
              onClick={exportDocument}
              disabled={!serverReady || !voiceId || modelSwitching}
              title="Save the entire document with the selected voice, language, and playback speed"
            >
              Export M4A…
            </button>
          </div>
          <article className="doc-text">
            {chunks.map((c, i) => (
              <span
                key={i}
                ref={i === player.index ? activeChunkRef : undefined}
                className={`chunk ${i === player.index ? 'current' : ''} ${i < player.index ? 'done' : ''}`}
                onClick={() => player.seekTo(i)}
              >
                {c}{' '}
              </span>
            ))}
          </article>
        </main>
      )}

      {view === 'reader' && chunks.length > 0 && (
        <Transport
          player={player}
          chunkCount={chunks.length}
          disabled={!serverReady || !voiceId || modelSwitching}
          onReset={resetDoc}
        />
      )}
    </div>
  )
}
