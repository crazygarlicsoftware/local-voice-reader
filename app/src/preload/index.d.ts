import { ElectronAPI } from '@electron-toolkit/preload'
import type { ReaderApi } from './index'

declare global {
  interface Window {
    electron: ElectronAPI
    api: ReaderApi
  }
}
