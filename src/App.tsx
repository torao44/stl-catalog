import { useState, useEffect, useRef, useMemo } from 'react'
import { Canvas, useThree } from '@react-three/fiber'
import { OrbitControls, Bounds, useBounds, Environment } from '@react-three/drei'
import * as THREE from 'three'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { version as APP_VERSION } from '../package.json'
import './App.css'

interface StlFile {
  name: string // フォルダ階層を含む相対パス(例: "test/Body.stl")
  path: string // 実ファイルの絶対パス
  size: number // バイト数
  mtime: number // 更新時刻(ms)。サムネイルキャッシュの鮮度判定に使う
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

// ===== モデルデータ & 実寸のキャッシュ =====
// 分解表示用に保持する個別メッシュ(ジオメトリはモデル中心原点基準の座標に変換済み)
interface ModelPart {
  geometry: THREE.BufferGeometry
  material?: THREE.Material | THREE.Material[] // 元ファイルのマテリアル(無い形式もある)
}

interface LoadedModel {
  geometry: THREE.BufferGeometry // 寸法算出・単色表示用の統合ジオメトリ(中心原点に配置済み)
  scene?: THREE.Group // GLBで元の色がある場合に保持するシーン(中心原点に配置済み)
  hasColor: boolean // 元の色(テクスチャ/頂点カラー/マテリアル色)で表示するか
  hasVertexColors: boolean // 統合ジオメトリに頂点カラーがあるか(PLY)
  parts: ModelPart[] // 分解表示・パーツ単位表示用
  volume: number // 統合ジオメトリから算出した体積(mm^3)
  faceCount: number // 統合ジオメトリの三角形数
  partCount: number // メッシュ数
}

const modelCache = new Map<string, Promise<LoadedModel>>()
const dimensionsCache = new Map<string, { x: number; y: number; z: number }>()

function disposeModel(model: LoadedModel) {
  const disposedGeo = new Set<string>()
  const disposeGeo = (g: THREE.BufferGeometry) => {
    if (disposedGeo.has(g.uuid)) return
    disposedGeo.add(g.uuid)
    g.dispose()
  }
  disposeGeo(model.geometry)
  for (const p of model.parts) disposeGeo(p.geometry)
  if (model.scene) {
    model.scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        disposeGeo(obj.geometry)
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material]
        for (const m of mats) {
          for (const value of Object.values(m)) {
            if (value instanceof THREE.Texture) value.dispose()
          }
          m.dispose()
        }
      }
    })
  }
}

// 量子化された属性(BYTE/SHORT等)をFloat32へ揃える(マージ時の型不一致を防ぐ)
function toFloat32Attribute(geo: THREE.BufferGeometry, name: string) {
  const attr = geo.getAttribute(name) as THREE.BufferAttribute | undefined
  if (!attr || attr.array instanceof Float32Array) return
  const src = attr.array
  const out = new Float32Array(src.length)
  for (let i = 0; i < src.length; i++) {
    let v = src[i]
    if (attr.normalized) {
      if (src instanceof Int8Array) v = Math.max(v / 127, -1)
      else if (src instanceof Uint8Array) v = v / 255
      else if (src instanceof Int16Array) v = Math.max(v / 32767, -1)
      else if (src instanceof Uint16Array) v = v / 65535
    }
    out[i] = v
  }
  geo.setAttribute(name, new THREE.BufferAttribute(out, attr.itemSize))
}

// Group(OBJ/GLB/3MF)を単一のBufferGeometryへ統合する
function groupToGeometry(group: THREE.Object3D): THREE.BufferGeometry {
  group.updateMatrixWorld(true)
  const parts: THREE.BufferGeometry[] = []
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      let geo = obj.geometry.clone()
      toFloat32Attribute(geo, 'position')
      toFloat32Attribute(geo, 'normal')
      geo = geo.applyMatrix4(obj.matrixWorld)
      if (geo.getIndex()) geo = geo.toNonIndexed()
      if (!geo.getAttribute('normal')) geo.computeVertexNormals()
      // position+normal以外の属性(uv/color等)はマージ条件を揃えるため除去
      for (const name of Object.keys(geo.attributes)) {
        if (name !== 'position' && name !== 'normal') geo.deleteAttribute(name)
      }
      geo.clearGroups()
      parts.push(geo)
    }
  })
  if (parts.length === 0) throw new Error('メッシュが見つかりませんでした')
  if (parts.length === 1) return parts[0]
  const merged = mergeGeometries(parts, false)
  if (!merged) throw new Error('ジオメトリの統合に失敗しました')
  return merged
}

// Group内の各メッシュをワールド変換を焼き込んだ個別ジオメトリとして取り出す(分解表示用)
function groupToParts(group: THREE.Object3D): ModelPart[] {
  group.updateMatrixWorld(true)
  const parts: ModelPart[] = []
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      const geo = obj.geometry.clone()
      geo.applyMatrix4(obj.matrixWorld)
      parts.push({ geometry: geo, material: obj.material })
    }
  })
  return parts
}

