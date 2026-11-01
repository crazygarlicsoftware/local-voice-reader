// Which frames count as Reader's own renderer: used to validate IPC senders and to
// decide which requests get the per-launch local client secret injected.

export type RendererTrust = { kind: 'dev'; origin: string } | { kind: 'file'; indexUrl: string }

export function rendererTrust(devUrl: string | undefined, indexFileUrl: string): RendererTrust {
  return devUrl
    ? { kind: 'dev', origin: new URL(devUrl).origin }
    : { kind: 'file', indexUrl: indexFileUrl }
}

export function isTrustedRendererUrl(url: unknown, trust: RendererTrust): boolean {
  if (typeof url !== 'string' || !url) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (trust.kind === 'dev') return parsed.origin === trust.origin
  const index = new URL(trust.indexUrl)
  return (
    parsed.protocol === 'file:' && parsed.host === index.host && parsed.pathname === index.pathname
  )
}

/** Exact CORS origins. A packaged file:// page may send "null" or "file://" (both are safe: CORS never authorizes). */
export function trustedCorsOrigins(trust: RendererTrust): string[] {
  return trust.kind === 'dev' ? [trust.origin] : ['null', 'file://']
}

/** Only requests whose URL origin is exactly the sidecar's loopback origin get the secret. */
export function isSidecarRequest(url: string, sidecarOrigin: string): boolean {
  try {
    return new URL(url).origin === sidecarOrigin
  } catch {
    return false
  }
}

// ---- testable guards used by index.ts (no Electron imports here) -------------------

/** The part of an IpcMainInvokeEvent the sender check reads. */
export interface IpcSenderLike {
  senderFrame?: { url?: string } | null
}

/**
 * Only Reader's own renderer may drive privileged IPC. A missing frame (destroyed or
 * navigated away mid-call) is untrusted; reading its URL must never throw through.
 */
export function assertTrustedSender(event: IpcSenderLike, trust: RendererTrust): void {
  let url: string | undefined
  try {
    url = event.senderFrame?.url
  } catch {
    url = undefined
  }
  if (!isTrustedRendererUrl(url, trust)) throw new Error('Untrusted sender')
}

/** The parts of Electron's OnBeforeSendHeadersListenerDetails the injector reads. */
export interface SendHeadersDetailsLike {
  url: string
  requestHeaders: Record<string, string>
  frame?: { url?: string } | null
  webContents?: { getURL(): string } | null
}

/**
 * onBeforeSendHeaders listener: always strips any renderer-supplied local client
 * header, then adds the secret only for requests to the exact sidecar origin made by
 * Reader's own frames. Renderer JavaScript never sees the value.
 */
export function createLocalClientHeaderInjector(options: {
  headerName: string
  sidecarOrigin: string
  trust: RendererTrust
  secret: () => string
}): (
  details: SendHeadersDetailsLike,
  callback: (response: { requestHeaders: Record<string, string> }) => void
) => void {
  const lower = options.headerName.toLowerCase()
  return (details, callback) => {
    const requestHeaders = { ...details.requestHeaders }
    for (const name of Object.keys(requestHeaders)) {
      if (name.toLowerCase() === lower) delete requestHeaders[name]
    }
    let frameUrl: string | undefined
    try {
      frameUrl = details.frame?.url ?? details.webContents?.getURL()
    } catch {
      frameUrl = undefined
    }
    if (
      isSidecarRequest(details.url, options.sidecarOrigin) &&
      isTrustedRendererUrl(frameUrl, options.trust)
    ) {
      requestHeaders[options.headerName] = options.secret()
    }
    callback({ requestHeaders })
  }
}

/**
 * will-navigate guard: the main window may only (re)load Reader's renderer. Anything
 * else (a link, a dropped file's file:// URL, a script-driven location change) is
 * blocked; in-page #hash changes don't fire will-navigate.
 */
export function isAllowedNavigation(url: string, trust: RendererTrust): boolean {
  return isTrustedRendererUrl(url, trust)
}

/** window.open / target=_blank links go to the default browser only for http(s). */
export function isSafeExternalUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}
