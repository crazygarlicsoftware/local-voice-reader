// Scripted end-to-end drive of the Reader Electron app.
import { _electron as electron } from 'playwright-core'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_DIR = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = process.env.SCREENSHOT_DIR || '/tmp/shots'
const electronBin = path.join(
  APP_DIR,
  'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const app = await electron.launch({
  executablePath: electronBin,
  args: [APP_DIR],
  env,
  timeout: 30000
})
const page = await app.firstWindow()
console.log('window url:', page.url())

// Wait for server-ready status (model already loaded in running sidecar)
try {
  await page.waitForSelector('.status-dot.ok', { timeout: 30000 })
  console.log('STATUS: ready')
} catch {
  console.log('STATUS: not ready after 30s')
}
await page.screenshot({ path: `${SHOTS}/01-landing.png` })

// Paste text and start reading
const SAMPLE = `# The Reader Test

This is the first paragraph of the end to end test. It has two sentences to read aloud.

This is the second paragraph. The player should highlight each chunk as it speaks, and the progress bar should advance.`

await page.evaluate((text) => {
  const ta = document.querySelector('textarea')
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  setter.call(ta, text)
  ta.dispatchEvent(new Event('input', { bubbles: true }))
}, SAMPLE)
await sleep(300)
await page.evaluate(() => {
  ;[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Read this'))?.click()
})
await sleep(500)
const chunkCount = await page.evaluate(() => document.querySelectorAll('.chunk').length)
console.log('chunks rendered:', chunkCount)
await page.screenshot({ path: `${SHOTS}/02-doc-loaded.png` })

// Press play
await page.evaluate(() => document.querySelector('button.play')?.click())
console.log('pressed play, waiting for audio...')

// Poll for actual playback
let playing = false
for (let i = 0; i < 40; i++) {
  await sleep(500)
  const state = await page.evaluate(() => {
    const counter = document.querySelector('.chunk-counter')?.textContent
    const current = document.querySelector('.chunk.current')?.textContent?.slice(0, 40)
    return { counter, current }
  })
  if (i % 6 === 0) console.log('state:', JSON.stringify(state))
  if (state.counter && !state.counter.includes('generating')) {
    playing = true
    if (i > 8) break
  }
}
await page.screenshot({ path: `${SHOTS}/03-playing.png` })
console.log('playback observed:', playing)

// Let it read for a bit, check progress advanced
await sleep(8000)
const finalState = await page.evaluate(() => ({
  counter: document.querySelector('.chunk-counter')?.textContent,
  progressWidth: document.querySelector('.progress-fill')?.style.width
}))
console.log('final state:', JSON.stringify(finalState))
await page.screenshot({ path: `${SHOTS}/04-progressed.png` })

await app.close()
console.log('DONE')