// ジオメトリの体積(三角形の符号付き体積の合計の絶対値)と三角形数を数える
function computeGeometryStats(geo: THREE.BufferGeometry): { volume: number; faceCount: number } {
  const pos = geo.getAttribute('position')
  if (!pos) return { volume: 0, faceCount: 0 }
  const index = geo.getIndex()
  const faceCount = Math.floor((index ? index.count : pos.count) / 3)
  const arr = pos.array as ArrayLike<number>
  let volume = 0
  if (index) {
    const idx = index.array as ArrayLike<number>
    for (let f = 0; f < faceCount; f++) {
      const ia = idx[f * 3] * 3
      const ib = idx[f * 3 + 1] * 3
      const ic = idx[f * 3 + 2] * 3
      const ax = arr[ia]
      const ay = arr[ia + 1]
      const az = arr[ia + 2]
      const bx = arr[ib]
      const by = arr[ib + 1]
      const bz = arr[ib + 2]
      const cx = arr[ic]
      const cy = arr[ic + 1]
      const cz = arr[ic + 2]
      volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6
    }
  } else {
    for (let f = 0; f < faceCount; f++) {
      const ia = f * 9
      const ax = arr[ia]
      const ay = arr[ia + 1]
      const az = arr[ia + 2]
      const bx = arr[ia + 3]
      const by = arr[ia + 4]
      const bz = arr[ia + 5]
      const cx = arr[ia + 6]
      const cy = arr[ia + 7]
      const cz = arr[ia + 8]
      volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6
    }
  }
  return { volume: Math.abs(volume), faceCount }
}

// GLBシーンに元の色情報(テクスチャ/頂点カラー/白以外のマテリアル色)があるか判定する
function sceneHasColor(scene: THREE.Object3D): boolean {
  let found = false
  scene.traverse((obj) => {
    if (found || !(obj instanceof THREE.Mesh)) return
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material]
    for (const m of mats) {
      const sm = m as THREE.MeshStandardMaterial
      if (sm.map) found = true
      else if (sm.vertexColors && obj.geometry.getAttribute('color')) found = true
      else if (sm.color && (sm.color.r !== 1 || sm.color.g !== 1 || sm.color.b !== 1)) found = true
    }
  })
  return found
}

function loadModel(filePath: string): Promise<LoadedModel> {
  if (modelCache.has(filePath)) {
    return modelCache.get(filePath)!
  }
  const promise = (async (): Promise<LoadedModel> => {
    const raw = await window.stlViewerAPI.readFile(filePath)
    const uint8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
    const arrayBuffer = uint8.buffer.slice(
      uint8.byteOffset,
      uint8.byteOffset + uint8.byteLength
    ) as ArrayBuffer
    const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase()
    let geo: THREE.BufferGeometry
    let scene: THREE.Group | undefined
    let sourceGroup: THREE.Object3D | undefined // 分解表示用に個別メッシュを取り出す元グループ
    let hasColor = false
    let hasVertexColors = false
    if (ext === '.stl') {
      geo = new STLLoader().parse(arrayBuffer)
    } else if (ext === '.ply') {
      geo = new PLYLoader().parse(arrayBuffer)
      // 頂点カラーがあれば元の色で表示する
      hasVertexColors = !!geo.getAttribute('color')
      hasColor = hasVertexColors
    } else if (ext === '.obj') {
      const text = new TextDecoder().decode(arrayBuffer)
      sourceGroup = new OBJLoader().parse(text)
      geo = groupToGeometry(sourceGroup)
    } else if (ext === '.glb') {
      await MeshoptDecoder.ready
      const gltfLoader = new GLTFLoader()
      gltfLoader.setMeshoptDecoder(MeshoptDecoder)
      const gltf = await gltfLoader.parseAsync(arrayBuffer, '')
      sourceGroup = gltf.scene
      geo = groupToGeometry(gltf.scene)
      if (sceneHasColor(gltf.scene)) {
        // 元の色があるGLBはマテリアル/テクスチャ付きシーンを保持する。
        // 統合ジオメトリと同じ中心原点になるようラッパーGroupでずらす
        hasColor = true
        geo.computeBoundingBox()
        const center = geo.boundingBox!.getCenter(new THREE.Vector3())
        const wrapper = new THREE.Group()
        wrapper.add(gltf.scene)
        wrapper.position.copy(center).negate()
        scene = wrapper
      }
    } else if (ext === '.3mf') {
      sourceGroup = new ThreeMFLoader().parse(arrayBuffer)
      geo = groupToGeometry(sourceGroup)
    } else {
      throw new Error(`未対応の拡張子です: ${ext}`)
    }
    if (!geo.getAttribute('normal')) {
      geo.computeVertexNormals()
    }
    geo.computeBoundingBox()
    const geoBox = geo.boundingBox!
    const size = new THREE.Vector3()
    geoBox.getSize(size)
    dimensionsCache.set(filePath, { x: size.x, y: size.y, z: size.z })
    const center = geoBox.getCenter(new THREE.Vector3())

    // 分解表示用に個別メッシュを保持する(統合ジオメトリと同じ中心原点基準に揃える)
    let parts: ModelPart[]
    if (sourceGroup) {
      parts = groupToParts(sourceGroup)
      if (parts.length === 0) {
        parts = [{ geometry: geo }]
      } else {
        for (const p of parts) p.geometry.translate(-center.x, -center.y, -center.z)
      }
    } else {
      // STL/PLYは単一メッシュなので統合ジオメトリ自体をパーツとする(この後のcenter()で中心化される)
      parts = [{ geometry: geo }]
    }
    const stats = computeGeometryStats(geo)

    geo.center()
    geo.computeBoundingSphere()
    return {
      geometry: geo,
      scene,
      hasColor,
      hasVertexColors,
      parts,
      volume: stats.volume,
      faceCount: stats.faceCount,
      partCount: parts.length,
    }
  })()
  modelCache.set(filePath, promise)
  // キャッシュ上限(100件)を超えたら古いものから破棄する
  while (modelCache.size > 100) {
    const oldestKey = modelCache.keys().next().value as string
    modelCache
      .get(oldestKey)
      ?.then(disposeModel)
      .catch(() => {})
    modelCache.delete(oldestKey)
    dimensionsCache.delete(oldestKey)
  }
  return promise
}

