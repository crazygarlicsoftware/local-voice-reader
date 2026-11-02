import type { LanAccessStatus } from '../../../shared/lanAccess'

export const OPEN_LAN_WARNING =
  'Any device on your network can use every Reader service route (speech, voices, models, and transcription) without a key.'

export interface NetworkSettingsView {
  working: boolean
  /** Every mutation is blocked (busy, exports running, env-managed, external process). */
  locked: boolean
  lanToggleDisabled: boolean
  requireTokenToggleDisabled: boolean
  /** "Trusted networks only" banner. */
  showTrustWarning: boolean
  /** LAN on with "Require token" off, or the running LAN service is keyless. */
  showOpenWarning: boolean
  /** Set when the running service's token requirement differs from the saved setting. */
  requireTokenMismatch: string | null
  /** Copy / Regenerate token: only while a token is required and exists. */
  showTokenActions: boolean
}

const onOff = (value: boolean): string => (value ? 'on' : 'off')

export function requireTokenMismatchNotice(saved: boolean, running: boolean): string {
  return `The running service has Require token ${onOff(running)}, but the saved setting is ${onOff(saved)}. Toggle Require token again or restart Reader to apply it.`
}

/** What the Network settings panel shows and enables for a status; pure for tests. */
export function networkSettingsView(
  status: LanAccessStatus,
  options: { applying: boolean; narrationActive: boolean }
): NetworkSettingsView {
  const working = options.applying || status.busy
  const locked =
    working ||
    options.narrationActive ||
    status.environmentManaged ||
    status.effectiveMode === 'external'
  // Secure storage only matters when a token must be minted.
  const needsKeychain = status.requireToken && !status.hasToken
  const lanOn = status.desiredEnabled || status.effectiveMode === 'lan'
  return {
    working,
    locked,
    lanToggleDisabled:
      locked || (!status.desiredEnabled && needsKeychain && !status.encryptionAvailable),
    requireTokenToggleDisabled:
      locked || (!status.requireToken && !status.hasToken && !status.encryptionAvailable),
    showTrustWarning: lanOn,
    // What the running service does wins over the saved wish.
    showOpenWarning: (lanOn && !status.requireToken) || status.runningRequireToken === false,
    requireTokenMismatch:
      status.runningRequireToken !== null && status.runningRequireToken !== status.requireToken
        ? requireTokenMismatchNotice(status.requireToken, status.runningRequireToken)
        : null,
    showTokenActions: status.requireToken && status.hasToken && !status.environmentManaged
  }
}
