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
    this._listeners.set(
      type,
      (this._listeners.get(type) || []).filter((f) => f !== fn)
    )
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
    this._listeners.set(
      type,
      (this._listeners.get(type) || []).filter((f) => f !== fn)
    )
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
    this._listeners.set(
      type,
      (this._listeners.get(type) || []).filter((f) => f !== fn)
    )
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
            const onAbort = () => {
              c.error(controller.signal.reason ?? new Error('aborted'))
              resolve()
            }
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
      start(c) {
        c.enqueue(bytes(9, 9))
      },
      pull(c) {
        c.error(new Error('network down'))
      }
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
    URL.revokeObjectURL = () => {
      revoked++
    }
    try {
      dispose()
    } finally {
      URL.revokeObjectURL = prevRevoke
    }
    assert.equal(revoked, 1)
  })
})

// ---------------------------------------------------------------------------
// Step 4b: player timing, progress and the identity-checked section cache
// ---------------------------------------------------------------------------

const { BoundaryPause, progress, sectionFraction } = await loadTs(
  'src/renderer/src/lib/playerTiming.ts'
)
const { SectionCache, admitIfVerified, sectionCacheKey } = await loadTs(
  'src/renderer/src/lib/sectionCache.ts'
)

function fakeTimers() {
  let now = 0
  let nextId = 1
  const pending = new Map()
  return {
    pending,
    deps: {
      now: () => now,
      setTimeout: (fn, ms) => {
        const id = nextId++
        pending.set(id, { fn, at: now + ms, ms })
        return id
      },
      clearTimeout: (id) => pending.delete(id)
    },
    advance(ms) {
      now += ms
      for (const [id, timer] of [...pending]) {
        if (timer.at <= now) {
          pending.delete(id)
          timer.fn()
        }
      }
    },
    delays: () => [...pending.values()].map((t) => t.ms)
  }
}

test('boundary pause waits pauseAfterMs / rate', () => {
  for (const [rate, wait] of [
    [1, 600],
    [2, 300],
    [0.5, 1200]
  ]) {
    const t = fakeTimers()
    let done = 0
    const pause = new BoundaryPause(600, () => done++, t.deps)
    pause.start(rate)
    assert.deepEqual(t.delays(), [wait])
    t.advance(wait - 1)
    assert.equal(done, 0)
    t.advance(1)
    assert.equal(done, 1)
    assert.equal(pause.running, false)
  }
})

test('pausing halfway keeps the 1x budget; resuming at 2x waits half the remaining time', () => {
  const t = fakeTimers()
  let done = 0
  const pause = new BoundaryPause(600, () => done++, t.deps)
  pause.start(1)
  t.advance(300)
  pause.pause()
  assert.equal(pause.paused, true)
  assert.deepEqual(t.delays(), [])
  t.advance(5000) // time spent paused doesn't count
  assert.equal(done, 0)
  pause.resume(2)
  assert.deepEqual(t.delays(), [150])
  t.advance(150)
  assert.equal(done, 1)
})

test('changing rate while waiting recomputes the remaining wait', () => {
  const t = fakeTimers()
  let done = 0
  const pause = new BoundaryPause(600, () => done++, t.deps)
  pause.start(1)
  t.advance(200)
  pause.setRate(2)
  assert.deepEqual(t.delays(), [200])
  t.advance(200)
  assert.equal(done, 1)
})

test('cancel stops the boundary pause for good', () => {
  const t = fakeTimers()
  let done = 0
  const pause = new BoundaryPause(600, () => done++, t.deps)
  pause.start(1)
  t.advance(100)
  pause.cancel()
  assert.deepEqual(t.delays(), [])
  pause.resume(1)
  pause.start(1)
  t.advance(10_000)
  assert.equal(done, 0)
})

test('section cache revokes on eviction, replacement, retain and clear', () => {
  const revoked = []
  const cache = new SectionCache(2, (url) => revoked.push(url))
  cache.set('a', 'blob:a')
  cache.set('b', 'blob:b')
  assert.equal(cache.get('a'), 'blob:a') // a is now most recent
  cache.set('c', 'blob:c')
  assert.deepEqual(revoked, ['blob:b'])
  assert.equal(cache.has('b'), false)
  cache.set('a', 'blob:a2')
  assert.deepEqual(revoked, ['blob:b', 'blob:a'])
  cache.retain((key) => key !== 'c')
  assert.deepEqual(revoked, ['blob:b', 'blob:a', 'blob:c'])
  cache.clear()
  assert.deepEqual(revoked, ['blob:b', 'blob:a', 'blob:c', 'blob:a2'])
  assert.equal(cache.size, 0)
})

const requested = {
  language: 'en',
  modelRepository: 'repo/A',
  profileId: 'consistent-v1',
  voiceId: 'narrator',
  voiceRevision: 'r1'
}

test('a mismatched or missing identity is never cached', () => {
  const revoked = []
  const cache = new SectionCache(10, (url) => revoked.push(url))
  for (const received of [
    null,
    { ...requested, voiceRevision: 'r2' },
    { ...requested, modelRepository: 'repo/B' }
  ]) {
    assert.equal(admitIfVerified(cache, 'k', 'blob:x', received, requested), false)
  }
  assert.equal(cache.size, 0)
  assert.equal(admitIfVerified(cache, 'k', 'blob:y', { ...requested }, requested), true)
  assert.equal(cache.get('k'), 'blob:y')
})

test('the cache key changes with every identity component', () => {
  const prepared = { version: 1, languageKey: 'en', sections: [] }
  const section = { id: 'v1:0:0:abc' }
  const base = sectionCacheKey(prepared, section, requested)
  assert.deepEqual(JSON.parse(base), [
    1,
    'v1:0:0:abc',
    'narrator',
    'r1',
    'en',
    'repo/A',
    'consistent-v1'
  ])
  for (const field of Object.keys(requested)) {
    assert.notEqual(sectionCacheKey(prepared, section, { ...requested, [field]: 'other' }), base)
  }
  assert.notEqual(sectionCacheKey(prepared, { id: 'v1:0:1:abc' }, requested), base)
})

test('progress never goes backwards while duration flips between NaN and finite', () => {
  const weights = [100, 100, 200]
  let highWater = 0
  const seen = []
  for (const [index, currentTime, duration] of [
    [0, 0, Number.NaN],
    [0, 1, 4],
    [0, 2, Number.NaN], // live duration not final again
    [0, 3, 8], // a longer duration would make the raw fraction drop
    [0, 3.5, Number.POSITIVE_INFINITY],
    [1, 0, Number.NaN],
    [1, 2, 4]
  ]) {
    highWater = progress(weights, index, sectionFraction(currentTime, duration), highWater)
    seen.push(highWater)
  }
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], `${seen}`)
  assert.ok(seen.at(-1) < 0.5)
  assert.equal(sectionFraction(4, 4) < 1, true) // 1 only at a real section end
  assert.equal(progress(weights, 3, 0, 0), 1)
})

test('a backward seek lowers progress', () => {
  const weights = [100, 100, 200]
  const before = progress(weights, 2, 0.5, 0)
  const afterSeek = progress(weights, 0, 0, 0) // seek resets the high-water mark
  assert.ok(afterSeek < before)
  assert.equal(afterSeek, 0)
})
