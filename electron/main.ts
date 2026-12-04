import { app, BrowserWindow, ipcMain, dialog } from 'electron'
import { autoUpdater } from 'electron-updater'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

process.env.APP_ROOT = path.join(__dirname, '..')

export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')
process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL ? path.join(process.env.APP_ROOT, 'public') : RENDERER_DIST

let win: BrowserWindow | null

function createWindow() {
  win = new BrowserWindow({
    title: 'STL Catalog',
    icon: path.join(process.env.VITE_PUBLIC, 'icon.png'),
    width: 1200,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
    },
  })

  win.webContents.on('did-finish-load', () => {
    win?.webContents.send('main-process-message', (new Date).toLocaleString())
  })

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'))
  }
}

// --- ここから追加: RAR/ZIP/フォルダ関連のIPC処理 ---

const MODEL_EXTENSIONS = ['.stl', '.obj', '.ply', '.3mf', '.glb']

function isModelFile(name: string) {
  const lower = name.toLowerCase()
  return MODEL_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

function toPosix(p: string) {
  return p.split(path.sep).join('/')
}

// アーカイブ展開用の一時フォルダ管理(前回分は次回展開時とアプリ起動時に掃除する)
let lastExtractDir: string | null = null

function getExtractBaseDir() {
  return path.join(app.getPath('temp'), 'stl-viewer-extract')
}

function prepareExtractDir(): string {
  if (lastExtractDir) {
    fs.rmSync(lastExtractDir, { recursive: true, force: true })
    lastExtractDir = null
  }
  const targetPath = path.join(getExtractBaseDir(), Date.now().toString())
  fs.mkdirSync(targetPath, { recursive: true })
  lastExtractDir = targetPath
  return targetPath
}

// フォルダを再帰的に探索してモデルファイルを集める(ルートからの相対パス+サイズ+更新時刻も記録)
function scanFolderForStl(rootPath: string): { name: string; path: string; size: number; mtime: number }[] {
  const results: { name: string; path: string; size: number; mtime: number }[] = []
  function walk(dir: string) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      // Dirent の種別は OneDrive のプレースホルダーやシンボリックリンクでは
      // isFile() が false になることがあるため、statSync（リンク先を辿る）で判定する
      let stat: fs.Stats
      try {
        stat = fs.statSync(fullPath)
      } catch {
        continue
      }
      if (stat.isDirectory()) {
        walk(fullPath)
      } else if (stat.isFile() && isModelFile(entry.name)) {
        const rel = toPosix(path.relative(rootPath, fullPath))
        results.push({ name: rel, path: fullPath, size: stat.size, mtime: stat.mtimeMs })
      }
    }
  }
  walk(rootPath)
  return results
}

// ファイル選択(RAR/ZIP/STL)
ipcMain.handle('select-source-file', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: 'STLソース', extensions: ['rar', 'zip', 'stl', 'obj', 'ply', '3mf', 'glb'] }],
  })
  if (result.canceled || result.filePaths.length === 0) {
    return null
  }
  return result.filePaths[0]
})

// フォルダ選択
ipcMain.handle('select-source-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
  })
  if (result.canceled || result.filePaths.length === 0) {
    return null
  }
  return result.filePaths[0]
})

// RAR・ZIP・フォルダ・単体STL、どれが来ても中のSTL一覧を返す(相対パス+サイズ付き)
ipcMain.handle('process-source', async (_event, sourcePath: string) => {
  const stat = fs.statSync(sourcePath)

  if (stat.isDirectory()) {
    return scanFolderForStl(sourcePath)
  }

  const ext = path.extname(sourcePath).toLowerCase()

  if (isModelFile(sourcePath)) {
    return [{ name: path.basename(sourcePath), path: sourcePath, size: stat.size, mtime: stat.mtimeMs }]
  }

  if (ext === '.rar') {
    const { createExtractorFromFile } = require('node-unrar-js')
    const targetPath = prepareExtractDir()
    const extractor = await createExtractorFromFile({ filepath: sourcePath, targetPath })
    const extracted = extractor.extract()
    const stlFiles: { name: string; path: string; size: number; mtime: number }[] = []
    for (const file of extracted.files) {
      const fileName = file.fileHeader.name
      if (isModelFile(fileName)) {
        const fullPath = path.join(targetPath, fileName)
        if (fs.existsSync(fullPath)) {
          const fstat = fs.statSync(fullPath)
          stlFiles.push({ name: toPosix(fileName), path: fullPath, size: fstat.size, mtime: fstat.mtimeMs })
        }
      }
    }
    return stlFiles
  }

  if (ext === '.zip') {
    const AdmZip = require('adm-zip')
    const targetPath = prepareExtractDir()
    const zip = new AdmZip(sourcePath)
    zip.extractAllTo(targetPath, true)
    return scanFolderForStl(targetPath)
  }

  return []
})

// フォルダツリー用: ルート候補(特殊フォルダ+ドライブ)を返す
ipcMain.handle('list-roots', async () => {
  const roots: { name: string; path: string }[] = []
  const specials: { name: string; key: 'home' | 'desktop' | 'documents' | 'downloads' | 'pictures' }[] = [
    { name: 'ホーム', key: 'home' },
    { name: 'Desktop', key: 'desktop' },
    { name: 'ドキュメント', key: 'documents' },
    { name: 'ダウンロード', key: 'downloads' },
    { name: 'ピクチャ', key: 'pictures' },
  ]
  for (const s of specials) {
    try {
      const p = app.getPath(s.key)
      if (p && fs.existsSync(p)) roots.push({ name: s.name, path: p })
    } catch {
      // 取得できない特殊フォルダはスキップ
    }
  }
  if (process.platform === 'win32') {
    for (let code = 'A'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code++) {
      const drive = `${String.fromCharCode(code)}:\\`
      if (fs.existsSync(drive)) roots.push({ name: drive, path: drive })
    }
  } else {
    roots.push({ name: '/', path: '/' })
  }
  return roots
})

