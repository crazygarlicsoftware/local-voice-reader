// Plain JS test file: TypeScript return-type annotations don't apply.
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fakeSafeStorage } from './helpers/fakeSafeStorage.mjs'
import { loadTs } from './helpers/loadTs.mjs'

const {
  SidecarManager,
  MANAGED_ENV_KEYS,
  buildSidecarArgs,
  buildChildEnv,
  environmentNetworkConfig
} = await loadTs('src/main/sidecarManager.ts')
const { expectNoArgs, expectOneBoolean } = await loadTs('src/main/lanIpc.ts')
const { createLanSettingsStore, isValidLanToken } = await loadTs('src/main/lanSettings.ts')
const {
  assertTrustedSender,
  createLocalClientHeaderInjector,
  isAllowedNavigation,
  isSafeExternalUrl,
  isSidecarRequest,
  isTrustedRendererUrl,
  rendererTrust,
  trustedCorsOrigins
} = await loadTs('src/main/rendererTrust.ts')

const settle = () => new Promise((resolve) => setImmediate(resolve))
const flush = async () => {
  for (let i = 0; i < 10; i++) await settle()
}

/**
 * A simulated port 8865 plus spawned sidecars. A child "binds" one tick after spawn
 * and answers /health like server/main.py: instance_id only with the local secret.
 */
function world({ external = false } = {}) {
  const w = {
    listener: external ? { external: true } : null,
    spawns: [],
    maxLive: 0,
    plans: [],
    narration: false,
    clipboard: null,
    probes: 0
  }
  w.live = () => w.spawns.filter((c) => !c.exited).length
  w.probe = async (secret) => {
    w.probes++
    await settle()
    const l = w.listener
    if (!l) return null
    if (l.external)
      return {
        status: 200,
        body: { status: 'ok', network_mode: l.mode ?? 'loopback', instance_id: l.instanceId }
      }
    const body = { status: 'ok', network_mode: l.mode, auth_required: l.authRequired }
    if (secret === l.secret) body.instance_id = l.instanceId
    return { status: 200, body }
  }
  w.spawn = (args, env) => {
    const child = new EventEmitter()
    Object.assign(child, { args, env, exited: false, kills: [], ignore: [] })
    child.exit = (code, signal) => {
      if (child.exited) return
      child.exited = true
      if (w.listener?.child === child) w.listener = null
      child.emit('exit', code, signal)
    }
    child.kill = (signal) => {
      child.kills.push(signal)
      if (!child.ignore.includes(signal)) setImmediate(() => child.exit(null, signal))
      return true
    }
    w.spawns.push(child)
    w.maxLive = Math.max(w.maxLive, w.live())
    const plan = w.plans.shift() ?? 'ok'
    if (plan === 'ignoreTerm') child.ignore = ['SIGTERM']
    if (plan === 'immortal') child.ignore = ['SIGTERM', 'SIGKILL']
    setImmediate(() => {
      if (child.exited) return
      if (plan === 'exit') return child.exit(1, null)
      if (plan === 'hang') return
      if (plan === 'impostor') {
        w.listener = { external: true, instanceId: 'someone-else' }
        return child.exit(1, null) // EADDRINUSE
      }
      if (w.listener) return child.exit(1, null)
      w.listener = {
        child,
        mode: plan === 'wrongMode' ? 'loopback' : env.READER_NETWORK_MODE,
        // Like server/main.py: unset means required; 'wrongAuth' misreports it.
        authRequired: (env.READER_REQUIRE_API_KEY !== '0') !== (plan === 'wrongAuth'),
        instanceId: env.READER_INSTANCE_ID,
        secret: env.READER_LOCAL_CLIENT_SECRET
      }
    })
    return child
  }
  return w
}

async function fixture(t, options = {}) {
  const directory = options.directory ?? (await mkdtemp(join(tmpdir(), 'reader-sidecar-')))
  if (!options.directory) t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'lan-access.json')
  const w = options.world ?? world(options)
  const safeStorage = options.safeStorage ?? fakeSafeStorage()
  const realStore = createLanSettingsStore({ path, safeStorage, platform: 'darwin' })
  const store = {
    loads: 0,
    saves: 0,
    failSave: false,
    duringSave: null,
    load: () => (store.loads++, realStore.load()),
    save: async (state) => {
      store.saves++
      if (store.duringSave) await store.duringSave()
      if (store.failSave) throw new Error('disk full')
      return realStore.save(state)
    },
    encryptToken: (token) => realStore.encryptToken(token),
    encryptionProblem: () => realStore.encryptionProblem()
  }
  const logs = []
  const manager = new SidecarManager({
    port: 8865,
    env: {
      PATH: '/usr/bin',
      READER_LOG_DIR: '/logs',
      READER_PORT: '9999',
      READER_TRUSTED_ORIGINS: '*',
      READER_INSTANCE_ID: 'inherited',
      READER_PARENT_PID: '1',
      ...options.env
    },
    trustedOrigins: ['null', 'file://'],
    store,
    spawn: (args, env) => w.spawn(args, env),
    probe: (secret) => w.probe(secret),
    narrationActive: () => w.narration,
    networkUrls: () => [
      { interface: 'en0', url: 'http://192.0.2.10:8865' },
      { interface: 'utun3', url: 'http://100.64.0.2:8865' }
    ],
    writeClipboard: (text) => {
      w.clipboard = text
    },
    readyTimeoutMs: 100,
    exitTimeoutMs: 20,
    pollIntervalMs: 1,
    shutdownWaitMs: 200,
    retryBackoffMs: 0,
    verifyIntervalMs: 0,
    log: (message) => logs.push(message),
    ...options.deps
  })
  return { directory, path, w, store, manager, logs, safeStorage }
}

const lastSpawn = (w) => w.spawns.at(-1)
const fileState = async (path) => JSON.parse(await readFile(path, 'utf8'))
const exists = (path) =>
  readFile(path).then(
    () => true,
    () => false
  )

function assertNoSecrets(value, ...secrets) {
  const text = JSON.stringify(value)
  for (const secret of secrets)
    if (secret) assert.equal(text.includes(secret), false, 'secret leaked')
}

test('first run starts loopback-only with a fresh instance id, local secret and clean env', async (t) => {
  const f = await fixture(t)
  const status = await f.manager.start()
  assert.equal(status.effectiveMode, 'loopback')
  assert.equal(status.desiredEnabled, false)
  assert.equal(status.hasToken, false)
  assert.equal(status.environmentManaged, false)
  assert.equal(status.busy, false)
  assert.equal(status.error, null)
  assert.equal(f.w.spawns.length, 1)
  const child = lastSpawn(f.w)
  assert.deepEqual(child.args, buildSidecarArgs('loopback', 8865))
  assert.ok(child.args.includes('--no-proxy-headers'))
  assert.equal(child.args[child.args.indexOf('--host') + 1], '127.0.0.1')
  assert.equal(child.env.READER_NETWORK_MODE, 'loopback')
  assert.equal(child.env.READER_API_KEY, undefined)
  assert.equal(child.env.READER_PORT, '8865')
  assert.equal(child.env.READER_TRUSTED_ORIGINS, 'null,file://')
  assert.notEqual(child.env.READER_INSTANCE_ID, 'inherited')
  assert.equal(child.env.READER_LOCAL_CLIENT_SECRET, f.manager.localSecret)
  assert.ok(f.manager.localSecret.length >= 43)
  assert.equal(child.env.PATH, '/usr/bin')
  assert.equal(child.env.READER_LOG_DIR, '/logs')
  assert.equal(child.env.READER_PARENT_PID, String(process.pid), 'inherited value replaced')
  assert.equal(await exists(f.path), false, 'first run writes no settings file')
  assertNoSecrets(status, f.manager.localSecret)
})

