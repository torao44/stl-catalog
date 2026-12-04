export {}

declare global {
  interface Window {
    stlViewerAPI: {
      selectSourceFile: () => Promise<string | null>
      selectSourceFolder: () => Promise<string | null>
      processSource: (
        sourcePath: string
      ) => Promise<{ name: string; path: string; size: number; mtime: number }[]>
      getPathForFile: (file: File) => string
      readFile: (filePath: string) => Promise<ArrayBuffer>
      selectSaveFolder: () => Promise<string | null>
      copyFiles: (files: { path: string; name: string }[], destFolder: string) => Promise<boolean>
      getCachedThumbnail: (key: string) => Promise<string | null>
      setCachedThumbnail: (key: string, dataUrl: string) => Promise<boolean>
      clearThumbnailCache: () => Promise<boolean>
      listRoots: () => Promise<{ name: string; path: string }[]>
      listSubdirs: (dirPath: string) => Promise<{ name: string; path: string }[]>
      onUpdateAvailable: (cb: (version: string) => void) => void
      onUpdateDownloaded: (cb: () => void) => void
      onUpdateProgress: (cb: (percent: number) => void) => void
      onUpdateError: (cb: (message: string) => void) => void
      downloadUpdate: () => Promise<void>
      installUpdate: () => Promise<void>
    }
  }
}