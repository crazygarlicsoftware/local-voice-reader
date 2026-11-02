/** What the Settings panel shows. Never carries the token, its ciphertext, or paths. */
export interface LanAccessStatus {
  /** The persisted (or environment-configured) wish; not proof the service is listening. */
  desiredEnabled: boolean
  /** What the owned sidecar verifiably runs as. 'external' = another process holds the port. */
  effectiveMode: 'loopback' | 'lan' | 'external' | 'unknown'
  environmentManaged: boolean
  /**
   * Whether remote clients must send X-API-Key. Off by default; when off, any device
   * on the network can call every route. Always true when environment-managed.
   */
  requireToken: boolean
  /**
   * Whether the owned sidecar that is actually running in LAN mode requires the token;
   * null when none runs in LAN mode. Can differ from `requireToken` (e.g. a failed
   * restart), in which case the running value is what remote clients see.
   */
  runningRequireToken: boolean | null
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