test('enable -> reload -> disable -> reload round-trips the real artifact and keeps the token', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setRequireToken(true)
  const enabled = await f.manager.setEnabled(true)
  assert.equal(enabled.effectiveMode, 'lan')
  assert.equal(enabled.desiredEnabled, true)
  assert.equal(enabled.hasToken, true)
  assert.equal(enabled.error, null)
  assert.equal(enabled.urls.length, 2)
  const lan = lastSpawn(f.w)
  assert.equal(lan.args[lan.args.indexOf('--host') + 1], '0.0.0.0')
  assert.equal(lan.env.READER_NETWORK_MODE, 'lan')
  const token = lan.env.READER_API_KEY
  assert.ok(isValidLanToken(token))
  assert.equal(Buffer.from(token, 'base64url').length, 32)
  assert.deepEqual(f.w.spawns[0].kills, ['SIGTERM'])
  assert.equal(f.w.maxLive, 1, 'old sidecar exited before the new one spawned')
  assert.notEqual(lan.env.READER_INSTANCE_ID, f.w.spawns[0].env.READER_INSTANCE_ID)

  const text = await readFile(f.path, 'utf8')
  assert.equal(text.includes(token), false, 'plaintext token on disk')
  assert.equal((await fileState(f.path)).enabled, true)
  assertNoSecrets(enabled, token, f.manager.localSecret)
  assertNoSecrets(f.logs, token, f.manager.localSecret)

  assert.deepEqual(f.manager.copyToken(), { copied: true })
  assert.equal(f.w.clipboard, token)

  // Relaunch: a new manager reads the persisted file and starts LAN with the same token.
  await f.manager.shutdown()
  const again = await fixture(t, { directory: f.directory })
  const reloaded = await again.manager.start()
  assert.equal(reloaded.effectiveMode, 'lan')
  assert.equal(lastSpawn(again.w).env.READER_API_KEY, token)

  const disabled = await again.manager.setEnabled(false)
  assert.equal(disabled.effectiveMode, 'loopback')
  assert.equal(disabled.desiredEnabled, false)
  assert.equal(disabled.hasToken, true, 'disable keeps the token')
  assert.equal(lastSpawn(again.w).env.READER_API_KEY, undefined)
  const stored = await fileState(again.path)
  assert.equal(stored.enabled, false)
  assert.ok(stored.encryptedTokenBase64)

  await again.manager.shutdown()
  const third = await fixture(t, { directory: f.directory })
  assert.equal((await third.manager.start()).effectiveMode, 'loopback')
  assert.equal((await third.manager.setEnabled(true)).effectiveMode, 'lan')
  assert.equal(lastSpawn(third.w).env.READER_API_KEY, token, 're-enable preserves clients')
})

test('no-op requests return status without restarting', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setEnabled(false)
  assert.equal(f.w.spawns.length, 1)
  assert.equal(f.store.saves, 0)
  await f.manager.setEnabled(true)
  await f.manager.setEnabled(true)
  assert.equal(f.w.spawns.length, 2)
  assert.equal(f.store.saves, 1)
})

test('regenerate while enabled restarts with the new token; while disabled it only persists', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  assert.match((await f.manager.regenerateToken()).error, /No access token/)
  await f.manager.setRequireToken(true)
  await f.manager.setEnabled(true)
  const first = lastSpawn(f.w).env.READER_API_KEY

  const regenerated = await f.manager.regenerateToken()
  assert.equal(regenerated.effectiveMode, 'lan')
  assert.equal(regenerated.error, null)
  const second = lastSpawn(f.w).env.READER_API_KEY
  assert.notEqual(second, first)
  assert.equal(f.w.spawns.length, 3)
  f.manager.copyToken()
  assert.equal(f.w.clipboard, second)

  await f.manager.setEnabled(false)
  const spawns = f.w.spawns.length
  const before = (await fileState(f.path)).encryptedTokenBase64
  const quiet = await f.manager.regenerateToken()
  assert.equal(quiet.effectiveMode, 'loopback')
  assert.equal(f.w.spawns.length, spawns, 'no restart while disabled')
  const after = await fileState(f.path)
  assert.equal(after.enabled, false)
  assert.notEqual(after.encryptedTokenBase64, before)
  f.manager.copyToken()
  assert.notEqual(f.w.clipboard, second)
  await f.manager.setEnabled(true)
  assert.equal(lastSpawn(f.w).env.READER_API_KEY, f.w.clipboard)
})

test('a failed spawn restores loopback and persists nothing', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.w.plans.push('exit')
  const status = await f.manager.setEnabled(true)
  assert.equal(status.effectiveMode, 'loopback')
  assert.equal(status.desiredEnabled, false)
  assert.match(
    status.error,
    /Could not apply.*exited during startup.*previous setting was restored/
  )
  assert.equal(f.w.spawns.length, 3)
  assert.equal(lastSpawn(f.w).env.READER_NETWORK_MODE, 'loopback')
  assert.equal(await exists(f.path), false)
  assert.equal(f.store.saves, 0)
})

test('a readiness timeout or wrong reported mode is a failure, never LAN', async (t) => {
  for (const plan of ['hang', 'wrongMode']) {
    const f = await fixture(t)
    await f.manager.start()
    f.w.plans.push(plan)
    const status = await f.manager.setEnabled(true)
    assert.equal(status.effectiveMode, 'loopback', plan)
    assert.match(status.error, plan === 'hang' ? /did not become ready/ : /reported mode loopback/)
    assert.equal(await exists(f.path), false)
  }
})

test('a persistence failure after a verified restart rolls the runtime back', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.store.failSave = true
  const status = await f.manager.setEnabled(true)
  assert.equal(status.effectiveMode, 'loopback')
  assert.equal(status.desiredEnabled, false)
  assert.equal(status.hasToken, false)
  assert.match(status.error, /Could not save.*disk full.*previous setting was restored/)
  assert.equal(f.w.spawns.length, 3)
  assert.equal(f.w.spawns[1].env.READER_NETWORK_MODE, 'lan')
  assert.ok(f.w.spawns[1].exited)
  assert.equal(lastSpawn(f.w).env.READER_NETWORK_MODE, 'loopback')
  assert.equal(await exists(f.path), false)
})

test('a failed rollback reports both failures and shows effective state as unknown', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.w.plans.push('exit', 'exit')
  const status = await f.manager.setEnabled(true)
  assert.equal(status.effectiveMode, 'unknown')
  assert.match(status.error, /Could not apply.*Restoring the previous setting also failed/)
  assert.equal(status.desiredEnabled, false)
})

test('an impostor answering with another instance id is a failure, not success', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.w.plans.push('impostor')
  const status = await f.manager.setEnabled(true)
  assert.notEqual(status.effectiveMode, 'lan')
  assert.equal(status.effectiveMode, 'external', 'rollback found the port taken')
  assert.match(status.error, /another process answered|Another process is already serving/)
  assert.equal(await exists(f.path), false)
})

test('an external process on the port is reported, never reused or killed, and later replaced', async (t) => {
  const f = await fixture(t, { external: true })
  const status = await f.manager.start()
  assert.equal(status.effectiveMode, 'external')
  assert.match(status.error, /Another process is already serving port 8865/)
  assert.equal(f.w.spawns.length, 0)
  const rejected = await f.manager.setEnabled(true)
  assert.equal(rejected.effectiveMode, 'external')
  assert.match(rejected.error, /Another process is using the Reader port/)
  assert.equal(f.store.saves, 0)

  // The external server goes away; the next status refresh takes over.
  f.w.listener = null
  assert.equal(f.manager.getStatus().busy, true)
  await f.manager.idle()
  assert.equal(f.manager.getStatus().effectiveMode, 'loopback')
  assert.equal(f.w.spawns.length, 1)
})

