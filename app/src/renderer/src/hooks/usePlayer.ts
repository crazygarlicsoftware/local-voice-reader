import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PreparedDocument } from '../lib/chunker'
import { BoundaryPause, progress as overallProgress, sectionFraction } from '../lib/playerTiming'
import { SectionCache, admitIfVerified, sectionCacheKey } from '../lib/sectionCache'
import { encodeIdentity, type SynthesisIdentity } from '../lib/synthesisIdentity'
import { speak } from '../lib/tts'

const MAX_PREFETCH = 20
// Completed sections kept for seeking back; older ones are revoked to bound memory.
const CACHE_SECTIONS = 64

export interface PlayerDocument {
  key: string
  prepared: PreparedDocument
}

export interface PlayerState {
  index: number
  playing: boolean
  buffering: boolean
  /** Overall progress 0..1 weighted by section length; never moves back while playing. */
  progress: number
  volume: number
  rate: number
  error: string | null
}

export interface Player extends PlayerState {
  play: () => void
  pause: () => void
  /** Stop and abort everything: playback, the boundary pause, in-flight synthesis. */
  stop: () => void
  toggle: () => void
  seekTo: (sectionIndex: number) => void
  next: () => void
  prev: () => void
  setVolume: (v: number) => void
  setRate: (r: number) => void
}

interface Live {
  doc: PlayerDocument | null
  identity: SynthesisIdentity | null
  weights: number[]
  index: number
  playing: boolean
  rate: number
}

interface Fetched {
  url: string
  /** False for audio whose identity header didn't match: it may play once, then is revoked. */
  cached: boolean
}

const current = <T>(ref: { current: T | null }): T => ref.current as T

const keyAt = (live: Live, i: number): string | null => {
  const section = live.doc?.prepared.sections[i]
  return live.doc && section && live.identity
    ? sectionCacheKey(live.doc.prepared, section, live.identity)
    : null
}

