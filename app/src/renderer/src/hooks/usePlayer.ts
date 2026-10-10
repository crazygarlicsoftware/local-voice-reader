import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { speak } from '../lib/tts'

const MAX_PREFETCH = 20
const MIN_KEEP_FROM_CURRENT = 1000

export interface PlayerState {
  index: number
  playing: boolean
  buffering: boolean
  chunkProgress: number // 0..1 within current chunk
  volume: number
  rate: number
  error: string | null
}

export interface Player extends PlayerState {
  play: () => void
  pause: () => void
  /** Stop and abort everything: playback, queued and in-flight synthesis. */
  stop: () => void
  toggle: () => void
  seekTo: (chunkIndex: number) => void
  next: () => void
  prev: () => void
  setVolume: (v: number) => void
  setRate: (r: number) => void
  /** Overall progress 0..1 weighted by chunk text length. */
  progress: number
}

export function usePlayer(chunks: string[], voiceId: string | null, language: string): Player {
  const [state, setState] = useState<PlayerState>({
    index: 0,
    playing: false,
    buffering: false,
    chunkProgress: 0,
    volume: 1,
    rate: 1,
    error: null
  })

  const audioRef = useRef<HTMLAudioElement>(new Audio())
  const cacheRef = useRef<Map<number, string>>(new Map())
  const inflightRef = useRef<Set<number>>(new Set())
  // Bumped on every reset; audio from an older document, voice, or language is discarded.
  const generationRef = useRef(0)
  const abortRef = useRef(new AbortController())
  // Mirrors of reactive values for use inside async callbacks.
  const liveRef = useRef({ chunks, voiceId, language, index: 0, playing: false })
  liveRef.current.chunks = chunks
  liveRef.current.voiceId = voiceId
  liveRef.current.language = language

  const patch = useCallback((p: Partial<PlayerState>) => {
    setState((s) => {
      const ns = { ...s, ...p }
      liveRef.current.index = ns.index
      liveRef.current.playing = ns.playing
      return ns
    })
  }, [])

  // Stop playback and drop all audio, including requests still in flight.
  const discardAudio = useCallback(() => {
    const audio = audioRef.current
    audio.pause()
    audio.src = ''
    liveRef.current.playing = false
    generationRef.current++
    abortRef.current.abort()
    abortRef.current = new AbortController()
    for (const url of cacheRef.current.values()) URL.revokeObjectURL(url)
    cacheRef.current.clear()
    inflightRef.current = new Set()
  }, [])

  // Reset everything when the document or voice changes.
  useEffect(() => {
    discardAudio()
    patch({ index: 0, playing: false, buffering: false, chunkProgress: 0, error: null })
  }, [chunks, voiceId, discardAudio, patch])

  // A new language keeps the reading position but needs fresh audio.
  useEffect(() => {
    discardAudio()
    patch({ playing: false, buffering: false, chunkProgress: 0 })
  }, [language, discardAudio, patch])

  const ensureChunk = useCallback(async (i: number): Promise<string | null> => {
    const { chunks, voiceId, language } = liveRef.current
    if (i < 0 || i >= chunks.length || !voiceId) return null
    const cached = cacheRef.current.get(i)
    if (cached) return cached
    const generation = generationRef.current
    const inflight = inflightRef.current
    if (inflight.has(i)) {
      // Wait for the inflight request to land.
      while (inflight.has(i)) {
        await new Promise((r) => setTimeout(r, 150))
      }
      return generation === generationRef.current ? (cacheRef.current.get(i) ?? null) : null
    }
    inflight.add(i)
    try {
      const url = await speak(chunks[i], voiceId, language, abortRef.current.signal)
      if (generation !== generationRef.current) {
        URL.revokeObjectURL(url)
        return null
      }
      cacheRef.current.set(i, url)
      return url
    } finally {
      inflight.delete(i)
    }
  }, [])

  // Aggressive parallel prefetch: always keep N..N+MAX_PREFETCH synthesized.
  const ensureAndPrefetch = useCallback((from: number) => {
    if (!liveRef.current.playing) return
    ;(async () => {
      for (let i = from; i < liveRef.current.chunks.length && i <= liveRef.current.index + MAX_PREFETCH; i++) {
        if (!liveRef.current.playing) return
        if (cacheRef.current.has(i)) continue // already cached
        try {
          await ensureChunk(i)
        } catch {}
      }
    })()
  }, [ensureChunk])

  const evictPast = useCallback(() => {
    // Keep current - MIN_KEEP_FROM_CURRENT through current + MAX_PREFETCH.
    // Evict anything else to bound memory usage over long documents.
    const keepFrom = liveRef.current.index - MIN_KEEP_FROM_CURRENT
    for (const [i, url] of cacheRef.current) {
      if (typeof i === 'number' && i < keepFrom) {
        URL.revokeObjectURL(url)
        cacheRef.current.delete(i)
      }
    }
  }, [])

  const playChunk = useCallback(
    async (i: number) => {
      const audio = audioRef.current
      const generation = generationRef.current
      // Update the ref synchronously — patch()'s state update flushes async,
      // and when i is already cached we fall through to the liveRef check below
      // with no await in between, so a stale index here would wrongly abort playback.
      liveRef.current.index = i
      patch({ index: i, buffering: true, chunkProgress: 0, error: null })
      try {
        // If this chunk isn't ready yet, don't block — just set the src when it arrives.
        if (!cacheRef.current.has(i)) {
          await ensureChunk(i)
        }
        const url = cacheRef.current.get(i)
        if (!url || !liveRef.current.playing || liveRef.current.index !== i) return
        audio.src = url
        await audio.play()
        patch({ buffering: false })
      } catch (e) {
        // A reset aborted this request; the new document starts clean.
        if (generation !== generationRef.current) return
        patch({ playing: false, buffering: false, error: String(e) })
      }
    },
    [ensureChunk, patch]
  )

  // Advance on chunk end — just resume playback at next index.
  useEffect(() => {
    const audio = audioRef.current
    const onEnded = (): void => {
      const { index, chunks, playing } = liveRef.current
      if (!playing) return
      evictPast()
      ensureAndPrefetch(index + 2)
      if (index + 1 < chunks.length) {
        playChunk(index + 1)
      } else {
        patch({ playing: false, chunkProgress: 1 })
      }
    }
    const onTime = (): void => {
      if (audio.duration > 0) {
        setState((s) => ({ ...s, chunkProgress: audio.currentTime / audio.duration }))
      }
    }
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('timeupdate', onTime)
    return () => {
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('timeupdate', onTime)
    }
  }, [playChunk, patch])

  useEffect(() => {
    audioRef.current.volume = state.volume
  }, [state.volume])
  useEffect(() => {
    audioRef.current.playbackRate = state.rate
    audioRef.current.preservesPitch = true
  }, [state.rate])

  const play = useCallback(() => {
    if (!liveRef.current.chunks.length || !liveRef.current.voiceId) return
    const audio = audioRef.current
    const { index } = liveRef.current
    patch({ playing: true })
    liveRef.current.playing = true
    if (audio.src && audio.paused && audio.currentTime > 0 && !audio.ended) {
      audio.play()
    } else {
      playChunk(index)
    }
    // Start aggressive prefetch immediately — fill up to N+MAX_PREFETCH in parallel.
    ensureAndPrefetch(index + 1)
  }, [patch, playChunk, ensureAndPrefetch])

  const pause = useCallback(() => {
    liveRef.current.playing = false
    audioRef.current.pause()
    patch({ playing: false })
  }, [patch])

  const stop = useCallback(() => {
    discardAudio()
    patch({ playing: false, buffering: false, chunkProgress: 0 })
  }, [discardAudio, patch])

  const seekTo = useCallback(
    (i: number) => {
      const clamped = Math.max(0, Math.min(i, liveRef.current.chunks.length - 1))
      audioRef.current.pause()
      if (liveRef.current.playing) {
        liveRef.current.index = clamped
        playChunk(clamped)
        ensureAndPrefetch(clamped + 1)
      } else {
        audioRef.current.src = ''
        patch({ index: clamped, chunkProgress: 0 })
      }
    },
    [patch, playChunk, ensureAndPrefetch]
  )

  const charWeights = useMemo(() => {
    const total = chunks.reduce((a, c) => a + c.length, 0) || 1
    let acc = 0
    return chunks.map((c) => {
      const start = acc / total
      acc += c.length
      return { start, frac: c.length / total }
    })
  }, [chunks])

  const progress = charWeights.length
    ? Math.min(
        1,
        (charWeights[state.index]?.start ?? 0) +
          (charWeights[state.index]?.frac ?? 0) * state.chunkProgress
      )
    : 0

  return {
    ...state,
    progress,
    play,
    pause,
    stop,
    toggle: () => (state.playing ? pause() : play()),
    seekTo,
    next: () => seekTo(state.index + 1),
    prev: () => seekTo(state.index - 1),
    setVolume: (v) => patch({ volume: Math.max(0, Math.min(1, v)) }),
    setRate: (r) => patch({ rate: r })
  }
}
