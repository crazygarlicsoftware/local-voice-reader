// Owns the FastAPI sidecar's lifecycle and the LAN-access state machine.
//
// Every mutation (startup, enable, disable, regenerate, require-token, retry) runs through one
// promise queue, so rapid clicks can't start two sidecars or persist out of order.
// A settings change is a transaction: restart the owned sidecar in the candidate
// mode, prove the new process is ours and in that mode (instance id + network_mode
// from /health), then persist; any failure restores the previous runtime and leaves
// the file untouched. A process we did not spawn is never reused or killed.
import { randomBytes } from 'node:crypto'
import type { LanAccessStatus, LanCopyResult } from '../shared/lanAccess'
import { generateLanToken, type LanSettingsStore } from './lanSettings'

export type NetworkMode = 'loopback' | 'lan'
export type EffectiveMode = LanAccessStatus['effectiveMode']

export interface RuntimeConfig {
  mode: NetworkMode
  /** The LAN token (or legacy READER_API_KEY); only ever set in 'lan' mode with requireToken. */
  token: string | null
  /**
   * Whether remote peers must send the token (READER_REQUIRE_API_KEY). Always true in
   * loopback mode (the server's safe default); false only for LAN with "Require token" off.
   */
  requireToken: boolean
}

export const LOOPBACK_CONFIG: RuntimeConfig = Object.freeze({
  mode: 'loopback',
  token: null,
  requireToken: true
})

export interface ChildLike {
  kill(signal?: NodeJS.Signals): boolean
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown
  once(event: 'error', listener: (error: Error) => void): unknown
}

/** Any HTTP answer on the port; null when nothing answered (refused/timeout). */
export interface ProbeResult {
  status: number
  body: unknown
}

export interface SidecarManagerDeps {
  port: number
  /** Environment the child inherits (already including PATH, HF_HUB_OFFLINE, READER_LOG_DIR). */
  env: NodeJS.ProcessEnv
  /** Exact origins for the sidecar's CORS list. Never an authorization input. */
  trustedOrigins: string[]
  store: LanSettingsStore
  spawn(args: string[], env: NodeJS.ProcessEnv): ChildLike
  /** GET /health on loopback, sending X-Reader-Local-Client when a secret is given. */
  probe(localSecret: string | null): Promise<ProbeResult | null>
  narrationActive(): boolean
  networkUrls(): Array<{ interface: string; url: string }>
  writeClipboard(text: string): void
  localSecret?: string
  randomId?: () => string
  generateToken?: () => string
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  readyTimeoutMs?: number
  exitTimeoutMs?: number
  pollIntervalMs?: number
  shutdownWaitMs?: number
  /** First retry delay after a failed (re)start; doubles per failure up to retryBackoffMaxMs. */
  retryBackoffMs?: number
  retryBackoffMaxMs?: number
  /**
   * A child must stay up this long after becoming ready before its crash resets the
   * backoff; a child that crashes sooner counts as another failed start (default 30s).
   */
  stableUptimeMs?: number
  /** Minimum gap between ownership re-checks of a running child. */
  verifyIntervalMs?: number
  /** Passed to the child as READER_PARENT_PID (its parent-death watchdog). */
  parentPid?: number
  log?: (message: string) => void
}

export const MIN_ENV_KEY_LENGTH = 32

/** Variables the app always sets itself; inherited values are dropped first. */
export const MANAGED_ENV_KEYS = [
  'READER_API_KEY',
  'READER_REQUIRE_API_KEY',
  'READER_HOST',
  'READER_LOCAL_CLIENT_SECRET',
  'READER_TRUSTED_ORIGINS',
  'READER_NETWORK_MODE',
  'READER_INSTANCE_ID',
  'READER_PORT',
  'READER_PARENT_PID'
] as const

/**
 * Idle keep-alives close quickly. There is deliberately no uvicorn --limit-concurrency:
 * it counts every connection, so unauthenticated LAN peers could exhaust it and make
 * uvicorn 503 the local app. The sidecar caps remote in-flight requests itself.
 */
