import type { CameraState, Vec3 } from '../visual-observer-contracts/index.mjs'
export const DEFAULT_STEPS: { pan: number; turn: number; zoom: number }
export function homeCamera(bounds?: {center: Vec3; radius: number}): CameraState
export function deployedCamera(parent: CameraState, point: Vec3): CameraState
export function moveCamera(original: CameraState, input: {action:string;amount?:number;frameId?:string;point?:[number,number]}, aspect?:number, hit?:{point:Vec3}): {camera:CameraState;applied:unknown}
