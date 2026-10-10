import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { loadTs } from './helpers/loadTs.mjs'

const { prepareDocument, __test } = await loadTs('src/renderer/src/lib/chunker.ts')
const { segmentSentences, splitLongSentence, groupSentences, addTerminalPunctuation, fnv1a32Hex } =
  __test
const fixturesDir = fileURLToPath(new URL('./fixtures/prepared/', import.meta.url))
const cps = (s) => [...s].length

function readFixture(name) {
  return readFileSync(fileURLToPath(new URL(`./fixtures/prepared/${name}`, import.meta.url)), 'utf8')
}

// 1. Basic: heading + paragraph with exact fields and ids.
test('basic: heading and paragraph have exact fields, ids, weights, pauses', () => {
  const doc = prepareDocument('# Intro\n\nHello world.', true, 'en')
  assert.equal(doc.version, 1)
  assert.equal(doc.languageKey, 'en')
  assert.equal(doc.sections.length, 2)
  assert.deepEqual(doc.sections[0], {
    id: 'v1:0:0:de73d319',
    kind: 'heading',
    displayText: 'Intro',
    synthesisText: 'Intro.',
    weight: 5,
    pauseAfterMs: 600
  })
  const [p] = doc.sections.slice(1)
  assert.equal(p.kind, 'paragraph')
  assert.equal(p.displayText, 'Hello world.')
  assert.equal(p.synthesisText, 'Hello world.')
  assert.equal(p.weight, 12)
  assert.equal(p.pauseAfterMs, 0)
  assert.equal(p.id.startsWith('v1:1:0:'), true)
  assert.equal(p.id.split(':')[3], fnv1a32Hex('paragraph\u0000Hello world.\u0000Hello world.'))
})

// 2. `auto` locale constructs Segmenter with undefined, never the string 'auto'.
test('auto: Intl.Segmenter is constructed with undefined, not "auto"', () => {
  const orig = Intl.Segmenter
  let captured
  Intl.Segmenter = function (...args) {
    captured = args
    return new orig(...args)
  }
  try {
    const doc = prepareDocument('Hello world.', true, 'auto')
    assert.equal(doc.sections.length, 1)
  } finally {
    Intl.Segmenter = orig
  }
  assert.equal(captured[0], undefined)
  assert.notEqual(captured[0], 'auto')
  assert.deepEqual(captured[1], { granularity: 'sentence' })
})

// 3. Abbreviations merge with the following sentence.
test('abbreviations: "Dr." merges into the next sentence', () => {
  const s = segmentSentences('Dr. Smith arrived. He sat down.', 'en')
  assert.equal(s.length, 2)
  assert.equal(s[0].text, 'Dr. Smith arrived.')
  assert.equal(s[1].text, 'He sat down.')
})

// 4. Grouping limits: 10 x 100-cp sentences -> sections of 605 and 403 (6 + 4).
test('grouping: ten 100-cp sentences split into 605 + 403 (6 + 4)', () => {
  const para = Array.from({ length: 10 }, () => 'A' + 'a'.repeat(98) + '.').join(' ')
  assert.equal(cps(para), 1009)
  const segs = segmentSentences(para, 'en')
  assert.equal(segs.length, 10)
  for (const sg of segs) assert.match(sg.text, /^A/)
  const doc = prepareDocument(para, true, 'en')
  assert.equal(doc.sections.length, 2)
  assert.equal(cps(doc.sections[0].displayText), 605)
  assert.equal(cps(doc.sections[1].displayText), 403)
  for (const sec of doc.sections) assert.match(sec.displayText, /^A/)
})

// 5. Clause split at the rightmost comma yields 601 (ends in ",") + 500.
test('clause split: 601 ending in comma then 500', () => {
  const doc = prepareDocument('a'.repeat(600) + ', ' + 'b'.repeat(500), false, 'en')
  assert.equal(doc.sections.length, 2)
  assert.equal(cps(doc.sections[0].displayText), 601)
  assert.equal(doc.sections[0].displayText.endsWith(','), true)
  assert.equal(cps(doc.sections[1].displayText), 500)
})

// 6. Whitespace split (no punctuation): 899 + 99.
test('whitespace split: 899 then 99 with no punctuation', () => {
  const para = 'abcd '.repeat(200).trim()
  assert.equal(cps(para), 999)
  const doc = prepareDocument(para, false, 'en')
  assert.equal(doc.sections.length, 2)
  assert.equal(cps(doc.sections[0].displayText), 899)
  assert.equal(cps(doc.sections[1].displayText), 99)
})