export const SIDECAR_KEEP_ALIVE_SECONDS = 5

export function buildSidecarArgs(mode: NetworkMode, port: number): string[] {
  return [
    '-m',
    'uvicorn',
    'main:app',
    '--host',
    mode === 'lan' ? '0.0.0.0' : '127.0.0.1',
    '--port',
    String(port),
    // Defense in depth: the peer address must come from the socket, never a header.
    '--no-proxy-headers',
    '--timeout-keep-alive',
    String(SIDECAR_KEEP_ALIVE_SECONDS)
  ]
}

export function buildChildEnv(
  base: NodeJS.ProcessEnv,
  config: RuntimeConfig,
  options: {
    localSecret: string
    trustedOrigins: string[]
    instanceId: string
    port: number
    parentPid: number
  }
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const key of MANAGED_ENV_KEYS) delete env[key]
  env.READER_NETWORK_MODE = config.mode
  env.READER_LOCAL_CLIENT_SECRET = options.localSecret
  env.READER_TRUSTED_ORIGINS = options.trustedOrigins.join(',')
  env.READER_INSTANCE_ID = options.instanceId
  env.READER_PORT = String(options.port)
  // The sidecar exits on its own if this process dies without stopping it.
  env.READER_PARENT_PID = String(options.parentPid)
  if (config.mode === 'lan' && !config.requireToken) {
    // "Require token" off: remote peers skip the key check and the route allowlist (limits stay).
    env.READER_REQUIRE_API_KEY = '0'
    return env
  }
  env.READER_REQUIRE_API_KEY = '1'
  if (config.mode === 'lan') {
    if (!config.token) throw new Error('LAN mode requires a token')
    env.READER_API_KEY = config.token
  }
  return env
}

export type EnvNetworkConfig =
  { kind: 'none' } | { kind: 'ok'; config: RuntimeConfig } | { kind: 'error'; message: string }

/** Legacy READER_HOST / READER_API_KEY precedence (plan review R5). Never echoes the key. */
export function environmentNetworkConfig(env: NodeJS.ProcessEnv): EnvNetworkConfig {
  const host = env.READER_HOST
  const key = env.READER_API_KEY
  if (!host && !key) return { kind: 'none' }
  if (!host || host === '127.0.0.1') return { kind: 'ok', config: LOOPBACK_CONFIG }
  if (host === '0.0.0.0') {
    if (!key || key.length < MIN_ENV_KEY_LENGTH) {
      return {
        kind: 'error',
        message: `READER_HOST=0.0.0.0 requires READER_API_KEY of at least ${MIN_ENV_KEY_LENGTH} characters, so Reader did not start its service.`
      }
    }
    return { kind: 'ok', config: { mode: 'lan', token: key, requireToken: true } }
  }
  return {
    kind: 'error',
    message: 'READER_HOST must be 127.0.0.1 or 0.0.0.0, so Reader did not start its service.'
  }
}

interface OwnedChild {
  process: ChildLike
  instanceId: string
  config: RuntimeConfig
  exited: Promise<void>
  hasExited: boolean
  exitDetail: string
  stopping: boolean
  /** When waitReady succeeded; null while starting. */
  readyAt: number | null
}

interface PersistedState {
  enabled: boolean
  requireToken: boolean
  token: string | null
  encrypted: string | null
  loadError: string | null
}

class ExternalProcessError extends Error {}

