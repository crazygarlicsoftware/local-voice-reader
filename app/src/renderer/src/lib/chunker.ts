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

// ---------------------------------------------------------------------------
// PreparedDocument (§5) — semantic sections for streaming readback.
// chunkText / MAX_CHUNK_CHARS / markdownToProse are retained until Step 4a.
// ---------------------------------------------------------------------------

export type SectionKind = 'heading' | 'paragraph' | 'list' | 'quote' | 'table'

export interface ReadSection {
  id: string
  kind: SectionKind
  displayText: string
  synthesisText: string
  weight: number
  pauseAfterMs: number
}

export interface PreparedDocument {
  version: 1
  languageKey: string
  sections: ReadSection[]
}

interface Block {
  kind: SectionKind
  displayText: string
}

interface Sentence {
  text: string
  sepBefore: string
}

const TARGET_MAX = 700
const SOFT_MIN = 450
const HARD_MAX = 900
const PAUSE_AFTER_MS: Record<SectionKind, number> = {
  heading: 600,
  paragraph: 300,
  list: 180,
  quote: 350,
  table: 150
}

const cpLen = (s: string): number => [...s].length

// Inline extraction used by the new block pipeline. Like inlineText but also
// drops inline `html` tokens so `<b>bold</b>` reads as "bold".
function inlineNoHtml(tokens: Token[]): string {
  let s = ''
  for (const t of tokens) {
    if (t.type === 'image' || t.type === 'html') continue
    if ('tokens' in t && t.tokens?.length) s += inlineNoHtml(t.tokens)
    else if ('text' in t && typeof t.text === 'string') s += t.text
  }
  return s.replace(/\s+/g, ' ').trim()
}

