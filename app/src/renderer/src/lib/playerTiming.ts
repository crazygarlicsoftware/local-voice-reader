export interface TimerDeps {
  now: () => number
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const realTimers: TimerDeps = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

/**
 * The silence after a section (Design §7.1). It lasts `pauseAfterMs / rate` of wall time;
 * pausing keeps the remaining 1x budget, so resuming or changing speed recomputes the wait.
 */
export class BoundaryPause {
  private state: 'idle' | 'running' | 'paused' | 'done' = 'idle'
  private budgetMs: number // remaining silence at 1x
  private rate = 1
  private startedAt = 0
  private handle: unknown = null

  constructor(
    pauseAfterMs: number,
    private readonly onDone: () => void,
    private readonly timers: TimerDeps = realTimers
  ) {
    this.budgetMs = Math.max(0, pauseAfterMs)
  }

  get running(): boolean {
    return this.state === 'running'
  }

  get paused(): boolean {
    return this.state === 'paused'
  }

  start(rate: number): void {
    if (this.state !== 'idle') return
    this.rate = rate
    this.schedule()
  }

  pause(): void {
    if (this.state !== 'running') return
    this.budgetMs = this.remainingWallMs() * this.rate
    this.clear()
    this.state = 'paused'
  }

  resume(rate: number): void {
    if (this.state !== 'paused') return
    this.rate = rate
    this.schedule()
  }

  setRate(rate: number): void {
    if (this.state !== 'running') {
      this.rate = rate
      return
    }
    this.budgetMs = this.remainingWallMs() * this.rate
    this.clear()
    this.rate = rate
    this.schedule()
  }

  cancel(): void {
    this.clear()
    this.state = 'done'
  }

  private remainingWallMs(): number {
    return Math.max(0, this.budgetMs / this.rate - (this.timers.now() - this.startedAt))
  }

  private schedule(): void {
    this.state = 'running'
    this.startedAt = this.timers.now()
    this.handle = this.timers.setTimeout(() => {
      this.handle = null
      this.state = 'done'
      this.onDone()
    }, this.budgetMs / this.rate)
  }

  private clear(): void {
    if (this.handle !== null) this.timers.clearTimeout(this.handle)
    this.handle = null
  }
}

/** Fraction of the current section heard: 0 until duration is final, below 1 until it ends. */
export function sectionFraction(currentTime: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0
  return Math.min(Math.max(currentTime / duration, 0), 0.999)
}

/**
 * Overall progress 0..1 weighted by section length (Design §7.1): completed weights plus the
 * current weight times `fraction`, never below `highWater` (the caller resets it to 0 on seek).
 */
export function progress(
  weights: number[],
  index: number,
  fraction: number,
  highWater: number
): number {
  const total = weights.reduce((a, w) => a + w, 0)
  if (!total || index < 0) return 0
  let done = 0
  for (let i = 0; i < index && i < weights.length; i++) done += weights[i]
  const current = (weights[index] ?? 0) * Math.min(Math.max(fraction, 0), 1)
  return Math.max(highWater, Math.min(1, (done + current) / total))
}
