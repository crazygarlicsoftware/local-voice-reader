import { useEffect, useRef, useState } from 'react'
import type { NarrationJob } from '../../../shared/narrationExport'
import type { useNarrationExport } from '../hooks/useNarrationExport'

type Narration = ReturnType<typeof useNarrationExport>

const isFinished = (job: NarrationJob): boolean =>
  job.status === 'saved' || job.status === 'cancelled' || job.status === 'error'

const jobMessage = (job: NarrationJob): string => {
  switch (job.status) {
    case 'queued':
      return 'Waiting to export…'
    case 'running':
      if (!job.progress) return 'Starting export…'
      if (job.progress.phase === 'encoding') return 'Saving M4A…'
      return `Generating ${job.progress.completed} / ${job.progress.total} sections`
    case 'saved':
      return `Saved to ${job.destination}`
    case 'error':
      return job.message ?? 'Export failed.'
    default:
      return 'Export cancelled.'
  }
}

/** One summary line; the full job list opens on demand so it never crowds the reader. */
export function ExportTray({ narration }: { narration: Narration }): React.JSX.Element | null {
  const { jobs, enqueueError } = narration
  const [expanded, setExpanded] = useState(false)

  const running = jobs.find((j) => j.status === 'running')
  const queued = jobs.filter((j) => j.status === 'queued').length
  const saved = jobs.filter((j) => j.status === 'saved').length
  const failed = jobs.filter((j) => j.status === 'error').length
  const finished = jobs.filter(isFinished)
  // Active work and failures first, so they're visible without scrolling.
  const rank: Record<NarrationJob['status'], number> = {
    running: 0,
    error: 1,
    queued: 2,
    saved: 3,
    cancelled: 3
  }
  const ordered = [...jobs].sort((a, b) => rank[a.status] - rank[b.status])

  // Open the list when a new failure appears, so errors are never hidden.
  const prevFailed = useRef(failed)
  useEffect(() => {
    if (failed > prevFailed.current) setExpanded(true)
    prevFailed.current = failed
  }, [failed])

  if (!jobs.length && !enqueueError) return null

  const parts: string[] = []
  if (queued) parts.push(`${queued} queued`)
  if (saved) parts.push(`${saved} saved`)

  return (
    <section className="export-tray" aria-label="M4A exports">
      {enqueueError && (
        <div className="export-job export-error" role="alert">
          <span className="export-message">{enqueueError}</span>
          <button className="icon" onClick={narration.clearEnqueueError} title="Dismiss">
            ✕
          </button>
        </div>
      )}
      {jobs.length > 0 && (
        <div className="export-summary">
          <button
            className="export-toggle"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            title={expanded ? 'Hide exports' : 'Show all exports'}
          >
            {expanded ? '▾' : '▸'}
          </button>
          <span className="export-summary-text">
            {running ? (
              <>
                <span className="export-name">{running.documentName}</span> {jobMessage(running)}
              </>
            ) : (
              `${jobs.length} export${jobs.length === 1 ? '' : 's'}`
            )}
            {(parts.length > 0 || failed > 0) && (
              <span className="export-counts">
                {running ? ' · ' : ': '}
                {parts.join(' · ')}
                {failed > 0 && (
                  <span className="has-error">
                    {parts.length ? ' · ' : ''}
                    {failed} failed
                  </span>
                )}
              </span>
            )}
          </span>
          {running?.progress && (
            <progress
              max={running.progress.total}
              value={running.progress.completed}
              aria-label={`Export progress for ${running.documentName}`}
            />
          )}
          {finished.length > 0 && (
            <button
              className="link"
              onClick={() => finished.forEach((j) => narration.dismiss(j.id))}
            >
              Clear finished
            </button>
          )}
        </div>
      )}
      {expanded && jobs.length > 0 && (
        <ul className="export-list">
          {ordered.map((job) => (
            <li
              key={job.id}
              className={`export-job ${job.status === 'error' ? 'export-error' : ''}`}
              role="status"
            >
              <span className="export-name">{job.documentName}</span>
              <span className="export-message">{jobMessage(job)}</span>
              {job.status === 'queued' || job.status === 'running' ? (
                <button className="link" onClick={() => narration.cancel(job.id)}>
                  Cancel
                </button>
              ) : (
                <button className="icon" onClick={() => narration.dismiss(job.id)} title="Dismiss">
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
