import {
  app,
  shell,
  BrowserWindow,
  ipcMain,
  dialog,
  safeStorage,
  clipboard,
  session
} from 'electron'
import { spawn } from 'child_process'
import { readFile } from 'fs/promises'
import { networkInterfaces } from 'os'
import { basename, join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { exportNarration, validateNarrationRequest } from './narrationExport'
import { NarrationQueue } from './narrationQueue'
import { createLanSettingsStore, LAN_SETTINGS_FILE } from './lanSettings'
import { expectNoArgs, expectOneBoolean } from './lanIpc'
import { SidecarManager, type ProbeResult } from './sidecarManager'
import {
  assertTrustedSender as assertSenderTrusted,
  createLocalClientHeaderInjector,
  isAllowedNavigation,
  isSafeExternalUrl,
  rendererTrust,
  trustedCorsOrigins,
  type IpcSenderLike
} from './rendererTrust'
import type { NarrationEnqueueResult, NarrationExportRequest } from '../shared/narrationExport'
import type { LanAccessStatus, LanCopyResult } from '../shared/lanAccess'

const SIDECAR_PORT = 8865
// The app always talks to its sidecar over loopback — that stays reachable even
// when the sidecar is bound to 0.0.0.0 for LAN access. The bind host comes from
// the persisted "Allow access from local network" setting (or the legacy
// READER_HOST / READER_API_KEY environment, which takes precedence); see
// SidecarManager.
const SIDECAR_URL = `http://127.0.0.1:${SIDECAR_PORT}`
const LOCAL_CLIENT_HEADER = 'X-Reader-Local-Client'
// In dev the server lives next to the app folder. When packaged, electron-builder
// copies it (via extraResources in electron-builder.yml) to resourcesPath/server.
const SERVER_DIR = app.isPackaged
  ? join(process.resourcesPath, 'server')
  : resolve(__dirname, '../../../server')
const RENDERER_INDEX = join(__dirname, '../renderer/index.html')
const DEV_RENDERER_URL = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
// Which frames are Reader's own renderer (IPC sender checks, secret injection).
const TRUST = rendererTrust(DEV_RENDERER_URL, pathToFileURL(RENDERER_INDEX).href)

let sidecar: SidecarManager | null = null
let retryTimer: NodeJS.Timeout | undefined
let sidecarStopped = false
let stoppingSidecar = false
// Exports belong to the app, not a window: dismissing the article or switching
// views leaves them running. Every window gets the full job list on each change.
const narrationQueue = new NarrationQueue(
  (request, destination, signal, onProgress) =>
    exportNarration(request, {
      destination,
      sidecarUrl: SIDECAR_URL,
      localClientSecret: sidecar?.localSecret,
      signal,
      onProgress
    }),
  (jobs) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('narration:jobs', jobs)
    }
  }
)

const narrationActive = (): boolean =>
  narrationQueue.list().some((job) => job.status === 'queued' || job.status === 'running')

/** Any HTTP answer from the port (even 403/404) means something is listening. */
async function probeSidecar(localSecret: string | null): Promise<ProbeResult | null> {
  try {
    const res = await fetch(`${SIDECAR_URL}/health`, {
      headers: localSecret ? { [LOCAL_CLIENT_HEADER]: localSecret } : {},
      signal: AbortSignal.timeout(2000)
    })
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    return { status: res.status, body }
  } catch {
    return null
  }
}

async function sidecarHealthy(): Promise<boolean> {
  const result = await probeSidecar(sidecar?.localSecret ?? null)
  return (result?.body as { model_loaded?: boolean } | null)?.model_loaded === true
}

/** Every non-internal IPv4 address: 0.0.0.0 exposes all of them, VPNs included. */
function lanUrls(): Array<{ interface: string; url: string }> {
  const urls: Array<{ interface: string; url: string }> = []
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      const family = address.family as string | number
      if ((family === 'IPv4' || family === 4) && !address.internal) {
        urls.push({ interface: name, url: `http://${address.address}:${SIDECAR_PORT}` })
      }
    }
  }
  return urls
}

