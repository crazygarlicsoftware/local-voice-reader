// Durable, encrypted storage for the "Allow access from local network" setting.
//
// The file holds the desired mode and the LAN token encrypted with Electron
// safeStorage; plaintext never touches disk. Electron is injected (SafeStorageLike)
// so this module stays testable under plain Node.
import { randomBytes } from 'node:crypto'
import * as nodeFs from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export interface StoredLanSettingsV1 {
  version: 1
  enabled: boolean
  encryptedTokenBase64: string | null
}

/** The subset of Electron's safeStorage this module needs. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  /** Linux only in Electron; absent elsewhere. */
  getSelectedStorageBackend?: () => string
}

export type LanSettingsErrorCode =
  | 'read-failed'
  | 'malformed-json'
  | 'unknown-version'
  | 'invalid-shape'
  | 'invalid-base64'
  | 'decrypt-failed'
  | 'invalid-token'
  | 'encryption-unavailable'
  | 'insecure-backend'

const ERROR_TEXT: Record<LanSettingsErrorCode, string> = {
  'read-failed': 'The network settings file could not be read.',
  'malformed-json': 'The network settings file is corrupt (malformed JSON).',
  'unknown-version': 'The network settings file has an unsupported version.',
  'invalid-shape': 'The network settings file is corrupt (unexpected contents).',
  'invalid-base64': 'The stored access token is corrupt.',
  'decrypt-failed': 'The stored access token could not be decrypted.',
  'invalid-token': 'The stored access token is not a valid token.',
  'encryption-unavailable': 'Secure storage (the system keychain) is unavailable.',
  'insecure-backend':
    'Secure storage would fall back to an unencrypted backend, so LAN access is unavailable.'
}

export class LanSettingsError extends Error {
  constructor(
    readonly code: LanSettingsErrorCode,
    message: string = ERROR_TEXT[code]
  ) {
    super(message)
    this.name = 'LanSettingsError'
  }
}

/** What the reader produced from disk. Never "enabled with no usable token" unless error is set. */
export interface LoadedLanSettings {
  /** The stored flag if the file was parseable, otherwise false. */
  enabled: boolean
  /** Decrypted, validated token; null when absent or unusable. */
  token: string | null
  /** Ciphertext that decrypted to `token`; null whenever token is null. */
  encryptedTokenBase64: string | null
  error: LanSettingsError | null
}

export interface PersistedLanState {
  enabled: boolean
  encryptedTokenBase64: string | null
}

export interface LanSettingsStore {
  load(): Promise<LoadedLanSettings>
  save(state: PersistedLanState): Promise<void>
  /** Throws LanSettingsError when secure storage cannot be used. */
  encryptToken(token: string): string
  /** null when usable, otherwise the reason it is not. */
  encryptionProblem(): LanSettingsError | null
}

type FsLike = Pick<typeof nodeFs, 'readFile' | 'open' | 'rename' | 'unlink'>

export const LAN_SETTINGS_FILE = 'lan-access.json'
const TOKEN_BYTES = 32
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** 256 random bits, base64url (43 characters, no padding). */
export function generateLanToken(random: (size: number) => Buffer = randomBytes): string {
  const bytes = random(TOKEN_BYTES)
  if (bytes.length !== TOKEN_BYTES) throw new Error('random source returned the wrong length')
  return bytes.toString('base64url')
}

export function isValidLanToken(token: unknown): token is string {
  return (
    typeof token === 'string' &&
    TOKEN_PATTERN.test(token) &&
    Buffer.from(token, 'base64url').length === TOKEN_BYTES
  )
}

export function encryptionProblem(
  safe: SafeStorageLike,
  platform: NodeJS.Platform
): LanSettingsError | null {
  if (!safe.isEncryptionAvailable()) return new LanSettingsError('encryption-unavailable')
  if (platform === 'linux' && safe.getSelectedStorageBackend) {
    const backend = safe.getSelectedStorageBackend()
    if (backend === 'basic_text' || backend === 'unknown') {
      return new LanSettingsError('insecure-backend')
    }
  }
  return null
}

