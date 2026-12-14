/**
 * 数据契约：scene.json / threejs 视图绑定 / 模型库 meta.json。
 * 这些类型是整个系统（前端渲染、二期编辑器、后期 Agent/其他语言）的公共语言。
 *
 * 全局约定：单位=米；+Y 向上；欧拉角用角度制（对人友好）；模型原点在底面中心。
 */

/** [x, y, z] */
export type Vec3 = [number, number, number]

export interface Transform {
  position: Vec3
  /** 欧拉角，角度制，XYZ 顺序 */
  rotation: Vec3
  /** 相对模型 native 尺寸的缩放，缺省 [1,1,1] */
  scale?: Vec3
}

// ---------- scene.json（中立的场景描述，唯一事实源） ----------

export interface SceneMeta {
  id: string
  name: string
  version: number
  /** 数据单位，目前固定 'm' */
  unit: 'm'
  /** 向上轴，目前固定 '+Y' */
  up: '+Y'
  /** One-time conversion of historical instances to standardized assets. */
  modelMigration?: { id: string; reportSha256: string; appliedAt: string }
}

export interface SceneEnvironment {
  /** 背景色 */
  background?: string
  /** 环境贴图，assets 下的路径（如 'assets/hdri/studio-01.hdr'）；缺省用程序化 RoomEnvironment（离线可用） */
  hdri?: string
  /** 主方向光强度，默认 1.6 */
  sunIntensity?: number
  ground?: {
    /** 地面尺寸 [x, z]，默认 [20, 20] */
    size?: [number, number]
    receiveShadow?: boolean
  }
}

export interface SceneAsset {
  /** 场景内唯一 id —— 编辑器与 Agent 都用它寻址 */
  id: string
  /** 模型库引用，如 'models/placeholder-box' */
  ref: string
  /** 显示名（可中文） */
  name?: string
  transform: Transform
  /** Layering uses world transforms, including for objects with a parent. */
  parentId?: string
  group?: boolean
  locked?: boolean
  shape?: { kind: 'box' | 'plane' | 'cylinder'; size: Vec3 }
  /** Identifies objects created by a scatter brush. */
  scatterTerrainId?: string
  /** 覆盖占位模型的显示颜色（对 glb 无效），也供 Agent 高亮使用 */
  tint?: string
  /** 默认 true */
  visible?: boolean
  /** 程序生成地形；高度数组按 z 行、x 列存储，局部 X/Z 中心为原点。 */
  terrain?: { width: number; depth: number; samplesX: number; samplesZ: number; heights: number[]; seed: number; surface?: TerrainSurface }
  /** 当前实例的完整 PBR 覆盖，不修改共享模型材质。 */
  materialOverride?: { color: string; roughness: number; metalness: number }
}

export interface TerrainSurfaceLayer {
  id: string
  presetId?: 'grass' | 'sand' | 'rock' | 'snow'
  materialId?: string
  normalStrength?: number
  /** Texture repeat size in local metres. */
  tileSize: number
  tint?: string
  roughness?: number
}

export interface TerrainMaterialResource {
  id: string
  name?: string
  color?: string
  roughness?: number
  normalStrength?: number
  maps?: { color?: string; normal?: string; roughness?: string; ao?: string; height?: string }
}

export interface TerrainSurfaceBlend {
  mode: 'weight' | 'height'
  heightContrast?: number
  noiseStrength?: number
  noiseScale?: number
  seed?: number
}

export interface TerrainSurface {
  version: 1
  layers: TerrainSurfaceLayer[]
  baseLayerId: string
  materials?: TerrainMaterialResource[]
  blend?: TerrainSurfaceBlend
  /** RGBA channels follow layers order; every pixel sums to 255. */
  weightMap: { width: number; height: number; encoding: 'rgba8'; data: number[] }
}

export interface SceneCamera {
  id: string
  position: Vec3
  /** 注视点，默认 [0,0,0] */
  target?: Vec3
  fov?: number
}

interface LightProperties {
  id: string
  name?: string
  position: Vec3
  /** RGB hex color (#rrggbb). */
  color: string
  /** Luminous intensity in candela. */
  intensity: number
  /** Cutoff distance in metres. Zero means no cutoff. */
  distance: number
  enabled?: boolean
}

export type SceneLight = LightProperties & (
  | { type: 'point' }
  | {
      type: 'spot'
      /** XYZ Euler angles in degrees. A zero rotation aims along -Z. */
      rotation: Vec3
      /** Half cone angle in degrees. */
      angle: number
    }
)

export interface SemanticNode {
  id: string
  name?: string
  type?: string
  areas?: SemanticNode[]
  blocks?: SemanticNode[]
  groups?: SemanticNode[]
  objects?: string[]
  substrate?: string[] | {id: string; name?: string; objects: string[]}
  unassigned?: string[]
  [key: string]: unknown
}

export interface SceneDocument {
  semanticTree?: SemanticNode
  meta: SceneMeta
  environment: SceneEnvironment
  assets: SceneAsset[]
  lights?: SceneLight[]
  cameras: SceneCamera[]
}

// ---------- scenes/<id>/threejs/view.json（ThreeJS 渲染绑定，可选） ----------

/** 场景的渲染器专属配置。同一场景以后可并列增加 python/ 等其他语言的绑定目录 */
export interface ViewBinding {
  /** 使用 scene.json 中的哪个相机，默认 cameras[0] */
  cameraId?: string
  /** 覆盖初始相机（优先级高于 cameras） */
  camera?: { position: Vec3; target?: Vec3; fov?: number }
  environment?: {
    hdri?: string | null
    background?: string
    sunIntensity?: number
  }
  grid?: { enabled?: boolean; size?: number }
  /** 模块装配配置：编辑器模块的默认开关（URL ?editor=0/1 优先级更高） */
  editor?: { enabled?: boolean }
}

// ---------- 模型库 meta.json ----------

export type ModelSource =
  | { type: 'primitive'; shape: 'box' | 'cylinder' | 'sphere' }
  | { type: 'glb'; file: string; url?: string; unitScale?: number; draco?: boolean; offset?: Vec3; rotationY?: number }

/**
 * 每个模型一个 meta.json。
 * dimensions 是模型标准尺寸，米；局部尺寸 = dimensions × abs(transform.scale)。
 * 世界包围盒还需应用旋转、原点偏移和有符号缩放。
 */
export interface ModelMeta {
  /** Stable workflow asset identity; may differ from its readable directory/ref. */
  id: string
  name: string
  category?: string
  tags?: string[]
  /** native 包围盒尺寸 [宽 w(x), 高 h(y), 深 d(z)] */
  dimensions: { w: number; d: number; h: number }
  source: ModelSource
  /** 占位模型的默认颜色 */
  color?: string
  /** 入库归一化记录 */
  normalized?: { unitScale?: number; origin?: string; up?: string }
  license?: string
  bounds?: { min: Vec3; max: Vec3 }
  description?: string
  retrievalTerms?: string[]
  categoryPath?: string[]
  assetVersion?: number
  scaleStatus?: string
  scalePolicy?: string | null
  frontStatus?: string
  labelStatus?: string
  style?: { modeling: string | null; rendering: string | null; quality: string | null; precision: string | null }
  thumbnail?: string
  manifestUrl?: string
}

/** assets/model-catalog.json —— generated outside the unmodified workflow bundles. */
export interface ModelManifest {
  generatedAt: string
  /** key 为模型引用：'models/<文件夹名>' */
  models: Record<string, ModelMeta>
}

/** scenes/index.json —— 由 scripts/gen-manifest.mjs 生成 */
export interface SceneIndexEntry {
  id: string
  name: string
}
