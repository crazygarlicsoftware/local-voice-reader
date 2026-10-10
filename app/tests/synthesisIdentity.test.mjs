import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadTs } from './helpers/loadTs.mjs'

const moduleUrl = new URL('../src/renderer/src/lib/synthesisIdentity.ts', import.meta.url)
const { IDENTITY_HEADER, encodeIdentity, decodeIdentityHeader, identitiesEqual } =
  await loadTs(moduleUrl.pathname)

const fixturesPath = fileURLToPath(new URL('./fixtures/identity_vectors.json', import.meta.url))
const vectors = JSON.parse(readFileSync(fixturesPath, 'utf8'))

for (const vector of vectors) {
  test(`encode matches fixture: ${vector.name}`, () => {
    if (vector.identity === undefined) return
    assert.equal(encodeIdentity(vector.identity), vector.header)
  })

  test(`decode round-trips: ${vector.name}`, () => {
    if (vector.identity === undefined) return
    assert.deepEqual(decodeIdentityHeader(vector.header), vector.identity)
  })

  test(`negative decodes to null: ${vector.name}`, () => {
    if (vector.identity !== undefined) return
    assert.equal(decodeIdentityHeader(vector.header), null)
  })
}

test('exports the canonical header name', () => {
  assert.equal(IDENTITY_HEADER, 'X-Reader-Synthesis-Identity')
})

const a = { language: 'en', modelRepository: '/m/one', profileId: 'p1', voiceId: 'v1', voiceRevision: 'r1' }
const b = { language: 'en', modelRepository: '/m/one', profileId: 'p1', voiceId: 'v1', voiceRevision: 'r1' }
const c = { language: 'fr', modelRepository: '/m/one', profileId: 'p1', voiceId: 'v1', voiceRevision: 'r1' }

test('identitiesEqual is true for equal identities regardless of key order', () => {
  assert.equal(identitiesEqual(a, b), true)
  assert.equal(identitiesEqual({ ...b }, a), true)
})

test('identitiesEqual is false when either side is null', () => {
  assert.equal(identitiesEqual(a, null), false)
  assert.equal(identitiesEqual(null, b), false)
  assert.equal(identitiesEqual(null, null), false)
})

test('identitiesEqual is false for different identities', () => {
  assert.equal(identitiesEqual(a, c), false)
})