// 7. Hard split when no whitespace exists: 900 + 100.
test('hard split: 900 then 100 with no whitespace', () => {
  const doc = prepareDocument('x'.repeat(1000), false, 'en')
  assert.equal(doc.sections.length, 2)
  assert.equal(cps(doc.sections[0].displayText), 900)
  assert.equal(cps(doc.sections[1].displayText), 100)
})

// 8. Headings stand alone; short blocks stay separate.
test('heading stands alone as its own section', () => {
  const doc = prepareDocument('# Title\n\nShort para.', true, 'en')
  assert.equal(doc.sections.length, 2)
  assert.equal(doc.sections[0].kind, 'heading')
  assert.equal(doc.sections[1].kind, 'paragraph')
})

test('short blocks stay separate across a blank line', () => {
  const doc = prepareDocument('One.\n\nTwo.', false, 'en')
  assert.equal(doc.sections.length, 2)
  assert.deepEqual(
    doc.sections.map((s) => s.displayText),
    ['One.', 'Two.']
  )
})

// 9. List items get synthesis punctuation and per-block pauses (180, then 0).
test('list items: synthesis punctuation and pauses 180 then 0', () => {
  const doc = prepareDocument('- one\n- two', true, 'en')
  assert.equal(doc.sections.length, 2)
  assert.equal(doc.sections[0].kind, 'list')
  assert.equal(doc.sections[0].synthesisText, 'one.')
  assert.equal(doc.sections[1].synthesisText, 'two.')
  assert.equal(doc.sections[0].pauseAfterMs, 180)
  assert.equal(doc.sections[1].pauseAfterMs, 0)
})

// 10. Exclusions: fenced code, block html, images and inline html produce no text.
test('exclusions drop code, block html, images; inline html is stripped', () => {
  assert.equal(prepareDocument('```\ncode here\n```', true, 'en').sections.length, 0)
  assert.equal(prepareDocument('<div>raw html block</div>\n\n', true, 'en').sections.length, 0)
  assert.equal(prepareDocument('![img](x.png)', true, 'en').sections.length, 0)
  const d = prepareDocument('before <b>bold</b> after', true, 'en')
  assert.equal(d.sections.length, 1)
  assert.equal(d.sections[0].displayText, 'before bold after')
})

// 11. Syntax-free weights: markdown inline stripped from display text and weight.
test('inline markdown stripped for both list items and paragraphs', () => {
  const listDoc = prepareDocument('- **Bold** [link](http://x.y) text', true, 'en')
  assert.equal(listDoc.sections.length, 1)
  assert.equal(listDoc.sections[0].displayText, 'Bold link text')
  assert.equal(listDoc.sections[0].weight, 14)
  const paraDoc = prepareDocument('**Bold** [link](http://x.y) text', true, 'en')
  assert.equal(paraDoc.sections[0].displayText, 'Bold link text')
  assert.equal(paraDoc.sections[0].weight, 14)
})

// 12. Duplicate blocks get distinct block ordinals but the same hash.
test('duplicate blocks share a hash but differ in block ordinal', () => {
  const doc = prepareDocument('Same.\n\nSame.', false, 'en')
  assert.equal(doc.sections.length, 2)
  const [a, b] = doc.sections
  const h = fnv1a32Hex('paragraph\u0000Same.\u0000Same.')
  assert.equal(a.id, `v1:0:0:${h}`)
  assert.equal(b.id, `v1:1:0:${h}`)
})

// 13. Deterministic: same input twice yields deepStrictEqual results.
test('deterministic across repeated preparation', () => {
  const input = '# Title\n\nSome text with a list:\n\n- one\n- two\n\n> a quote'
  assert.deepEqual(prepareDocument(input, true, 'en'), prepareDocument(input, true, 'en'))
})

// 14. CJK: one section, displayText unchanged (no inserted spaces); 2 sentences.
test('CJK keeps display text intact and segments into two sentences', () => {
  const raw = readFixture('cjk.txt').trim()
  const doc = prepareDocument(raw, false, 'ja')
  assert.equal(doc.sections.length, 1)
  assert.equal(doc.sections[0].displayText, raw)
  const segs = segmentSentences(raw, 'ja')
  assert.equal(segs.length, 2)
  assert.deepEqual(
    segs.map((s) => s.sepBefore),
    ['', '']
  )
})

// 15. Fallback (Segmenter removed): abbreviations still merge; "A. B." splits into 2.
test('fallback without Intl.Segmenter: abbreviations merge, periods still split', () => {
  const orig = Intl.Segmenter
  delete Intl.Segmenter
  try {
    const abbrev = segmentSentences('Dr. Smith arrived. He sat down.', 'en')
    assert.equal(abbrev.length, 2)
    assert.equal(abbrev[0].text, 'Dr. Smith arrived.')
    const simple = segmentSentences('A. B.', 'en')
    assert.equal(simple.length, 2)
    assert.deepEqual(simple.map((s) => s.text), ['A.', 'B.'])
  } finally {
    Intl.Segmenter = orig
  }
})

