import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import { spawn, ChildProcess } from 'child_process'
import { readFile } from 'fs/promises'
import { basename, join, resolve } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { exportNarration, validateNarrationRequest } from './narrationExport'
import { NarrationQueue } from './narrationQueue'
import type { NarrationEnqueueResult, NarrationExportRequest } from '../shared/narrationExport'

const SIDECAR_PORT = 8765
// Health checks always hit loopback — that stays reachable even when the
// sidecar itself is bound to 0.0.0.0 for LAN access.
const SIDECAR_URL = `http://127.0.0.1:${SIDECAR_PORT}`
// Set READER_HOST=0.0.0.0 (env, before `npm run dev` / launching the packaged
// app) to expose the sidecar to the LAN, e.g. so a remote worker can call
// /speak. Pair it with READER_API_KEY — the sidecar requires X-API-Key on
// every route but /health once that's set. Defaults to loopback-only.
const SIDECAR_HOST = process.env.READER_HOST ?? '127.0.0.1'
// In dev the server lives next to the app folder. When packaged, electron-builder
// copies it (via extraResources in electron-builder.yml) to resourcesPath/server.
const SERVER_DIR = app.isPackaged
  ? join(process.resourcesPath, 'server')
  : resolve(__dirname, '../../../server')

let sidecar: ChildProcess | null = null
// Exports belong to the app, not a window: dismissing the article or switching
// views leaves them running. Every window gets the full job list on each change.
const narrationQueue = new NarrationQueue(
  (request, destination, signal, onProgress) =>
    exportNarration(request, {
      destination,
      sidecarUrl: SIDECAR_URL,
      apiKey: process.env.READER_API_KEY,
      signal,
      onProgress
    }),
  (jobs) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('narration:jobs', jobs)
    }
  }
)

async function sidecarHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`${SIDECAR_URL}/health`)
    const body = (await res.json()) as { model_loaded?: boolean }
    return body.model_loaded === true
  } catch {
    return false
  }
}

async function startSidecar(): Promise<void> {
  // A server may already be running (dev workflow) — reuse it.
  if (await sidecarHealthy()) return

  // Invoke the venv's python directly (not the .venv/bin/uvicorn wrapper) — that
  // wrapper's shebang is an absolute path baked in at venv-creation time, which
  // breaks once the venv is copied into the packaged app at a different path.
  const python = join(SERVER_DIR, '.venv', 'bin', 'python3')
  // GUI-launched apps on macOS get a minimal PATH without Homebrew, so the
  // sidecar can't find ffmpeg (needed for video uploads and opus encoding).
  const path = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? ''].join(':')
  sidecar = spawn(
    python,
    ['-m', 'uvicorn', 'main:app', '--host', SIDECAR_HOST, '--port', String(SIDECAR_PORT)],
    {
      cwd: SERVER_DIR,
      stdio: 'ignore',
      // Models are pre-downloaded; forces huggingface_hub to skip its online
      // update check, which can otherwise hang the model load indefinitely.
      env: { ...process.env, PATH: path, HF_HUB_OFFLINE: '1' }
    }
  )
  sidecar.on('exit', (code) => {
    console.error(`sidecar exited with code ${code}`)
    sidecar = null
  })
}

function stopSidecar(): void {
  if (sidecar) {
    sidecar.kill()
    sidecar = null
  }
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 800,
    minHeight: 560,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: 'hiddenInset',
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.reader.app')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  ipcMain.handle('sidecar:status', async () => ({
    healthy: await sidecarHealthy(),
    url: SIDECAR_URL
  }))

  ipcMain.handle('file:open', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [
        { name: 'Text', extensions: ['md', 'markdown', 'txt'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const path = result.filePaths[0]
    const content = await readFile(path, 'utf-8')
    return { path, content }
  })

  ipcMain.handle('file:read', async (_event, path: string) => {
    const content = await readFile(path, 'utf-8')
    return { path, content }
  })

  ipcMain.handle('model:pickFolder', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: 'Select a folder containing a downloaded TTS model'
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('audio:pick', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [
        {
          name: 'Audio & Video',
          extensions: [
            'wav',
            'mp3',
            'm4a',
            'aac',
            'flac',
            'ogg',
            'mp4',
            'mov',
            'avi',
            'mkv',
            'webm'
          ]
        }
      ]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const path = result.filePaths[0]
    const data = await readFile(path)
    return { path, dataBase64: data.toString('base64') }
  })

  ipcMain.handle(
    'narration:enqueue',
    async (_event, request: NarrationExportRequest): Promise<NarrationEnqueueResult> => {
      try {
        validateNarrationRequest(request)
        const name = basename(request.documentName).replace(/\.[^.]+$/, '') || 'narration'
        const save = await dialog.showSaveDialog({
          title: 'Export full narration',
          defaultPath: `${name}.m4a`,
          filters: [{ name: 'M4A audio', extensions: ['m4a'] }]
        })
        if (save.canceled || !save.filePath) return { status: 'cancelled' }
        const destination = /\.m4a$/i.test(save.filePath) ? save.filePath : `${save.filePath}.m4a`
        return { status: 'queued', id: narrationQueue.enqueue(request, destination) }
      } catch (error) {
        return { status: 'error', message: error instanceof Error ? error.message : String(error) }
      }
    }
  )
  ipcMain.handle('narration:list', () => narrationQueue.list())
  ipcMain.handle('narration:cancel', (_event, id: number) => narrationQueue.cancel(id))
  ipcMain.handle('narration:dismiss', (_event, id: number) => narrationQueue.dismiss(id))

  startSidecar()
  createWindow()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  stopSidecar()
  app.quit()
})

app.on('before-quit', () => {
  narrationQueue.cancelAll()
  stopSidecar()
})
