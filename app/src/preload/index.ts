import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type {
  NarrationEnqueueResult,
  NarrationExportRequest,
  NarrationJob
} from '../shared/narrationExport'
import type { LanAccessStatus, LanCopyResult } from '../shared/lanAccess'

const api = {
  sidecarStatus: (): Promise<{ healthy: boolean; url: string }> =>
    ipcRenderer.invoke('sidecar:status'),
  openFile: (): Promise<{ path: string; content: string } | null> =>
    ipcRenderer.invoke('file:open'),
  readFile: (path: string): Promise<{ path: string; content: string }> =>
    ipcRenderer.invoke('file:read', path),
  pickAudio: (): Promise<{ path: string; dataBase64: string } | null> =>
    ipcRenderer.invoke('audio:pick'),
  pickModelFolder: (): Promise<string | null> => ipcRenderer.invoke('model:pickFolder'),
  enqueueNarration: (request: NarrationExportRequest): Promise<NarrationEnqueueResult> =>
    ipcRenderer.invoke('narration:enqueue', request),
  listNarrationJobs: (): Promise<NarrationJob[]> => ipcRenderer.invoke('narration:list'),
  cancelNarrationJob: (id: number): Promise<void> => ipcRenderer.invoke('narration:cancel', id),
  dismissNarrationJob: (id: number): Promise<void> => ipcRenderer.invoke('narration:dismiss', id),
  onNarrationJobs: (callback: (jobs: NarrationJob[]) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, jobs: NarrationJob[]): void =>
      callback(jobs)
    ipcRenderer.on('narration:jobs', listener)
    return () => ipcRenderer.removeListener('narration:jobs', listener)
  },
  // LAN access: status and success flags only — the token never crosses this bridge.
  getLanAccessStatus: (): Promise<LanAccessStatus> => ipcRenderer.invoke('lan:status'),
  setLanAccessEnabled: (enabled: boolean): Promise<LanAccessStatus> =>
    ipcRenderer.invoke('lan:setEnabled', enabled),
  setLanAccessRequireToken: (requireToken: boolean): Promise<LanAccessStatus> =>
    ipcRenderer.invoke('lan:setRequireToken', requireToken),
  regenerateLanAccessToken: (): Promise<LanAccessStatus> =>
    ipcRenderer.invoke('lan:regenerateToken'),
  copyLanAccessToken: (): Promise<LanCopyResult> => ipcRenderer.invoke('lan:copyToken')
}

export type ReaderApi = typeof api

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
