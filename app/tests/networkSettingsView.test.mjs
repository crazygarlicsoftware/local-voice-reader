// Plain JS test file: TypeScript return-type annotations don't apply.
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadTs } from './helpers/loadTs.mjs'

const moduleUrl = new URL('../src/renderer/src/lib/networkSettingsView.ts', import.meta.url)
const { networkSettingsView, OPEN_LAN_WARNING } = await loadTs(moduleUrl.pathname)

const base = {
  desiredEnabled: false,
  effectiveMode: 'loopback',
  environmentManaged: false,
  requireToken: false,
  runningRequireToken: null,
  urls: [],
  hasToken: false,
  encryptionAvailable: true,
  busy: false,
  error: null
}
const idle = { applying: false, narrationActive: false }
const view = (status, options = idle) => networkSettingsView({ ...base, ...status }, options)

test('the open-LAN warning says every route is open and shows only with LAN on and token off', () => {
  assert.match(OPEN_LAN_WARNING, /Any device on your network/)
  assert.match(OPEN_LAN_WARNING, /every Reader service route/)
  assert.doesNotMatch(OPEN_LAN_WARNING, /\/health and \/speak/)
  assert.match(OPEN_LAN_WARNING, /without a key/)
  assert.equal(view({}).showOpenWarning, false)
  assert.equal(view({ desiredEnabled: true }).showOpenWarning, true)
  assert.equal(view({ effectiveMode: 'lan' }).showOpenWarning, true)
  assert.equal(
    view({ effectiveMode: 'lan', requireToken: true, hasToken: true }).showOpenWarning,
    false
  )
})

test('a keyless running service shows the open warning even when the saved setting is on', () => {
  // e.g. ownership was lost and the restart to "token on" has not happened yet.
  const stale = { desiredEnabled: true, requireToken: true, hasToken: true }
  assert.equal(
    view({ ...stale, effectiveMode: 'unknown', runningRequireToken: false }).showOpenWarning,
    true
  )
  assert.equal(
    view({ ...stale, effectiveMode: 'lan', runningRequireToken: true }).showOpenWarning,
    false
  )
  assert.equal(
    view({ ...stale, effectiveMode: 'loopback', runningRequireToken: null }).showOpenWarning,
    false
  )
})

test('a mismatch between the saved and running token requirement is called out', () => {
  assert.equal(view({}).requireTokenMismatch, null)
  assert.equal(view({ requireToken: true }).requireTokenMismatch, null, 'nothing runs in LAN mode')
  assert.equal(
    view({ effectiveMode: 'lan', runningRequireToken: false }).requireTokenMismatch,
    null
  )
  assert.equal(
    view({ effectiveMode: 'lan', requireToken: true, runningRequireToken: true })
      .requireTokenMismatch,
    null
  )
  const savedOn = view({ effectiveMode: 'unknown', requireToken: true, runningRequireToken: false })
  assert.match(savedOn.requireTokenMismatch, /running service has Require token off/)
  assert.match(savedOn.requireTokenMismatch, /saved setting is on/)
  const savedOff = view({ effectiveMode: 'lan', requireToken: false, runningRequireToken: true })
  assert.match(savedOff.requireTokenMismatch, /Require token on, but the saved setting is off/)
})

test('token actions appear only while a token is required and exists', () => {
  assert.equal(view({ hasToken: true }).showTokenActions, false)
  assert.equal(view({ requireToken: true }).showTokenActions, false)
  assert.equal(view({ requireToken: true, hasToken: true }).showTokenActions, true)
  assert.equal(
    view({ requireToken: true, hasToken: true, environmentManaged: true }).showTokenActions,
    false
  )
})

test('secure storage only gates what needs a new token', () => {
  const noKeychain = { encryptionAvailable: false }
  assert.equal(view(noKeychain).lanToggleDisabled, false, 'open LAN needs no keychain')
  assert.equal(view(noKeychain).requireTokenToggleDisabled, true)
  assert.equal(view({ ...noKeychain, requireToken: true }).lanToggleDisabled, true)
  assert.equal(view({ ...noKeychain, requireToken: true }).requireTokenToggleDisabled, false)
  assert.equal(view({ ...noKeychain, hasToken: true }).requireTokenToggleDisabled, false)
})

test('every control locks while busy, exporting, env-managed, or external', () => {
  for (const [status, options] of [
    [{ busy: true }, idle],
    [{}, { applying: true, narrationActive: false }],
    [{}, { applying: false, narrationActive: true }],
    [{ environmentManaged: true }, idle],
    [{ effectiveMode: 'external' }, idle]
  ]) {
    const v = view(status, options)
    assert.equal(v.locked, true)
    assert.equal(v.lanToggleDisabled, true)
    assert.equal(v.requireTokenToggleDisabled, true)
  }
})
