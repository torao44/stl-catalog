import { ipcRenderer, contextBridge, webUtils } from 'electron'

// --------- Expose some API to the Renderer process ---------
contextBridge.exposeInMainWorld('ipcRenderer', {
  on(...args: Parameters<typeof ipcRenderer.on>) {
    const [channel, listener] = args
    return ipcRenderer.on(channel, (event, ...args) => listener(event, ...args))
  },
  off(...args: Parameters<typeof ipcRenderer.off>) {
    const [channel, ...omit] = args
    return ipcRenderer.off(channel, ...omit)
  },
  send(...args: Parameters<typeof ipcRenderer.send>) {
    const [channel, ...omit] = args
    return ipcRenderer.send(channel, ...omit)
  },
  invoke(...args: Parameters<typeof ipcRenderer.invoke>) {
    const [channel, ...omit] = args
    return ipcRenderer.invoke(channel, ...omit)
  },
})

// --------- STLビューア専用API ---------
contextBridge.exposeInMainWorld('stlViewerAPI', {
  selectSourceFile: (): Promise<string | null> => ipcRenderer.invoke('select-source-file'),
  selectSourceFolder: (): Promise<string | null> => ipcRenderer.invoke('select-source-folder'),
  processSource: (
    sourcePath: string
  ): Promise<{ name: string; path: string; size: number; mtime: number }[]> =>
    ipcRenderer.invoke('process-source', sourcePath),
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  readFile: (filePath: string): Promise<Buffer> => ipcRenderer.invoke('read-file', filePath),
  selectSaveFolder: (): Promise<string | null> => ipcRenderer.invoke('select-save-folder'),
  copyFiles: (files: { path: string; name: string }[], destFolder: string): Promise<boolean> =>
    ipcRenderer.invoke('copy-files', { files, destFolder }),
  getCachedThumbnail: (key: string): Promise<string | null> =>
    ipcRenderer.invoke('thumb-cache-get', key),
  setCachedThumbnail: (key: string, dataUrl: string): Promise<boolean> =>
    ipcRenderer.invoke('thumb-cache-set', key, dataUrl),
  clearThumbnailCache: (): Promise<boolean> => ipcRenderer.invoke('thumb-cache-clear'),
  listRoots: (): Promise<{ name: string; path: string }[]> => ipcRenderer.invoke('list-roots'),
  listSubdirs: (dirPath: string): Promise<{ name: string; path: string }[]> =>
    ipcRenderer.invoke('list-subdirs', dirPath),
  onUpdateAvailable: (cb: (version: string) => void): void => {
    ipcRenderer.on('update-available', (_event, version: string) => cb(version))
  },
  onUpdateDownloaded: (cb: () => void): void => {
    ipcRenderer.on('update-downloaded', () => cb())
  },
  onUpdateProgress: (cb: (percent: number) => void): void => {
    ipcRenderer.on('update-progress', (_event, percent: number) => cb(percent))
  },
  onUpdateError: (cb: (message: string) => void): void => {
    ipcRenderer.on('update-error', (_event, message: string) => cb(message))
  },
  downloadUpdate: (): Promise<void> => ipcRenderer.invoke('download-update'),
  installUpdate: (): Promise<void> => ipcRenderer.invoke('install-update'),
})