test('shutdown with an external process kills nothing', async (t) => {
  const f = await fixture(t, { external: true })
  await f.manager.start()
  await f.manager.shutdown()
  assert.equal(f.w.spawns.length, 0)
  assert.ok(f.w.listener.external)
})

test('a child that ignores SIGTERM is SIGKILLed; one that will not die fails the change', async (t) => {
  const f = await fixture(t)
  f.w.plans.push('ignoreTerm')
  await f.manager.start()
  assert.equal((await f.manager.setEnabled(true)).effectiveMode, 'lan')
  assert.deepEqual(f.w.spawns[0].kills, ['SIGTERM', 'SIGKILL'])

  const g = await fixture(t)
  g.w.plans.push('immortal')
  await g.manager.start()
  const status = await g.manager.setEnabled(true)
  assert.notEqual(status.effectiveMode, 'lan')
  assert.match(status.error, /did not exit/)
  assert.equal(g.w.spawns.length, 1, 'never spawned beside a live child')
  assert.equal(await exists(g.path), false)
})

test('rapid concurrent changes are serialized and the last one wins', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  const results = await Promise.all([
    f.manager.setEnabled(true),
    f.manager.setEnabled(false),
    f.manager.regenerateToken(),
    f.manager.setEnabled(true)
  ])
  assert.equal(f.w.maxLive, 1, 'never two sidecars at once')
  assert.deepEqual(
    results.map((r) => r.effectiveMode),
    ['lan', 'loopback', 'loopback', 'lan']
  )
  assert.equal(results.at(-1).busy, false)
  assert.equal(results[0].busy, true, 'later operations were still queued')
  assert.equal((await fileState(f.path)).enabled, true)
  assert.equal(lastSpawn(f.w).env.READER_NETWORK_MODE, 'lan')
})

test('quit waits for an in-flight transaction, then stops the owned child', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  const change = f.manager.setEnabled(true)
  await settle()
  await f.manager.shutdown()
  await change
  assert.ok(
    f.w.spawns.every((child) => child.exited),
    'no sidecar left running'
  )
  const after = f.w.spawns.length
  const rejected = await f.manager.setEnabled(false)
  assert.match(rejected.error, /quitting/)
  f.manager.getStatus()
  await f.manager.idle()
  assert.equal(f.w.spawns.length, after, 'nothing respawns after quit')
})

test('corrupt or unreadable settings start loopback with a named error', async (t) => {
  const cases = [
    ['{oops', /malformed JSON/, false],
    ['{"version":9,"enabled":true,"encryptedTokenBase64":null}', /unsupported version/, false],
    [
      `{"version":1,"enabled":true,"requireToken":true,"encryptedTokenBase64":"${Buffer.from('x').toString('base64')}"}`,
      /could not be decrypted/,
      true
    ]
  ]
  for (const [text, message, desired] of cases) {
    const f = await fixture(t)
    await writeFile(f.path, text)
    const status = await f.manager.start()
    assert.equal(status.effectiveMode, 'loopback')
    assert.equal(lastSpawn(f.w).env.READER_API_KEY, undefined)
    assert.equal(status.desiredEnabled, desired)
    assert.equal(status.hasToken, false)
    assert.match(status.error, message)
    assert.match(status.error, /local-only/)
  }
})

test('after corruption, disable writes a clean file and enable mints a fresh token', async (t) => {
  const f = await fixture(t)
  const garbage = `{"version":1,"enabled":true,"requireToken":true,"encryptedTokenBase64":"${Buffer.from('x').toString('base64')}"}`
  await writeFile(f.path, garbage)
  await f.manager.start()
  const disabled = await f.manager.setEnabled(false)
  assert.equal(disabled.error, null)
  assert.equal(f.w.spawns.length, 1, 'already loopback: persist only')
  assert.deepEqual(await fileState(f.path), {
    version: 1,
    enabled: false,
    requireToken: true,
    encryptedTokenBase64: null
  })

  const g = await fixture(t)
  await writeFile(g.path, garbage)
  await g.manager.start()
  g.w.plans.push('exit')
  await g.manager.setEnabled(true)
  assert.equal(
    await readFile(g.path, 'utf8'),
    garbage,
    'not overwritten before a successful restart'
  )
  const enabled = await g.manager.setEnabled(true)
  assert.equal(enabled.effectiveMode, 'lan')
  assert.ok(isValidLanToken(lastSpawn(g.w).env.READER_API_KEY))
  assert.equal((await fileState(g.path)).enabled, true)
})

test('unavailable secure storage refuses a token, and so a token-requiring LAN', async (t) => {
  const safeStorage = fakeSafeStorage({ available: false })
  const f = await fixture(t, { safeStorage })
  const status = await f.manager.start()
  assert.equal(status.encryptionAvailable, false)
  const rejected = await f.manager.setRequireToken(true)
  assert.equal(rejected.requireToken, false)
  assert.match(rejected.error, /Secure storage.*Require token stays off/)
  assert.equal(f.w.spawns.length, 1)
  assert.equal(await exists(f.path), false)

  // A file that already requires a token (unreadable without the keychain) can't enable LAN.
  const g = await fixture(t, { safeStorage })
  await writeFile(
    g.path,
    '{"version":1,"enabled":false,"requireToken":true,"encryptedTokenBase64":null}'
  )
  await g.manager.start()
  const refused = await g.manager.setEnabled(true)
  assert.equal(refused.effectiveMode, 'loopback')
  assert.match(refused.error, /Secure storage.*LAN access stays off/)
  assert.equal(g.w.spawns.length, 1)
  assert.equal(g.store.saves, 0)
})

test('active narration export blocks every mutation without a state change', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.w.narration = true
  for (const op of [() => f.manager.setEnabled(true), () => f.manager.regenerateToken()]) {
    const status = await op()
    assert.match(status.error, /narration exports/)
    assert.equal(status.effectiveMode, 'loopback')
  }
  assert.equal(f.w.spawns.length, 1)
  assert.equal(f.store.saves, 0)
  // The rejection is a one-off notice, not sticky state.
  assert.equal(f.manager.getStatus().error, null)
})

test('a crashed sidecar shows unknown and is restarted by the next status refresh', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.w.spawns[0].exit(1, null)
  const status = f.manager.getStatus()
  assert.equal(status.effectiveMode, 'unknown')
  assert.match(status.error, /stopped unexpectedly \(exit code 1\)/)
  await f.manager.idle()
  assert.equal(f.manager.getStatus().effectiveMode, 'loopback')
  assert.equal(f.w.spawns.length, 2)
})