function loadModelGeometry(filePath: string): Promise<THREE.BufferGeometry> {
  return loadModel(filePath).then((m) => m.geometry)
}

function clearGeometryCaches() {
  for (const p of modelCache.values()) {
    p.then(disposeModel).catch(() => {})
  }
  modelCache.clear()
  dimensionsCache.clear()
}

// ===== サムネイルキャッシュ & 購読管理(パス+色+背景+ワイヤーフレームをキーにする) =====
interface QueueItem {
  file: StlFile
  color: string
  bg: string
  wireframe: boolean
}

// 描画仕様のバージョン。変えると旧仕様で描かれたディスクキャッシュが無効化される
const RENDER_VERSION = '2'

function cacheKey(file: StlFile, color: string, bg: string, wireframe: boolean) {
  return `v${RENDER_VERSION}::${file.path}::${file.size}::${file.mtime}::${color}::${bg}::${wireframe ? 'wire' : 'solid'}`
}

const thumbnailCache = new Map<string, string>()
const failedThumbnailKeys = new Set<string>()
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
  const key = cacheKey(file, color, bg, wireframe)
  if (thumbnailCache.has(key) || queuedKeys.has(key) || failedThumbnailKeys.has(key)) return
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

// ファイルパスからモデルを読み込む共通フック
function useLoadedModel(filePath: string, onError?: () => void) {
  const [model, setModel] = useState<LoadedModel | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setModel(null)
    setFailed(false)
    loadModel(filePath)
      .then((m) => {
        if (!cancelled) setModel(m)
      })
      .catch((e) => {
        console.error('モデル読み込み失敗:', filePath, e)
        if (!cancelled) {
          setFailed(true)
          onError?.()
        }
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath])

  return { model, failed }
}

// モデル本体の描画(元の色があるGLBはシーンごと、それ以外は単色/頂点カラーのマテリアル)
function ModelMesh({
  model,
  color,
  wireframe,
}: {
  model: LoadedModel
  color: string
  wireframe: boolean
}) {
  // シーンはサムネイルとモーダルで同時に使えるようクローンして描く(ジオメトリ/マテリアルは共有)
  const sceneClone = useMemo(() => (model.scene ? model.scene.clone(true) : null), [model])

  useEffect(() => {
    if (!sceneClone) return
    sceneClone.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material]
        for (const m of mats) {
          ;(m as THREE.MeshStandardMaterial).wireframe = wireframe
        }
      }
    })
  }, [sceneClone, wireframe])

  if (sceneClone) return <primitive object={sceneClone} />

  return (
    <mesh geometry={model.geometry}>
      <meshStandardMaterial
        color={model.hasVertexColors ? '#ffffff' : color}
        vertexColors={model.hasVertexColors}
        roughness={0.5}
        metalness={0.1}
        wireframe={wireframe}
      />
    </mesh>
  )
}

// ===== 拡大モーダル専用の描画(パーツ単位・分解表示・表示モード対応) =====
type DisplayMode = 'original' | 'single' | 'hologram'

// LoadedModelのパーツからモーダル表示用グループを組み立てる。
// 各パーツはサブグループに分け、userData.center(パーツ重心)を持たせて分解オフセットに使う。
// 表示用に新規作成したマテリアルは group.userData.createdMaterials に集め、破棄できるようにする
function buildModalGroup(model: LoadedModel, mode: DisplayMode, color: string, wireframe: boolean) {
  const group = new THREE.Group()
  const createdMaterials: THREE.Material[] = []
  const singleMaterial = () => {
    const m = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.5,
      metalness: 0.1,
      wireframe,
    })
    createdMaterials.push(m)
    return m
  }

  for (const part of model.parts) {
    const partGroup = new THREE.Group()
    part.geometry.computeBoundingBox()
    partGroup.userData.center = part.geometry.boundingBox!.getCenter(new THREE.Vector3())

    if (mode === 'hologram') {
      const solidMat = new THREE.MeshBasicMaterial({
        color: '#19c2dc',
        transparent: true,
        opacity: 0.22,
        depthWrite: false,
      })
      const wireMat = new THREE.MeshBasicMaterial({
        color: '#4df3ff',
        wireframe: true,
        transparent: true,
        opacity: 0.5,
      })
      createdMaterials.push(solidMat, wireMat)
      partGroup.add(new THREE.Mesh(part.geometry, solidMat))
      partGroup.add(new THREE.Mesh(part.geometry, wireMat))
    } else if (mode === 'single') {
      partGroup.add(new THREE.Mesh(part.geometry, singleMaterial()))
    } else if (part.material) {
      const mesh = new THREE.Mesh(part.geometry, part.material)
      mesh.userData.usesPartMaterial = true // ワイヤーフレーム切替の対象(共有マテリアル)
      partGroup.add(mesh)
    } else if (model.hasVertexColors && part.geometry.getAttribute('color')) {
      const m = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.5,
        metalness: 0.1,
        wireframe,
      })
      createdMaterials.push(m)
      partGroup.add(new THREE.Mesh(part.geometry, m))
    } else {
      partGroup.add(new THREE.Mesh(part.geometry, singleMaterial()))
    }
    group.add(partGroup)
  }
  group.userData.createdMaterials = createdMaterials
  return group
}

