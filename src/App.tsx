import { useState, useEffect, useRef } from 'react'
import { Canvas, useThree } from '@react-three/fiber'
import { OrbitControls, Bounds, useBounds, Environment } from '@react-three/drei'
import * as THREE from 'three'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import './App.css'

interface StlFile {
  name: string // フォルダ階層を含む相対パス(例: "test/Body.stl")
  path: string // 実ファイルの絶対パス
  size: number // バイト数
}

type GridSize = 'small' | 'large'
type SortMode = 'name-asc' | 'name-desc' | 'size-asc' | 'size-desc' | 'folder'

const MODEL_COLORS = [
  '#4a90d9',
  '#e74c3c',
  '#2ecc71',
  '#f39c12',
  '#9b59b6',
  '#ecf0f1',
  '#7f8c8d',
  '#f1c40f',
]

const BG_COLORS = ['#333333', '#1e1e1e', '#ffffff', '#cccccc']

function baseName(name: string) {
  const parts = name.split('/')
  return parts[parts.length - 1]
}

function folderOf(name: string) {
  const parts = name.split('/')
  parts.pop()
  return parts.join('/')
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function getSourceBaseName(sourcePath: string) {
  const normalized = sourcePath.replace(/\\/g, '/')
  const parts = normalized.split('/')
  return parts[parts.length - 1] || sourcePath
}

// ===== STLジオメトリ & 実寸のキャッシュ =====
const geometryCache = new Map<string, Promise<THREE.BufferGeometry>>()
const dimensionsCache = new Map<string, { x: number; y: number; z: number }>()

function loadStlGeometry(filePath: string): Promise<THREE.BufferGeometry> {
  if (geometryCache.has(filePath)) {
    return geometryCache.get(filePath)!
  }
  const promise = (async () => {
    const raw = await window.stlViewerAPI.readFile(filePath)
    const uint8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
    const arrayBuffer = uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength)
    const loader = new STLLoader()
    const geo = loader.parse(arrayBuffer)
    geo.computeVertexNormals()
    geo.computeBoundingBox()
    if (geo.boundingBox) {
      const size = new THREE.Vector3()
      geo.boundingBox.getSize(size)
      dimensionsCache.set(filePath, { x: size.x, y: size.y, z: size.z })
    }
    geo.center()
    return geo
  })()
  geometryCache.set(filePath, promise)
  return promise
}

// ===== サムネイルキャッシュ & 購読管理(パス+色+背景+ワイヤーフレームをキーにする) =====
interface QueueItem {
  file: StlFile
  color: string
  bg: string
  wireframe: boolean
}

function cacheKey(path: string, color: string, bg: string, wireframe: boolean) {
  return `${path}::${color}::${bg}::${wireframe ? 'wire' : 'solid'}`
}

const thumbnailCache = new Map<string, string>()
const thumbnailSubscribers = new Map<string, Set<() => void>>()
const queuedKeys = new Set<string>()
let currentQueue: QueueItem[] = []
let setQueueVersion: ((v: number) => void) | null = null
let queueVersion = 0

function subscribeThumbnail(key: string, cb: () => void) {
  if (!thumbnailSubscribers.has(key)) thumbnailSubscribers.set(key, new Set())
  thumbnailSubscribers.get(key)!.add(cb)
  return () => {
    thumbnailSubscribers.get(key)?.delete(cb)
  }
}

function notify(key: string) {
  thumbnailSubscribers.get(key)?.forEach((cb) => cb())
}

async function requestThumbnail(file: StlFile, color: string, bg: string, wireframe: boolean) {
  const key = cacheKey(file.path, color, bg, wireframe)
  if (thumbnailCache.has(key) || queuedKeys.has(key)) return
  queuedKeys.add(key)

  // まずディスク上の永続キャッシュを確認
  try {
    const cached = await window.stlViewerAPI.getCachedThumbnail(key)
    if (cached) {
      thumbnailCache.set(key, cached)
      queuedKeys.delete(key)
      notify(key)
      return
    }
  } catch (e) {
    console.error('キャッシュ確認失敗:', e)
  }

  currentQueue.push({ file, color, bg, wireframe })
  queueVersion++
  setQueueVersion?.(queueVersion)
}