test('environment precedence (R5) is deterministic and blocks UI mutation', async (t) => {
  const key = 'k'.repeat(40)
  assert.deepEqual(environmentNetworkConfig({}), { kind: 'none' })
  assert.deepEqual(environmentNetworkConfig({ READER_API_KEY: key }), {
    kind: 'ok',
    config: { mode: 'loopback', token: null, requireToken: true }
  })
  assert.deepEqual(environmentNetworkConfig({ READER_HOST: '127.0.0.1' }).config.mode, 'loopback')
  assert.deepEqual(environmentNetworkConfig({ READER_HOST: '0.0.0.0', READER_API_KEY: key }), {
    kind: 'ok',
    config: { mode: 'lan', token: key, requireToken: true }
  })
  for (const env of [
    { READER_HOST: '0.0.0.0' },
    { READER_HOST: '0.0.0.0', READER_API_KEY: 'short' },
    { READER_HOST: '192.168.1.5', READER_API_KEY: key },
    { READER_HOST: '::' }
  ]) {
    const result = environmentNetworkConfig(env)
    assert.equal(result.kind, 'error', JSON.stringify(env))
    assert.equal(result.message.includes(key), false)
  }

  // LAN from the environment: spawns with the env key; persisted settings untouched.
  const f = await fixture(t, { env: { READER_HOST: '0.0.0.0', READER_API_KEY: key } })
  await writeFile(f.path, 'untouched')
  const status = await f.manager.start()
  assert.equal(status.environmentManaged, true)
  assert.equal(status.effectiveMode, 'lan')
  assert.equal(status.desiredEnabled, true)
  assert.equal(status.hasToken, false)
  assert.equal(lastSpawn(f.w).env.READER_API_KEY, key)
  assert.equal(lastSpawn(f.w).env.READER_HOST, undefined)
  for (const op of [
    () => f.manager.setEnabled(false),
    () => f.manager.setEnabled(true),
    () => f.manager.regenerateToken()
  ]) {
    assert.match((await op()).error, /managed by the READER_HOST/)
  }
  assert.deepEqual(f.manager.copyToken().copied, false)
  assert.equal(f.store.loads, 0)
  assert.equal(f.store.saves, 0)
  assert.equal(await readFile(f.path, 'utf8'), 'untouched')
  assertNoSecrets(status, key)

  // Key without host: loopback, and the key is not passed to the child.
  const g = await fixture(t, { env: { READER_API_KEY: key } })
  assert.equal((await g.manager.start()).effectiveMode, 'loopback')
  assert.equal(lastSpawn(g.w).env.READER_API_KEY, undefined)

  // Invalid env config: error state, no spawn, and no retry spawns later.
  const h = await fixture(t, { env: { READER_HOST: '0.0.0.0', READER_API_KEY: 'short' } })
  const failed = await h.manager.start()
  assert.equal(failed.effectiveMode, 'unknown')
  assert.match(failed.error, /at least 32 characters/)
  h.manager.getStatus()
  await h.manager.idle()
  assert.equal(h.w.spawns.length, 0)
})

test('renderer trust: exact dev origin or the packaged index.html only', () => {
  const dev = rendererTrust('http://localhost:5173/', 'file:///App/out/renderer/index.html')
  assert.equal(isTrustedRendererUrl('http://localhost:5173/#/settings', dev), true)
  assert.equal(isTrustedRendererUrl('http://localhost:5174/', dev), false)
  assert.equal(isTrustedRendererUrl('http://127.0.0.1:5173/', dev), false)
  assert.equal(isTrustedRendererUrl('https://evil.example/', dev), false)
  assert.deepEqual(trustedCorsOrigins(dev), ['http://localhost:5173'])

  const file = rendererTrust(undefined, 'file:///App/out/renderer/index.html')
  assert.equal(isTrustedRendererUrl('file:///App/out/renderer/index.html', file), true)
  assert.equal(isTrustedRendererUrl('file:///App/out/renderer/index.html#x', file), true)
  assert.equal(isTrustedRendererUrl('file:///Users/me/Downloads/evil.html', file), false)
  assert.equal(isTrustedRendererUrl('http://localhost:5173/', file), false)
  for (const bad of [undefined, null, '', 'not a url', 42]) {
    assert.equal(isTrustedRendererUrl(bad, file), false)
  }
  assert.deepEqual(trustedCorsOrigins(file), ['null', 'file://'])

  const sidecar = 'http://127.0.0.1:8865'
  assert.equal(isSidecarRequest('http://127.0.0.1:8865/speak?x=1', sidecar), true)
  assert.equal(isSidecarRequest('http://127.0.0.1:8866/speak', sidecar), false)
  assert.equal(isSidecarRequest('http://localhost:8865/speak', sidecar), false)
  assert.equal(isSidecarRequest('https://127.0.0.1:8865/speak', sidecar), false)
  assert.equal(isSidecarRequest('http://127.0.0.1:8865.evil.example/', sidecar), false)
})

// ---- remediation (A1-A9) -------------------------------------------------------------

test('A1: uvicorn gets a keep-alive cap but no connection cap; the child gets READER_PARENT_PID', async (t) => {
  for (const mode of ['loopback', 'lan']) {
    const args = buildSidecarArgs(mode, 8865)
    // R2-1: a uvicorn-wide connection cap would let LAN peers 503 the local app.
    assert.equal(args.includes('--limit-concurrency'), false)
    assert.equal(args[args.indexOf('--timeout-keep-alive') + 1], '5')
    assert.ok(args.includes('--no-proxy-headers'))
  }
  const env = buildChildEnv(
    { READER_PARENT_PID: '1', PATH: '/bin' },
    { mode: 'loopback', token: null, requireToken: true },
    { localSecret: 's', trustedOrigins: [], instanceId: 'i', port: 8865, parentPid: 4242 }
  )
  assert.equal(env.READER_PARENT_PID, '4242')
  assert.equal(env.PATH, '/bin')

  const f = await fixture(t, { deps: { parentPid: 777 } })
  await f.manager.start()
  assert.equal(lastSpawn(f.w).env.READER_PARENT_PID, '777')
})

test('A2: crash-loop retries back off exponentially to a cap, however often status is polled', async (t) => {
  const clock = { t: 0 }
  const f = await fixture(t, {
    deps: { retryBackoffMs: 5000, retryBackoffMaxMs: 300_000, now: () => clock.t }
  })
  f.w.plans.push(...Array(12).fill('exit'))
  await f.manager.start()
  assert.equal(f.w.spawns.length, 1)
  const delays = []
  let last = 0
  while (delays.length < 9) {
    const before = f.w.spawns.length
    // The renderer polls getStatus constantly; none of these polls may bypass the backoff.
    for (let i = 0; i < 20; i++) f.manager.getStatus()
    await f.manager.idle()
    if (f.w.spawns.length > before) {
      assert.equal(f.w.spawns.length, before + 1, 'one retry per backoff window')
      delays.push(clock.t - last)
      last = clock.t
    }
    clock.t += 1000
  }
  assert.deepEqual(
    delays,
    [5000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]
  )

  // A start that then stays up (stableUptimeMs, default 30s) resets the backoff; a
  // later crash retries after the base delay.
  f.w.plans.length = 0
  while (f.manager.getStatus().effectiveMode !== 'loopback') {
    await f.manager.idle()
    clock.t += 1000
  }
  clock.t += 30_000
  const spawns = f.w.spawns.length
  const crashedAt = clock.t
  lastSpawn(f.w).exit(1, null)
  for (; clock.t < crashedAt + 5000; clock.t += 1000) {
    f.manager.getStatus()
    await f.manager.idle()
    assert.equal(f.w.spawns.length, spawns)
  }
  f.manager.getStatus()
  await f.manager.idle()
  assert.equal(f.w.spawns.length, spawns + 1)
  assert.equal(f.manager.getStatus().effectiveMode, 'loopback')
})

test('R2-2: a child that crashes soon after ready keeps escalating the backoff', async (t) => {
  const clock = { t: 0 }
  const f = await fixture(t, {
    deps: {
      retryBackoffMs: 5000,
      retryBackoffMaxMs: 300_000,
      stableUptimeMs: 30_000,
      now: () => clock.t
    }
  })
  await f.manager.start()
  const delays = []
  for (let round = 0; round < 3; round++) {
    clock.t += 1000 // up for 1s only, then crash
    lastSpawn(f.w).exit(1, null)
    const crashedAt = clock.t
    const before = f.w.spawns.length
    while (f.w.spawns.length === before) {
      f.manager.getStatus()
      await f.manager.idle()
      if (f.w.spawns.length === before) clock.t += 1000
    }
    delays.push(clock.t - crashedAt)
    assert.equal(f.manager.getStatus().effectiveMode, 'loopback')
  }
  assert.deepEqual(delays, [5000, 10_000, 20_000])

  // Staying up for stableUptimeMs resets it: the next crash retries after the base delay.
  clock.t += 30_000
  lastSpawn(f.w).exit(1, null)
  const crashedAt = clock.t
  const before = f.w.spawns.length
  while (f.w.spawns.length === before) {
    f.manager.getStatus()
    await f.manager.idle()
    if (f.w.spawns.length === before) clock.t += 1000
  }
  assert.equal(clock.t - crashedAt, 5000)
})