function ModalModel({
  model,
  mode,
  color,
  wireframe,
  explode,
}: {
  model: LoadedModel
  mode: DisplayMode
  color: string
  wireframe: boolean
  explode: number
}) {
  const bounds = useBounds()
  const group = useMemo(
    () => buildModalGroup(model, mode, color, wireframe),
    [model, mode, color, wireframe]
  )

  // 組み立て時に作成したマテリアルはグループの差し替え/アンマウント時に破棄する
  useEffect(() => {
    return () => {
      const created = (group.userData.createdMaterials ?? []) as THREE.Material[]
      for (const m of created) m.dispose()
    }
  }, [group])

  // 元マテリアルを使うメッシュへワイヤーフレーム設定を反映する
  useEffect(() => {
    group.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.userData.usesPartMaterial) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material]
        for (const m of mats) {
          ;(m as THREE.MeshStandardMaterial).wireframe = wireframe
        }
      }
    })
  }, [group, wireframe])

  // 分解表示: 各パーツをモデル中心から放射状にずらす(単一パーツでは中心=原点なので動かない)
  useEffect(() => {
    const radius = model.geometry.boundingSphere?.radius ?? 0
    for (const partGroup of group.children) {
      const center = partGroup.userData.center as THREE.Vector3 | undefined
      if (!center || center.lengthSq() < 1e-10 || explode <= 0) {
        partGroup.position.set(0, 0, 0)
      } else {
        partGroup.position
          .copy(center)
          .normalize()
          .multiplyScalar(explode * radius * 0.9)
      }
    }
  }, [group, explode, model])

  // モデルが変わったらカメラをフィットさせる
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      bounds.refresh().fit()
    })
    return () => cancelAnimationFrame(id)
  }, [model, bounds])

  return <primitive object={group} />
}

// 向き補正などモデルの外形が変わる操作のたびにカメラをフィットし直す
function RefitOnChange({ dep }: { dep: unknown }) {
  const bounds = useBounds()
  const first = useRef(true)

  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    const id = requestAnimationFrame(() => {
      bounds.refresh().fit()
    })
    return () => cancelAnimationFrame(id)
  }, [dep, bounds])

  return null
}

