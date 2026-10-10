// Canonical X-Reader-Synthesis-Identity header codec (Design §5.4).
export const IDENTITY_HEADER = 'X-Reader-Synthesis-Identity'

export interface SynthesisIdentity {
  language: string; modelRepository: string; profileId: string; voiceId: string; voiceRevision: string
}

export function encodeIdentity(id: SynthesisIdentity): string {
  // Insertion order IS the canonical order; JSON.stringify adds no whitespace.
  const json = JSON.stringify({ language: id.language, modelRepository: id.modelRepository,
    profileId: id.profileId, schemaVersion: 1, voiceId: id.voiceId, voiceRevision: id.voiceRevision })
  let bin = ''
  for (const b of new TextEncoder().encode(json)) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** null = not cacheable (absent, duplicated, malformed, non-canonical, or wrong fields). */
export function decodeIdentityHeader(value: string | null): SynthesisIdentity | null {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return null   // fetch joins duplicates with ", "
  try {
    const b64 = value.replace(/-/g, '+').replace(/_/g, '/')
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
    const o = JSON.parse(text)
    const keys = ['language', 'modelRepository', 'profileId', 'schemaVersion', 'voiceId', 'voiceRevision']
    if (!o || typeof o !== 'object' || Object.keys(o).sort().join() !== keys.join()) return null
    if (o.schemaVersion !== 1) return null
    for (const k of keys) if (k !== 'schemaVersion' && typeof o[k] !== 'string') return null
    const id: SynthesisIdentity = { language: o.language, modelRepository: o.modelRepository,
      profileId: o.profileId, voiceId: o.voiceId, voiceRevision: o.voiceRevision }
    return encodeIdentity(id) === value ? id : null   // rejects non-canonical encodings
  } catch {
    return null
  }
}

export const identitiesEqual = (a: SynthesisIdentity | null, b: SynthesisIdentity | null): boolean =>
  !!a && !!b && encodeIdentity(a) === encodeIdentity(b)