test('R3-1: waitReady fails fast on a 503 — our sidecar never 503s a loopback /health', async (t) => {
  const f = await fixture(t)
  const realProbe = f.w.probe
  let probes503 = 0
  f.w.probe = async (secret) => {
    const result = await realProbe(secret)
    if (secret !== null && result) {
      probes503++
      return { status: 503, body: null }
    }
    return result
  }
  const failed = await f.manager.start()
  assert.equal(probes503, 1, 'no polling through a 503')
  assert.notEqual(failed.effectiveMode, 'loopback')
  assert.match(failed.error, /another process/i)
  assert.doesNotMatch(failed.error, /did not become ready in time/)

  // Enabling LAN through a 503 also fails as "not ours" and rolls back.
  const g = await fixture(t)
  await g.manager.start()
  const gProbe = g.w.probe
  let busy = false
  g.w.probe = async (secret) => {
    const result = await gProbe(secret)
    return busy && secret !== null && result ? { status: 503, body: null } : result
  }
  busy = true
  const lan = await g.manager.setEnabled(true)
  busy = false
  assert.notEqual(lan.effectiveMode, 'lan')
  assert.ok(lan.error, 'the failed enable reports an error')
})

test('R4-2: waitReady treats a thrown probe as no answer and keeps polling', async (t) => {
  const f = await fixture(t)
  const realProbe = f.w.probe
  let thrown = 0
  f.w.probe = async (secret) => {
    if (secret !== null && thrown < 2) {
      thrown++
      throw new Error('socket hang up')
    }
    return realProbe(secret)
  }
  const status = await f.manager.start()
  assert.equal(thrown, 2)
  assert.equal(status.effectiveMode, 'loopback')
  assert.equal(status.error, null)
  assert.equal(f.w.spawns.length, 1, 'no respawn for a thrown probe')
})

test('A3: a child that dies while the setting is being saved keeps its error', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.store.duringSave = async () => {
    f.store.duringSave = null
    lastSpawn(f.w).exit(1, null)
    await settle()
  }
  const status = await f.manager.setEnabled(true)
  assert.equal(status.effectiveMode, 'unknown')
  assert.match(status.error, /stopped unexpectedly \(exit code 1\)/)
})

test('A4: copyToken is refused while a network change is pending', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setRequireToken(true)
  await f.manager.setEnabled(true)
  const regenerating = f.manager.regenerateToken()
  const refused = f.manager.copyToken()
  assert.equal(refused.copied, false)
  assert.match(refused.error, /changing/)
  assert.equal(f.w.clipboard, null)
  await regenerating
  assert.deepEqual(f.manager.copyToken(), { copied: true })
  assert.equal(f.w.clipboard, lastSpawn(f.w).env.READER_API_KEY, 'the new token, never the old one')
})

test('A5: periodic ownership re-verify flags an impostor on the port and recovers', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  const ours = f.w.listener
  assert.ok(ours.child && !ours.child.exited)

  // No answer (network error / timeout) is inconclusive.
  f.w.listener = null
  await flush() // let any verify started by the last getStatus() settle
  f.manager.refresh()
  await flush()
  assert.equal(f.manager.getStatus().effectiveMode, 'loopback')
  const realProbe = f.w.probe
  f.w.probe = async () => {
    throw new Error('timeout')
  }
  await flush()
  f.manager.refresh()
  await flush()
  assert.equal(f.manager.getStatus().effectiveMode, 'loopback')

  // R3-1: a 503-only squatter is detected (our sidecar never 503s loopback /health).
  f.w.probe = async () => ({ status: 503, body: null })
  await flush()
  f.manager.refresh()
  await flush()
  const squatted = f.manager.getStatus()
  assert.equal(squatted.effectiveMode, 'unknown')
  assert.match(squatted.error, /Another process is answering on port 8865/)
  f.w.probe = realProbe
  f.w.listener = ours
  await flush()
  f.manager.refresh()
  await flush()
  assert.equal(f.manager.getStatus().effectiveMode, 'loopback')
  assert.equal(f.manager.getStatus().error, null)

  // Something else answers loopback while our child still runs.
  f.w.listener = { external: true, instanceId: 'someone-else', mode: 'loopback' }
  await flush() // let any verify started by the last getStatus() settle
  f.manager.refresh()
  await flush()
  const lost = f.manager.getStatus()
  assert.equal(lost.effectiveMode, 'unknown')
  assert.match(lost.error, /Another process is answering on port 8865/)
  assert.equal(f.w.spawns.length, 1, 'never spawns beside the owned child')
  assert.deepEqual(ours.child.kills, [], 'never kills on a failed check')

  f.w.listener = ours
  await flush() // let any verify started by the last getStatus() settle
  f.manager.refresh()
  await flush()
  const back = f.manager.getStatus()
  assert.equal(back.effectiveMode, 'loopback')
  assert.equal(back.error, null)
})

test('A5: the re-verify is throttled', async (t) => {
  const clock = { t: 0 }
  const f = await fixture(t, { deps: { verifyIntervalMs: 5000, now: () => clock.t } })
  await f.manager.start()
  const probes = f.w.probes
  for (let i = 0; i < 10; i++) f.manager.getStatus()
  await flush()
  assert.equal(f.w.probes, probes)
  clock.t = 5000
  for (let i = 0; i < 10; i++) f.manager.getStatus()
  await flush()
  assert.equal(f.w.probes, probes + 1)
})

test('A8: LAN desired at startup but LAN spawn fails falls back to loopback with an error', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setEnabled(true)
  await f.manager.shutdown()

  const again = await fixture(t, { directory: f.directory })
  again.w.plans.push('exit')
  const status = await again.manager.start()
  assert.equal(status.effectiveMode, 'loopback')
  assert.equal(status.desiredEnabled, true, 'the saved preference is kept')
  assert.match(
    status.error,
    /LAN access could not start \(.*exited during startup.*\)\. Reader is local-only/
  )
  assert.deepEqual(
    again.w.spawns.map((c) => c.env.READER_NETWORK_MODE),
    ['lan', 'loopback']
  )
  assert.equal(lastSpawn(again.w).env.READER_API_KEY, undefined)
  assert.equal((await fileState(again.path)).enabled, true, 'nothing rewritten')
})

for (const [initialRequireToken, nextRequireToken] of [
  [false, true],
  [true, false]
]) {
  test(`require token: changing ${initialRequireToken ? 'on' : 'off'} to ${nextRequireToken ? 'on' : 'off'} retries LAN from loopback fallback`, async (t) => {
    const writer = await fixture(t)
    await writer.manager.start()
    if (initialRequireToken) await writer.manager.setRequireToken(true)
    await writer.manager.setEnabled(true)
    await writer.manager.shutdown()

    const f = await fixture(t, { directory: writer.directory })
    f.w.plans.push('exit')
    const fallback = await f.manager.start()
    assert.equal(fallback.desiredEnabled, true)
    assert.equal(fallback.effectiveMode, 'loopback')
    assert.equal(fallback.requireToken, initialRequireToken)
    assert.match(fallback.error, /LAN access could not start/)

    const loopback = lastSpawn(f.w)
    const status = await f.manager.setRequireToken(nextRequireToken)
    assert.equal(loopback.exited, true, 'the fallback sidecar was stopped for the retry')
    assert.equal(status.desiredEnabled, true)
    assert.equal(status.effectiveMode, 'lan')
    assert.equal(status.requireToken, nextRequireToken)
    assert.equal(status.runningRequireToken, nextRequireToken)
    assert.equal(status.error, null)
    assert.equal((await fileState(f.path)).requireToken, nextRequireToken)
    assert.equal(lastSpawn(f.w).env.READER_NETWORK_MODE, 'lan')
    assert.equal(lastSpawn(f.w).env.READER_REQUIRE_API_KEY, nextRequireToken ? '1' : '0')
    if (nextRequireToken) assert.ok(isValidLanToken(lastSpawn(f.w).env.READER_API_KEY))
    else assert.equal(lastSpawn(f.w).env.READER_API_KEY, undefined)
    assert.equal(f.w.live(), 1)
  })
}