// ===== サムネイル専用モデル(3/4ビューでカメラをタイトにフィットさせる) =====
function ThumbnailModel({
  filePath,
  onReady,
  onError,
  color = '#4a90d9',
  wireframe = false,
}: {
  filePath: string
  onReady?: () => void
  onError?: () => void
  color?: string
  wireframe?: boolean
}) {
  const { model, failed } = useLoadedModel(filePath, onError)
  const camera = useThree((state) => state.camera)
  const readyCalled = useRef(false)

  useEffect(() => {
    readyCalled.current = false
  }, [filePath])

  useEffect(() => {
    if (!model) return
    const geometry = model.geometry
    const persp = camera as THREE.PerspectiveCamera
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
    const box = geometry.boundingBox!
    const sphere = geometry.boundingSphere!
    const center = box.getCenter(new THREE.Vector3())
    const radius = sphere.radius

    const dir = new THREE.Vector3(1, 0.62, 1).normalize()
    const right = new THREE.Vector3()
      .crossVectors(new THREE.Vector3(0, 1, 0), dir)
      .normalize()
    const up = new THREE.Vector3().crossVectors(dir, right).normalize()
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(persp.fov / 2))
    let d = 0
    for (const cx of [box.min.x, box.max.x]) {
      for (const cy of [box.min.y, box.max.y]) {
        for (const cz of [box.min.z, box.max.z]) {
          const p = new THREE.Vector3(cx, cy, cz).sub(center)
          const x = p.dot(right)
          const y = p.dot(up)
          const z = p.dot(dir)
          d = Math.max(d, z + Math.abs(y) / tanHalf, z + Math.abs(x) / tanHalf)
        }
      }
    }
    d *= 1.06
    persp.position.copy(center).addScaledVector(dir, d)
    persp.up.copy(up)
    persp.lookAt(center)
    persp.near = Math.max(0.1, d - 2 * radius)
    persp.far = d + 3 * radius
    persp.updateProjectionMatrix()

    const id = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!readyCalled.current) {
          readyCalled.current = true
          onReady?.()
        }
      })
    })
    return () => cancelAnimationFrame(id)
  }, [model, camera, onReady])

  if (failed || !model) return null

  return <ModelMesh model={model} color={color} wireframe={wireframe} />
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

  // 読み込み失敗時はキーを失敗として記録し、キューを次へ進める
  const handleFailed = (key: string) => {
    failedThumbnailKeys.add(key)
    queuedKeys.delete(key)
    notify(key)
    setCurrent(null)
  }

  if (!current) return null

  const key = cacheKey(current.file, current.color, current.bg, current.wireframe)

  return (
    <div style={{ position: 'fixed', top: -9999, left: -9999, width: 320, height: 320 }}>
      <Canvas
        key={key}
        gl={{ preserveDrawingBuffer: true, antialias: true }}
        camera={{ position: [0, 0, 50], fov: 50 }}
      >
        <color attach="background" args={[current.bg]} />
        <ambientLight intensity={0.5} />
        <directionalLight position={[10, 10, 10]} intensity={0.6} />
        <directionalLight position={[-10, 5, -10]} intensity={0.3} />
        <ThumbnailModel
          filePath={current.file.path}
          color={current.color}
          wireframe={current.wireframe}
          onReady={() => setFitReady(true)}
          onError={() => handleFailed(key)}
        />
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
  const key = cacheKey(file, color, bg, wireframe)
  const [thumbnail, setThumbnail] = useState<string | null>(() => thumbnailCache.get(key) ?? null)
  const [thumbFailed, setThumbFailed] = useState(() => failedThumbnailKeys.has(key))
  const [dims, setDims] = useState(() => dimensionsCache.get(file.path) ?? null)

  useEffect(() => {
    setThumbnail(thumbnailCache.get(key) ?? null)
    setThumbFailed(failedThumbnailKeys.has(key))
  }, [key])

  useEffect(() => {
    if (!inView || thumbnail) return
    const unsub = subscribeThumbnail(key, () => {
      setThumbnail(thumbnailCache.get(key) ?? null)
      setThumbFailed(failedThumbnailKeys.has(key))
    })
    requestThumbnail(file, color, bg, wireframe)
    return unsub
  }, [inView, file, color, bg, wireframe, key, thumbnail])

  useEffect(() => {
    if (!inView || dims) return
    let cancelled = false
    loadModelGeometry(file.path)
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
      <div className="stl-canvas-wrap" onDoubleClick={onEnlarge}>
        {thumbnail ? (
          <img src={thumbnail} alt={baseName(file.name)} className="stl-thumbnail-img" />
        ) : (
          <div className="stl-placeholder">{thumbFailed ? '読込失敗' : '読込中...'}</div>
        )}
        <div className="stl-caption">
          <div className="stl-name" title={file.name}>
            {baseName(file.name)}
          </div>
          <div className="stl-meta">
            {dims ? `${dims.x.toFixed(1)}×${dims.y.toFixed(1)}×${dims.z.toFixed(1)}mm` : ''}
            {dims ? ' / ' : ''}
            {formatSize(file.size)}
          </div>
        </div>
      </div>
    </div>
  )
}

// モーダルの背景色プリセット
const MODAL_BG_COLORS = ['#1e1e1e', '#333333', '#000000', '#2c3e50', '#ffffff', '#cccccc']

// 自動正立: 最も大きい寸法が縦(Y)になる回転を返す(HoloForgeの考え方を踏襲)
function autoOrientRotation(dims: { x: number; y: number; z: number }): [number, number, number] {
  const { x: dx, y: dy, z: dz } = dims
  if (dy >= dx && dy >= dz) return [0, 0, 0]
  if (dz >= dx && dz >= dy) return [-Math.PI / 2, 0, 0]
  return [0, 0, Math.PI / 2]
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
  // ダブルクリックの2回目が表示直後のオーバーレイに当たって即閉じするのを防ぐ
  const mountedAt = useRef(Date.now())
  const handleOverlayClick = () => {
    if (Date.now() - mountedAt.current < 300) return
    onClose()
  }

  // キャンバス全面表示のため背景クリックで閉じられる余白が無いので、Escキーでも閉じられるようにする
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const { model } = useLoadedModel(file.path)
  const [autoRotate, setAutoRotate] = useState(false)
  const [rotateSpeed, setRotateSpeed] = useState(2)
  const [explode, setExplode] = useState(0)
  const [showGrid, setShowGrid] = useState(false)
  const [displayMode, setDisplayMode] = useState<DisplayMode>('original')
  const [rotation, setRotation] = useState<[number, number, number]>([0, 0, 0])
  const [modalBg, setModalBg] = useState(bg)

  const dims = dimensionsCache.get(file.path) ?? null

  // 回転後の外形からグリッドの大きさと置き位置(底面)を求める
  const gridInfo = useMemo(() => {
    if (!dims) return null
    const box = new THREE.Box3(
      new THREE.Vector3(-dims.x / 2, -dims.y / 2, -dims.z / 2),
      new THREE.Vector3(dims.x / 2, dims.y / 2, dims.z / 2)
    )
    box.applyMatrix4(
      new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rotation[0], rotation[1], rotation[2]))
    )
    const size = box.getSize(new THREE.Vector3())
    const gridSize = Math.max(size.x, size.z, 1) * 1.8
    return { size: gridSize, y: -size.y / 2 }
  }, [dims, rotation])

  // ===== 録画(CanvasのcaptureStream + MediaRecorder) =====
  const canvasElRef = useRef<HTMLCanvasElement | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const [recording, setRecording] = useState(false)

  const startRecording = () => {
    const canvas = canvasElRef.current
    if (!canvas || typeof MediaRecorder === 'undefined') return
    const stream = canvas.captureStream(30)
    let mimeType = ''
    for (const cand of ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']) {
      if (MediaRecorder.isTypeSupported(cand)) {
        mimeType = cand
        break
      }
    }
    const recorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream)
    chunksRef.current = []
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data)
    }
    recorder.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: 'video/webm' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${baseName(file.name).replace(/\.[^.]+$/, '')}.webm`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
      setRecording(false)
      recorderRef.current = null
    }
    recorderRef.current = recorder
    recorder.start(200)
    setRecording(true)
  }

  const stopRecording = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop()
    }
  }

  // モーダルを閉じたら録画も止める
  useEffect(() => {
    return () => {
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        recorderRef.current.stop()
      }
    }
  }, [])

  const handleAutoOrient = () => {
    if (dims) setRotation(autoOrientRotation(dims))
  }

  return (
    <div className="modal-overlay" onClick={handleOverlayClick}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <div className="modal-canvas-wrap">
          <Canvas
            camera={{ position: [0, 0, 50], fov: 50 }}
            onCreated={({ gl }) => {
              canvasElRef.current = gl.domElement
            }}
          >
            <color attach="background" args={[modalBg]} />
            <ambientLight intensity={0.5} />
            <directionalLight position={[10, 10, 10]} intensity={0.6} />
            <directionalLight position={[-10, 5, -10]} intensity={0.3} />
            <directionalLight position={[0, -10, 5]} intensity={0.2} />
            <Environment preset="city" />
            <Bounds fit clip observe margin={1.3}>
              <group rotation={rotation}>
                {model && (
                  <ModalModel
                    model={model}
                    mode={displayMode}
                    color={color}
                    wireframe={wireframe}
                    explode={explode}
                  />
                )}
              </group>
              <RefitOnChange dep={rotation} />
            </Bounds>
            {showGrid && gridInfo && (
              <gridHelper
                args={[gridInfo.size, 20, '#888888', '#555555']}
                position={[0, gridInfo.y, 0]}
              />
            )}
            <OrbitControls makeDefault autoRotate={autoRotate} autoRotateSpeed={rotateSpeed} />
          </Canvas>
        </div>

        <div className="modal-title-chip" title={file.name}>
          {file.name}
        </div>
        <button className="modal-close-btn" onClick={onClose} title="閉じる">
          ✕
        </button>

        {(dims || model) && (
          <div className="modal-info-chip">
            {dims && (
              <span>
                寸法: {dims.x.toFixed(1)} × {dims.y.toFixed(1)} × {dims.z.toFixed(1)} mm
              </span>
            )}
            {model && (
              <>
                <span>体積: {Math.round(model.volume).toLocaleString('ja-JP')} mm³</span>
                <span>面数: {model.faceCount.toLocaleString('ja-JP')}</span>
                <span>パーツ数: {model.partCount}</span>
              </>
            )}
          </div>
        )}

        <div className="modal-control-panel">
          <div className="modal-tool-group">
            <span className="modal-tool-label">モデル色</span>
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
          </div>

          <div className="modal-tool-group">
            <button
              className={`modal-btn ${autoRotate ? 'active' : ''}`}
              onClick={() => setAutoRotate((v) => !v)}
            >
              自動回転
            </button>
            <div className="modal-seg">
              {(
                [
                  ['低速', 0.8],
                  ['普通', 2],
                  ['高速', 5],
                ] as const
              ).map(([label, speed]) => (
                <button
                  key={label}
                  className={rotateSpeed === speed ? 'active' : ''}
                  onClick={() => setRotateSpeed(speed)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="modal-tool-group">
            <span className="modal-tool-label">分解</span>
            <input
              type="range"
              className="modal-slider"
              min={0}
              max={1}
              step={0.01}
              value={explode}
              onChange={(e) => setExplode(parseFloat(e.target.value))}
              title={model && model.partCount <= 1 ? '単一パーツのため分解できません' : '分解表示'}
            />
          </div>

          <button
            className={`modal-btn ${showGrid ? 'active' : ''}`}
            onClick={() => setShowGrid((v) => !v)}
          >
            グリッド
          </button>

          <div className="modal-seg">
            {(
              [
                ['original', '元の色'],
                ['single', '単色'],
                ['hologram', 'ホログラム'],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                className={displayMode === mode ? 'active' : ''}
                onClick={() => setDisplayMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="modal-tool-group">
            <div className="modal-seg">
              <button
                className={rotation[0] === 0 && rotation[2] === 0 ? 'active' : ''}
                onClick={() => setRotation([0, 0, 0])}
              >
                Y-up
              </button>
              <button
                className={rotation[0] !== 0 ? 'active' : ''}
                onClick={() => setRotation([-Math.PI / 2, 0, 0])}
              >
                Z-up
              </button>
            </div>
            <button className="modal-btn" onClick={handleAutoOrient}>
              自動正立
            </button>
          </div>

          <div className="modal-tool-group">
            <span className="modal-tool-label">背景</span>
            <div className="color-palette">
              {MODAL_BG_COLORS.map((c) => (
                <button
                  key={c}
                  className={`color-swatch ${modalBg === c ? 'active' : ''}`}
                  style={{ backgroundColor: c }}
                  onClick={() => setModalBg(c)}
                  title={c}
                />
              ))}
            </div>
          </div>

          <button
            className={`modal-btn ${recording ? 'recording' : ''}`}
            onClick={recording ? stopRecording : startRecording}
          >
            {recording ? '■ 録画停止' : '● 録画'}
          </button>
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

// 前回開いたフォルダを記憶するlocalStorageキー
const LAST_FOLDER_KEY = 'stl-catalog:last-folder'
// サイドバー(フォルダツリー)の表示状態を記憶するlocalStorageキー
const SIDEBAR_KEY = 'stl-catalog:sidebar-visible'

// ===== フォルダツリー(左サイドバー) =====
interface DirEntry {
  name: string
  path: string
}

// ハイライト判定用にパスを正規化する(末尾の区切り文字と大文字小文字を吸収)
function normalizePathKey(p: string) {
  return p.replace(/[\\/]+$/, '').toLowerCase()
}

interface TreeNodeProps {
  entry: DirEntry
  depth: number
  currentPath: string | null
  onSelectFolder: (path: string) => void
}

function TreeNode({ entry, depth, currentPath, onSelectFolder }: TreeNodeProps) {
  const [expanded, setExpanded] = useState(false)
  const [children, setChildren] = useState<DirEntry[] | null>(null)
  const [loadingChildren, setLoadingChildren] = useState(false)
  const loadingRef = useRef(false)

  const isCurrent =
    currentPath !== null && normalizePathKey(currentPath) === normalizePathKey(entry.path)

  const toggleExpand = async () => {
    if (expanded) {
      setExpanded(false)
      return
    }
    setExpanded(true)
    // 未取得かつ取得中でなければサブフォルダを遅延読み込みする(連打対策にrefで多重実行を防ぐ)
    if (children !== null || loadingRef.current) return
    loadingRef.current = true
    setLoadingChildren(true)
    try {
      const dirs = await window.stlViewerAPI.listSubdirs(entry.path)
      setChildren(dirs)
    } catch {
      setChildren([])
    } finally {
      loadingRef.current = false
      setLoadingChildren(false)
    }
  }

  return (
    <div className="tree-node">
      <div
        className={`tree-row ${isCurrent ? 'current' : ''}`}
        style={{ paddingLeft: depth * 14 + 4 }}
      >
        <span className="tree-arrow" onClick={toggleExpand}>
          {expanded ? '▼' : '▶'}
        </span>
        <span
          className="tree-name"
          title={entry.path}
          onClick={() => onSelectFolder(entry.path)}
        >
          {entry.name}
        </span>
      </div>
      {expanded && (
        <div className="tree-children">
          {loadingChildren && (
            <div
              className="tree-loading"
              style={{ paddingLeft: (depth + 1) * 14 + 20 }}
            >
              読み込み中...
            </div>
          )}
          {children?.map((child) => (
            <TreeNode
              key={child.path}
              entry={child}
              depth={depth + 1}
              currentPath={currentPath}
              onSelectFolder={onSelectFolder}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function FolderTree({
  currentPath,
  onSelectFolder,
}: {
  currentPath: string | null
  onSelectFolder: (path: string) => void
}) {
  const [roots, setRoots] = useState<DirEntry[]>([])

  useEffect(() => {
    let cancelled = false
    window.stlViewerAPI
      .listRoots()
      .then((r) => {
        if (!cancelled) setRoots(r)
      })
      .catch(() => {
        if (!cancelled) setRoots([])
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="sidebar">
      <div className="sidebar-header">フォルダ</div>
      <div className="sidebar-tree">
        {roots.map((root) => (
          <TreeNode
            key={root.path}
            entry={root}
            depth={0}
            currentPath={currentPath}
            onSelectFolder={onSelectFolder}
          />
        ))}
      </div>
    </div>
  )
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
  const [sidebarVisible, setSidebarVisible] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIDEBAR_KEY) !== '0'
    } catch {
      return true
    }
  })

  const toggleSidebar = () => {
    setSidebarVisible((prev) => {
      const next = !prev
      try {
        localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0')
      } catch {
        // 保存できなくても表示切替は続行する
      }
      return next
    })
  }

  // --- 自動アップデートのバナー状態 ---
  const [updateVersion, setUpdateVersion] = useState<string | null>(null)
  const [updateState, setUpdateState] = useState<
    'available' | 'downloading' | 'downloaded' | 'error'
  >('available')
  const [updateProgress, setUpdateProgress] = useState(0)
  const [updateDismissed, setUpdateDismissed] = useState(false)

  useEffect(() => {
    window.stlViewerAPI.onUpdateAvailable((version) => {
      setUpdateVersion(version)
      setUpdateState('available')
      setUpdateDismissed(false)
    })
    window.stlViewerAPI.onUpdateProgress((percent) => {
      setUpdateProgress(percent)
    })
    window.stlViewerAPI.onUpdateDownloaded(() => {
      setUpdateState('downloaded')
    })
    window.stlViewerAPI.onUpdateError(() => {
      setUpdateState('error')
    })
  }, [])

  const handleDownloadUpdate = () => {
    setUpdateState('downloading')
    setUpdateProgress(0)
    window.stlViewerAPI.downloadUpdate()
  }

  const processSourcePaths = async (sourcePaths: string[], sourceLabel: string | null) => {
    setLoading(true)
    setStatusMessage('処理中...')
    setSelected(new Set())
    setCurrentSource(sourceLabel)
    clearGeometryCaches()
    try {
      const merged: StlFile[] = []
      const seen = new Set<string>()
      for (const sourcePath of sourcePaths) {
        const files = await window.stlViewerAPI.processSource(sourcePath)
        for (const f of files) {
          if (!seen.has(f.path)) {
            seen.add(f.path)
            merged.push(f)
          }
        }
      }
      setStlFiles(merged)
      setStatusMessage(
        merged.length > 0
          ? `${merged.length}個のモデルファイルを読み込みました`
          : 'モデルファイルが見つかりませんでした'
      )
    } catch (e) {
      console.error(e)
      setStatusMessage('エラーが発生しました')
    } finally {
      setLoading(false)
    }
  }

  const processSourcePath = async (sourcePath: string) => {
    await processSourcePaths([sourcePath], sourcePath)
  }

  const handleSelectFile = async () => {
    const sourcePath = await window.stlViewerAPI.selectSourceFile()
    if (!sourcePath) return
    await processSourcePath(sourcePath)
  }

  const handleSelectFolder = async () => {
    const sourcePath = await window.stlViewerAPI.selectSourceFolder()
    if (!sourcePath) return
    // 次回起動時の自動読み込み用にフォルダパスを記憶する
    try {
      localStorage.setItem(LAST_FOLDER_KEY, sourcePath)
    } catch {
      // 保存できなくても読み込みは続行する
    }
    await processSourcePath(sourcePath)
  }

  // ツリーでフォルダが選ばれたとき: ダイアログ選択時と同じくフォルダ記憶を更新してから読み込む
  const handleTreeSelectFolder = async (folderPath: string) => {
    if (loading) return
    try {
      localStorage.setItem(LAST_FOLDER_KEY, folderPath)
    } catch {
      // 保存できなくても読み込みは続行する
    }
    await processSourcePath(folderPath)
  }

  // 起動時: 前回開いたフォルダがあれば自動で読み込む(失敗時は通常起動のまま)
  const initialLoadDone = useRef(false)
  useEffect(() => {
    if (initialLoadDone.current) return
    initialLoadDone.current = true
    let saved: string | null = null
    try {
      saved = localStorage.getItem(LAST_FOLDER_KEY)
    } catch {
      saved = null
    }
    if (saved) {
      processSourcePath(saved).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    const droppedFiles = Array.from(e.dataTransfer.files)
    if (droppedFiles.length === 0) return
    const paths: string[] = []
    for (const f of droppedFiles) {
      const p = window.stlViewerAPI.getPathForFile(f)
      if (p) paths.push(p)
    }
    if (paths.length === 0) {
      setStatusMessage('ファイルパスを取得できませんでした')
      return
    }
    await processSourcePaths(paths, paths.length === 1 ? paths[0] : `${paths.length}件のソース`)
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
      {updateVersion && !updateDismissed && (
        <div className="update-banner">
          {updateState === 'downloaded' ? (
            <>
              <span className="update-banner-text">
                新しいバージョン v{updateVersion} のダウンロードが完了しました。再起動してインストールしますか？
              </span>
              <button onClick={() => window.stlViewerAPI.installUpdate()}>
                再起動して更新
              </button>
            </>
          ) : updateState === 'downloading' ? (
            <span className="update-banner-text">
              アップデートをダウンロード中... {updateProgress}%
            </span>
          ) : updateState === 'error' ? (
            <>
              <span className="update-banner-text">
                ダウンロードに失敗しました（もう一度試すか、Releaseページから手動で更新できます）
              </span>
              <button onClick={handleDownloadUpdate}>再試行</button>
            </>
          ) : (
            <>
              <span className="update-banner-text">
                新しいバージョン v{updateVersion} が利用できます
              </span>
              <button onClick={handleDownloadUpdate}>ダウンロード</button>
            </>
          )}
          <button
            className="update-banner-close"
            onClick={() => setUpdateDismissed(true)}
            title="閉じる"
          >
            ×
          </button>
        </div>
      )}
      <div className="header-row">
        <div className="cluster cluster-main">
          <span className="app-version">STL Catalog v{APP_VERSION}</span>
          <button
            className={sidebarVisible ? 'toggle-btn active' : 'toggle-btn'}
            onClick={toggleSidebar}
            title="フォルダツリーの表示/非表示"
          >
            フォルダツリー
          </button>
          <button onClick={handleSelectFile} disabled={loading}>
            {loading ? '処理中...' : 'ファイルを選択(RAR/ZIP/3Dモデル)'}
          </button>
          <button onClick={handleSelectFolder} disabled={loading}>
            フォルダを選択
          </button>
        </div>

        {stlFiles.length > 0 && (
          <div className="cluster cluster-view">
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
          </div>
        )}
      </div>

      {stlFiles.length > 0 && (
        <div className="selection-row">
          <div className="cluster cluster-selection">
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
          </div>
        </div>
      )}

      <div className="app-body">
        {sidebarVisible && (
          <FolderTree currentPath={currentSource} onSelectFolder={handleTreeSelectFolder} />
        )}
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
      </div>

      <div className="status-bar">
        {currentSource && (
          <span className="current-source" title={currentSource}>
            📂 {getSourceBaseName(currentSource)}
          </span>
        )}
        <span className="status">{statusMessage}</span>
        {stlFiles.length > 0 && (
          <span className="selection-count">{selected.size}個選択中</span>
        )}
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