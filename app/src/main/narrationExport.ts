import { spawn } from 'node:child_process'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { NarrationExportProgress, NarrationExportRequest } from '../shared/narrationExport'

interface ExportOptions {
  destination: string
  sidecarUrl: string
  signal: AbortSignal
  onProgress: (progress: NarrationExportProgress) => void
  apiKey?: string
  ffmpegPath?: string
}

function runEncoder(args: string[], options: ExportOptions, cwd?: string): Promise<void> {
  options.signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(options.ffmpegPath ?? 'ffmpeg', args, {
      cwd,
      env: {
        ...process.env,
        PATH: ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? ''].join(':')
      },
      stdio: ['ignore', 'ignore', 'pipe']
    })
    let forceKill: NodeJS.Timeout | undefined
    const cancel = (): void => {
      child.kill('SIGTERM')
      // An encoder that ignores SIGTERM must not hold up the next queued export.
      forceKill = setTimeout(() => child.kill('SIGKILL'), 3000)
    }
    options.signal.addEventListener('abort', cancel, { once: true })
    let detail = ''
    child.stderr.on('data', (data: Buffer) => {
      detail = (detail + data.toString()).slice(-2000)
    })
    // Wait for close even after an error so cleanup cannot race the encoder.
    let failure: Error | undefined
    child.on('error', (error: NodeJS.ErrnoException) => {
      failure =
        error.code === 'ENOENT'
          ? new Error(
              'M4A export requires ffmpeg. Install it with brew install ffmpeg, then retry.'
            )
          : error
    })
    child.on('close', (code) => {
      clearTimeout(forceKill)
      options.signal.removeEventListener('abort', cancel)
      if (options.signal.aborted) {
        try {
          options.signal.throwIfAborted()
        } catch (error) {
          reject(error)
        }
      } else if (failure) reject(failure)
      else if (code !== 0) reject(new Error(`Could not encode M4A: ${detail.trim() || code}`))
      else resolve()
    })
  })
}

async function currentModel(options: ExportOptions): Promise<string> {
  try {
    const response = await fetch(`${options.sidecarUrl}/health`, { signal: options.signal })
    const body = (await response.json()) as { model?: unknown; model_loaded?: unknown }
    if (body.model_loaded === true && typeof body.model === 'string') return body.model
  } catch {
    options.signal.throwIfAborted()
  }
  throw new Error('The voice model is not ready. Wait for it to load, then export again.')
}

export function validateNarrationRequest(request: NarrationExportRequest): void {
  if (
    !request ||
    !Array.isArray(request.chunks) ||
    request.chunks.length === 0 ||
    request.chunks.some((chunk) => typeof chunk !== 'string' || !chunk.trim()) ||
    typeof request.voiceId !== 'string' ||
    !request.voiceId ||
    typeof request.language !== 'string' ||
    typeof request.documentName !== 'string' ||
    !Number.isFinite(request.rate) ||
    request.rate < 0.5 ||
    request.rate > 2
  ) {
    throw new Error('Choose a document, voice, and playback speed before exporting.')
  }
}

/** Keep only one chunk in memory; publish the file only after encoding succeeds. */
export async function exportNarration(
  request: NarrationExportRequest,
  options: ExportOptions
): Promise<void> {
  validateNarrationRequest(request)
  await runEncoder(['-version'], options)
  options.signal.throwIfAborted()
  const model = await currentModel(options)
  const temporary = await mkdtemp(join(dirname(options.destination), '.reader-export-'))
  try {
    const files: string[] = []
    const total = request.chunks.length
    options.onProgress({ completed: 0, total, phase: 'generating' })
    for (const [index, text] of request.chunks.entries()) {
      options.signal.throwIfAborted()
      const response = await fetch(`${options.sidecarUrl}/speak`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(options.apiKey ? { 'X-API-Key': options.apiKey } : {})
        },
        body: JSON.stringify({
          text,
          voice_id: request.voiceId,
          language: request.language,
          format: 'wav',
          // Waits behind on-screen reading; fails if the model changes mid-export.
          priority: 'background',
          expected_model: model
        }),
        signal: options.signal
      })
      if (!response.ok) {
        throw new Error(`Section ${index + 1} failed: ${response.status} ${await response.text()}`)
      }
      const audio = Buffer.from(await response.arrayBuffer())
      if (audio.length === 0) throw new Error(`Section ${index + 1} returned no audio.`)
      const filename = `${String(index).padStart(8, '0')}.wav`
      await writeFile(join(temporary, filename), audio)
      files.push(`file '${filename}'`)
      options.onProgress({ completed: index + 1, total, phase: 'generating' })
    }
    options.signal.throwIfAborted()
    await writeFile(join(temporary, 'sections.txt'), files.join('\n'))
    options.onProgress({ completed: total, total, phase: 'encoding' })
    await runEncoder(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-f',
        'concat',
        '-safe',
        '1',
        '-i',
        'sections.txt',
        '-vn',
        '-af',
        `atempo=${request.rate}`,
        '-c:a',
        'aac',
        '-ac',
        '1',
        '-b:a',
        '64k',
        '-movflags',
        '+faststart',
        'narration.m4a'
      ],
      options,
      temporary
    )
    options.signal.throwIfAborted()
    await rename(join(temporary, 'narration.m4a'), options.destination)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
