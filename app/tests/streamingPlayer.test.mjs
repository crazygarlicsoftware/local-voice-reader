import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs } from './helpers/loadTs.mjs'

const { AppendQueue, SectionStream, STREAM_MIME, canStreamInRenderer } = await loadTs(
  'src/renderer/src/lib/streamingMedia.ts'
)

const settle = () => new Promise((resolve) => setImmediate(resolve))
const waitUntil = async (predicate, timeoutMs = 1000) => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out')
    await settle()
  }
}

const bytes = (...octets) => new Uint8Array(octets)
const concat = (chunks) => Buffer.concat(chunks.map((c) => Buffer.from(c)))

class FakeSourceBuffer {
  updating = false
  concurrentAppends = 0
  maxConcurrentAppends = 0
  completedAppends = 0
  appendedWhileUpdating = 0
  appendedChunks = []
  throwNext = false
  _listeners = new Map()

  addEventListener(type, fn) {
    const list = this._listeners.get(type) ?? []
    list.push(fn)
    this._listeners.set(type, list)
    return this
  }

  removeEventListener(type, fn) {
    this._listeners.set(type, (this._listeners.get(type) || []).filter((f) => f !== fn))
  }

  appendBuffer(data) {
    if (this.updating) this.appendedWhileUpdating++
    if (this.throwNext) throw new Error('QuotaExceededError')
    this.concurrentAppends++
    this.maxConcurrentAppends = Math.max(this.maxConcurrentAppends, this.concurrentAppends)
    this.updating = true
    this.appendedChunks.push(Uint8Array.from(data))
    setImmediate(() => {
      this.concurrentAppends--
      this.updating = false
      this.completedAppends++
      for (const fn of this._listeners.get('updateend') || []) fn()
    })
  }

  emitError() {
    if (this.updating) this.updating = false
    for (const fn of this._listeners.get('error') || []) fn()
  }
}

class FakeMediaSource {
  state = 'opening'
  endOfStreamCalls = 0
  _listeners = new Map()

  constructor() {
    setImmediate(() => {
      this.state = 'open'
      for (const fn of this._listeners.get('sourceopen') || []) fn()
    })
  }

  addEventListener(type, fn) {
    const list = this._listeners.get(type) ?? []
    list.push(fn)
    this._listeners.set(type, list)
    return this
  }

  removeEventListener(type, fn) {
    this._listeners.set(type, (this._listeners.get(type) || []).filter((f) => f !== fn))
  }

  addSourceBuffer() {
    return new FakeSourceBuffer()
  }

  endOfStream() {
    this.endOfStreamCalls++
  }
}

const makeAudio = () => ({
  src: '',
  _listeners: new Map(),
  addEventListener(type, fn) {
    const list = this._listeners.get(type) ?? []
    list.push(fn)
    this._listeners.set(type, list)
    return this
  },
  removeEventListener(type, fn) {
    this._listeners.set(type, (this._listeners.get(type) || []).filter((f) => f !== fn))
  }
})

const withMediaGlobals = async (fn) => {
  const prevMediaSource = globalThis.MediaSource
  const prevCreateObjectURL = URL.createObjectURL
  globalThis.MediaSource = FakeMediaSource
  URL.createObjectURL = () => 'blob:fake'
  try {
    return await fn()
  } finally {
    globalThis.MediaSource = prevMediaSource
    URL.createObjectURL = prevCreateObjectURL
  }
}

const chunkedResponse = (chunks) => ({
  body: new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    }
  })
})

test('STREAM_MIME is opus-in-webm and canStreamInRenderer reads MediaSource support', () => {
  assert.equal(STREAM_MIME, 'audio/webm; codecs="opus"')
  const prev = globalThis.MediaSource
  try {
    globalThis.MediaSource = undefined
    assert.equal(canStreamInRenderer(), false)
    globalThis.MediaSource = { isTypeSupported: () => true }
    assert.equal(canStreamInRenderer(), true)
  } finally {
    globalThis.MediaSource = prev
  }
})

test('appends in arrival order, one at a time', async () => {
  const sb = new FakeSourceBuffer()
  const queue = new AppendQueue(sb)
  const chunks = [bytes(1), bytes(2, 3), bytes(4), bytes(5, 6), bytes(7)]
  for (const chunk of chunks) queue.push(chunk)

  await waitUntil(() => sb.completedAppends === chunks.length)

  assert.equal(sb.maxConcurrentAppends, 1)
  assert.equal(sb.appendedWhileUpdating, 0)
  assert.equal(concat(sb.appendedChunks).toString(), concat(chunks).toString())
})