test('A8: quit during a transaction longer than shutdownWaitMs stops the starting child', async (t) => {
  const f = await fixture(t, { deps: { readyTimeoutMs: 60_000, shutdownWaitMs: 20 } })
  await f.manager.start()
  f.w.plans.push('hang')
  const change = f.manager.setEnabled(true)
  while (f.w.spawns.length < 2) await settle()
  const starting = lastSpawn(f.w)
  assert.equal(starting.exited, false)

  const began = Date.now()
  await f.manager.shutdown()
  assert.ok(Date.now() - began < 2000, 'quit did not wait for the ready timeout')
  assert.deepEqual(starting.kills, ['SIGTERM'])
  const status = await change
  assert.notEqual(status.effectiveMode, 'lan')
  assert.match(status.error, /quitting/)
  assert.ok(
    f.w.spawns.every((child) => child.exited),
    'no sidecar left running'
  )
  assert.equal(f.w.spawns.length, 2, 'rollback did not spawn during quit')
  assert.equal(await exists(f.path), false)
  f.manager.getStatus()
  await f.manager.idle()
  assert.equal(f.w.spawns.length, 2)
})

test('A7: IPC sender assertion rejects foreign and missing frames', () => {
  const file = rendererTrust(undefined, 'file:///App/out/renderer/index.html')
  assert.doesNotThrow(() =>
    assertTrustedSender({ senderFrame: { url: 'file:///App/out/renderer/index.html' } }, file)
  )
  for (const event of [
    { senderFrame: { url: 'file:///Users/me/Downloads/evil.html' } },
    { senderFrame: { url: 'https://evil.example/' } },
    { senderFrame: null },
    { senderFrame: {} },
    {},
    {
      get senderFrame() {
        throw new Error('frame destroyed')
      }
    }
  ]) {
    assert.throws(() => assertTrustedSender(event, file), /Untrusted sender/)
  }
})

test('A7: the header injector strips forged secrets and only injects for Reader frames to the sidecar', () => {
  const trust = rendererTrust(undefined, 'file:///App/out/renderer/index.html')
  const inject = createLocalClientHeaderInjector({
    headerName: 'X-Reader-Local-Client',
    sidecarOrigin: 'http://127.0.0.1:8865',
    trust,
    secret: () => 'REAL-SECRET'
  })
  const run = (details) => {
    let out
    inject({ requestHeaders: {}, ...details }, (response) => (out = response.requestHeaders))
    return out
  }
  const own = { frame: { url: 'file:///App/out/renderer/index.html' } }

  assert.deepEqual(run({ url: 'http://127.0.0.1:8865/speak', ...own }), {
    'X-Reader-Local-Client': 'REAL-SECRET'
  })
  // A renderer-forged header (any case) is replaced, never forwarded.
  const forged = run({
    url: 'http://127.0.0.1:8865/speak',
    requestHeaders: {
      'x-reader-local-client': 'forged',
      'X-READER-LOCAL-CLIENT': 'forged2',
      A: 'b'
    },
    ...own
  })
  assert.deepEqual(forged, { A: 'b', 'X-Reader-Local-Client': 'REAL-SECRET' })
  // Foreign or missing frames get nothing, and their forged header is still stripped.
  for (const frame of [
    { frame: { url: 'file:///Users/me/evil.html' } },
    { frame: null },
    { frame: null, webContents: null },
    {
      frame: null,
      webContents: {
        getURL() {
          throw new Error('destroyed')
        }
      }
    }
  ]) {
    assert.deepEqual(
      run({
        url: 'http://127.0.0.1:8865/speak',
        requestHeaders: { 'X-Reader-Local-Client': 'forged' },
        ...frame
      }),
      {}
    )
  }
  // Falls back to the webContents URL when the frame is unavailable.
  assert.equal(
    run({
      url: 'http://127.0.0.1:8865/voices',
      frame: null,
      webContents: { getURL: () => 'file:///App/out/renderer/index.html' }
    })['X-Reader-Local-Client'],
    'REAL-SECRET'
  )
  // Never injected for anything but the exact sidecar origin.
  for (const url of [
    'http://127.0.0.1:8865@evil.example/speak',
    'http://127.0.0.1:8865@evil/speak',
    'http://127.0.0.1:8866/speak',
    'http://localhost:8865/speak',
    'https://127.0.0.1:8865/speak',
    'http://127.0.0.1:8865.evil.example/speak',
    'https://evil.example/?u=http://127.0.0.1:8865/',
    'not a url'
  ]) {
    assert.deepEqual(run({ url, ...own }), {}, url)
  }
})

test('A9: the main window may only navigate to the trusted renderer; only http(s) opens externally', () => {
  const file = rendererTrust(undefined, 'file:///App/out/renderer/index.html')
  assert.equal(isAllowedNavigation('file:///App/out/renderer/index.html', file), true)
  for (const url of [
    'file:///Users/me/Desktop/dropped.md', // a file dropped on the window
    'file:///etc/passwd',
    'https://evil.example/',
    'http://127.0.0.1:8865/docs',
    'javascript:alert(1)',
    ''
  ]) {
    assert.equal(isAllowedNavigation(url, file), false, url)
  }
  const dev = rendererTrust('http://localhost:5173/', 'file:///App/out/renderer/index.html')
  assert.equal(isAllowedNavigation('http://localhost:5173/', dev), true)
  assert.equal(isAllowedNavigation('http://localhost:5173.evil.example/', dev), false)

  assert.equal(isSafeExternalUrl('https://example.com/a'), true)
  assert.equal(isSafeExternalUrl('http://example.com/a'), true)
  for (const url of [
    'file:///Applications/Calculator.app',
    'smb://host/share',
    'javascript:x',
    'x'
  ]) {
    assert.equal(isSafeExternalUrl(url), false, url)
  }
})

// ---- "Require token" (off by default) ------------------------------------------------

const envOptions = {
  localSecret: 's',
  trustedOrigins: [],
  instanceId: 'i',
  port: 8865,
  parentPid: 1
}

test('require token: child env passes READER_REQUIRE_API_KEY and the key only when required', () => {
  assert.ok(MANAGED_ENV_KEYS.includes('READER_REQUIRE_API_KEY'))
  const inherited = { READER_API_KEY: 'k'.repeat(40), READER_REQUIRE_API_KEY: '1', PATH: '/bin' }
  const key = 'T'.repeat(43)
  const open = buildChildEnv(
    inherited,
    { mode: 'lan', token: key, requireToken: false },
    envOptions
  )
  assert.equal(open.READER_REQUIRE_API_KEY, '0')
  assert.equal(open.READER_API_KEY, undefined, 'never passed with the token off, even if set')
  assert.equal(open.READER_NETWORK_MODE, 'lan')
  const guarded = buildChildEnv(
    inherited,
    { mode: 'lan', token: key, requireToken: true },
    envOptions
  )
  assert.equal(guarded.READER_REQUIRE_API_KEY, '1')
  assert.equal(guarded.READER_API_KEY, key)
  const local = buildChildEnv(
    inherited,
    { mode: 'loopback', token: null, requireToken: true },
    envOptions
  )
  assert.equal(local.READER_REQUIRE_API_KEY, '1')
  assert.equal(local.READER_API_KEY, undefined)
  assert.throws(
    () => buildChildEnv({}, { mode: 'lan', token: null, requireToken: true }, envOptions),
    /requires a token/
  )
})