function createSidecarManager(): SidecarManager {
  // Invoke the venv's python directly (not the .venv/bin/uvicorn wrapper) — that
  // wrapper's shebang is an absolute path baked in at venv-creation time, which
  // breaks once the venv is copied into the packaged app at a different path.
  const python = join(SERVER_DIR, '.venv', 'bin', 'python3')
  // GUI-launched apps on macOS get a minimal PATH without Homebrew, so the
  // sidecar can't find ffmpeg (needed for video uploads and opus encoding).
  const path = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? ''].join(':')
  return new SidecarManager({
    port: SIDECAR_PORT,
    // Models are pre-downloaded; forces huggingface_hub to skip its online
    // update check, which can otherwise hang the model load indefinitely.
    // stdio is ignored, so the sidecar writes its own log file into READER_LOG_DIR
    // (server/logs in dev; the packaged app bundle isn't writable, so ~/Library/Logs).
    // The manager strips and re-sets every READER_* network/auth variable per spawn.
    env: {
      ...process.env,
      PATH: path,
      HF_HUB_OFFLINE: '1',
      READER_LOG_DIR: app.isPackaged ? app.getPath('logs') : join(SERVER_DIR, 'logs')
    },
    trustedOrigins: trustedCorsOrigins(TRUST),
    store: createLanSettingsStore({
      path: join(app.getPath('userData'), LAN_SETTINGS_FILE),
      safeStorage
    }),
    spawn: (args, env) => spawn(python, args, { cwd: SERVER_DIR, stdio: 'ignore', env }),
    probe: probeSidecar,
    narrationActive,
    networkUrls: lanUrls,
    writeClipboard: (text) => clipboard.writeText(text),
    log: (message) => console.log(`[sidecar] ${message}`)
  })
}

/** Only Reader's own renderer may drive network settings. */
function assertTrustedSender(event: IpcSenderLike): void {
  assertSenderTrusted(event, TRUST)
}

function requireSidecar(): SidecarManager {
  if (!sidecar) throw new Error('The Reader service is not initialised yet')
  return sidecar
}

function registerLanAccessHandlers(): void {
  ipcMain.handle('lan:status', (event, ...args: unknown[]): LanAccessStatus => {
    assertTrustedSender(event)
    expectNoArgs('lan:status', args)
    return requireSidecar().getStatus()
  })
  ipcMain.handle('lan:setEnabled', (event, ...args: unknown[]): Promise<LanAccessStatus> => {
    assertTrustedSender(event)
    return requireSidecar().setEnabled(expectOneBoolean('lan:setEnabled', args))
  })
  ipcMain.handle('lan:setRequireToken', (event, ...args: unknown[]): Promise<LanAccessStatus> => {
    assertTrustedSender(event)
    return requireSidecar().setRequireToken(expectOneBoolean('lan:setRequireToken', args))
  })
  ipcMain.handle('lan:regenerateToken', (event, ...args: unknown[]): Promise<LanAccessStatus> => {
    assertTrustedSender(event)
    expectNoArgs('lan:regenerateToken', args)
    return requireSidecar().regenerateToken()
  })
  // The token goes straight from main to the clipboard; only success crosses IPC.
  ipcMain.handle('lan:copyToken', (event, ...args: unknown[]): LanCopyResult => {
    assertTrustedSender(event)
    expectNoArgs('lan:copyToken', args)
    return requireSidecar().copyToken()
  })
}

/**
 * Adds the per-launch local client secret to renderer requests bound for the
 * sidecar's exact loopback origin, from Reader's own frames only. Renderer
 * JavaScript never sees the value, and any renderer-supplied value is dropped.
 */
function injectLocalClientSecret(manager: SidecarManager): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: [`${SIDECAR_URL}/*`] },
    createLocalClientHeaderInjector({
      headerName: LOCAL_CLIENT_HEADER,
      sidecarOrigin: SIDECAR_URL,
      trust: TRUST,
      secret: () => manager.localSecret
    })
  )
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

  // New windows are always denied; only http(s) links go to the default browser.
  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isSafeExternalUrl(details.url)) void shell.openExternal(details.url)
    return { action: 'deny' }
  })
  // The window may only show Reader's renderer: this also stops a dropped file
  // (file:// navigation) or a stray link from replacing the trusted page.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url, TRUST)) event.preventDefault()
  })

  if (DEV_RENDERER_URL) {
    mainWindow.loadURL(DEV_RENDERER_URL)
  } else {
    mainWindow.loadFile(RENDERER_INDEX)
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

  // safeStorage is only usable after ready, so settings load here.
  sidecar = createSidecarManager()
  injectLocalClientSecret(sidecar)
  registerLanAccessHandlers()
  void sidecar.start()
  // Takes over once an external process frees the port, or after a crash.
  retryTimer = setInterval(() => sidecar?.refresh(), 5000)
  createWindow()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})

// Quit waits (bounded) for an in-flight network change, then stops only the
// sidecar this launch spawned and awaits its exit.
app.on('before-quit', (event) => {
  narrationQueue.cancelAll()
  clearInterval(retryTimer)
  if (!sidecar || sidecarStopped) return
  event.preventDefault()
  if (stoppingSidecar) return
  stoppingSidecar = true
  void sidecar.shutdown().finally(() => {
    sidecarStopped = true
    app.quit()
  })
})
