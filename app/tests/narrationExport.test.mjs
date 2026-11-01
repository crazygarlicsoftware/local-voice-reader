import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { transformWithEsbuild } from 'vite'

const LOCAL_SECRET = 'L'.repeat(43)
const source = await readFile(new URL('../src/main/narrationExport.ts', import.meta.url), 'utf8')
const { code } = await transformWithEsbuild(source, 'narrationExport.ts', { format: 'esm' })
const { exportNarration } = await import(
  `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
)

const request = {
  sections: [
    { id: 's0', synthesisText: 'First section.', pauseAfterMs: 0 },
    { id: 's1', synthesisText: 'Second section.', pauseAfterMs: 0 },
    { id: 's2', synthesisText: 'Last section.', pauseAfterMs: 0 }
  ],
  voiceId: 'test-voice',
  voiceRevision: 'rev-1',
  language: 'en',
  expectedModel: 'test/model',
  profile: 'consistent-v1',
  rate: 1.25,
  documentName: 'example.md'
}

const withPauses = (pauses) => ({
  ...request,
  sections: request.sections.map((section, i) => ({ ...section, pauseAfterMs: pauses[i] }))
})

function tone(frequency) {
  const sampleRate = 24000
  const samples = sampleRate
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
  for (let i = 0; i < samples; i++) {
    wav.writeInt16LE(
      Math.round(8000 * Math.sin((2 * Math.PI * frequency * i) / sampleRate)),
      44 + i * 2
    )
  }
  return wav
}

async function fixture(t, respond) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-export-test-'))
  const calls = []
  const healthCalls = []
  const server = createServer(async (req, res) => {
    if (req.url === '/health') {
      healthCalls.push(req.url)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ model: 'test/model', model_loaded: true }))
      return
    }
    const body = []
    for await (const part of req) body.push(part)
    const call = { body: JSON.parse(Buffer.concat(body)), headers: req.headers, url: req.url }
    calls.push(call)
    respond(call, res, calls.length)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const controller = new AbortController()
  const progress = []
  const destination = join(directory, 'Full narration 日本語.m4a')
  return {
    directory,
    calls,
    healthCalls,
    controller,
    progress,
    destination,
    options: {
      destination,
      sidecarUrl: `http://127.0.0.1:${server.address().port}`,
      localClientSecret: LOCAL_SECRET,
      signal: controller.signal,
      onProgress: (value) => progress.push(value)
    }
  }
}

test('exports every section in order as compressed mono AAC, with the selected voice, language and speed', async (t) => {
  const frequencies = [220, 440, 880]
  const f = await fixture(t, (_call, res, index) => {
    res.writeHead(200, { 'Content-Type': 'audio/wav' })
    res.end(tone(frequencies[index - 1]))
  })
  await exportNarration(request, f.options)
  assert.deepEqual(
    f.calls.map((call) => call.body.text),
    request.sections.map((section) => section.synthesisText)
  )
  for (const call of f.calls) {
    assert.equal(call.url, '/speak')
    // The LAN token is never sent, and nothing marks this as a browser request
    // (which the loopback sidecar would reject without the local client secret).
    assert.equal(call.headers['x-api-key'], undefined)
    assert.equal(call.headers.origin, undefined)
    assert.equal(call.headers['sec-fetch-site'], undefined)
    // Main authenticates its own requests with the per-launch local client secret.
    assert.equal(call.headers['x-reader-local-client'], LOCAL_SECRET)
    assert.equal(call.body.voice_id, request.voiceId)
    assert.equal(call.body.language, request.language)
    assert.equal(call.body.format, 'wav')
    // Export waits behind on-screen reading and pins the model it started with.
    assert.equal(call.body.priority, 'background')
    assert.equal(call.body.expected_model, 'test/model')
  }
  assert.deepEqual(
    f.progress.map((value) => [value.completed, value.phase]),
    [
      [0, 'generating'],
      [1, 'generating'],
      [2, 'generating'],
      [3, 'generating'],
      [3, 'encoding']
    ]
  )
  const probe = JSON.parse(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f.destination],
      { encoding: 'utf8' }
    )
  )
  assert.equal(probe.streams[0].codec_name, 'aac')
  assert.equal(probe.streams[0].channels, 1)
  assert.ok(Number(probe.streams[0].bit_rate) <= 70000)
  assert.ok(Math.abs(Number(probe.format.duration) - 3 / request.rate) < 0.15)
  // Decode the finished file and verify distinct tones appear in document order.
  const pcm = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    f.destination,
    '-f',
    's16le',
    '-ar',
    '24000',
    '-ac',
    '1',
    'pipe:1'
  ])
  for (const [index, frequency] of frequencies.entries()) {
    const start = Math.round(((index + 0.3) / request.rate) * 24000)
    const count = 4800
    let crossings = 0
    for (let i = start + 1; i < start + count; i++) {
      if (pcm.readInt16LE((i - 1) * 2) <= 0 && pcm.readInt16LE(i * 2) > 0) crossings++
    }
    assert.ok(Math.abs(crossings / (count / 24000) - frequency) < 20)
  }
  assert.deepEqual(await readdir(f.directory), ['Full narration 日本語.m4a'])
})

