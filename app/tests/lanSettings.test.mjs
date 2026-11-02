// Plain JS test file: TypeScript return-type annotations don't apply.
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fakeSafeStorage } from './helpers/fakeSafeStorage.mjs'
import { loadTs } from './helpers/loadTs.mjs'

const {
  createLanSettingsStore,
  generateLanToken,
  isValidLanToken,
  serializeLanSettings,
  writeFileAtomic
} = await loadTs('src/main/lanSettings.ts')

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'reader-lan-settings-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'lan-access.json')
  const safeStorage = options.safeStorage ?? fakeSafeStorage()
  const store = createLanSettingsStore({
    path,
    safeStorage,
    platform: options.platform ?? 'darwin',
    fs: options.fs
  })
  return { directory, path, safeStorage, store }
}

test('generates 32 random bytes encoded as unpadded base64url', () => {
  let requested = 0
  const token = generateLanToken((size) => {
    requested = size
    return Buffer.alloc(size, 0xfb)
  })
  assert.equal(requested, 32)
  assert.equal(token.length, 43)
  assert.match(token, /^[A-Za-z0-9_-]+$/)
  assert.equal(Buffer.from(token, 'base64url').length, 32)
  assert.ok(isValidLanToken(generateLanToken()))
  assert.notEqual(generateLanToken(), generateLanToken())
  assert.throws(() => generateLanToken(() => Buffer.alloc(16)))
  for (const weak of ['', 'short', 'a'.repeat(42), `${'a'.repeat(42)}=`, null, 42]) {
    assert.equal(isValidLanToken(weak), false, String(weak))
  }
})

test('first run reads as disabled with no token and no error', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(await f.store.load(), {
    enabled: false,
    requireToken: false,
    token: null,
    encryptedTokenBase64: null,
    error: null
  })
})

test('the persisted artifact holds only ciphertext and reloads to the same token', async (t) => {
  const f = await fixture(t)
  const token = generateLanToken()
  const encrypted = f.store.encryptToken(token)
  await f.store.save({ enabled: true, requireToken: true, encryptedTokenBase64: encrypted })

  const text = await readFile(f.path, 'utf8')
  assert.equal(text.includes(token), false, 'plaintext token on disk')
  assert.deepEqual(JSON.parse(text), {
    version: 1,
    enabled: true,
    requireToken: true,
    encryptedTokenBase64: encrypted
  })
  if (process.platform !== 'win32') assert.equal((await stat(f.path)).mode & 0o777, 0o600)
  assert.deepEqual(await readdir(f.directory), ['lan-access.json'], 'temp file left behind')

  // A fresh store (a new app launch) reads the real artifact back.
  const reloaded = createLanSettingsStore({
    path: f.path,
    safeStorage: fakeSafeStorage(),
    platform: 'darwin'
  })
  const loaded = await reloaded.load()
  assert.equal(loaded.error, null)
  assert.equal(loaded.enabled, true)
  assert.equal(loaded.requireToken, true)
  assert.equal(loaded.token, token)
  assert.equal(loaded.encryptedTokenBase64, encrypted)
})

test('disabled state keeps the ciphertext so re-enabling preserves the token', async (t) => {
  const f = await fixture(t)
  const token = generateLanToken()
  const encrypted = f.store.encryptToken(token)
  await f.store.save({ enabled: false, requireToken: true, encryptedTokenBase64: encrypted })
  const loaded = await f.store.load()
  assert.equal(loaded.enabled, false)
  assert.equal(loaded.token, token)
})

