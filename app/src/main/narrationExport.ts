import { spawn } from 'node:child_process'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { NarrationExportProgress, NarrationExportRequest } from '../shared/narrationExport'

interface ExportOptions {
  destination: string
  sidecarUrl: string
  signal: AbortSignal
  onProgress: (progress: NarrationExportProgress) => void
  /** The per-launch X-Reader-Local-Client secret; marks this as Reader's own client. */
  localClientSecret?: string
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

const nonEmpty = (value: unknown): boolean => typeof value === 'string' && value.length > 0

export function validateNarrationRequest(request: NarrationExportRequest): void {
  if (
    !request ||
    !Array.isArray(request.sections) ||
    request.sections.length === 0 ||
    request.sections.some(
      (section) =>
        !section ||
        typeof section.id !== 'string' ||
        typeof section.synthesisText !== 'string' ||
        !section.synthesisText.trim() ||
        !Number.isInteger(section.pauseAfterMs) ||
        section.pauseAfterMs < 0
    ) ||
    !nonEmpty(request.voiceId) ||
    !nonEmpty(request.voiceRevision) ||
    !nonEmpty(request.expectedModel) ||
    request.profile !== 'consistent-v1' ||
    typeof request.language !== 'string' ||
    typeof request.documentName !== 'string' ||
    !Number.isFinite(request.rate) ||
    request.rate < 0.5 ||
    request.rate > 2
  ) {
    throw new Error('Choose a document, voice, and playback speed before exporting.')
  }
}

/** Sample rate of a canonical PCM WAV (what /speak returns): bytes 24-27 of the header. */
function wavSampleRate(wav: Buffer): number {
  const valid =
    wav.length >= 44 &&
    wav.toString('ascii', 0, 4) === 'RIFF' &&
    wav.toString('ascii', 8, 12) === 'WAVE' &&
    wav.toString('ascii', 12, 16) === 'fmt '
  const rate = valid ? wav.readUInt32LE(24) : 0
  if (!rate) throw new Error('Could not encode M4A: a section did not return a WAV file.')
  return rate
}

/** 16-bit mono PCM silence, the same format as the sections, so concat accepts it. */
function silentWav(sampleRate: number, durationMs: number): Buffer {
  const samples = Math.round((sampleRate * durationMs) / 1000)
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples * 2, 40)
  return wav
}

/** Keep only one section in memory; publish the file only after encoding succeeds. */
export async function exportNarration(
  request: NarrationExportRequest,
  options: ExportOptions
): Promise<void> {
  validateNarrationRequest(request)
  await runEncoder(['-version'], options)
  options.signal.throwIfAborted()
  const temporary = await mkdtemp(join(dirname(options.destination), '.reader-export-'))
  try {
    const files: string[] = []
    const total = request.sections.length
    options.onProgress({ completed: 0, total, phase: 'generating' })
    for (const [index, section] of request.sections.entries()) {
      options.signal.throwIfAborted()
      // Main-process Node fetch sends no Origin or Sec-Fetch-Site, so the loopback
      // sidecar would accept it as a CLI client anyway; the local client secret makes
      // it an authenticated local client regardless (and keeps working if tokenless
      // loopback access is ever removed). The LAN token is never sent.
      const response = await fetch(`${options.sidecarUrl}/speak`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(options.localClientSecret
            ? { 'X-Reader-Local-Client': options.localClientSecret }
            : {})
        },
        body: JSON.stringify({
          text: section.synthesisText,
          voice_id: request.voiceId,
          language: request.language,
          format: 'wav',
          // Waits behind on-screen reading; fails if the model or voice changes mid-export.
          priority: 'background',
          profile: request.profile,
          expected_model: request.expectedModel,
          expected_voice_revision: request.voiceRevision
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
      // The final atempo filter scales these pauses together with the speech.
      if (index < total - 1 && section.pauseAfterMs > 0) {
        const pause = `${String(index).padStart(8, '0')}-pause.wav`
        await writeFile(
          join(temporary, pause),
          silentWav(wavSampleRate(audio), section.pauseAfterMs)
        )
        files.push(`file '${pause}'`)
      }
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