test('whenIdle resolves only after the last updateend', async () => {
  const sb = new FakeSourceBuffer()
  const queue = new AppendQueue(sb)
  const chunks = Array.from({ length: 5 }, (_, i) => bytes(i))

  for (const chunk of chunks) queue.push(chunk)

  let resolvedBeforeDrain = false
  const idle = queue.whenIdle().then(() => {
    resolvedBeforeDrain = sb.completedAppends < chunks.length
  })

  await waitUntil(() => sb.completedAppends === chunks.length)
  await idle

  assert.equal(resolvedBeforeDrain, false)
  assert.equal(sb.completedAppends, chunks.length)
})

test('error event rejects whenIdle and later pushes', async () => {
  const sb = new FakeSourceBuffer()
  const queue = new AppendQueue(sb)
  queue.push(bytes(1))
  await settle()
  sb.emitError()

  await assert.rejects(() => queue.whenIdle(), /rejected media bytes/)
  assert.throws(() => queue.push(bytes(2)), /rejected media bytes/)
})

test('appendBuffer throwing (quota) fails the queue', async () => {
  const sb = new FakeSourceBuffer()
  sb.throwNext = true
  const queue = new AppendQueue(sb)

  queue.push(bytes(1))
  await settle()

  assert.match(queue.failed?.message, /QuotaExceededError/)
  await assert.rejects(() => queue.whenIdle(), /QuotaExceededError/)
  assert.throws(() => queue.push(bytes(2)), /QuotaExceededError/)
})

test('SectionStream keeps exact bytes', async () => {
  const chunks = [bytes(1, 2, 3), bytes(4, 5), bytes(6, 7, 8, 9)]
  const stream = new SectionStream(chunkedResponse(chunks), new AbortController())

  await stream.readPromise

  assert.equal(stream.state, 'complete')
  assert.equal(stream.bytes.length, chunks.length)
  assert.ok(Buffer.compare(concat(stream.bytes), concat(chunks)) === 0)

  const blob = stream.toBlob()
  assert.equal(blob.type, 'audio/webm')
  assert.ok(await Buffer.from(await blob.arrayBuffer()).equals(concat(chunks)))
})

test('SectionStream abort -> cancelled', async () => {
  await withMediaGlobals(async () => {
    const controller = new AbortController()
    const body = new ReadableStream(
      {
        pull(c) {
          return new Promise((resolve, reject) => {
            const onAbort = () => { c.error(controller.signal.reason ?? new Error('aborted')); resolve() }
            if (controller.signal.aborted) return onAbort()
            controller.signal.addEventListener('abort', onAbort, { once: true })
          })
        }
      },
      { signal: controller.signal }
    )
    const stream = new SectionStream({ body }, controller)
    stream.abort()

    await stream.readPromise
    assert.equal(stream.state, 'cancelled')

    const audio = makeAudio()
    const { result } = stream.attach(audio)
    assert.deepEqual(await result, { kind: 'cancelled' })
  })
})

test('SectionStream network error -> truncated', async () => {
  await withMediaGlobals(async () => {
    const body = new ReadableStream({
      start(c) { c.enqueue(bytes(9, 9)) },
      pull(c) { c.error(new Error('network down')) }
    })
    const stream = new SectionStream({ body }, new AbortController())

    await stream.readPromise
    assert.equal(stream.state, 'failed')

    const audio = makeAudio()
    const { result } = stream.attach(audio)
    const outcome = await result
    assert.equal(outcome.kind, 'truncated')
    assert.match(outcome.message, /network down/)
  })
})

test('SectionStream completes through attach and calls endOfStream', async () => {
  await withMediaGlobals(async () => {
    const chunks = [bytes(1, 2), bytes(3)]
    const stream = new SectionStream(chunkedResponse(chunks), new AbortController())
    const audio = makeAudio()
    const { result, dispose } = stream.attach(audio)

    const outcome = await result
    assert.equal(outcome, 'media-complete')

    const ms = stream.mediaSource
    assert.ok(ms && ms.endOfStreamCalls === 1)

    let revoked = 0
    const prevRevoke = URL.revokeObjectURL
    URL.revokeObjectURL = () => { revoked++; }
    try {
      dispose()
    } finally {
      URL.revokeObjectURL = prevRevoke
    }
    assert.equal(revoked, 1)
  })
})
