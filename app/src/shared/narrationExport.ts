export interface NarrationExportRequest {
  chunks: string[]
  voiceId: string
  language: string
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
