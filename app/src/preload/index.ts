import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'

const api = {
  sidecarStatus: (): Promise<{ healthy: boolean; url: string }> =>
    ipcRenderer.invoke('sidecar:status'),
  openFile: (): Promise<{ path: string; content: string } | null> =>
    ipcRenderer.invoke('file:open'),
  readFile: (path: string): Promise<{ path: string; content: string }> =>
    ipcRenderer.invoke('file:read', path),
  pickAudio: (): Promise<{ path: string; dataBase64: string } | null> =>
    ipcRenderer.invoke('audio:pick'),
  pickModelFolder: (): Promise<string | null> => ipcRenderer.invoke('model:pickFolder')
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