// ===== 画面内判定フック =====
function useInView(rootMargin = '400px') {
  const ref = useRef<HTMLDivElement | null>(null)
  const [inView, setInView] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) setInView(true)
        })
      },
      { rootMargin }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [rootMargin])

  return { ref, inView }
}

// ===== STLメッシュ+自動フィッティング(共有) =====
function FittedModel({
  filePath,
  onReady,
  color = '#4a90d9',
  wireframe = false,
}: {
  filePath: string
  onReady?: () => void
  color?: string
  wireframe?: boolean
}) {
  const [geometry, setGeometry] = useState<THREE.BufferGeometry | null>(null)
  const [failed, setFailed] = useState(false)
  const bounds = useBounds()
  const readyCalled = useRef(false)

  useEffect(() => {
    let cancelled = false
    readyCalled.current = false
    setGeometry(null)
    loadStlGeometry(filePath)
      .then((geo) => {
        if (!cancelled) setGeometry(geo)
      })
      .catch((e) => {
        console.error('STL読み込み失敗:', filePath, e)
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [filePath])

  useEffect(() => {
    if (!geometry) return
    const id = requestAnimationFrame(() => {
      bounds.refresh().fit()
      requestAnimationFrame(() => {
        if (!readyCalled.current) {
          readyCalled.current = true
          onReady?.()
        }
      })
    })
    return () => cancelAnimationFrame(id)
  }, [geometry, bounds, onReady])

  if (failed || !geometry) return null

  return (
    <mesh geometry={geometry}>
      <meshStandardMaterial color={color} roughness={0.5} metalness={0.1} wireframe={wireframe} />
    </mesh>
  )
}

// Canvasの中身を画像として撮影するコンポーネント
function Capture({ ready, onCapture }: { ready: boolean; onCapture: (dataUrl: string) => void }) {
  const { gl } = useThree()
  const done = useRef(false)

  useEffect(() => {
    if (!ready || done.current) return
    done.current = true
    onCapture(gl.domElement.toDataURL('image/png'))
  }, [ready, gl, onCapture])

  return null
}

// 画面外でサムネイルを1個ずつ生成するワーカー
function ThumbnailFactory() {
  const [, setVersion] = useState(0)
  const [current, setCurrent] = useState<QueueItem | null>(null)
  const [fitReady, setFitReady] = useState(false)

  useEffect(() => {
    setQueueVersion = setVersion
    return () => {
      setQueueVersion = null
    }
  }, [])

  useEffect(() => {
    if (!current && currentQueue.length > 0) {
      setFitReady(false)
      setCurrent(currentQueue.shift()!)
    }
  })

  const handleCaptured = (key: string, dataUrl: string) => {
    thumbnailCache.set(key, dataUrl)
    queuedKeys.delete(key)
    notify(key)
    window.stlViewerAPI.setCachedThumbnail(key, dataUrl).catch((e) => console.error(e))
    setCurrent(null)
  }

  if (!current) return null

  const key = cacheKey(current.file.path, current.color, current.bg, current.wireframe)

  return (
    <div style={{ position: 'fixed', top: -9999, left: -9999, width: 256, height: 256 }}>
      <Canvas
        key={key}
        gl={{ preserveDrawingBuffer: true, antialias: true }}
        camera={{ position: [0, 0, 50], fov: 50 }}
      >
        <color attach="background" args={[current.bg]} />
        <ambientLight intensity={0.5} />
        <directionalLight position={[10, 10, 10]} intensity={0.6} />
        <directionalLight position={[-10, 5, -10]} intensity={0.3} />
        <Bounds fit clip observe margin={1.3} maxDuration={0}>
          <FittedModel
            filePath={current.file.path}
            color={current.color}
            wireframe={current.wireframe}
            onReady={() => setFitReady(true)}
          />
        </Bounds>
        <Capture ready={fitReady} onCapture={(url) => handleCaptured(key, url)} />
      </Canvas>
    </div>
  )
}

// ===== サムネイルカード =====
function StlCard({
  file,
  selected,
  onToggleSelect,
  onEnlarge,
  size,
  color,
  bg,
  wireframe,
}: {
  file: StlFile
  selected: boolean
  onToggleSelect: () => void
  onEnlarge: () => void
  size: GridSize
  color: string
  bg: string
  wireframe: boolean
}) {
  const { ref, inView } = useInView()
  const key = cacheKey(file.path, color, bg, wireframe)
  const [thumbnail, setThumbnail] = useState<string | null>(() => thumbnailCache.get(key) ?? null)
  const [dims, setDims] = useState(() => dimensionsCache.get(file.path) ?? null)

  useEffect(() => {
    setThumbnail(thumbnailCache.get(key) ?? null)
  }, [key])

  useEffect(() => {
    if (!inView || thumbnail) return
    const unsub = subscribeThumbnail(key, () => {
      setThumbnail(thumbnailCache.get(key) ?? null)
    })
    requestThumbnail(file, color, bg, wireframe)
    return unsub
  }, [inView, file, color, bg, wireframe, key, thumbnail])

  useEffect(() => {
    if (!inView || dims) return
    let cancelled = false
    loadStlGeometry(file.path)
      .then(() => {
        if (cancelled) return
        const d = dimensionsCache.get(file.path)
        if (d) setDims(d)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [inView, file.path, dims])

  return (
    <div className={`stl-card ${size} ${selected ? 'selected' : ''}`} ref={ref}>
      <div className="stl-checkbox-wrap" onClick={(e) => e.stopPropagation()}>
        <input type="checkbox" checked={selected} onChange={onToggleSelect} />
      </div>
      <div className="stl-canvas-wrap" onClick={onEnlarge}>
        {thumbnail ? (
          <img src={thumbnail} alt={baseName(file.name)} className="stl-thumbnail-img" />
        ) : (
          <div className="stl-placeholder">読込中...</div>
        )}
      </div>
      <div className="stl-name" title={file.name}>
        {baseName(file.name)}
      </div>
      <div className="stl-meta">
        {dims ? `${dims.x.toFixed(1)}×${dims.y.toFixed(1)}×${dims.z.toFixed(1)}mm` : ''}
        {dims ? ' / ' : ''}
        {formatSize(file.size)}
      </div>
    </div>
  )
}

// ===== 拡大モーダル(ライブ3D) =====
function EnlargeModal({
  file,
  onClose,
  color,
  onColorChange,
  bg,
  wireframe,
}: {
  file: StlFile
  onClose: () => void
  color: string
  onColorChange: (color: string) => void
  bg: string
  wireframe: boolean
}) {
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{file.name}</span>
          <div className="color-palette">
            {MODEL_COLORS.map((c) => (
              <button
                key={c}
                className={`color-swatch ${color === c ? 'active' : ''}`}
                style={{ backgroundColor: c }}
                onClick={() => onColorChange(c)}
                title={c}
              />
            ))}
          </div>
          <button onClick={onClose}>閉じる</button>
        </div>
        <div className="modal-canvas-wrap">
          <Canvas camera={{ position: [0, 0, 50], fov: 50 }}>
            <color attach="background" args={[bg]} />
            <ambientLight intensity={0.5} />
            <directionalLight position={[10, 10, 10]} intensity={0.6} />
            <directionalLight position={[-10, 5, -10]} intensity={0.3} />
            <directionalLight position={[0, -10, 5]} intensity={0.2} />
            <Environment preset="city" />
            <Bounds fit clip observe margin={1.3}>
              <FittedModel filePath={file.path} color={color} wireframe={wireframe} />
            </Bounds>
            <OrbitControls makeDefault />
          </Canvas>
        </div>
      </div>
    </div>
  )
}

// ファイル一覧を検索・ソート・フォルダグループ化する
function groupFiles(
  files: StlFile[],
  search: string,
  sortMode: SortMode
): { folder: string | null; files: StlFile[] }[] {
  const q = search.trim().toLowerCase()
  const filtered = q ? files.filter((f) => baseName(f.name).toLowerCase().includes(q)) : files

  const sorted = [...filtered]
  if (sortMode === 'name-asc') sorted.sort((a, b) => baseName(a.name).localeCompare(baseName(b.name)))
  else if (sortMode === 'name-desc') sorted.sort((a, b) => baseName(b.name).localeCompare(baseName(a.name)))
  else if (sortMode === 'size-asc') sorted.sort((a, b) => a.size - b.size)
  else if (sortMode === 'size-desc') sorted.sort((a, b) => b.size - a.size)
  else if (sortMode === 'folder')
    sorted.sort((a, b) => {
      const fa = folderOf(a.name)
      const fb = folderOf(b.name)
      if (fa !== fb) return fa.localeCompare(fb)
      return baseName(a.name).localeCompare(baseName(b.name))
    })

  if (sortMode !== 'folder') {
    return [{ folder: null, files: sorted }]
  }

  const groups: { folder: string; files: StlFile[] }[] = []
  for (const file of sorted) {
    const folder = folderOf(file.name) || '(ルート)'
    let group = groups[groups.length - 1]
    if (!group || group.folder !== folder) {
      group = { folder, files: [] }
      groups.push(group)
    }
    group.files.push(file)
  }
  return groups
}

function App() {
  const [stlFiles, setStlFiles] = useState<StlFile[]>([])
  const [loading, setLoading] = useState(false)
  const [statusMessage, setStatusMessage] = useState('ファイル/フォルダを選択してください')
  const [gridSize, setGridSize] = useState<GridSize>('small')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [enlargedFile, setEnlargedFile] = useState<StlFile | null>(null)
  const [saving, setSaving] = useState(false)
  const [modelColor, setModelColor] = useState('#4a90d9')
  const [search, setSearch] = useState('')
  const [sortMode, setSortMode] = useState<SortMode>('name-asc')
  const [wireframe, setWireframe] = useState(false)
  const [bgColor, setBgColor] = useState('#333333')
  const [currentSource, setCurrentSource] = useState<string | null>(null)

  const processSourcePath = async (sourcePath: string) => {
    setLoading(true)
    setStatusMessage('処理中...')
    setSelected(new Set())
    setCurrentSource(sourcePath)
    try {
      const files = await window.stlViewerAPI.processSource(sourcePath)
      setStlFiles(files)
      setStatusMessage(
        files.length > 0
          ? `${files.length}個のSTLファイルを読み込みました`
          : 'STLファイルが見つかりませんでした'
      )
    } catch (e) {
      console.error(e)
      setStatusMessage('エラーが発生しました')
    } finally {
      setLoading(false)
    }
  }

  const handleSelectFile = async () => {
    const sourcePath = await window.stlViewerAPI.selectSourceFile()
    if (!sourcePath) return
    await processSourcePath(sourcePath)
  }

  const handleSelectFolder = async () => {
    const sourcePath = await window.stlViewerAPI.selectSourceFolder()
    if (!sourcePath) return
    await processSourcePath(sourcePath)
  }

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    const file = e.dataTransfer.files[0]
    if (!file) return
    const filePath = (file as unknown as { path?: string }).path
    if (!filePath) {
      setStatusMessage('ファイルパスを取得できませんでした')
      return
    }
    await processSourcePath(filePath)
  }

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
  }

  const toggleSelect = (path: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const groups = groupFiles(stlFiles, search, sortMode)
  const visibleFiles = groups.flatMap((g) => g.files)

  const selectAll = () => setSelected(new Set(visibleFiles.map((f) => f.path)))
  const clearSelection = () => setSelected(new Set())

  const handleSaveSelected = async () => {
    if (selected.size === 0) return
    const destFolder = await window.stlViewerAPI.selectSaveFolder()
    if (!destFolder) return

    setSaving(true)
    try {
      const filesToCopy = stlFiles
        .filter((f) => selected.has(f.path))
        .map((f) => ({ path: f.path, name: f.name }))
      await window.stlViewerAPI.copyFiles(filesToCopy, destFolder)
      setStatusMessage(`${filesToCopy.length}個のファイルを保存しました`)
    } catch (e) {
      console.error(e)
      setStatusMessage('保存中にエラーが発生しました')
    } finally {
      setSaving(false)
    }
  }

  const handleClearCache = async () => {
    await window.stlViewerAPI.clearThumbnailCache()
    thumbnailCache.clear()
    setStatusMessage('サムネイルキャッシュを削除しました(次回読込から反映されます)')
  }

  return (
    <div className="app-container" onDrop={handleDrop} onDragOver={handleDragOver}>
      <div className="toolbar">
        <button onClick={handleSelectFile} disabled={loading}>
          {loading ? '処理中...' : 'ファイルを選択(RAR/ZIP/STL)'}
        </button>
        <button onClick={handleSelectFolder} disabled={loading}>
          フォルダを選択
        </button>
        <span className="status">{statusMessage}</span>
        {currentSource && (
          <span className="current-source" title={currentSource}>
            📂 {getSourceBaseName(currentSource)}
          </span>
        )}

        {stlFiles.length > 0 && (
          <>
            <div className="toolbar-divider" />

            <input
              type="text"
              className="search-input"
              placeholder="ファイル名で検索..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />

            <select
              className="sort-select"
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as SortMode)}
            >
              <option value="name-asc">名前(昇順)</option>
              <option value="name-desc">名前(降順)</option>
              <option value="size-asc">サイズ(小さい順)</option>
              <option value="size-desc">サイズ(大きい順)</option>
              <option value="folder">フォルダ階層</option>
            </select>

            <div className="toolbar-divider" />

            <div className="size-toggle">
              <button
                className={gridSize === 'small' ? 'active' : ''}
                onClick={() => setGridSize('small')}
              >
                小
              </button>
              <button
                className={gridSize === 'large' ? 'active' : ''}
                onClick={() => setGridSize('large')}
              >
                大
              </button>
            </div>

            <button
              className={wireframe ? 'toggle-btn active' : 'toggle-btn'}
              onClick={() => setWireframe((w) => !w)}
            >
              ワイヤーフレーム
            </button>

            <div className="bg-palette">
              {BG_COLORS.map((c) => (
                <button
                  key={c}
                  className={`bg-swatch ${bgColor === c ? 'active' : ''}`}
                  style={{ backgroundColor: c }}
                  onClick={() => setBgColor(c)}
                  title={c}
                />
              ))}
            </div>

            <div className="toolbar-divider" />

            <span className="selection-count">{selected.size}個選択中</span>
            <button onClick={selectAll}>全選択</button>
            <button onClick={clearSelection}>選択解除</button>
            <button
              onClick={handleSaveSelected}
              disabled={selected.size === 0 || saving}
              className="save-button"
            >
              {saving ? '保存中...' : '選択したファイルを保存'}
            </button>
            <button onClick={handleClearCache} title="サムネイルキャッシュを削除">
              キャッシュ削除
            </button>
          </>
        )}
      </div>

      <div className="stl-groups">
        {groups.map((group, idx) => (
          <div key={group.folder ?? `all-${idx}`}>
            {group.folder && <div className="folder-header">{group.folder}</div>}
            <div className={`stl-grid ${gridSize}`}>
              {group.files.map((file) => (
                <StlCard
                  key={file.path}
                  file={file}
                  size={gridSize}
                  selected={selected.has(file.path)}
                  onToggleSelect={() => toggleSelect(file.path)}
                  onEnlarge={() => setEnlargedFile(file)}
                  color={modelColor}
                  bg={bgColor}
                  wireframe={wireframe}
                />
              ))}
            </div>
          </div>
        ))}
      </div>

      {enlargedFile && (
        <EnlargeModal
          file={enlargedFile}
          onClose={() => setEnlargedFile(null)}
          color={modelColor}
          onColorChange={setModelColor}
          bg={bgColor}
          wireframe={wireframe}
        />
      )}

      <ThumbnailFactory />
    </div>
  )
}

export default App