test('require token: off by default, so enabling LAN needs no token and no secure storage', async (t) => {
  const safeStorage = fakeSafeStorage({ available: false })
  const f = await fixture(t, { safeStorage })
  const first = await f.manager.start()
  assert.equal(first.requireToken, false)
  const enabled = await f.manager.setEnabled(true)
  assert.equal(enabled.effectiveMode, 'lan')
  assert.equal(enabled.requireToken, false)
  assert.equal(enabled.hasToken, false)
  assert.equal(enabled.error, null)
  const child = lastSpawn(f.w)
  assert.equal(child.env.READER_REQUIRE_API_KEY, '0')
  assert.equal(child.env.READER_API_KEY, undefined)
  assert.deepEqual(await fileState(f.path), {
    version: 1,
    enabled: true,
    requireToken: false,
    encryptedTokenBase64: null
  })
  assert.match(f.manager.copyToken().error, /Require token is off/)

  await f.manager.shutdown()
  const again = await fixture(t, { directory: f.directory, safeStorage })
  const reloaded = await again.manager.start()
  assert.equal(reloaded.effectiveMode, 'lan')
  assert.equal(reloaded.requireToken, false)
  assert.equal(lastSpawn(again.w).env.READER_REQUIRE_API_KEY, '0')
})

test('require token: toggling while LAN runs restarts the sidecar, then persists', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setEnabled(true)
  const spawns = f.w.spawns.length

  const on = await f.manager.setRequireToken(true)
  assert.equal(on.effectiveMode, 'lan')
  assert.equal(on.requireToken, true)
  assert.equal(on.hasToken, true)
  assert.equal(on.error, null)
  assert.equal(f.w.spawns.length, spawns + 1)
  const token = lastSpawn(f.w).env.READER_API_KEY
  assert.ok(isValidLanToken(token), 'turning it on mints a token')
  assert.equal(lastSpawn(f.w).env.READER_REQUIRE_API_KEY, '1')
  const stored = await fileState(f.path)
  assert.equal(stored.requireToken, true)
  assert.equal(stored.enabled, true)
  assert.ok(stored.encryptedTokenBase64)
  assert.equal((await readFile(f.path, 'utf8')).includes(token), false)
  assertNoSecrets(on, token)
  assertNoSecrets(f.logs, token)
  assert.deepEqual(f.manager.copyToken(), { copied: true })
  assert.equal(f.w.clipboard, token)

  const off = await f.manager.setRequireToken(false)
  assert.equal(off.effectiveMode, 'lan')
  assert.equal(off.requireToken, false)
  assert.equal(off.hasToken, true, 'the token is kept for later')
  assert.equal(lastSpawn(f.w).env.READER_REQUIRE_API_KEY, '0')
  assert.equal(lastSpawn(f.w).env.READER_API_KEY, undefined)
  assert.equal((await fileState(f.path)).requireToken, false)
  assert.equal((await fileState(f.path)).encryptedTokenBase64, stored.encryptedTokenBase64)

  await f.manager.setRequireToken(true)
  assert.equal(lastSpawn(f.w).env.READER_API_KEY, token, 'turning it back on reuses the token')
})

test('require token: while LAN is off it only persists; repeats are no-ops', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  const unchanged = await f.manager.setRequireToken(false)
  assert.equal(unchanged.error, null)
  assert.equal(f.store.saves, 0)
  const on = await f.manager.setRequireToken(true)
  assert.equal(on.effectiveMode, 'loopback')
  assert.equal(on.requireToken, true)
  assert.equal(on.desiredEnabled, false)
  assert.equal(f.w.spawns.length, 1, 'no restart while LAN is off')
  assert.equal(f.store.saves, 1)
  const stored = await fileState(f.path)
  assert.equal(stored.enabled, false)
  assert.equal(stored.requireToken, true)
  await f.manager.setRequireToken(true)
  assert.equal(f.store.saves, 1)
  const enabled = await f.manager.setEnabled(true)
  assert.equal(enabled.effectiveMode, 'lan')
  assert.ok(isValidLanToken(lastSpawn(f.w).env.READER_API_KEY))
})

test('require token: a failed restart or save rolls back to the previous runtime', async (t) => {
  for (const failure of ['exit', 'wrongAuth', 'save']) {
    const f = await fixture(t)
    await f.manager.start()
    await f.manager.setEnabled(true)
    const before = await readFile(f.path, 'utf8')
    if (failure === 'save') f.store.failSave = true
    else f.w.plans.push(failure)
    const status = await f.manager.setRequireToken(true)
    assert.equal(status.effectiveMode, 'lan', failure)
    assert.equal(status.requireToken, false, failure)
    assert.equal(status.hasToken, false, failure)
    assert.match(status.error, /previous setting was restored/, failure)
    if (failure === 'wrongAuth') assert.match(status.error, /wrong token requirement/)
    if (failure === 'save') assert.match(status.error, /Could not save.*disk full/)
    const restored = lastSpawn(f.w)
    assert.equal(restored.env.READER_REQUIRE_API_KEY, '0', failure)
    assert.equal(restored.env.READER_API_KEY, undefined, failure)
    assert.equal(await readFile(f.path, 'utf8'), before, `${failure}: file untouched`)
    assert.equal(f.w.live(), 1)
  }
})

test('require token: a failed save while LAN is off reports and changes nothing', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.store.failSave = true
  const status = await f.manager.setRequireToken(true)
  assert.equal(status.requireToken, false)
  assert.match(status.error, /Could not save the network setting: disk full/)
  assert.equal(f.w.spawns.length, 1)
})

test('require token: rejected like other mutations (exports, environment, external)', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.w.narration = true
  assert.match((await f.manager.setRequireToken(true)).error, /narration exports/)
  assert.equal(f.store.saves, 0)

  const key = 'k'.repeat(40)
  const g = await fixture(t, { env: { READER_HOST: '0.0.0.0', READER_API_KEY: key } })
  const managed = await g.manager.start()
  assert.equal(managed.requireToken, true, 'the legacy environment path always requires its key')
  assert.equal(lastSpawn(g.w).env.READER_REQUIRE_API_KEY, '1')
  const refused = await g.manager.setRequireToken(false)
  assert.match(refused.error, /managed by the READER_HOST/)
  assert.equal(lastSpawn(g.w).env.READER_API_KEY, key)
  assert.equal(g.store.saves, 0)

  const h = await fixture(t, { external: true })
  assert.equal((await h.manager.start()).effectiveMode, 'external')
  assert.match((await h.manager.setRequireToken(true)).error, /Another process/)
  assert.equal(h.w.spawns.length, 0)
  assert.equal(h.store.saves, 0)

  await assert.rejects(f.manager.setRequireToken('yes'), TypeError)
  await assert.rejects(f.manager.setRequireToken(), TypeError)
})

test('require token: after a corrupt file, setting it writes a clean file with LAN off', async (t) => {
  const f = await fixture(t)
  await writeFile(
    f.path,
    '{"version":1,"enabled":true,"requireToken":true,"encryptedTokenBase64":null}'
  )
  const start = await f.manager.start()
  assert.equal(start.effectiveMode, 'loopback')
  assert.ok(start.error)
  const status = await f.manager.setRequireToken(false)
  assert.equal(status.effectiveMode, 'loopback')
  assert.equal(status.error, null)
  assert.deepEqual(await fileState(f.path), {
    version: 1,
    enabled: false,
    requireToken: false,
    encryptedTokenBase64: null
  })
})

test('require token: a sidecar misreporting auth_required is never accepted as ours', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  f.w.plans.push('wrongAuth')
  const status = await f.manager.setEnabled(true)
  assert.equal(status.effectiveMode, 'loopback')
  assert.match(status.error, /wrong token requirement/)
  assert.equal(await exists(f.path), false)
})

