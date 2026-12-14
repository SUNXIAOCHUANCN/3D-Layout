export type Vec2 = [number, number]
export type Vec3 = [number, number, number]

export interface Bounds {
  min: Vec3
  max: Vec3
  center: Vec3
  size: Vec3
  radius: number
}

export interface MapCamera {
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

export interface PerspectiveCamera {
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

export const MAP_UP: readonly Vec3
export const MAP_ASPECT: number
export const MIN_VIEW_HEIGHT: number

export function normalizeBounds(input: { min: number[]; max: number[] }): Bounds
export function fitViewHeight(bounds: Bounds | { min: number[]; max: number[] }, aspect?: number): number
export function mapCamera(input: { center: Vec2; viewHeight: number; bounds: Bounds | { min: number[]; max: number[] }; aspect?: number }): MapCamera
export function fitMapCamera(bounds: Bounds | { min: number[]; max: number[] }, aspect?: number): MapCamera
export function viewHeightLimits(bounds: Bounds | { min: number[]; max: number[] }): { min: number; max: number }
export function uvToWorldXZ(camera: MapCamera, uv: Vec2): Vec2
export function worldToUv(camera: MapCamera, point: Vec3): Vec2
export function zoomMap(
  camera: MapCamera,
  input: { anchorUv?: Vec2; factor: number; bounds: Bounds | { min: number[]; max: number[] }; aspect?: number },
): { camera: MapCamera; applied: { factor: number; viewHeight: number; reason?: string } }
export function focusMap(
  camera: MapCamera,
  input: {
    center?: Vec2
    viewHeight?: number
    bounds: Bounds | { min: number[]; max: number[] }
    aspect?: number
  },
): { camera: MapCamera; applied: { center: Vec2; viewHeight: number; reason?: string } }
export function panMap(
  camera: MapCamera,
  input: { du?: number; dv?: number; bounds: Bounds | { min: number[]; max: number[] }; aspect?: number },
): MapCamera
export function flyViewTo(
  point: Vec3,
  input?: { distance?: number; bounds: Bounds | { min: number[]; max: number[] }; aspect?: number },
): PerspectiveCamera
export function fallbackBounds(): Bounds
