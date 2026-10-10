export const STREAM_MIME = 'audio/webm; codecs="opus"'

export function canStreamInRenderer(): boolean {
  return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(STREAM_MIME)
}

/** The outcomes the player must tell apart (Design §7.2). */
export type StreamFailure =
  | { kind: 'unsupported' }
  | { kind: 'http-error'; status: number; body: string }
  | { kind: 'media-error'; message: string }
  | { kind: 'truncated'; message: string }
  | { kind: 'cancelled' }

export interface SourceBufferLike {
  readonly updating: boolean
  appendBuffer(data: BufferSource): void
  addEventListener(type: 'updateend' | 'error', listener: () => void): void
  removeEventListener(type: 'updateend' | 'error', listener: () => void): void
}

/** Single owner of a SourceBuffer: appends in arrival order, one at a time. */
export class AppendQueue {
  private queue: Uint8Array[] = []
  private busy = false
  private idleWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = []
  failed: Error | null = null

  constructor(private readonly sb: SourceBufferLike) {
    sb.addEventListener('updateend', this.onUpdateEnd)
    sb.addEventListener('error', this.onError)
  }

  push(chunk: Uint8Array): void {
    if (this.failed) throw this.failed
    this.queue.push(chunk)
    this.pump()
  }

  /** Resolves when everything pushed so far has been appended. */
  whenIdle(): Promise<void> {
    if (this.failed) return Promise.reject(this.failed)
    if (!this.busy && this.queue.length === 0) return Promise.resolve()
    return new Promise((resolve, reject) => this.idleWaiters.push({ resolve, reject }))
  }

  dispose(): void {
    this.sb.removeEventListener('updateend', this.onUpdateEnd)
    this.sb.removeEventListener('error', this.onError)
    this.queue = []
  }

  private pump(): void {
    if (this.busy || this.failed || this.sb.updating) return
    const next = this.queue.shift()
    if (!next) {
      this.idleWaiters.splice(0).forEach((w) => w.resolve())
      return
    }
    this.busy = true
    try {
      this.sb.appendBuffer(next as BufferSource)
    } catch (e) {
      this.fail(e instanceof Error ? e : new Error(String(e)))
    }
  }

  private onUpdateEnd = (): void => {
    this.busy = false
    this.pump()
  }

  private onError = (): void => this.fail(new Error('SourceBuffer rejected media bytes'))

  private fail(error: Error): void {
    this.failed = error
    this.busy = false
    this.idleWaiters.splice(0).forEach((w) => w.reject(error))
  }
}

type StreamResult = 'media-complete' | StreamFailure

export class SectionStream {
  readonly bytes: Uint8Array[] = []
  state: 'loading' | 'complete' | 'failed' | 'cancelled' = 'loading'
  private readError: Error | null = null
  private queue: AppendQueue | null = null
  private mediaSource: MediaSource | null = null
  private objectUrl: string | null = null
  public readonly readPromise: Promise<void>

  constructor(private readonly response: Response, private readonly controller: AbortController) {
    this.readPromise = this.readBody()
  }

  private async readBody(): Promise<void> {
    const body = this.response.body
    if (!body) {
      this.state = 'failed'
      this.readError = new Error('no response body')
      return
    }
    const reader = body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value == null) continue
        this.bytes.push(value)
        if (this.queue) this.queue.push(value)
      }
      this.state = 'complete'
    } catch (e) {
      if (this.controller.signal.aborted) {
        this.state = 'cancelled'
      } else {
        this.readError = e instanceof Error ? e : new Error(String(e))
        this.state = 'failed'
      }
    } finally {
      reader.releaseLock()
    }
  }

  attach(audio: HTMLAudioElement): { result: Promise<StreamResult>; dispose(): void } {
    const run: Promise<StreamResult> = (async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          const mediaSource = new MediaSource()
          const objectUrl = URL.createObjectURL(mediaSource)
          audio.src = objectUrl
          let settled = false
          const open = () => {
            if (settled) return
            settled = true
            mediaSource.removeEventListener('sourceopen', open)
            mediaSource.removeEventListener('sourceerror', fail)
            resolve()
          }
          const fail = () => {
            if (settled) return
            settled = true
            mediaSource.removeEventListener('sourceopen', open)
            reject(new Error('MediaSource failed to open'))
          }
          this.mediaSource = mediaSource
          this.objectUrl = objectUrl
          mediaSource.addEventListener('sourceopen', open)
          mediaSource.addEventListener('sourceerror', fail)
        })
      } catch (e) {
        return { kind: 'media-error', message: errMessage(e) } as StreamFailure
      }

      const sb = this.mediaSource!.addSourceBuffer(STREAM_MIME)
      const queue = new AppendQueue(sb)
      this.queue = queue
      for (const chunk of this.bytes) queue.push(chunk)

      try {
        await this.readPromise
        if (this.state === 'cancelled') return { kind: 'cancelled' }
        if (this.state === 'failed') {
          return { kind: 'truncated', message: this.readError?.message ?? 'stream ended prematurely' }
        }
        await queue.whenIdle()
        this.mediaSource!.endOfStream()
        return 'media-complete'
      } catch (e) {
        if (this.state === 'cancelled') return { kind: 'cancelled' }
        return { kind: 'media-error', message: errMessage(e) }
      } finally {
        queue.dispose()
      }
    })()

    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      this.queue?.dispose()
      if (this.mediaSource && this.objectUrl) {
        try { URL.revokeObjectURL(this.objectUrl) } catch { /* already revoked */ }
        this.mediaSource = null
        this.objectUrl = null
      }
    }
    return { result: run, dispose }
  }

  toBlob(): Blob {
    return new Blob(this.bytes as BlobPart[], { type: 'audio/webm' })
  }

  abort(): void {
    this.controller.abort()
  }
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