/** Make the periodic ownership check fail once, then let our child answer again. */
async function loseOwnershipBriefly(f) {
  const ours = f.w.listener
  f.w.listener = { external: true, instanceId: 'someone-else', mode: 'lan' }
  await flush()
  f.manager.refresh()
  await flush()
  f.w.listener = ours
  return ours
}

test('require token: after a failed ownership check, turning it on still restarts the keyless sidecar', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setEnabled(true)
  const keyless = lastSpawn(f.w)
  assert.equal(keyless.env.READER_REQUIRE_API_KEY, '0')
  await loseOwnershipBriefly(f)
  const lost = f.manager.getStatus()
  assert.equal(lost.effectiveMode, 'unknown')
  assert.equal(lost.runningRequireToken, false, 'the keyless child is still running')
  await flush()

  const on = await f.manager.setRequireToken(true)
  assert.equal(keyless.exited, true, 'the stale keyless child was stopped')
  const child = lastSpawn(f.w)
  assert.notEqual(child, keyless)
  assert.equal(child.env.READER_REQUIRE_API_KEY, '1')
  assert.ok(isValidLanToken(child.env.READER_API_KEY))
  assert.equal(on.effectiveMode, 'lan')
  assert.equal(on.requireToken, true)
  assert.equal(on.runningRequireToken, true)
  assert.equal(on.error, null)
  assert.equal((await fileState(f.path)).requireToken, true)
  assert.equal(f.w.live(), 1)
  assertNoSecrets(on, child.env.READER_API_KEY)
})

test('require token: if the port is really taken, turning it on leaves no keyless sidecar and saves nothing', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setEnabled(true)
  const keyless = lastSpawn(f.w)
  const before = await readFile(f.path, 'utf8')
  // An impostor keeps answering on loopback while our child still runs.
  f.w.listener = { external: true, instanceId: 'someone-else', mode: 'lan' }
  await flush()
  f.manager.refresh()
  await flush()
  const status = await f.manager.setRequireToken(true)
  assert.equal(keyless.exited, true)
  assert.equal(f.w.live(), 0)
  assert.equal(status.effectiveMode, 'external')
  assert.equal(status.runningRequireToken, null)
  assert.match(status.error, /Could not apply the network change/)
  assert.equal(await readFile(f.path, 'utf8'), before, 'file untouched')
})

test('require token: after a failed ownership check, disabling LAN restarts in loopback', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setEnabled(true)
  const keyless = lastSpawn(f.w)
  await loseOwnershipBriefly(f)
  assert.equal(f.manager.getStatus().effectiveMode, 'unknown')
  await flush()
  const off = await f.manager.setEnabled(false)
  assert.equal(keyless.exited, true)
  assert.equal(lastSpawn(f.w).env.READER_NETWORK_MODE, 'loopback')
  assert.equal(off.effectiveMode, 'loopback')
  assert.equal(off.runningRequireToken, null)
  assert.equal((await fileState(f.path)).enabled, false)
})

test('require token: the periodic check rejects our instance reporting the wrong auth_required', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setEnabled(true)
  const ours = f.w.listener
  assert.equal(ours.authRequired, false)
  ours.authRequired = true // same instance id and mode, wrong token requirement
  await flush()
  f.manager.refresh()
  await flush()
  const lost = f.manager.getStatus()
  assert.equal(lost.effectiveMode, 'unknown')
  assert.match(lost.error, /Another process is answering on port 8865/)
  assert.equal(lost.runningRequireToken, false)
  assert.deepEqual(ours.child.kills, [], 'never kills on a failed check')

  ours.authRequired = false
  await flush()
  f.manager.refresh()
  await flush()
  const back = f.manager.getStatus()
  assert.equal(back.effectiveMode, 'lan')
  assert.equal(back.error, null)
})

test('require token: back-to-back on then off, the last one wins on disk and in the child', async (t) => {
  const f = await fixture(t)
  await f.manager.start()
  await f.manager.setEnabled(true)
  const [on, off] = await Promise.all([
    f.manager.setRequireToken(true),
    f.manager.setRequireToken(false)
  ])
  assert.equal(on.error, null)
  assert.equal(off.error, null)
  assert.equal(off.requireToken, false)
  assert.equal(off.runningRequireToken, false)
  assert.equal(f.manager.getStatus().requireToken, false)
  assert.equal((await fileState(f.path)).requireToken, false)
  const child = lastSpawn(f.w)
  assert.equal(child.exited, false)
  assert.equal(child.env.READER_REQUIRE_API_KEY, '0')
  assert.equal(child.env.READER_API_KEY, undefined)
  assert.equal(f.w.live(), 1)
  assert.equal(f.w.maxLive, 1)
})

test('require token off: a ciphertext the keychain cannot read is kept through every save', async (t) => {
  const writer = await fixture(t)
  await writer.manager.start()
  await writer.manager.setRequireToken(true)
  const original = await fileState(writer.path)
  assert.deepEqual(writer.manager.copyToken(), { copied: true })
  const token = writer.w.clipboard
  assert.ok(isValidLanToken(token))
  await writer.manager.setRequireToken(false)
  await writer.manager.shutdown()

  // Next launch: the keychain is unavailable.
  const safeStorage = fakeSafeStorage({ available: false })
  const f = await fixture(t, { directory: writer.directory, safeStorage })
  const started = await f.manager.start()
  assert.equal(started.error, null)
  assert.equal(started.hasToken, false)
  await f.manager.setEnabled(true)
  assert.equal((await fileState(f.path)).encryptedTokenBase64, original.encryptedTokenBase64)
  assert.match((await f.manager.setRequireToken(true)).error, /Require token stays off/)
  await f.manager.setEnabled(false)
  assert.deepEqual(await fileState(f.path), {
    version: 1,
    enabled: false,
    requireToken: false,
    encryptedTokenBase64: original.encryptedTokenBase64
  })
  await f.manager.shutdown()

  // Keychain back: turning it on reuses the original token.
  const g = await fixture(t, { directory: writer.directory })
  await g.manager.start()
  await g.manager.setEnabled(true)
  await g.manager.setRequireToken(true)
  assert.equal(lastSpawn(g.w).env.READER_API_KEY, token)
})

test('require token: disabling after a "token required but missing" error stops the error on relaunch', async (t) => {
  const f = await fixture(t)
  await writeFile(
    f.path,
    '{"version":1,"enabled":true,"requireToken":true,"encryptedTokenBase64":null}'
  )
  assert.ok((await f.manager.start()).error)
  const off = await f.manager.setEnabled(false)
  assert.equal(off.error, null)
  await f.manager.shutdown()
  const again = await fixture(t, { directory: f.directory })
  const relaunched = await again.manager.start()
  assert.equal(relaunched.error, null)
  assert.equal(relaunched.effectiveMode, 'loopback')
  const on = await again.manager.setEnabled(true)
  assert.equal(on.effectiveMode, 'lan')
  assert.ok(isValidLanToken(lastSpawn(again.w).env.READER_API_KEY), 'enabling mints a token')
})

test('lan IPC argument validation: exact arity and exact boolean', () => {
  assert.equal(expectOneBoolean('lan:setRequireToken', [true]), true)
  assert.equal(expectOneBoolean('lan:setRequireToken', [false]), false)
  for (const args of [[], [true, true], ['true'], [1], [0], [null], [undefined], [{}], [[true]]]) {
    assert.throws(
      () => expectOneBoolean('lan:setRequireToken', args),
      /lan:setRequireToken takes one boolean/,
      JSON.stringify(args)
    )
  }
  assert.doesNotThrow(() => expectNoArgs('lan:copyToken', []))
  assert.throws(() => expectNoArgs('lan:copyToken', [undefined]), /takes no arguments/)
})