/** The /health fields that prove a sidecar is ours and configured as requested. */
interface HealthIdentity {
  network_mode?: unknown
  instance_id?: unknown
  auth_required?: unknown
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export class SidecarManager {
  readonly localSecret: string
  private readonly deps: SidecarManagerDeps
  private readonly envConfig: EnvNetworkConfig
  private queue: Promise<unknown> = Promise.resolve()
  private pending = 0
  private started = false
  private shuttingDown = false
  /** Earliest time refresh() may try to (re)start the sidecar. */
  private nextRetryAt = -Infinity
  /** Consecutive failed starts; drives the exponential backoff. */
  private startFailures = 0
  private lastVerifyAt = -Infinity
  private verifying = false
  private ownershipLost = false
  private child: OwnedChild | null = null
  private runtime: RuntimeConfig | null = null
  private effective: EffectiveMode = 'unknown'
  private error: string | null = null
  private persisted: PersistedState = {
    enabled: false,
    requireToken: false,
    token: null,
    encrypted: null,
    loadError: null
  }

  constructor(deps: SidecarManagerDeps) {
    this.deps = deps
    this.localSecret = deps.localSecret ?? randomBytes(32).toString('base64url')
    this.envConfig = environmentNetworkConfig(deps.env)
  }

  // ---- public API -------------------------------------------------------------

  /** Call once, after app.whenReady() (safeStorage needs it). */
  start(): Promise<LanAccessStatus> {
    this.started = true
    return this.run(() => this.launch('startup'))
  }

  /** Current status; also kicks a (backed-off) retry when no owned sidecar is running. */
  getStatus(): LanAccessStatus {
    this.refresh()
    return this.snapshot()
  }

  /**
   * Retry starting the sidecar if none is owned (port freed, or the child crashed),
   * honoring the crash-loop backoff however often it is called; while a child runs,
   * re-verify (throttled) that the port still answers with our instance id.
   */
  refresh(): void {
    if (!this.started || this.shuttingDown || this.pending > 0) return
    if (this.child) {
      void this.verifyOwnership()
      return
    }
    if (this.envConfig.kind === 'error') return
    if (this.now() < this.nextRetryAt) return
    this.nextRetryAt = Infinity // until the attempt below settles
    void this.run(() => this.launch('retry'))
  }

  setEnabled(enabled: boolean): Promise<LanAccessStatus> {
    if (typeof enabled !== 'boolean')
      return Promise.reject(new TypeError('enabled must be boolean'))
    return this.run(() => (enabled ? this.enable() : this.disable()))
  }

  regenerateToken(): Promise<LanAccessStatus> {
    return this.run(() => this.regenerate())
  }

  /** "Require token": whether LAN clients must send X-API-Key. */
  setRequireToken(requireToken: boolean): Promise<LanAccessStatus> {
    if (typeof requireToken !== 'boolean')
      return Promise.reject(new TypeError('requireToken must be boolean'))
    return this.run(() => this.applyRequireToken(requireToken))
  }

  /** The token goes straight to the clipboard; the caller only learns success. */
  copyToken(): LanCopyResult {
    // A queued enable/regenerate may be about to replace the token: never copy one
    // that is not (or will not be) the one the running sidecar uses.
    if (this.pending > 0) {
      return { copied: false, error: 'Network settings are changing. Try again in a moment.' }
    }
    if (this.envConfig.kind !== 'none') {
      return { copied: false, error: 'The access key is managed by READER_API_KEY.' }
    }
    if (!this.persisted.requireToken) {
      return { copied: false, error: 'Require token is off, so no access token is in use.' }
    }
    if (!this.persisted.token) return { copied: false, error: 'No access token exists yet.' }
    try {
      this.deps.writeClipboard(this.persisted.token)
      return { copied: true }
    } catch {
      return { copied: false, error: 'Could not write to the clipboard.' }
    }
  }

  /** Resolves once every queued operation has finished. */
  async idle(): Promise<void> {
    while (this.pending > 0) await this.queue
  }

  /** Wait (bounded) for an in-flight transaction, then stop only the child we own. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const wait = this.deps.shutdownWaitMs ?? 10_000
    await Promise.race([this.queue, this.sleep(wait)])
    const owned = this.child
    if (owned) {
      try {
        await this.stopOwned(owned)
      } catch (error) {
        this.log(`sidecar did not stop: ${messageOf(error)}`)
      }
    }
  }

  // ---- queue --------------------------------------------------------------------

  /** Serialize an operation; it may return a one-off message to report in its status. */
  private async run(op: () => Promise<string | void>): Promise<LanAccessStatus> {
    this.pending++
    const task = this.queue.then(op)
    this.queue = task.catch(() => undefined)
    let notice: string | undefined
    try {
      notice = (await task) ?? undefined
    } catch (error) {
      notice = messageOf(error)
    } finally {
      this.pending--
    }
    return this.snapshot(notice)
  }

  private snapshot(notice?: string): LanAccessStatus {
    const env = this.envConfig
    let encryptionAvailable = false
    try {
      encryptionAvailable = this.deps.store.encryptionProblem() === null
    } catch {
      encryptionAvailable = false
    }
    return {
      desiredEnabled:
        env.kind === 'ok'
          ? env.config.mode === 'lan'
          : env.kind === 'none' && this.persisted.enabled,
      effectiveMode: this.effective,
      environmentManaged: env.kind !== 'none',
      // The legacy environment path always requires its key.
      requireToken: env.kind === 'none' ? this.persisted.requireToken : true,
      runningRequireToken: this.runningRequireToken(),
      urls: this.deps.networkUrls(),
      hasToken: env.kind === 'none' && this.persisted.token !== null,
      encryptionAvailable,
      busy: this.pending > 0,
      error: notice ?? this.error
    }
  }

  /**
   * The config of the owned child that is actually running, whatever `effective` says.
   * After a failed ownership check `effective` is 'unknown' but our child keeps
   * running with this config, so every restart decision must be based on it.
   */
  private liveRuntime(): RuntimeConfig | null {
    const owned = this.child
    if (!owned || owned.hasExited || !this.runtime) return null
    return this.runtime
  }

  /** Whether the running owned LAN sidecar requires the token; null if none runs in LAN mode. */
  private runningRequireToken(): boolean | null {
    const live = this.liveRuntime()
    return live?.mode === 'lan' ? live.requireToken : null
  }

  // ---- operations (always run inside the queue) -------------------------------------

  private async launch(reason: 'startup' | 'retry'): Promise<void> {
    try {
      await this.launchOnce(reason)
    } finally {
      this.scheduleRetry()
    }
  }

  /**
   * After a start attempt: a failed spawn doubles the backoff (base, 2x, 4x, ...
   * capped). Success does not reset it; only a child that then stays up for
   * stableUptimeMs does (see onGone), so a crash-right-after-ready loop keeps backing
   * off. An external process on the port is not a crash loop (nothing was spawned),
   * so it is re-probed at the base interval.
   */
  private scheduleRetry(): void {
    const base = this.deps.retryBackoffMs ?? 5000
    if (this.child) {
      this.nextRetryAt = this.now() + base
      return
    }
    if (this.effective === 'external') {
      this.nextRetryAt = this.now() + base
      return
    }
    this.startFailures++
    this.nextRetryAt = this.now() + this.backoffDelay()
  }

  private backoffDelay(): number {
    const base = this.deps.retryBackoffMs ?? 5000
    const max = this.deps.retryBackoffMaxMs ?? 300_000
    return Math.min(base * 2 ** Math.max(0, this.startFailures - 1), max)
  }

  private async launchOnce(reason: 'startup' | 'retry'): Promise<void> {
    const env = this.envConfig
    if (env.kind === 'error') {
      this.effective = 'unknown'
      this.error = env.message
      return
    }
    if (this.child) return
    let target: RuntimeConfig
    let note: string | null = null
    if (env.kind === 'ok') {
      target = env.config
    } else {
      if (reason === 'startup') {
        const loaded = await this.deps.store.load()
        this.persisted = {
          enabled: loaded.enabled,
          requireToken: loaded.requireToken,
          token: loaded.token,
          encrypted: loaded.encryptedTokenBase64,
          loadError: loaded.error?.message ?? null
        }
      }
      const p = this.persisted
      const lanUsable = p.enabled && p.loadError === null && (!p.requireToken || p.token !== null)
      target = lanUsable ? this.lanConfig(p.requireToken, p.token) : LOOPBACK_CONFIG
      if (p.loadError) note = `${p.loadError} LAN access is off; Reader is local-only.`
    }
    try {
      await this.startOwned(target)
      this.error = note
    } catch (error) {
      if (error instanceof ExternalProcessError) {
        this.error = error.message
        return
      }
      if (target.mode === 'lan' && env.kind === 'none') {
        // Never leave the reader without a service because LAN failed; LAN stays off.
        try {
          await this.startOwned(LOOPBACK_CONFIG)
          this.error = `LAN access could not start (${messageOf(error)}). Reader is local-only.`
          return
        } catch (fallbackError) {
          this.error = `The Reader service could not start: ${messageOf(fallbackError)}`
          return
        }
      }
      this.error = `The Reader service could not start: ${messageOf(error)}`
    }
  }

  private mutationRejection(): string | null {
    if (this.shuttingDown) return 'Reader is quitting.'
    if (this.envConfig.kind !== 'none') {
      return 'Network access is managed by the READER_HOST / READER_API_KEY environment variables. Change them and restart Reader.'
    }
    if (this.deps.narrationActive()) {
      return 'Network access can’t change while narration exports are running. Wait for them to finish or cancel them.'
    }
    if (this.effective === 'external') {
      return 'Another process is using the Reader port, so Reader can’t change its network access. Quit that process first.'
    }
    return null
  }

  private async enable(): Promise<string | void> {
    const rejection = this.mutationRejection()
    if (rejection) return rejection
    const p = this.persisted
    const live = this.liveRuntime()
    if (
      p.enabled &&
      p.loadError === null &&
      this.effective === 'lan' &&
      live?.mode === 'lan' &&
      live.requireToken === p.requireToken
    ) {
      return // no-op
    }
    const requireToken = p.requireToken
    let token = p.loadError ? null : p.token
    let encrypted = p.loadError ? null : p.encrypted
    if (requireToken && (!token || !encrypted)) {
      // Only a token-requiring LAN needs secure storage; "Require token" off does not.
      const problem = this.deps.store.encryptionProblem()
      if (problem) return `${problem.message} LAN access stays off.`
      token = this.generateToken()
      encrypted = this.deps.store.encryptToken(token)
    }
    const nextToken = token
    const nextEncrypted = encrypted
    await this.transact(this.lanConfig(requireToken, nextToken), async () => {
      await this.deps.store.save({
        enabled: true,
        requireToken,
        encryptedTokenBase64: nextEncrypted
      })
      this.persisted = {
        enabled: true,
        requireToken,
        token: nextToken,
        encrypted: nextEncrypted,
        loadError: null
      }
    })
  }

  private async disable(): Promise<string | void> {
    const rejection = this.mutationRejection()
    if (rejection) return rejection
    const p = this.persisted
    if (!p.enabled && p.loadError === null && this.effective === 'loopback') return // no-op
    // Keep the ciphertext the store kept: a valid token's, or (token off) one the
    // keychain could not decrypt right now.
    const commit = async (): Promise<void> => {
      await this.deps.store.save({
        enabled: false,
        requireToken: p.requireToken,
        encryptedTokenBase64: p.encrypted
      })
      this.persisted = {
        enabled: false,
        requireToken: p.requireToken,
        token: p.token,
        encrypted: p.encrypted,
        loadError: null
      }
    }
    if (this.effective === 'loopback' && this.runtime?.mode === 'loopback') {
      try {
        await commit()
        this.error = null
      } catch (error) {
        this.error = `Could not save the network setting: ${messageOf(error)}`
      }
      return
    }
    await this.transact(LOOPBACK_CONFIG, commit)
  }

  private async regenerate(): Promise<string | void> {
    const rejection = this.mutationRejection()
    if (rejection) return rejection
    const p = this.persisted
    if (!p.token) return 'No access token exists yet. Turn on LAN access to create one.'
    const problem = this.deps.store.encryptionProblem()
    if (problem) return `${problem.message} The token was not changed.`
    const token = this.generateToken()
    const encrypted = this.deps.store.encryptToken(token)
    const commit = async (): Promise<void> => {
      await this.deps.store.save({
        enabled: p.enabled,
        requireToken: p.requireToken,
        encryptedTokenBase64: encrypted
      })
      this.persisted = {
        enabled: p.enabled,
        requireToken: p.requireToken,
        token,
        encrypted,
        loadError: null
      }
    }
    if (!p.enabled || !p.requireToken) {
      // Nothing is running with the token, so only persist the new one.
      try {
        await commit()
      } catch (error) {
        return `Could not save the new token: ${messageOf(error)}`
      }
      return
    }
    await this.transact(this.lanConfig(true, token), commit)
  }

  /**
   * Turning "Require token" on mints a token if none exists. When LAN is desired, the
   * sidecar is (re)started in LAN mode with the new setting before it is persisted.
   * That includes loopback fallback after a failed LAN start; changing this toggle is
   * an explicit retry instead of leaving Settings at "LAN on" while still local-only.
   * A running LAN sidecar is restarted even if a failed ownership check currently
   * leaves `effective` unknown. Any failed restart or save rolls back the runtime.
   */
  private async applyRequireToken(requireToken: boolean): Promise<string | void> {
    const rejection = this.mutationRejection()
    if (rejection) return rejection
    const p = this.persisted
    const live = this.liveRuntime()
    const lanRunning = live?.mode === 'lan'
    if (
      p.requireToken === requireToken &&
      p.loadError === null &&
      (!lanRunning || live.requireToken === requireToken)
    ) {
      return // no-op
    }
    let token = p.loadError ? null : p.token
    let encrypted = p.loadError ? null : p.encrypted
    if (requireToken && (!token || !encrypted)) {
      const problem = this.deps.store.encryptionProblem()
      if (problem) return `${problem.message} Require token stays off.`
      token = this.generateToken()
      encrypted = this.deps.store.encryptToken(token)
    }
    // After a load error LAN is not running, so never persist it as wished-for here.
    const enabled = p.loadError ? false : p.enabled
    const nextToken = token
    const nextEncrypted = encrypted
    const commit = async (): Promise<void> => {
      await this.deps.store.save({ enabled, requireToken, encryptedTokenBase64: nextEncrypted })
      this.persisted = {
        enabled,
        requireToken,
        token: nextToken,
        encrypted: nextEncrypted,
        loadError: null
      }
    }
    if (!enabled) {
      try {
        await commit()
      } catch (error) {
        return `Could not save the network setting: ${messageOf(error)}`
      }
      // The corrupt file was just replaced, so its startup note no longer applies.
      if (p.loadError && this.error?.startsWith(p.loadError)) this.error = null
      return
    }
    // LAN is wanted but may currently be the loopback fallback from a failed start.
    // In either case, prove the requested LAN runtime works before saving the toggle.
    await this.transact(this.lanConfig(requireToken, nextToken), commit)
  }

  private lanConfig(requireToken: boolean, token: string | null): RuntimeConfig {
    return requireToken
      ? { mode: 'lan', token, requireToken: true }
      : { mode: 'lan', token: null, requireToken: false }
  }

  // ---- transaction ----------------------------------------------------------------------

  private async transact(target: RuntimeConfig, commit: () => Promise<void>): Promise<void> {
    const previous = this.runtime
    try {
      await this.switchTo(target)
    } catch (error) {
      await this.rollback(previous, `Could not apply the network change: ${messageOf(error)}`)
      return
    }
    try {
      await commit()
    } catch (error) {
      await this.rollback(previous, `Could not save the network setting: ${messageOf(error)}`)
      return
    }
    // The child may have died while the setting was being saved; keep that error.
    if (this.child && this.effective === target.mode) this.error = null
  }

  private async rollback(previous: RuntimeConfig | null, message: string): Promise<void> {
    if (!previous) {
      this.error = message
      return
    }
    try {
      await this.switchTo(previous)
      this.error = `${message}. The previous setting was restored.`
    } catch (error) {
      if (this.effective !== 'external') this.effective = 'unknown'
      this.error = `${message}. Restoring the previous setting also failed: ${messageOf(error)}`
    }
  }

  private async switchTo(target: RuntimeConfig): Promise<void> {
    if (this.child) {
      try {
        await this.stopOwned(this.child)
      } catch (error) {
        this.effective = 'unknown'
        throw error
      }
    }
    this.effective = 'unknown'
    await this.startOwned(target)
  }

  // ---- child process --------------------------------------------------------------------

  private async startOwned(config: RuntimeConfig): Promise<void> {
    if (this.shuttingDown) throw new Error('Reader is quitting')
    const port = this.deps.port
    if ((await this.deps.probe(null)) !== null) {
      this.effective = 'external'
      throw new ExternalProcessError(
        `Another process is already serving port ${port}, so Reader did not start or reuse it. Quit that process (for example a manually started uvicorn); Reader takes over automatically once the port is free.`
      )
    }
    if (this.shuttingDown) throw new Error('Reader is quitting')
    const instanceId = this.randomId()
    const env = buildChildEnv(this.deps.env, config, {
      localSecret: this.localSecret,
      trustedOrigins: this.deps.trustedOrigins,
      instanceId,
      port,
      parentPid: this.deps.parentPid ?? process.pid
    })
    const proc = this.deps.spawn(buildSidecarArgs(config.mode, port), env)
    let markExited!: () => void
    const owned: OwnedChild = {
      process: proc,
      instanceId,
      config,
      exited: new Promise<void>((resolve) => (markExited = resolve)),
      hasExited: false,
      exitDetail: '',
      stopping: false,
      readyAt: null
    }
    const onGone = (detail: string): void => {
      if (owned.hasExited) return
      owned.hasExited = true
      owned.exitDetail = detail
      markExited()
      if (this.child === owned) {
        this.child = null
        this.runtime = null
        if (!owned.stopping) {
          this.effective = 'unknown'
          this.error = `The Reader service stopped unexpectedly (${detail}).`
          this.log(`sidecar exited unexpectedly: ${detail}`)
          // A crash after a stable run restarts after the base delay; a crash soon
          // after ready is one more failed start and keeps escalating the backoff.
          // (A death before ready is counted by scheduleRetry when the launch fails.)
          if (owned.readyAt !== null) {
            const stableMs = this.deps.stableUptimeMs ?? 30_000
            if (this.now() - owned.readyAt >= stableMs) this.startFailures = 0
            this.startFailures++
          }
          this.nextRetryAt = this.now() + this.backoffDelay()
        }
      }
    }
    proc.once('exit', (code, signal) => onGone(signal ? `signal ${signal}` : `exit code ${code}`))
    proc.once('error', (error) => onGone(`spawn error: ${error.message}`))
    this.child = owned
    try {
      await this.waitReady(owned)
    } catch (error) {
      await this.stopOwned(owned).catch(() => undefined)
      throw error
    }
    owned.readyAt = this.now()
    this.runtime = config
    this.effective = config.mode
    this.ownershipLost = false
    this.lastVerifyAt = this.now()
    this.log(`sidecar ready (${config.mode})`)
  }

  /**
   * Red-team #5: once ready, something else could start answering on the loopback
   * port (e.g. a process bound to 127.0.0.1 while ours holds 0.0.0.0). Re-probe
   * /health with the local secret; any definitive answer that is not our instance
   * id and mode marks the state unknown. Any HTTP response that is not a
   * matching 200 counts, including 503: our sidecar never answers a loopback
   * /health with 503 (the remote limiter exempts loopback and uvicorn runs
   * without --limit-concurrency), so a 503 there means someone else. Only a
   * network error / timeout (no answer) is inconclusive. Runs outside the queue
   * and never touches state if a transaction started meanwhile.
   */
  private async verifyOwnership(): Promise<void> {
    const owned = this.child
    if (!owned || this.verifying) return
    const now = this.now()
    if (now - this.lastVerifyAt < (this.deps.verifyIntervalMs ?? 5000)) return
    this.lastVerifyAt = now
    this.verifying = true
    let result: ProbeResult | null
    try {
      result = await this.deps.probe(this.localSecret)
    } catch {
      result = null
    } finally {
      this.verifying = false
    }
    if (this.child !== owned || owned.hasExited || this.pending > 0 || this.shuttingDown) return
    if (result === null) return
    const body = (result.body ?? {}) as HealthIdentity
    const ours =
      result.status === 200 &&
      body.instance_id === owned.instanceId &&
      body.network_mode === owned.config.mode &&
      body.auth_required === owned.config.requireToken
    if (ours) {
      if (this.ownershipLost) {
        this.ownershipLost = false
        this.effective = owned.config.mode
        this.error = null
      }
      return
    }
    if (!this.ownershipLost) this.log('sidecar ownership check failed')
    this.ownershipLost = true
    this.effective = 'unknown'
    this.error = `Another process is answering on port ${this.deps.port} instead of Reader's service. Quit that process, then restart Reader.`
  }

  /** Ready = our instance id, network_mode and auth_required, while the child lives. */
  private async waitReady(owned: OwnedChild): Promise<void> {
    const deadline = this.now() + (this.deps.readyTimeoutMs ?? 30_000)
    for (;;) {
      if (owned.hasExited)
        throw new Error(`the service exited during startup (${owned.exitDetail})`)
      let result: ProbeResult | null
      try {
        result = await this.deps.probe(this.localSecret)
      } catch {
        result = null // a thrown probe is inconclusive, like no answer: keep polling
      }
      if (owned.hasExited)
        throw new Error(`the service exited during startup (${owned.exitDetail})`)
      // Any HTTP answer is definitive. Our sidecar never 503s a loopback /health
      // (no --limit-concurrency; the remote limiter exempts loopback), so a 503
      // — like any non-matching answer — means another process holds the port.
      if (result) {
        const body = (result.body ?? {}) as HealthIdentity
        if (result.status !== 200 || body.instance_id !== owned.instanceId) {
          throw new Error(`another process answered on port ${this.deps.port}`)
        }
        if (body.network_mode !== owned.config.mode) {
          throw new Error(`the service reported mode ${String(body.network_mode)}`)
        }
        if (body.auth_required !== owned.config.requireToken) {
          throw new Error('the service reported the wrong token requirement')
        }
        return
      }
      if (this.now() >= deadline) throw new Error('the service did not become ready in time')
      await this.sleep(this.deps.pollIntervalMs ?? 250)
    }
  }

  private async stopOwned(owned: OwnedChild): Promise<void> {
    owned.stopping = true
    const timeout = this.deps.exitTimeoutMs ?? 5000
    if (!owned.hasExited) {
      owned.process.kill('SIGTERM')
      if (!(await this.exitedWithin(owned, timeout))) {
        owned.process.kill('SIGKILL')
        if (!(await this.exitedWithin(owned, timeout))) {
          throw new Error('the previous service did not exit')
        }
      }
    }
    if (this.child === owned) {
      this.child = null
      this.runtime = null
    }
  }

  private async exitedWithin(owned: OwnedChild, ms: number): Promise<boolean> {
    await Promise.race([owned.exited, this.sleep(ms)])
    return owned.hasExited
  }

  // ---- helpers ------------------------------------------------------------------------------

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms))
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private randomId(): string {
    return this.deps.randomId ? this.deps.randomId() : randomBytes(16).toString('hex')
  }

  private generateToken(): string {
    return this.deps.generateToken ? this.deps.generateToken() : generateLanToken()
  }

  private log(message: string): void {
    this.deps.log?.(message)
  }
}
