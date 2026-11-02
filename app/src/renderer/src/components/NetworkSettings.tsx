import { useEffect, useState } from 'react'
import type { LanAccessStatus } from '../../../shared/lanAccess'
import type { Voice } from '../lib/tts'
import { networkSettingsView, OPEN_LAN_WARNING } from '../lib/networkSettingsView'

interface Props {
  voices: Voice[]
  /** Exports must finish first; main enforces this too. */
  narrationActive: boolean
  /** Stops interactive playback: a network change restarts the service mid-synthesis. */
  onBeforeChange: () => void
}

const POLL_MS = 1500

const effectiveLabel = (status: LanAccessStatus, applying: boolean): string => {
  if (applying || status.busy) return 'Restarting service…'
  switch (status.effectiveMode) {
    case 'lan':
      return 'Listening on LAN'
    case 'loopback':
      return 'Only this Mac can connect.'
    case 'external':
      return 'Another process is using the Reader port.'
    default:
      return 'Service status unknown.'
  }
}

/** Network access: desired state on the checkbox, effective state in the status line. */
export function NetworkSettings({
  voices,
  narrationActive,
  onBeforeChange
}: Props): React.JSX.Element {
  const [status, setStatus] = useState<LanAccessStatus | null>(null)
  const [applying, setApplying] = useState(false)
  // A one-off result from the last action (rejections are not sticky in main).
  const [notice, setNotice] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  // Re-reads status (including interface addresses) on open and while open.
  useEffect(() => {
    let stop = false
    const poll = async (): Promise<void> => {
      while (!stop) {
        try {
          const next = await window.api.getLanAccessStatus()
          if (!stop) setStatus(next)
        } catch {
          /* main not ready yet */
        }
        await new Promise((r) => setTimeout(r, POLL_MS))
      }
    }
    void poll()
    return () => {
      stop = true
    }
  }, [])

  const apply = async (action: () => Promise<LanAccessStatus>): Promise<void> => {
    onBeforeChange()
    setApplying(true)
    setNotice(null)
    setCopied(null)
    try {
      const next = await action()
      setStatus(next)
      setNotice(next.error)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e))
    } finally {
      setApplying(false)
    }
  }

  const regenerate = (): void => {
    if (
      !window.confirm(
        'Regenerate the access token?\n\nEvery device using the current token will stop working until you give it the new one.'
      )
    ) {
      return
    }
    void apply(() => window.api.regenerateLanAccessToken())
  }

  const copy = async (): Promise<void> => {
    const result = await window.api.copyLanAccessToken()
    setCopied(result.copied ? 'Token copied to the clipboard.' : (result.error ?? 'Copy failed.'))
  }

  if (!status) {
    return (
      <main className="settings">
        <p className="hint">Loading network settings…</p>
      </main>
    )
  }

  const view = networkSettingsView(status, { applying, narrationActive })
  const { working, locked } = view
  const errorText = notice ?? status.error

  return (
    <main className="settings">
      <section className="settings-section" aria-labelledby="lan-heading">
        <h2 id="lan-heading">Network access</h2>
        <label className="settings-toggle">
          <input
            type="checkbox"
            checked={status.desiredEnabled}
            disabled={view.lanToggleDisabled}
            onChange={(e) => {
              const enabled = e.target.checked
              void apply(() => window.api.setLanAccessEnabled(enabled))
            }}
            aria-describedby="lan-effective"
          />
          <span>Allow access from local network</span>
        </label>
        <label className="settings-toggle settings-subtoggle">
          <input
            type="checkbox"
            checked={status.requireToken}
            disabled={view.requireTokenToggleDisabled}
            onChange={(e) => {
              const requireToken = e.target.checked
              void apply(() => window.api.setLanAccessRequireToken(requireToken))
            }}
          />
          <span>Require token</span>
        </label>
        <p
          id="lan-effective"
          className={`settings-effective mode-${working ? 'busy' : status.effectiveMode}`}
          role="status"
        >
          {effectiveLabel(status, applying)}
        </p>

        {view.showOpenWarning && (
          <p className="settings-warning" role="alert">
            {OPEN_LAN_WARNING}
          </p>
        )}
        {view.requireTokenMismatch && (
          <p className="settings-warning" role="alert">
            {view.requireTokenMismatch}
          </p>
        )}
        {view.showTrustWarning && (
          <p className="settings-warning">
            {status.requireToken && status.runningRequireToken !== false
              ? 'Trusted networks only. HTTP does not encrypt text, audio, or your access token.'
              : 'Trusted networks only. HTTP does not encrypt text or audio.'}
          </p>
        )}
        {status.environmentManaged && (
          <p className="hint">
            Network access is managed by the READER_HOST / READER_API_KEY environment variables.
            Change them and restart Reader to switch modes.
          </p>
        )}
        {!status.encryptionAvailable && !status.environmentManaged && (
          <p className="hint">
            Secure storage (the system keychain) is unavailable, so an access token can’t be created
            or stored.
          </p>
        )}
        {narrationActive && (
          <p className="hint">Network access can’t change while narration exports are running.</p>
        )}
        {errorText && (
          <p className="settings-error" role="alert">
            {errorText}
          </p>
        )}

        {status.effectiveMode === 'lan' && (
          <div className="settings-urls">
            <p className="hint">
              Reader listens on every IPv4 interface of this Mac, including VPNs. Other devices can
              reach it at:
            </p>
            {status.urls.length ? (
              <ul>
                {status.urls.map((u) => (
                  <li key={`${u.interface}-${u.url}`}>
                    <code className="selectable">{u.url}</code>
                    <span className="settings-iface">{u.interface}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="hint">No network addresses found.</p>
            )}
          </div>
        )}

        {view.showTokenActions && (
          <div className="settings-token">
            <p className="hint">
              Remote clients send the access token as the <code>X-API-Key</code> header. Only{' '}
              <code>GET /health</code>, <code>GET /voices</code>, and <code>POST /speak</code> are
              available remotely.
            </p>
            <div className="settings-actions">
              <button onClick={() => void copy()} disabled={working}>
                Copy token
              </button>
              <button onClick={regenerate} disabled={locked}>
                Regenerate token
              </button>
            </div>
            {copied && (
              <p className="hint" role="status">
                {copied}
              </p>
            )}
          </div>
        )}
      </section>

      <section className="settings-section" aria-labelledby="voice-ids-heading">
        <h2 id="voice-ids-heading">Voice IDs</h2>
        <p className="hint">
          Remote clients can’t list voices; pass one of these as <code>voice_id</code> to{' '}
          <code>POST /speak</code>.
        </p>
        {voices.length ? (
          <ul className="settings-voices">
            {voices.map((v) => (
              <li key={v.id}>
                <span>{v.name}</span>
                <code className="selectable">{v.id}</code>
              </li>
            ))}
          </ul>
        ) : (
          <p className="hint">No voices yet — create one in Voices.</p>
        )}
      </section>
    </main>
  )
}