const disabled = (error: LanSettingsError | null, enabled = false): LoadedLanSettings => ({
  enabled,
  token: null,
  encryptedTokenBase64: null,
  error
})

/** Parse and decrypt the file's text. Pure apart from the injected safeStorage. */
export function parseLanSettings(
  text: string,
  safe: SafeStorageLike,
  platform: NodeJS.Platform
): LoadedLanSettings {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return disabled(new LanSettingsError('malformed-json'))
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return disabled(new LanSettingsError('invalid-shape'))
  }
  const record = raw as Record<string, unknown>
  if (record.version !== 1) {
    return disabled(
      new LanSettingsError(typeof record.version === 'number' ? 'unknown-version' : 'invalid-shape')
    )
  }
  const { enabled, encryptedTokenBase64: encrypted } = record
  if (typeof enabled !== 'boolean' || (encrypted !== null && typeof encrypted !== 'string')) {
    return disabled(new LanSettingsError('invalid-shape'))
  }
  if (encrypted === null) {
    // Enabled with no token can never be honoured.
    return enabled ? disabled(new LanSettingsError('invalid-shape'), true) : disabled(null)
  }
  if (!encrypted || !BASE64_PATTERN.test(encrypted)) {
    return disabled(new LanSettingsError('invalid-base64'), enabled)
  }
  const problem = encryptionProblem(safe, platform)
  if (problem) return disabled(problem, enabled)
  let token: string
  try {
    token = safe.decryptString(Buffer.from(encrypted, 'base64'))
  } catch {
    return disabled(new LanSettingsError('decrypt-failed'), enabled)
  }
  if (!isValidLanToken(token)) return disabled(new LanSettingsError('invalid-token'), enabled)
  return { enabled, token, encryptedTokenBase64: encrypted, error: null }
}

export function serializeLanSettings(state: PersistedLanState): string {
  if (state.enabled && !state.encryptedTokenBase64) {
    throw new Error('refusing to persist LAN access enabled without a token')
  }
  const stored: StoredLanSettingsV1 = {
    version: 1,
    enabled: state.enabled,
    encryptedTokenBase64: state.encryptedTokenBase64
  }
  return `${JSON.stringify(stored, null, 2)}\n`
}

/** Sibling temp file (0600) -> fsync -> rename; the temp file is removed on any failure. */
export async function writeFileAtomic(
  path: string,
  data: string,
  fs: FsLike = nodeFs
): Promise<void> {
  const temp = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  )
  let handle: Awaited<ReturnType<FsLike['open']>> | null = null
  try {
    handle = await fs.open(temp, 'wx', 0o600)
    await handle.writeFile(data, 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    await fs.rename(temp, path)
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await fs.unlink(temp).catch(() => undefined)
    throw error
  }
}

export function createLanSettingsStore(options: {
  path: string
  safeStorage: SafeStorageLike
  platform?: NodeJS.Platform
  fs?: FsLike
}): LanSettingsStore {
  const { path, safeStorage } = options
  const platform = options.platform ?? process.platform
  const fs = options.fs ?? nodeFs
  return {
    async load() {
      let text: string
      try {
        text = await fs.readFile(path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return disabled(null)
        return disabled(new LanSettingsError('read-failed'))
      }
      return parseLanSettings(text, safeStorage, platform)
    },
    async save(state) {
      await writeFileAtomic(path, serializeLanSettings(state), fs)
    },
    encryptToken(token) {
      if (!isValidLanToken(token)) throw new Error('refusing to encrypt an invalid token')
      const problem = encryptionProblem(safeStorage, platform)
      if (problem) throw problem
      return safeStorage.encryptString(token).toString('base64')
    },
    encryptionProblem: () => encryptionProblem(safeStorage, platform)
  }
}
