/** One prepared section, copied field by field so export can't drift from reading. */
export interface NarrationSectionSnapshot {
  id: string
  synthesisText: string
  /** Silence after this section at 1x speed; ignored after the last section. */
  pauseAfterMs: number
}

export interface NarrationExportRequest {
  sections: NarrationSectionSnapshot[]
  voiceId: string
  voiceRevision: string
  language: string
  /** The model repository reading used when the export was queued. */
  expectedModel: string
  profile: 'consistent-v1'
  rate: number
  documentName: string
}

export interface NarrationExportProgress {
  completed: number
  total: number
  phase: 'generating' | 'encoding'
}

export type NarrationJobStatus = 'queued' | 'running' | 'saved' | 'cancelled' | 'error'

export interface NarrationJob {
  id: number
  documentName: string
  destination: string
  status: NarrationJobStatus
  progress: NarrationExportProgress | null
  message?: string
}

export type NarrationEnqueueResult =
  { status: 'queued'; id: number } | { status: 'cancelled' } | { status: 'error'; message: string }