test('a failed section preserves an existing destination and removes temporary files', async (t) => {
  const f = await fixture(t, (_call, res, index) => {
    res.writeHead(index === 2 ? 500 : 200)
    res.end(index === 2 ? 'Synthesis failed' : tone(220))
  })
  await writeFile(f.destination, 'previous export')
  await assert.rejects(exportNarration(request, f.options), /Section 2 failed: 500/)
  assert.equal(await readFile(f.destination, 'utf8'), 'previous export')
  assert.equal(f.calls.length, 2)
  assert.deepEqual(await readdir(f.directory), ['Full narration 日本語.m4a'])
})

test('cancelling an active synthesis request stops export without publishing a file', async (t) => {
  let f
  f = await fixture(t, (_call, res, index) => {
    if (index === 2) f.controller.abort()
    else res.end(tone(220))
  })
  await assert.rejects(exportNarration(request, f.options), { name: 'AbortError' })
  assert.equal(f.calls.length, 2)
  assert.deepEqual(await readdir(f.directory), [])
})

test('cancelling at encoding preserves an existing file', async (t) => {
  const f = await fixture(t, (_call, res) => res.end(tone(220)))
  await writeFile(f.destination, 'previous export')
  f.options.onProgress = (value) => {
    if (value.phase === 'encoding') f.controller.abort()
  }
  await assert.rejects(exportNarration(request, f.options), { name: 'AbortError' })
  assert.equal(await readFile(f.destination, 'utf8'), 'previous export')
  assert.deepEqual(await readdir(f.directory), ['Full narration 日本語.m4a'])
})

test('missing ffmpeg fails before any synthesis request', async (t) => {
  const f = await fixture(t, (_call, res) => res.end(tone(220)))
  f.options.ffmpegPath = join(f.directory, 'missing-ffmpeg')
  await assert.rejects(exportNarration(request, f.options), /requires ffmpeg/)
  assert.equal(f.calls.length, 0)
  assert.deepEqual(await readdir(f.directory), [])
})

test('invalid audio fails encoding without overwriting the destination', async (t) => {
  const f = await fixture(t, (_call, res) => res.end('invalid audio'))
  await writeFile(f.destination, 'previous export')
  await assert.rejects(exportNarration(request, f.options), /Could not encode M4A/)
  assert.equal(await readFile(f.destination, 'utf8'), 'previous export')
  assert.deepEqual(await readdir(f.directory), ['Full narration 日本語.m4a'])
})

test('an encoder that ignores SIGTERM is force-stopped so the next export can start', async (t) => {
  const f = await fixture(t, (_call, res) => res.end(tone(220)))
  const stubborn = join(f.directory, 'stubborn-ffmpeg')
  await writeFile(
    stubborn,
    `#!${process.execPath}\nprocess.on('SIGTERM', () => {})\nsetInterval(() => {}, 1000)\n`,
    { mode: 0o755 }
  )
  f.options.ffmpegPath = stubborn
  // Give the stub time to start and install its SIGTERM handler.
  setTimeout(() => f.controller.abort(), 500)
  const started = Date.now()
  await assert.rejects(exportNarration(request, f.options), { name: 'AbortError' })
  // Ignored SIGTERM, then the forced kill after the grace period.
  assert.ok(Date.now() - started >= 3500)
  assert.ok(Date.now() - started < 6500)
  assert.equal(f.calls.length, 0)
})