export function usePlayer(doc: PlayerDocument | null, identity: SynthesisIdentity | null): Player {
  const [state, setState] = useState<PlayerState>({
    index: 0,
    playing: false,
    buffering: false,
    progress: 0,
    volume: 1,
    rate: 1,
    error: null
  })

  const audioRef = useRef<HTMLAudioElement | null>(null)
  if (audioRef.current === null) audioRef.current = new Audio()
  const cacheRef = useRef<SectionCache | null>(null)
  if (cacheRef.current === null) {
    cacheRef.current = new SectionCache(CACHE_SECTIONS, (u) => URL.revokeObjectURL(u))
  }
  const inflightRef = useRef(new Map<string, Promise<Fetched | null>>())
  // Bumped whenever work is abandoned; results from an older generation are discarded.
  const generationRef = useRef(0)
  const abortRef = useRef(new AbortController())
  const boundaryRef = useRef<BoundaryPause | null>(null)
  const oneShotRef = useRef<string | null>(null)
  // Which section the <audio> element holds; timeupdates from any other source are ignored.
  const sourceIndexRef = useRef<number | null>(null)
  const highWaterRef = useRef(0)

  const prepared = doc?.prepared ?? null
  const weights = useMemo(() => prepared?.sections.map((s) => s.weight) ?? [], [prepared])
  // Mirrors of reactive values for async callbacks; refreshed before any effect runs.
  const liveRef = useRef<Live>({ doc, identity, weights, index: 0, playing: false, rate: 1 })
  useLayoutEffect(() => {
    liveRef.current.doc = doc
    liveRef.current.identity = identity
    liveRef.current.weights = weights
  })

  const patch = useCallback((p: Partial<PlayerState>) => {
    if (p.index !== undefined) liveRef.current.index = p.index
    if (p.playing !== undefined) liveRef.current.playing = p.playing
    if (p.rate !== undefined) liveRef.current.rate = p.rate
    setState((s) => ({ ...s, ...p }))
  }, [])

  const reportProgress = useCallback((index: number, fraction: number) => {
    const value = overallProgress(liveRef.current.weights, index, fraction, highWaterRef.current)
    highWaterRef.current = value
    setState((s) => (s.progress === value ? s : { ...s, progress: value }))
  }, [])

  const setSource = useCallback((index: number, url: string, oneShot: boolean) => {
    const audio = current(audioRef)
    const previous = oneShotRef.current
    audio.src = url
    sourceIndexRef.current = index
    // A new source can reset playbackRate to defaultPlaybackRate, so set both.
    audio.defaultPlaybackRate = liveRef.current.rate
    audio.playbackRate = liveRef.current.rate
    audio.preservesPitch = true
    oneShotRef.current = oneShot ? url : null
    if (previous && previous !== url) URL.revokeObjectURL(previous)
  }, [])

  const releaseOneShot = useCallback(() => {
    if (oneShotRef.current) URL.revokeObjectURL(oneShotRef.current)
    oneShotRef.current = null
  }, [])

  // Stop playback, the boundary pause and every request; cached audio is kept.
  const abortWork = useCallback(() => {
    const audio = current(audioRef)
    boundaryRef.current?.cancel()
    boundaryRef.current = null
    audio.pause()
    audio.src = ''
    sourceIndexRef.current = null
    releaseOneShot()
    liveRef.current.playing = false
    generationRef.current++
    abortRef.current.abort()
    abortRef.current = new AbortController()
    inflightRef.current = new Map()
  }, [releaseOneShot])

  const ensureSection = useCallback(async (i: number): Promise<Fetched | null> => {
    const live = liveRef.current
    const section = live.doc?.prepared.sections[i]
    const key = keyAt(live, i)
    const requested = live.identity
    if (!section || !key || !requested) return null
    const cache = current(cacheRef)
    const cached = cache.get(key)
    if (cached) return { url: cached, cached: true }
    const inflight = inflightRef.current
    const pending = inflight.get(key)
    if (pending) return pending
    const generation = generationRef.current
    const request = (async (): Promise<Fetched | null> => {
      try {
        const spoken = await speak(section.synthesisText, requested, abortRef.current.signal)
        if (generation !== generationRef.current) {
          URL.revokeObjectURL(spoken.url)
          return null
        }
        if (admitIfVerified(cache, key, spoken.url, spoken.identity, requested)) {
          return { url: spoken.url, cached: true }
        }
        // Unproven audio is never cached; only the section being played may use it, once.
        if (liveRef.current.playing && liveRef.current.index === i) {
          return { url: spoken.url, cached: false }
        }
        URL.revokeObjectURL(spoken.url)
        return null
      } finally {
        inflight.delete(key)
      }
    })()
    inflight.set(key, request)
    return request
  }, [])

  // Prefetch: keep the next MAX_PREFETCH sections synthesized while playing.
  const prefetchFrom = useCallback(
    (from: number) => {
      if (!liveRef.current.playing) return
      void (async () => {
        const count = liveRef.current.doc?.prepared.sections.length ?? 0
        for (let i = from; i < count && i <= liveRef.current.index + MAX_PREFETCH; i++) {
          if (!liveRef.current.playing) return
          const key = keyAt(liveRef.current, i)
          if (key && current(cacheRef).has(key)) continue
          try {
            await ensureSection(i)
          } catch {
            // The section reports its own error when it is played.
          }
        }
      })()
    },
    [ensureSection]
  )

  const playSection = useCallback(
    async (i: number) => {
      boundaryRef.current?.cancel()
      boundaryRef.current = null
      const generation = generationRef.current
      // Set the ref synchronously: a cached section falls through to the check below
      // with no await, and a stale index there would wrongly abort playback.
      liveRef.current.index = i
      // The old source's last timeupdate must not count toward this section.
      sourceIndexRef.current = null
      patch({ index: i, buffering: true, error: null })
      reportProgress(i, 0)
      try {
        const entry = await ensureSection(i)
        const live = liveRef.current
        if (generation !== generationRef.current || !live.playing || live.index !== i) {
          if (entry && !entry.cached) URL.revokeObjectURL(entry.url)
          return
        }
        if (!entry) {
          patch({ playing: false, buffering: false })
          return
        }
        setSource(i, entry.url, !entry.cached)
        await current(audioRef).play()
        if (generation === generationRef.current) patch({ buffering: false })
      } catch (e) {
        // A reset aborted this request; the new state starts clean.
        if (generation !== generationRef.current) return
        patch({ playing: false, buffering: false, error: String(e) })
      }
    },
    [ensureSection, patch, reportProgress, setSource]
  )

  // Section end: boundary pause (scaled by speed), then the next section.
  useEffect(() => {
    const audio = current(audioRef)
    const onEnded = (): void => {
      const live = liveRef.current
      if (!live.playing) return
      const i = live.index
      const sections = live.doc?.prepared.sections ?? []
      releaseOneShot() // unproven audio plays once
      reportProgress(i + 1, 0) // exactly the end of this section
      prefetchFrom(i + 2)
      if (i + 1 >= sections.length) {
        patch({ playing: false })
        return
      }
      const pauseMs = sections[i].pauseAfterMs
      if (pauseMs <= 0) {
        void playSection(i + 1)
        return
      }
      const generation = generationRef.current
      const boundary = new BoundaryPause(pauseMs, () => {
        if (boundaryRef.current !== boundary) return
        boundaryRef.current = null
        if (generation === generationRef.current && liveRef.current.playing) {
          void playSection(i + 1)
        }
      })
      boundaryRef.current = boundary
      boundary.start(live.rate)
    }
    const onTime = (): void => {
      if (sourceIndexRef.current !== liveRef.current.index) return
      reportProgress(liveRef.current.index, sectionFraction(audio.currentTime, audio.duration))
    }
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('timeupdate', onTime)
    return () => {
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('timeupdate', onTime)
    }
  }, [patch, playSection, prefetchFrom, releaseOneShot, reportProgress])

  // A different document: start over with nothing cached.
  const docKey = doc?.key ?? null
  useEffect(() => {
    abortWork()
    current(cacheRef).clear()
    highWaterRef.current = 0
    patch({ index: 0, playing: false, buffering: false, progress: 0, error: null })
  }, [docKey, abortWork, patch])

  // Same document re-prepared (e.g. a new language) or a new voice, model or profile:
  // stop, drop cached audio that no longer matches, and keep the position in range.
  const identityKey = identity ? encodeIdentity(identity) : null
  useEffect(() => {
    abortWork()
    const live = liveRef.current
    const valid = new Set<string>()
    live.doc?.prepared.sections.forEach((_, i) => {
      const key = keyAt(live, i)
      if (key) valid.add(key)
    })
    current(cacheRef).retain((key) => valid.has(key))
    const count = live.doc?.prepared.sections.length ?? 0
    const index = Math.max(0, Math.min(live.index, count - 1))
    highWaterRef.current = 0
    patch({ index, playing: false, buffering: false, error: null })
    reportProgress(index, 0)
  }, [prepared, identityKey, abortWork, patch, reportProgress])

  useEffect(
    () => () => {
      abortWork()
      current(cacheRef).clear()
    },
    [abortWork]
  )

  useEffect(() => {
    current(audioRef).volume = state.volume
  }, [state.volume])
  useEffect(() => {
    const audio = current(audioRef)
    audio.defaultPlaybackRate = state.rate
    audio.playbackRate = state.rate
    audio.preservesPitch = true
    boundaryRef.current?.setRate(state.rate)
  }, [state.rate])

  const play = useCallback(() => {
    const live = liveRef.current
    const audio = current(audioRef)
    if (!live.doc?.prepared.sections.length || !live.identity) return
    patch({ playing: true })
    if (boundaryRef.current?.paused) {
      boundaryRef.current.resume(live.rate)
    } else if (audio.src && audio.paused && audio.currentTime > 0 && !audio.ended) {
      void audio.play()
    } else {
      highWaterRef.current = 0 // (re)starting this section, e.g. after the document ended
      void playSection(live.index)
    }
    prefetchFrom(live.index + 1)
  }, [patch, playSection, prefetchFrom])

  const pause = useCallback(() => {
    liveRef.current.playing = false
    current(audioRef).pause()
    boundaryRef.current?.pause()
    patch({ playing: false })
  }, [patch])

  const stop = useCallback(() => {
    abortWork()
    highWaterRef.current = 0
    patch({ playing: false, buffering: false })
    reportProgress(liveRef.current.index, 0)
  }, [abortWork, patch, reportProgress])

  const seekTo = useCallback(
    (i: number) => {
      const count = liveRef.current.doc?.prepared.sections.length ?? 0
      const clamped = Math.max(0, Math.min(i, count - 1))
      const audio = current(audioRef)
      boundaryRef.current?.cancel()
      boundaryRef.current = null
      audio.pause()
      highWaterRef.current = 0 // an explicit seek may move progress back
      if (liveRef.current.playing) {
        void playSection(clamped)
        prefetchFrom(clamped + 1)
      } else {
        audio.src = ''
        sourceIndexRef.current = null
        releaseOneShot()
        patch({ index: clamped })
        reportProgress(clamped, 0)
      }
    },
    [patch, playSection, prefetchFrom, releaseOneShot, reportProgress]
  )

  return {
    ...state,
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
