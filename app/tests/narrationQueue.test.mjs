import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { transformWithEsbuild } from 'vite'

const source = await readFile(new URL('../src/main/narrationQueue.ts', import.meta.url), 'utf8')
const { code } = await transformWithEsbuild(source, 'narrationQueue.ts', { format: 'esm' })
const { NarrationQueue } = await import(
  `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
)

const request = (documentName) => ({
  chunks: ['Text.'],
  voiceId: 'voice',
  language: 'en',
  rate: 1,
  documentName
})

/** An export stand-in each test finishes or fails by hand. */
function harness() {
  const runs = []
  let concurrent = 0
  let maxConcurrent = 0
  const updates = []
  const queue = new NarrationQueue(
    (req, destination, signal, onProgress) =>
      new Promise((resolve, reject) => {
        concurrent++
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        const done = (fn) => (value) => {
          concurrent--
          fn(value)
        }
        const run = {
          name: req.documentName,
          destination,
          onProgress,
          resolve: done(resolve),
          reject: done(reject)
        }
        signal.addEventListener('abort', () => run.reject(signal.reason), { once: true })
        runs.push(run)
      }),
    (jobs) => updates.push(jobs)
  )
  return { queue, runs, updates, maxConcurrent: () => maxConcurrent }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))
const statuses = (queue) => queue.list().map((job) => [job.documentName, job.status])

test('runs exports one at a time in the order they were queued', async () => {
  const h = harness()
  h.queue.enqueue(request('a'), '/out/a.m4a')
  h.queue.enqueue(request('b'), '/out/b.m4a')
  h.queue.enqueue(request('c'), '/out/c.m4a')
  await settle()
  assert.deepEqual(statuses(h.queue), [
    ['a', 'running'],
    ['b', 'queued'],
    ['c', 'queued']
  ])
  for (const name of ['a', 'b', 'c']) {
    assert.equal(h.runs.at(-1).name, name)
    h.runs.at(-1).resolve()
    await settle()
  }
  assert.deepEqual(statuses(h.queue), [
    ['a', 'saved'],
    ['b', 'saved'],
    ['c', 'saved']
  ])
  assert.equal(h.maxConcurrent(), 1)
})

test('progress from the running export is published to listeners', async () => {
  const h = harness()
  h.queue.enqueue(request('a'), '/out/a.m4a')
  await settle()
  h.runs[0].onProgress({ completed: 2, total: 5, phase: 'generating' })
  assert.deepEqual(h.updates.at(-1)[0].progress, { completed: 2, total: 5, phase: 'generating' })
})

test('a cancelled queued export never runs', async () => {
  const h = harness()
  h.queue.enqueue(request('a'), '/out/a.m4a')
  const b = h.queue.enqueue(request('b'), '/out/b.m4a')
  h.queue.enqueue(request('c'), '/out/c.m4a')
  await settle()
  h.queue.cancel(b)
  h.runs[0].resolve()
  await settle()
  assert.deepEqual(
    h.runs.map((run) => run.name),
    ['a', 'c']
  )
  assert.deepEqual(statuses(h.queue), [
    ['a', 'saved'],
    ['b', 'cancelled'],
    ['c', 'running']
  ])
})

test('cancelling the running export starts the next one', async () => {
  const h = harness()
  const a = h.queue.enqueue(request('a'), '/out/a.m4a')
  h.queue.enqueue(request('b'), '/out/b.m4a')
  await settle()
  h.queue.cancel(a)
  await settle()
  assert.deepEqual(statuses(h.queue), [
    ['a', 'cancelled'],
    ['b', 'running']
  ])
})

test('a failed export reports its error and does not stall the queue', async () => {
  const h = harness()
  h.queue.enqueue(request('a'), '/out/a.m4a')
  h.queue.enqueue(request('b'), '/out/b.m4a')
  await settle()
  h.runs[0].reject(new Error('Section 2 failed: 500'))
  await settle()
  const [a] = h.queue.list()
  assert.equal(a.status, 'error')
  assert.equal(a.message, 'Section 2 failed: 500')
  assert.equal(h.queue.list()[1].status, 'running')
})

test('two unfinished exports cannot save to the same file', async () => {
  const h = harness()
  h.queue.enqueue(request('a'), '/out/Same.m4a')
  assert.throws(() => h.queue.enqueue(request('b'), '/out/same.m4a'), /already saving/)
  await settle()
  h.runs[0].resolve()
  await settle()
  // Once the first is saved, the save dialog's overwrite prompt covers a repeat.
  h.queue.enqueue(request('b'), '/out/Same.m4a')
  assert.equal(h.queue.list().length, 2)
})

test('only finished exports can be dismissed', async () => {
  const h = harness()
  const a = h.queue.enqueue(request('a'), '/out/a.m4a')
  const b = h.queue.enqueue(request('b'), '/out/b.m4a')
  await settle()
  h.queue.dismiss(a)
  h.queue.dismiss(b)
  assert.deepEqual(statuses(h.queue), [
    ['a', 'running'],
    ['b', 'queued']
  ])
  assert.equal(h.queue.hasActive(), true)
  h.runs[0].resolve()
  await settle()
  h.queue.dismiss(a)
  assert.deepEqual(statuses(h.queue), [['b', 'running']])
})

test('cancelAll stops the running export and everything waiting', async () => {
  const h = harness()
  h.queue.enqueue(request('a'), '/out/a.m4a')
  h.queue.enqueue(request('b'), '/out/b.m4a')
  await settle()
  h.queue.cancelAll()
  await settle()
  assert.deepEqual(statuses(h.queue), [
    ['a', 'cancelled'],
    ['b', 'cancelled']
  ])
  assert.equal(h.runs.length, 1)
  assert.equal(h.queue.hasActive(), false)
})
