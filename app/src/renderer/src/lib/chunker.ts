import { marked, type Token } from 'marked'

/** Extract readable prose from markdown: keeps heading/paragraph/list/quote text,
 * drops code blocks, images, html and link URLs. */
export function markdownToProse(md: string): string {
  const tokens = marked.lexer(md)
  const out: string[] = []
  walk(tokens, out)
  return out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
}

function walk(tokens: Token[], out: string[]): void {
  for (const t of tokens) {
    switch (t.type) {
      case 'heading':
      case 'paragraph':
        out.push(inlineText(t.tokens ?? []))
        break
      case 'list':
        for (const item of t.items) {
          const buf: string[] = []
          walk(item.tokens ?? [], buf)
          if (buf.length) out.push(buf.join(' '))
        }
        break
      case 'blockquote':
        walk(t.tokens ?? [], out)
        break
      case 'table': {
        for (const row of t.rows) {
          out.push(row.map((c) => inlineText(c.tokens ?? [])).join(', '))
        }
        break
      }
      case 'code':
      case 'html':
      case 'hr':
      case 'space':
        break
      default:
        if ('text' in t && typeof t.text === 'string') out.push(t.text)
    }
  }
}

function inlineText(tokens: Token[]): string {
  let s = ''
  for (const t of tokens) {
    if (t.type === 'image') continue
    if ('tokens' in t && t.tokens?.length) s += inlineText(t.tokens)
    else if ('text' in t && typeof t.text === 'string') s += t.text
  }
  return s.replace(/\s+/g, ' ').trim()
}

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'inc', 'ltd',
  'co', 'corp', 'dept', 'e.g', 'i.e', 'est', 'fig', 'no', 'vol', 'approx'
])

/** Split prose into sentences, respecting common abbreviations. */
export function splitSentences(text: string): string[] {
  const sentences: string[] = []
  let buf = ''
  const parts = text.split(/(?<=[.!?…。！？])\s+|\n+/)
  for (const part of parts) {
    if (!part.trim()) continue
    buf = buf ? `${buf} ${part.trim()}` : part.trim()
    const lastWord = buf.match(/([A-Za-z.]+)[.!?…]$/)?.[1]?.toLowerCase().replace(/\.$/, '')
    if (lastWord && ABBREVIATIONS.has(lastWord)) continue
    sentences.push(buf)
    buf = ''
  }
  if (buf.trim()) sentences.push(buf.trim())
  return sentences
}

export const MAX_CHUNK_CHARS = 280

/** Group sentences into synthesis chunks of roughly MAX_CHUNK_CHARS. */
export function chunkText(raw: string, isMarkdown: boolean): string[] {
  const prose = isMarkdown ? markdownToProse(raw) : raw
  // Chunk paragraph-by-paragraph so chunks never straddle paragraph breaks.
  const paragraphs = prose.split(/\n\s*\n/).filter((p) => p.trim())
  const chunks: string[] = []
  for (const para of paragraphs) {
    let current = ''
    for (const sentence of splitSentences(para)) {
      if (current && current.length + sentence.length + 1 > MAX_CHUNK_CHARS) {
        chunks.push(current)
        current = sentence
      } else {
        current = current ? `${current} ${sentence}` : sentence
      }
    }
    if (current) chunks.push(current)
  }
  return chunks
}
