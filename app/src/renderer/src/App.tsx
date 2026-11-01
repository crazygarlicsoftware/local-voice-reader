import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { prepareDocument, type PreparedDocument, type ReadSection } from './lib/chunker'
import {
  downloadModel,
  health,
  listVoices,
  setModel,
  setModelPath,
  type DownloadProgress,
  type Voice
} from './lib/tts'
import type { SynthesisIdentity } from './lib/synthesisIdentity'
import { usePlayer } from './hooks/usePlayer'
import { useNarrationExport } from './hooks/useNarrationExport'
import { VoiceStudio } from './components/VoiceStudio'
import { Transport } from './components/Transport'
import { ExportTray } from './components/ExportTray'
import { Library } from './components/Library'
import { NetworkSettings } from './components/NetworkSettings'
import {
  MAX_STORED_TEXT,
  loadRecents,
  saveRecents,
  titleFromText,
  withRecent,
  type RecentDoc
} from './lib/recents'

type View = 'reader' | 'voices' | 'settings'

interface ActiveDocument {
  sourceId: string
  raw: string
  isMarkdown: boolean
  prepared: PreparedDocument
}

// One stable empty list, so effects keyed on the sections don't re-run every render.
const EMPTY_SECTIONS: ReadSection[] = []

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
  // The exact repository (or local path), part of the synthesis identity.
  const [modelRepo, setModelRepo] = useState<string | null>(null)
  const [modelChoices, setModelChoices] = useState<string[]>([])
  const [modelSwitching, setModelSwitching] = useState(false)
  const [modelDownloaded, setModelDownloaded] = useState(true)
  const [modelError, setModelError] = useState<string | null>(null)
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null)
  const [downloading, setDownloading] = useState(false)

  const [draft, setDraft] = useState('')
  const [docName, setDocName] = useState<string | null>(null)
  const [active, setActive] = useState<ActiveDocument | null>(null)
  const [composing, setComposing] = useState(false)
  const [recents, setRecents] = useState<RecentDoc[]>(loadRecents)
  const [libraryCollapsed, setLibraryCollapsed] = useState(() => {
    try {
      return localStorage.getItem('reader.libraryCollapsed') === '1'
    } catch {
      return false
    }
  })

  const sections = active?.prepared.sections ?? EMPTY_SECTIONS
  const narration = useNarrationExport()

  const voiceRevision = voices.find((v) => v.id === voiceId)?.revision ?? null
  const identity = useMemo<SynthesisIdentity | null>(
    () =>
      modelRepo && voiceId && voiceRevision
        ? {
            language,
            modelRepository: modelRepo,
            profileId: 'consistent-v1',
            voiceId,
            voiceRevision
          }
        : null,
    [language, modelRepo, voiceId, voiceRevision]
  )
  // The player stops and drops mismatched audio whenever the document or any identity
  // component changes (including a model switched outside this window, seen by the poll).
  const playerDoc = useMemo(
    () => (active ? { key: active.sourceId, prepared: active.prepared } : null),
    [active]
  )
  const player = usePlayer(playerDoc, identity)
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
          setModelRepo(h.model)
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

  // Abort reading first, so no audio from the old model plays (or gets cached) after
  // the switch; then adopt the server's answer at once rather than waiting for a poll.
  const changeModel = async (size: string): Promise<void> => {
    player.stop()
    setModelSwitching(true)
    try {
      const result = await setModel(size)
      setModelRepo(result.model)
      setModelSize(result.model_size)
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
    player.stop()
    setModelSwitching(true)
    try {
      const result = await setModelPath(path)
      setModelRepo(result.model)
      setModelSize(result.model_size)
    } catch (e) {
      window.alert(`Could not load model from ${path}: ${e instanceof Error ? e.message : e}`)
    } finally {
      setModelSwitching(false)
    }
  }

  useEffect(() => {
    activeChunkRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [player.index])

  const updateRecents = (fn: (docs: RecentDoc[]) => RecentDoc[]): void => {
    setRecents((cur) => {
      const next = fn(cur)
      saveRecents(next)
      return next
    })
  }

  const showDocument = (id: string, name: string, content: string, markdown: boolean): void => {
    setComposing(false)
    if (id === active?.sourceId) return // already open; keep the reading position
    setActive({
      sourceId: id,
      raw: content,
      isMarkdown: markdown,
      prepared: prepareDocument(content, markdown, language)
    })
    setDocName(name)
  }

  // Re-prepare from the raw text kept in state (not recents), so this also works
  // for pastes too large to store.
  const changeLanguage = (next: string): void => {
    setLanguage(next)
    setActive((cur) => cur && { ...cur, prepared: prepareDocument(cur.raw, cur.isMarkdown, next) })
  }

  const loadDraft = (): void => {
    const looksLikeMarkdown = /(^|\n)#{1,6}\s|\*\*|\[.+\]\(.+\)|```/.test(draft)
    const id = `paste:${Date.now()}`
    const name = titleFromText(draft)
    showDocument(id, name, draft, looksLikeMarkdown)
    if (draft.length <= MAX_STORED_TEXT) {
      updateRecents((docs) => withRecent(docs, { id, name, text: draft, openedAt: Date.now() }))
    }
    setDraft('')
  }

  const openFile = async (): Promise<void> => {
    const file = await window.api.openFile()
    if (!file) return
    const name = file.path.split('/').pop() ?? file.path
    showDocument(file.path, name, file.content, /\.(md|markdown)$/i.test(file.path))
    updateRecents((docs) =>
      withRecent(docs, { id: file.path, name, path: file.path, openedAt: Date.now() })
    )
  }

  const openRecent = async (doc: RecentDoc): Promise<void> => {
    let content = doc.text ?? ''
    if (doc.path) {
      try {
        content = (await window.api.readFile(doc.path)).content
      } catch {
        window.alert(`Couldn't open ${doc.path}. It may have been moved or deleted.`)
        updateRecents((docs) => docs.filter((d) => d.id !== doc.id))
        return
      }
    }
    const markdown = doc.path
      ? /\.(md|markdown)$/i.test(doc.path)
      : /(^|\n)#{1,6}\s|\*\*|\[.+\]\(.+\)|```/.test(content)
    showDocument(doc.id, doc.name, content, markdown)
    updateRecents((docs) => withRecent(docs, { ...doc, openedAt: Date.now() }))
  }

  // Removing the open document also closes it; the player stops when its doc goes away.
  const removeRecent = (doc: RecentDoc): void => {
    updateRecents((docs) => docs.filter((d) => d.id !== doc.id))
    if (doc.id === active?.sourceId) {
      setActive(null)
      setDocName(null)
    }
  }

  const toggleLibrary = (): void => {
    setLibraryCollapsed((cur) => {
      try {
        localStorage.setItem('reader.libraryCollapsed', cur ? '0' : '1')
      } catch {
        /* storage unavailable */
      }
      return !cur
    })
  }

  // Queues the export and returns at once; reading continues and takes priority.
  const exportDocument = (): void => {
    if (!active || !identity) return
    void narration.enqueue({
      sections: active.prepared.sections.map(({ id, synthesisText, pauseAfterMs }) => ({
        id,
        synthesisText,
        pauseAfterMs
      })),
      voiceId: identity.voiceId,
      voiceRevision: identity.voiceRevision,
      language: identity.language,
      expectedModel: identity.modelRepository,
      profile: 'consistent-v1',
      rate: player.rate,
      documentName: docName ?? 'narration'
    })
  }

  // Space toggles playback; arrows skip sections (unless typing). ⌘N / ⌘O start or open a document.
  const openFileRef = useRef(openFile)
  useEffect(() => {
    openFileRef.current = openFile
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'o' || e.key === 'n')) {
        e.preventDefault()
        setView('reader')
        if (e.key === 'o') void openFileRef.current()
        else setComposing(true)
        return
      }
      if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) return
      if (e.code === 'Space' && sections.length) {
        e.preventDefault()
        player.toggle()
      } else if (e.code === 'ArrowRight' && sections.length) {
        player.next()
      } else if (e.code === 'ArrowLeft' && sections.length) {
        player.prev()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [player, sections.length])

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
          <button className={view === 'voices' ? 'active' : ''} onClick={() => setView('voices')}>
            Voices
          </button>
          <button
            className={view === 'settings' ? 'active' : ''}
            onClick={() => setView('settings')}
          >
            Settings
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
          <select value={language} onChange={(e) => changeLanguage(e.target.value)}>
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
            title={narration.active ? 'Model is locked until exports finish' : 'TTS model size'}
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

      <ExportTray narration={narration} />

      {view === 'settings' ? (
        <NetworkSettings
          voices={voices}
          narrationActive={narration.active}
          onBeforeChange={player.stop}
        />
      ) : view === 'voices' ? (
        <VoiceStudio voices={voices} onChanged={refreshVoices} serverReady={serverReady} />
      ) : (
        <div className="reader-layout">
          <Library
            docs={recents}
            activeId={active?.sourceId ?? null}
            composing={composing || sections.length === 0}
            collapsed={libraryCollapsed}
            onToggleCollapsed={toggleLibrary}
            onNew={() => setComposing(true)}
            onOpenFile={openFile}
            onSelect={openRecent}
            onRemove={removeRecent}
          />
          {composing || sections.length === 0 ? (
            <main className="input-view">
              <textarea
                placeholder="Paste text or markdown here…"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
              <div className="input-actions">
                {draft.trim() && (
                  <button className="primary" onClick={loadDraft}>
                    Read this
                  </button>
                )}
                {sections.length > 0 && (
                  <button className="link back" onClick={() => setComposing(false)}>
                    Back to {docName}
                  </button>
                )}
              </div>
            </main>
          ) : (
            <main className="doc-view">
              <div className="doc-header">
                <span className="doc-name">{docName}</span>
                <span className="doc-meta">{sections.length} sections</span>
                <button
                  className="export-button"
                  onClick={exportDocument}
                  disabled={!serverReady || !identity || modelSwitching}
                  title="Save the entire document with the selected voice, language, and playback speed"
                >
                  Export M4A…
                </button>
              </div>
              <article className="doc-text">
                {sections.map((section, i) => (
                  <span
                    key={section.id}
                    data-kind={section.kind}
                    ref={i === player.index ? activeChunkRef : undefined}
                    className={`chunk ${i === player.index ? 'current' : ''} ${i < player.index ? 'done' : ''}`}
                    onClick={() => player.seekTo(i)}
                  >
                    {section.displayText}{' '}
                  </span>
                ))}
              </article>
            </main>
          )}
        </div>
      )}

      {view === 'reader' && sections.length > 0 && (
        <Transport
          player={player}
          sectionCount={sections.length}
          disabled={!serverReady || !voiceId || modelSwitching}
        />
      )}
    </div>
  )
}