// フォルダツリー用: 指定パスのサブフォルダ一覧(名前+フルパス)を返す
// 判定は Dirent ではなく statSync(リンクを辿る)で行う(scanFolderForStl と同じ方針)
ipcMain.handle('list-subdirs', async (_event, dirPath: string) => {
  const results: { name: string; path: string }[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true })
  } catch {
    // アクセス不可のフォルダは空一覧を返す
    return results
  }
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    try {
      const stat = fs.statSync(fullPath)
      if (stat.isDirectory()) {
        results.push({ name: entry.name, path: fullPath })
      }
    } catch {
      // 辿れないエントリはスキップ
    }
  }
  results.sort((a, b) => a.name.localeCompare(b.name, 'ja'))
  return results
})

// 保存先フォルダを選ぶダイアログ
ipcMain.handle('select-save-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
  })
  if (result.canceled || result.filePaths.length === 0) {
    return null
  }
  return result.filePaths[0]
})

// 選択されたファイルを指定フォルダへコピー(相対パスを保ちフォルダ構造ごと再現する)
ipcMain.handle(
  'copy-files',
  async (_event, payload: { files: { path: string; name: string }[]; destFolder: string }) => {
    const { files, destFolder } = payload
    for (const file of files) {
      const dest = path.join(destFolder, file.name)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(file.path, dest)
    }
    return true
  }
)

// 指定パスのファイルをバイナリとして読み込む
ipcMain.handle('read-file', async (_event, filePath: string) => {
  const buffer = fs.readFileSync(filePath)
  return buffer
})

// --- サムネイルの永続キャッシュ(ディスク保存) ---
function getThumbCacheDir() {
  const dir = path.join(app.getPath('userData'), 'thumbnail-cache')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function keyToFileName(key: string) {
  return crypto.createHash('md5').update(key).digest('hex') + '.png'
}

ipcMain.handle('thumb-cache-get', async (_event, key: string) => {
  const filePath = path.join(getThumbCacheDir(), keyToFileName(key))
  if (!fs.existsSync(filePath)) return null
  const buffer = fs.readFileSync(filePath)
  return `data:image/png;base64,${buffer.toString('base64')}`
})

ipcMain.handle('thumb-cache-set', async (_event, key: string, dataUrl: string) => {
  const filePath = path.join(getThumbCacheDir(), keyToFileName(key))
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '')
  fs.writeFileSync(filePath, Buffer.from(base64, 'base64'))
  return true
})

ipcMain.handle('thumb-cache-clear', async () => {
  const dir = getThumbCacheDir()
  const files = fs.readdirSync(dir)
  for (const f of files) {
    fs.unlinkSync(path.join(dir, f))
  }
  return true
})

// --- 追加ここまで ---

// --- 自動アップデート(electron-updater / GitHub Releases) ---
// パッケージ版でのみ動作させる。ダウンロードは renderer 側のボタン操作で開始する
function setupAutoUpdater() {
  if (!app.isPackaged) return

  autoUpdater.autoDownload = false
  // 差分(blockmap)ダウンロードで 0% のまま詰まる環境があるため、常にフルダウンロードにする
  autoUpdater.disableDifferentialDownload = true

  // 更新まわりのログを userData/update.log に追記する(失敗しても本体に影響させない)
  const updateLogPath = path.join(app.getPath('userData'), 'update.log')
  const writeUpdateLog = (level: string, message: unknown) => {
    try {
      const text =
        message instanceof Error ? (message.stack ?? message.message) : String(message)
      fs.appendFileSync(updateLogPath, `[${new Date().toISOString()}] [${level}] ${text}\n`)
    } catch {
      // ログ書き込みの失敗は無視する
    }
  }
  autoUpdater.logger = {
    info: (message: unknown) => writeUpdateLog('info', message),
    warn: (message: unknown) => writeUpdateLog('warn', message),
    error: (message: unknown) => writeUpdateLog('error', message),
  }

  autoUpdater.on('update-available', (info) => {
    win?.webContents.send('update-available', info.version)
  })
  autoUpdater.on('download-progress', (progress) => {
    win?.webContents.send('update-progress', Math.round(progress.percent))
  })
  autoUpdater.on('update-downloaded', () => {
    win?.webContents.send('update-downloaded')
  })
  autoUpdater.on('error', (err) => {
    // ログに残したうえで renderer にも伝え、バナーで失敗を表示できるようにする
    console.error('autoUpdater error:', err)
    writeUpdateLog('error', err)
    win?.webContents.send('update-error', err instanceof Error ? err.message : String(err))
  })

  // renderer がリスナー登録を終えてから届くよう少し遅らせて確認する
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch((err) => {
      console.error('checkForUpdates failed:', err)
    })
  }, 3000)
}

ipcMain.handle('download-update', async () => {
  try {
    await autoUpdater.downloadUpdate()
  } catch (err) {
    console.error('downloadUpdate failed:', err)
  }
})

ipcMain.handle('install-update', () => {
  autoUpdater.quitAndInstall()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
    win = null
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

app.whenReady().then(() => {
  // 前回までのアーカイブ展開一時フォルダを掃除
  fs.rmSync(getExtractBaseDir(), { recursive: true, force: true })
  createWindow()
  setupAutoUpdater()
})