// 16. Punctuation table rows.
test('addTerminalPunctuation matches the documented table', () => {
  const rows = [
    ['Introduction', 'Introduction.'],
    ['Step 1:', 'Step 1:'],
    ['He said "go"', 'He said "go."'],
    ['(see notes)', '(see notes.)'],
    ['Done!', 'Done!'],
    ['第一章」', '第一章.」']
  ]
  for (const [inp, want] of rows) assert.equal(addTerminalPunctuation(inp), want)
})

// fnv1a32Hex known vectors (§5.6).
test('fnv1a32Hex known vectors', () => {
  assert.equal(fnv1a32Hex(''), '811c9dc5')
  assert.equal(fnv1a32Hex('a'), 'e40c292c')
  assert.equal(fnv1a32Hex('heading\u0000Intro\u0000Intro.'), 'de73d319')
})

// groupSentences reproduces the 6+4 split for ten 100-cp sentences.
test('groupSentences groups ten 100-cp sentences into 6 then 4', () => {
  const sentences = Array.from({ length: 10 }, (_, i) => ({
    text: 'A' + 'a'.repeat(98) + '.',
    sepBefore: i ? ' ' : ''
  }))
  const groups = groupSentences(sentences)
  assert.equal(groups.length, 2)
  assert.equal(groups[0].length, 6)
  assert.equal(groups[1].length, 4)
  const joinGroup = (g) => g.map((s, i) => (i ? s.sepBefore : '') + s.text).join('')
  assert.equal(cps(joinGroup(groups[0])), 605)
  assert.equal(cps(joinGroup(groups[1])), 403)
})

// splitLongSentence keeps every part within the hard maximum.
test('splitLongSentence never emits a part over HARD_MAX', () => {
  for (const text of ['x'.repeat(1000), 'a'.repeat(2500) + '.', 'ab'.repeat(600)]) {
    for (const part of splitLongSentence({ text, sepBefore: '' })) {
      assert.ok(cps(part.text) <= 900, `part too long: ${cps(part.text)}`)
    }
  }
})

// 17. Hard maximum: fuzz 200 random documents -> every section 1..900 cps, unique ids.
test('fuzz 200 documents: all sections within 1..900 cps and ids unique', () => {
  let seed = 0x1234_5678
  const rnd = () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 4294967296
  }
  const words = ['the', 'quick', 'brown', 'fox', 'jumps', 'over', 'lazy', 'dog', 'note.', 'ok,']
  for (let d = 0; d < 200; d++) {
    const ids = new Set()
    const parts = []
    const nBlocks = 1 + Math.floor(rnd() * 5)
    for (let b = 0; b < nBlocks; b++) {
      if (rnd() < 0.2) {
        parts.push('# Heading ' + d + '-' + b)
        continue
      }
      if (rnd() < 0.15) {
        parts.push('- item ' + Math.floor(rnd() * 3))
        continue
      }
      let sentence = ''
      const nWords = 20 + Math.floor(rnd() * 260) // some exceed 900 cps
      for (let w = 0; w < nWords; w++) {
        const word = words[Math.floor(rnd() * words.length)]
        sentence += (w ? ' ' : '') + word
      }
      parts.push(sentence)
    }
    const doc = prepareDocument(parts.join('\n\n'), true, 'en')
    for (const sec of doc.sections) {
      const n = cps(sec.displayText)
      assert.ok(n >= 1 && n <= 900, `section out of range: ${n} cps`)
      assert.ok(!ids.has(sec.id), `duplicate id: ${sec.id}`)
      ids.add(sec.id)
    }
  }
})

// 18. Goldens: three fixtures match their committed .expected.json exactly.
test('golden: mixed markdown matches expected', () => {
  const doc = prepareDocument(readFixture('mixed.md'), true, 'en')
  assert.deepEqual(doc, JSON.parse(readFileSync(fixturesDir + 'mixed.expected.json', 'utf8')))
})

test('golden: long paragraph matches expected', () => {
  const doc = prepareDocument(readFixture('long-paragraph.txt'), false, 'en')
  assert.deepEqual(doc, JSON.parse(readFileSync(fixturesDir + 'long-paragraph.expected.json', 'utf8')))
})

test('golden: cjk text matches expected', () => {
  const doc = prepareDocument(readFixture('cjk.txt'), false, 'ja')
  assert.deepEqual(doc, JSON.parse(readFileSync(fixturesDir + 'cjk.expected.json', 'utf8')))
})