const corrupt = [
  ['malformed JSON', '{"version": 1, ', 'malformed-json', false],
  ['a non-object', '[1]', 'invalid-shape', false],
  [
    'an unknown version',
    '{"version":2,"enabled":true,"encryptedTokenBase64":null}',
    'unknown-version',
    false
  ],
  ['a missing version', '{"enabled":true,"encryptedTokenBase64":null}', 'invalid-shape', false],
  [
    'a non-boolean flag',
    '{"version":1,"enabled":"yes","encryptedTokenBase64":null}',
    'invalid-shape',
    false
  ],
  [
    'a non-boolean requireToken',
    '{"version":1,"enabled":true,"requireToken":"yes","encryptedTokenBase64":null}',
    'invalid-shape',
    false
  ],
  [
    'a null requireToken',
    '{"version":1,"enabled":false,"requireToken":null,"encryptedTokenBase64":null}',
    'invalid-shape',
    false
  ],
  [
    'enabled without a token',
    '{"version":1,"enabled":true,"requireToken":true,"encryptedTokenBase64":null}',
    'invalid-shape',
    true
  ],
  [
    'invalid base64',
    '{"version":1,"enabled":true,"requireToken":true,"encryptedTokenBase64":"not base64!"}',
    'invalid-base64',
    true
  ],
  [
    'undecryptable ciphertext',
    `{"version":1,"enabled":true,"requireToken":true,"encryptedTokenBase64":"${Buffer.from('garbage').toString('base64')}"}`,
    'decrypt-failed',
    true
  ]
]

for (const [name, text, code, enabled] of corrupt) {
  test(`${name} is a distinct error and never yields a usable token`, async (t) => {
    const f = await fixture(t)
    await writeFile(f.path, text)
    const loaded = await f.store.load()
    assert.equal(loaded.error?.code, code)
    assert.equal(loaded.token, null)
    assert.equal(loaded.encryptedTokenBase64, null)
    assert.equal(loaded.enabled, enabled, 'stored flag reflected only when parseable')
  })
}

test('ciphertext that decrypts to a weak token is rejected', async (t) => {
  const f = await fixture(t)
  const encrypted = f.safeStorage.encryptString('weak').toString('base64')
  await writeFile(
    f.path,
    JSON.stringify({
      version: 1,
      enabled: true,
      requireToken: true,
      encryptedTokenBase64: encrypted
    })
  )
  const loaded = await f.store.load()
  assert.equal(loaded.error?.code, 'invalid-token')
  assert.equal(loaded.token, null)
})

test('unavailable secure storage blocks both decrypting and encrypting', async (t) => {
  const writer = await fixture(t)
  const token = generateLanToken()
  await writer.store.save({
    enabled: true,
    requireToken: true,
    encryptedTokenBase64: writer.store.encryptToken(token)
  })

  const safeStorage = fakeSafeStorage({ available: false })
  const store = createLanSettingsStore({ path: writer.path, safeStorage, platform: 'darwin' })
  const loaded = await store.load()
  assert.equal(loaded.error?.code, 'encryption-unavailable')
  assert.equal(loaded.token, null)
  assert.equal(store.encryptionProblem()?.code, 'encryption-unavailable')
  assert.throws(() => store.encryptToken(token), { code: 'encryption-unavailable' })
})

test("Linux's basic_text backend counts as insecure; other platforms ignore the backend", async (t) => {
  const writer = await fixture(t)
  const token = generateLanToken()
  await writer.store.save({
    enabled: true,
    requireToken: true,
    encryptedTokenBase64: writer.store.encryptToken(token)
  })

  const linux = createLanSettingsStore({
    path: writer.path,
    safeStorage: fakeSafeStorage({ backend: 'basic_text' }),
    platform: 'linux'
  })
  assert.equal((await linux.load()).error?.code, 'insecure-backend')
  assert.equal(linux.encryptionProblem()?.code, 'insecure-backend')
  assert.throws(() => linux.encryptToken(token), { code: 'insecure-backend' })

  const keyring = createLanSettingsStore({
    path: writer.path,
    safeStorage: fakeSafeStorage({ backend: 'gnome_libsecret' }),
    platform: 'linux'
  })
  assert.equal((await keyring.load()).token, token)
})

test('refuses to serialize enabled without a token or encrypt a weak token', async (t) => {
  const f = await fixture(t)
  assert.throws(() =>
    serializeLanSettings({ enabled: true, requireToken: true, encryptedTokenBase64: null })
  )
  // "Require token" off needs no token at all.
  assert.deepEqual(
    JSON.parse(
      serializeLanSettings({ enabled: true, requireToken: false, encryptedTokenBase64: null })
    ),
    { version: 1, enabled: true, requireToken: false, encryptedTokenBase64: null }
  )
  assert.throws(() => f.store.encryptToken('weak'))
})