// Build a list item's display text from its inline tokens (not raw Markdown),
// flattening any nested lists/paragraphs into the parent joined by spaces.
function listItemText(tokens: Token[]): string {
  const parts: string[] = []
  for (const t of tokens) {
    switch (t.type) {
      case 'paragraph':
      case 'heading': {
        const s = inlineNoHtml(t.tokens ?? [])
        if (s) parts.push(s)
        break
      }
      case 'list':
        for (const item of t.items) {
          const s = listItemText(item.tokens ?? [])
          if (s) parts.push(s)
        }
        break
      default:
        if (t.type === 'image' || t.type === 'html') continue
        if ('tokens' in t && t.tokens?.length) {
          const s = inlineNoHtml(t.tokens)
          if (s) parts.push(s)
        }
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function collectBlock(token: Token, insideQuote: boolean, blocks: Block[]): void {
  switch (token.type) {
    case 'heading': {
      const text = inlineNoHtml(token.tokens ?? [])
      if (text) blocks.push({ kind: 'heading', displayText: text })
      break
    }
    case 'paragraph': {
      const text = inlineNoHtml(token.tokens ?? [])
      if (text) blocks.push({ kind: insideQuote ? 'quote' : 'paragraph', displayText: text })
      break
    }
    case 'list':
      for (const item of token.items) {
        const text = listItemText(item.tokens ?? [])
        if (text) blocks.push({ kind: 'list', displayText: text })
      }
      break
    case 'blockquote':
      for (const child of token.tokens ?? []) collectBlock(child, true, blocks)
      break
    case 'table':
      for (const row of token.rows) {
        const text = row.map((cell) => inlineNoHtml(cell.tokens ?? [])).join(', ')
        if (text) blocks.push({ kind: 'table', displayText: text })
      }
      break
    case 'code':
    case 'html':
    case 'hr':
    case 'space':
      break
    default:
      break
  }
}

function extractMarkdownBlocks(raw: string): Block[] {
  const blocks: Block[] = []
  for (const t of marked.lexer(raw)) collectBlock(t, false, blocks)
  return blocks
}

function extractPlainBlocks(raw: string): Block[] {
  const blocks: Block[] = []
  for (const piece of raw.split(/\n\s*\n/)) {
    const text = piece.replace(/\s+/g, ' ').trim()
    if (text) blocks.push({ kind: 'paragraph', displayText: text })
  }
  return blocks
}

function fallbackSegments(text: string): Sentence[] {
  const sentences: Sentence[] = []
  const re = /([.!?…！？？])(\s+)/g
  let last = 0
  for (const m of text.matchAll(re)) {
    const chunk = text.slice(last, m.index + m[1].length).trim()
    if (chunk) sentences.push({ text: chunk, sepBefore: sentences.length ? ' ' : '' })
    last = m.index + m[0].length
  }
  const rest = text.slice(last).trim()
  if (rest) sentences.push({ text: rest, sepBefore: sentences.length ? ' ' : '' })
  return sentences
}

function mergeAbbreviations(sentences: Sentence[]): Sentence[] {
  const out: Sentence[] = []
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i]
    const m = s.text.match(/([A-Za-z.]+)[.!?…]$/)
    if (m && i + 1 < sentences.length) {
      const word = m[1].toLowerCase().replace(/\.$/, '')
      if (ABBREVIATIONS.has(word)) {
        const next = sentences[i + 1]
        out.push({ text: s.text + next.sepBefore + next.text, sepBefore: s.sepBefore })
        i++
        continue
      }
    }
    out.push(s)
  }
  return out
}

// Split a block into sentences. Primary path uses Intl.Segmenter (auto ->
// undefined locale); fallback splits after terminal punctuation followed by
// whitespace or block end. Abbreviation merge runs after both paths.
export function segmentSentences(text: string, language: string): Sentence[] {
  if (!text.trim()) return []
  let rawSegments: string[]
  try {
    const segmenter = new Intl.Segmenter(
      language === 'auto' ? undefined : language,
      { granularity: 'sentence' }
    )
    rawSegments = [...segmenter.segment(text)].map((s) => s.segment)
  } catch {
    return mergeAbbreviations(fallbackSegments(text))
  }
  const sentences: Sentence[] = []
  let sepBefore = ''
  for (const seg of rawSegments) {
    if (!seg.trim()) continue
    sentences.push({ text: seg.trim(), sepBefore })
    sepBefore = seg.slice(seg.trimEnd().length).replace(/\s+/g, ' ')
  }
  return mergeAbbreviations(sentences)
}

// Split a sentence longer than HARD_MAX code points into <=900-cp parts.
function splitLongSentence(sentence: Sentence): Sentence[] {
  const result: Sentence[] = []
  let rest = sentence.text
  let sepBefore = sentence.sepBefore
  const clauseMarks = ';:,；：，'
  while (cpLen(rest) > HARD_MAX) {
    const cps = [...rest]
    const n = cps.length
    let cutAt = -1
    for (let i = Math.min(HARD_MAX, n) - 1; i >= 449; i--) {
      if (clauseMarks.includes(cps[i])) {
        cutAt = i + 1
        break
      }
    }
    if (cutAt === -1) {
      for (let j = Math.min(HARD_MAX, n); j >= 0; j--) {
        if (/\s/.test(cps[j])) {
          cutAt = j
          break
        }
      }
    }
    if (cutAt === -1) cutAt = HARD_MAX
    const rawRest = cps.slice(cutAt).join('')
    result.push({ text: cps.slice(0, cutAt).join(''), sepBefore })
    sepBefore = rawRest !== rawRest.replace(/^\s+/, '') ? ' ' : ''
    rest = rawRest.replace(/^\s+/, '')
  }
  if (cpLen(rest) > 0 || result.length === 0) result.push({ text: rest, sepBefore })
  return result
}

export function groupSentences(sentences: Sentence[]): Sentence[][] {
  const groups: Sentence[][] = []
  let current: Sentence[] = []
  let len = 0
  for (const s of sentences) {
    if (!current.length) {
      current = [s]
      len = cpLen(s.text)
      continue
    }
    const candidate = len + cpLen(s.sepBefore) + cpLen(s.text)
    if (candidate <= TARGET_MAX || (len < SOFT_MIN && candidate <= HARD_MAX)) {
      current.push(s)
      len = candidate
    } else {
      groups.push(current)
      current = [s]
      len = cpLen(s.text)
    }
  }
  if (current.length) groups.push(current)
  return groups
}

const CLOSERS = new Set(["'", '"', '’', '”', ')', ']', '}', '】', '》', '」', '』'])
const TERMINALS = new Set(['.', '!', '?', '…', '。', '！', '？', ':', ';', '：', '；'])

export function addTerminalPunctuation(text: string): string {
  const cps = [...text.trimEnd()]
  let end = cps.length
  while (end > 0 && CLOSERS.has(cps[end - 1])) end--
  if (end === 0 || TERMINALS.has(cps[end - 1])) return cps.join('')
  return [...cps.slice(0, end), '.', ...cps.slice(end)].join('')
}

function fnv1a32Hex(s: string): string {
  let h = 0x811c9dc5
  for (const b of new TextEncoder().encode(s)) {
    h ^= b
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

function joinGroup(group: Sentence[]): string {
  return group.map((s, i) => (i ? s.sepBefore : '') + s.text).join('')
}

export function prepareDocument(raw: string, isMarkdown: boolean, language: string): PreparedDocument {
  const sourceBlocks = isMarkdown ? extractMarkdownBlocks(raw) : extractPlainBlocks(raw)
  const sections: ReadSection[] = []
  let blockIndex = 0
  for (const block of sourceBlocks) {
    let parts: Sentence[] = []
    for (const s of segmentSentences(block.displayText, language)) {
      parts.push(...splitLongSentence(s))
    }
    const groups = groupSentences(parts)
    for (let p = 0; p < groups.length; p++) {
      const displayText = joinGroup(groups[p])
      const synthesisText =
        block.kind === 'heading' || block.kind === 'list'
          ? addTerminalPunctuation(displayText)
          : displayText
      const id =
        `v1:${blockIndex}:${p}:` +
        fnv1a32Hex(block.kind + '\u0000' + displayText + '\u0000' + synthesisText)
      const pauseAfterMs = p === groups.length - 1 ? PAUSE_AFTER_MS[block.kind] : 0
      sections.push({
        id,
        kind: block.kind,
        displayText,
        synthesisText,
        weight: Math.max(1, cpLen(displayText)),
        pauseAfterMs
      })
    }
    blockIndex++
  }
  if (sections.length) sections[sections.length - 1].pauseAfterMs = 0
  return { version: 1, languageKey: language, sections }
}

export const __test = {
  segmentSentences,
  splitLongSentence,
  groupSentences,
  addTerminalPunctuation,
  fnv1a32Hex
}
