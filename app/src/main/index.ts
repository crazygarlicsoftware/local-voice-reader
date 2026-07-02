import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import { spawn, ChildProcess } from 'child_process'
import { readFile } from 'fs/promises'
import { join, resolve } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'

const SIDECAR_PORT = 8765
const SIDECAR_URL = `http://127.0.0.1:${SIDECAR_PORT}`
// In dev the server lives next to the app folder. When packaged, electron-builder
// copies it (via extraResources in electron-builder.yml) to resourcesPath/server.
const SERVER_DIR = app.isPackaged
  ? join(process.resourcesPath, 'server')
  : resolve(__dirname, '../../../server')

let sidecar: ChildProcess | null = null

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
  sidecar = spawn(
    python,
    ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', String(SIDECAR_PORT)],
    {
      cwd: SERVER_DIR,
      stdio: 'ignore',
      // Models are pre-downloaded; forces huggingface_hub to skip its online
      // update check, which can otherwise hang the model load indefinitely.
      env: { ...process.env, HF_HUB_OFFLINE: '1' }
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
      filters: [{ name: 'Audio', extensions: ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const path = result.filePaths[0]
    const data = await readFile(path)
    return { path, dataBase64: data.toString('base64') }
  })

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
  stopSidecar()
})
