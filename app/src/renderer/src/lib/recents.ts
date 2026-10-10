/** Recently opened documents, kept per machine in localStorage (best effort). */
export interface RecentDoc {
  id: string
  name: string
  /** Files are re-read from disk on reopen; pasted text is stored inline. */
  path?: string
  text?: string
  openedAt: number
}

const KEY = 'reader.recentDocs'
const MAX_DOCS = 15
// Larger pastes aren't remembered, so one big paste can't fill localStorage.
export const MAX_STORED_TEXT = 200_000

export function loadRecents(): RecentDoc[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function saveRecents(docs: RecentDoc[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(docs.slice(0, MAX_DOCS)))
  } catch {
    /* storage unavailable or full */
  }
}

export function withRecent(docs: RecentDoc[], doc: RecentDoc): RecentDoc[] {
  return [doc, ...docs.filter((d) => d.id !== doc.id)].slice(0, MAX_DOCS)
}

/** A short, filename-safe title from the first line of pasted text. */
export function titleFromText(text: string): string {
  const firstLine = text.trim().split('\n')[0] ?? ''
  const cleaned = firstLine
    .replace(/^#+\s*/, '')
    .replace(/[\\/.:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return 'Pasted text'
  return cleaned.length > 40 ? `${cleaned.slice(0, 40).trimEnd()}…` : cleaned
}