/** Wraps the real ffmpeg and keeps a copy of the concat list it was given. */
async function recordingFfmpeg(f) {
  const wrapper = join(f.directory, 'recording-ffmpeg')
  const listCopy = join(f.directory, 'concat-list.txt')
  await writeFile(
    wrapper,
    `#!${process.execPath}
const { copyFileSync, existsSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
if (existsSync('sections.txt')) copyFileSync('sections.txt', ${JSON.stringify(listCopy)})
const r = spawnSync('ffmpeg', process.argv.slice(2), { stdio: 'inherit' })
process.exit(r.status ?? 1)
`,
    { mode: 0o755 }
  )
  f.options.ffmpegPath = wrapper
  return async () => (await readFile(listCopy, 'utf8')).split('\n')
}

const duration = (file) =>
  Number(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      {
        encoding: 'utf8'
      }
    )
  )

test('every section pins the profile, model and voice revision, with no /health lookup', async (t) => {
  const f = await fixture(t, (_call, res) => res.end(tone(220)))
  await exportNarration(request, f.options)
  assert.equal(f.calls.length, 3)
  for (const call of f.calls) {
    assert.equal(call.body.profile, 'consistent-v1')
    assert.equal(call.body.expected_model, 'test/model')
    assert.equal(call.body.expected_voice_revision, 'rev-1')
    assert.equal(call.body.priority, 'background')
  }
  assert.deepEqual(f.healthCalls, [])
})

test('a boundary pause becomes silence that the speed change scales with the speech', async (t) => {
  const f = await fixture(t, (_call, res) => res.end(tone(220)))
  const concatList = await recordingFfmpeg(f)
  await exportNarration(withPauses([300, 0, 0]), f.options)
  assert.ok(Math.abs(duration(f.destination) - (3 + 0.3) / 1.25) <= 0.05)
  assert.deepEqual(await concatList(), [
    "file '00000000.wav'",
    "file '00000000-pause.wav'",
    "file '00000001.wav'",
    "file '00000002.wav'"
  ])
})

test('a zero pause adds no file and the last section never gets a pause', async (t) => {
  const f = await fixture(t, (_call, res) => res.end(tone(220)))
  const concatList = await recordingFfmpeg(f)
  await exportNarration(withPauses([0, 0, 600]), f.options)
  assert.deepEqual(await concatList(), [
    "file '00000000.wav'",
    "file '00000001.wav'",
    "file '00000002.wav'"
  ])
  assert.ok(Math.abs(duration(f.destination) - 3 / 1.25) <= 0.05)
})

for (const [label, change] of [
  ['no sections', { sections: [] }],
  [
    'an empty section',
    withPauses([0, 0, 0]).sections.map((s, i) => (i === 1 ? { ...s, synthesisText: '  ' } : s))
  ],
  ['a negative pause', withPauses([-1, 0, 0]).sections],
  ['a fractional pause', withPauses([0.5, 0, 0]).sections],
  ['a non-finite pause', withPauses([Number.NaN, 0, 0]).sections],
  ['no voice revision', { voiceRevision: '' }],
  ['no expected model', { expectedModel: '' }],
  ['another profile', { profile: 'consistent-v2' }]
]) {
  test(`rejects a snapshot with ${label} before any request`, async (t) => {
    const f = await fixture(t, (_call, res) => res.end(tone(220)))
    const bad = Array.isArray(change) ? { ...request, sections: change } : { ...request, ...change }
    await assert.rejects(
      exportNarration(bad, f.options),
      /Choose a document, voice, and playback speed before exporting\./
    )
    assert.equal(f.calls.length, 0)
  })
}
