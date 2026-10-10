import type { PreparedDocument, ReadSection } from './chunker'
import { identitiesEqual, type SynthesisIdentity } from './synthesisIdentity'

/** Everything that changes a section's audio (Design §5.4). */
export function sectionCacheKey(
  prepared: PreparedDocument,
  section: ReadSection,
  id: SynthesisIdentity
): string {
  return JSON.stringify([
    prepared.version,
    section.id,
    id.voiceId,
    id.voiceRevision,
    id.language,
    id.modelRepository,
    id.profileId
  ])
}

/** LRU of object URLs. Every URL it drops (eviction, replacement, clear) is revoked. */
export class SectionCache {
  private readonly entries = new Map<string, string>()

  constructor(
    private readonly capacity: number,
    private readonly revoke: (url: string) => void
  ) {}

  get size(): number {
    return this.entries.size
  }

  has(key: string): boolean {
    return this.entries.has(key)
  }

  /** Returns the URL and marks it most recently used. */
  get(key: string): string | undefined {
    const url = this.entries.get(key)
    if (url !== undefined) {
      this.entries.delete(key)
      this.entries.set(key, url)
    }
    return url
  }

  set(key: string, url: string): void {
    const previous = this.entries.get(key)
    if (previous !== undefined && previous !== url) this.revoke(previous)
    this.entries.delete(key)
    this.entries.set(key, url)
    while (this.entries.size > this.capacity) {
      const [oldestKey, oldestUrl] = this.entries.entries().next().value as [string, string]
      this.entries.delete(oldestKey)
      this.revoke(oldestUrl)
    }
  }

  /** Drops (and revokes) every entry whose key fails `keep`. */
  retain(keep: (key: string) => boolean): void {
    for (const [key, url] of [...this.entries]) {
      if (!keep(key)) {
        this.entries.delete(key)
        this.revoke(url)
      }
    }
  }

  clear(): void {
    for (const url of this.entries.values()) this.revoke(url)
    this.entries.clear()
  }
}

/** Caches `url` only when the server's identity header proves it is the requested audio. */
export function admitIfVerified(
  cache: SectionCache,
  key: string,
  url: string,
  received: SynthesisIdentity | null,
  requested: SynthesisIdentity
): boolean {
  if (!identitiesEqual(received, requested)) return false
  cache.set(key, url)
  return true
}
