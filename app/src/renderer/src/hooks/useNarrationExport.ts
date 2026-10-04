import { useEffect, useState } from 'react'
import type { NarrationExportRequest, NarrationJob } from '../../../shared/narrationExport'

/** Export jobs live in the main process; this mirrors them and survives view changes. */
export function useNarrationExport(): {
  jobs: NarrationJob[]
  /** Unfinished exports pin the voice model so one file never mixes two models. */
  active: boolean
  /** Problems before a job was queued (bad request, same file already queued). */
  enqueueError: string | null
  enqueue: (request: NarrationExportRequest) => Promise<void>
  cancel: (id: number) => void
  dismiss: (id: number) => void
  clearEnqueueError: () => void
} {
  const [jobs, setJobs] = useState<NarrationJob[]>([])
  const [enqueueError, setEnqueueError] = useState<string | null>(null)

  useEffect(() => {
    let updated = false
    const stop = window.api.onNarrationJobs((next) => {
      updated = true
      setJobs(next)
    })
    // Pick up jobs started before this page loaded (e.g. after a reload),
    // unless a newer update already arrived.
    void window.api.listNarrationJobs().then((next) => {
      if (!updated) setJobs(next)
    })
    return stop
  }, [])

  const enqueue = async (request: NarrationExportRequest): Promise<void> => {
    setEnqueueError(null)
    try {
      const result = await window.api.enqueueNarration(request)
      if (result.status === 'error') setEnqueueError(result.message)
    } catch (error) {
      setEnqueueError(error instanceof Error ? error.message : String(error))
    }
  }

  return {
    jobs,
    active: jobs.some((job) => job.status === 'queued' || job.status === 'running'),
    enqueueError,
    enqueue,
    cancel: (id) => void window.api.cancelNarrationJob(id),
    dismiss: (id) => void window.api.dismissNarrationJob(id),
    clearEnqueueError: () => setEnqueueError(null)
  }
}