test('a failed rename removes the temp file and leaves the previous file intact', async (t) => {
  const failingFs = {
    ...fs,
    rename: async () => {
      throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
    }
  }
  const f = await fixture(t, { fs: failingFs })
  await writeFile(f.path, 'previous')
  await assert.rejects(
    f.store.save({ enabled: false, requireToken: false, encryptedTokenBase64: null }),
    /EXDEV/
  )
  assert.equal(await readFile(f.path, 'utf8'), 'previous')
  assert.deepEqual(await readdir(f.directory), ['lan-access.json'])
})

test('atomic writes fsync before rename', async (t) => {
  const f = await fixture(t)
  const calls = []
  const tracingFs = {
    ...fs,
    open: async (...args) => {
      calls.push(['open', args[1], args[2]])
      const handle = await fs.open(...args)
      return {
        writeFile: (...a) => (calls.push(['write']), handle.writeFile(...a)),
        sync: () => (calls.push(['sync']), handle.sync()),
        close: () => (calls.push(['close']), handle.close())
      }
    },
    rename: (...args) => (calls.push(['rename']), fs.rename(...args))
  }
  await writeFileAtomic(f.path, 'data', tracingFs)
  assert.deepEqual(calls, [['open', 'wx', 0o600], ['write'], ['sync'], ['close'], ['rename']])
  assert.equal(await readFile(f.path, 'utf8'), 'data')
})

test('a file without requireToken loads with it off (the default), keeping its token', async (t) => {
  const f = await fixture(t)
  const token = generateLanToken()
  const encrypted = f.store.encryptToken(token)
  await writeFile(
    f.path,
    JSON.stringify({ version: 1, enabled: true, encryptedTokenBase64: encrypted })
  )
  assert.deepEqual(await f.store.load(), {
    enabled: true,
    requireToken: false,
    token,
    encryptedTokenBase64: encrypted,
    error: null
  })
})

test('with requireToken off, LAN needs no token and a bad stored token is not an error', async (t) => {
  const garbage = Buffer.from('garbage').toString('base64')
  // [stored, kept]: malformed ciphertext is dropped; well-formed ciphertext the
  // keychain refused to decrypt is kept so a later save doesn't wipe it.
  const cases = [
    [null, null],
    ['not base64!', null],
    [garbage, garbage]
  ]
  for (const [stored, kept] of cases) {
    const f = await fixture(t)
    await writeFile(
      f.path,
      JSON.stringify({
        version: 1,
        enabled: true,
        requireToken: false,
        encryptedTokenBase64: stored
      })
    )
    assert.deepEqual(await f.store.load(), {
      enabled: true,
      requireToken: false,
      token: null,
      encryptedTokenBase64: kept,
      error: null
    })
  }
  // Without secure storage the token is unreadable, but that does not block open LAN.
  const writer = await fixture(t)
  const encrypted = writer.store.encryptToken(generateLanToken())
  await writer.store.save({ enabled: true, requireToken: false, encryptedTokenBase64: encrypted })
  for (const safeStorage of [
    fakeSafeStorage({ available: false }),
    fakeSafeStorage({ backend: 'basic_text' })
  ]) {
    const locked = createLanSettingsStore({ path: writer.path, safeStorage, platform: 'linux' })
    const loaded = await locked.load()
    assert.equal(loaded.error, null)
    assert.equal(loaded.enabled, true)
    assert.equal(loaded.token, null)
    assert.equal(loaded.encryptedTokenBase64, encrypted, 'the original ciphertext is kept')
  }
})

test('requireToken on without a token is only an error while LAN is enabled', async (t) => {
  // e.g. what disable() writes after that error: consistent, so no error on every launch.
  const f = await fixture(t)
  await writeFile(
    f.path,
    '{"version":1,"enabled":false,"requireToken":true,"encryptedTokenBase64":null}'
  )
  assert.deepEqual(await f.store.load(), {
    enabled: false,
    requireToken: true,
    token: null,
    encryptedTokenBase64: null,
    error: null
  })
})
