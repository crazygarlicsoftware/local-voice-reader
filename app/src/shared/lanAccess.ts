/** What the Settings panel shows. Never carries the token, its ciphertext, or paths. */
export interface LanAccessStatus {
  /** The persisted (or environment-configured) wish; not proof the service is listening. */
  desiredEnabled: boolean
  /** What the owned sidecar verifiably runs as. 'external' = another process holds the port. */
  effectiveMode: 'loopback' | 'lan' | 'external' | 'unknown'
  environmentManaged: boolean
  urls: Array<{ interface: string; url: string }>
  hasToken: boolean
  encryptionAvailable: boolean
  busy: boolean
  error: string | null
}

export interface LanCopyResult {
  copied: boolean
  error?: string
}
