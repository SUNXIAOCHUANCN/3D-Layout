import type { Vec2, Vec3 } from '../../../packages/layout-map-camera/index.d.mts'

export interface MapCameraState {
  projection: 'orthographic'
  position: Vec3
  target: Vec3
  up: Vec3
  near: number
  far: number
  viewHeight: number
  center: Vec2
  aspect: number
}

export interface PilotCameraState {
  projection: 'perspective'
  position: Vec3
  target: Vec3
  up: Vec3
  near: number
  far: number
  fovDeg: number
  workDistance: number
  aspect: number
}

export interface SceneBounds {
  min: Vec3
  max: Vec3
}

export interface MapSessionState {
  sessionId: string
  label: string
  view: 'map' | 'pilot'
  sceneId: string
  mapCamera: MapCameraState
  pilotCamera: PilotCameraState
  mapRevision: number
  cameraRevision: number
  frameId: string | null
  updatedAt: string
}

export interface MapPublicState {
  protocolVersion: number
  renderer: {
    online: boolean
    scene?: { sceneId: string; sceneEpoch: string; sceneRevision: number; bounds: SceneBounds }
    /** 场景索引摘要；只报数量，完整清单走 map.regions / map.find_assets */
    catalog?: { regions: number; assets: number }
  }
  sessions: MapSessionState[]
}

/** 浏览器上报的场景索引（分区 + 资产世界坐标），供 map.regions / map.find_assets 查询。 */
export interface SceneCatalogPayload {
  regions: Array<{
    id: string
    name: string
    bounds: SceneBounds
    center: [number, number]
    viewHeight: number
    assetCount: number
  }>
  assets: Array<{
    id: string
    name: string
    ref: string
    position: Vec3
    bounds: SceneBounds
    regionId: string | null
  }>
}

export interface MapFrame {
  frameId: string
  sessionId: string
  kind: 'map' | 'pilot'
  sceneId: string
  sceneEpoch: string
  sceneRevision: number
  revision: number
  camera: MapCameraState | PilotCameraState
  image: string
  width: number
  height: number
  createdAt: string
  applied?: { action: string; amount: number; usedDefault?: boolean; reason?: string }
}

export interface MapRenderCommand {
  commandId: string
  kind: 'capture' | 'pick' | 'edit'
  edit?: import('../scene-tree/nodeEdit').NodeEdit
  scene: { sceneId: string; sceneEpoch: string; sceneRevision: number; bounds: SceneBounds }
  camera: MapCameraState | PilotCameraState
  width: number
  height: number
  highlightIds?: string[]
  point?: Vec2
}
