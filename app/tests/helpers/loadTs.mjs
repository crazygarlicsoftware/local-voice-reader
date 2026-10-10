import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const APP_DIR = fileURLToPath(new URL('../..', import.meta.url))

export async function loadTs(relativePath) {
  const result = await build({
    entryPoints: [relativePath],
    absWorkingDir: APP_DIR,
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent'
  })
  const code = result.outputFiles[0].text
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}
