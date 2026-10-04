import type {
  NarrationExportProgress,
  NarrationExportRequest,
  NarrationJob
} from '../shared/narrationExport'

type RunExport = (
  request: NarrationExportRequest,
  destination: string,
  signal: AbortSignal,
  onProgress: (progress: NarrationExportProgress) => void
) => Promise<void>

interface Entry {
  job: NarrationJob
  request: NarrationExportRequest
  controller: AbortController
}

const isActive = (job: NarrationJob): boolean => job.status === 'queued' || job.status === 'running'

/** Runs narration exports one at a time, oldest first, independent of any window. */
export class NarrationQueue {
  private entries: Entry[] = []
  private nextId = 1
  private working = false

  constructor(
    private readonly run: RunExport,
    private readonly onChange: (jobs: NarrationJob[]) => void
  ) {}

  list(): NarrationJob[] {
    return this.entries.map((entry) => ({ ...entry.job }))
  }

  hasActive(): boolean {
    return this.entries.some((entry) => isActive(entry.job))
  }

  /** Throws when an unfinished export already saves to the same file. */
  enqueue(request: NarrationExportRequest, destination: string): number {
    const key = destination.toLowerCase()
    if (this.entries.some((e) => isActive(e.job) && e.job.destination.toLowerCase() === key)) {
      throw new Error(
        `Another export is already saving to ${destination}. Choose a different name.`
      )
    }
    const id = this.nextId++
    this.entries.push({
      job: {
        id,
        documentName: request.documentName,
        destination,
        status: 'queued',
        progress: null
      },
      request,
      controller: new AbortController()
    })
    this.changed()
    void this.work()
    return id
  }

  cancel(id: number): void {
    const entry = this.entries.find((e) => e.job.id === id)
    if (!entry || !isActive(entry.job)) return
    if (entry.job.status === 'queued') {
      entry.job.status = 'cancelled'
      this.changed()
    }
    entry.controller.abort()
  }

  cancelAll(): void {
    for (const entry of this.entries) this.cancel(entry.job.id)
  }

  /** Only finished jobs can be removed; unfinished ones must be cancelled first. */
  dismiss(id: number): void {
    const before = this.entries.length
    this.entries = this.entries.filter((e) => e.job.id !== id || isActive(e.job))
    if (this.entries.length !== before) this.changed()
  }

  private changed(): void {
    this.onChange(this.list())
  }

  private async work(): Promise<void> {
    if (this.working) return
    this.working = true
    try {
      for (let entry = this.next(); entry; entry = this.next()) {
        const { job, controller } = entry
        job.status = 'running'
        this.changed()
        try {
          await this.run(entry.request, job.destination, controller.signal, (progress) => {
            job.progress = progress
            this.changed()
          })
          job.status = 'saved'
        } catch (error) {
          if (controller.signal.aborted) job.status = 'cancelled'
          else {
            job.status = 'error'
            job.message = error instanceof Error ? error.message : String(error)
          }
        }
        this.changed()
      }
    } finally {
      this.working = false
    }
  }

  private next(): Entry | undefined {
    return this.entries.find((e) => e.job.status === 'queued')
  }
}
