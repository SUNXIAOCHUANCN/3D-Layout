export const PROTOCOL_VERSION: number
export const ACTIONS: string[]
export class ObservationError extends Error { code: string; status: number; constructor(code: string, message: string, status?: number) }
export function assert(condition: unknown, code: string, message: string, status?: number): asserts condition
export function validateAction(input: unknown): unknown
export function validatePoint(input: unknown): void
export type Vec3 = [number, number, number]
export interface CameraState { projection: 'perspective'; position: Vec3; target: Vec3; up: Vec3; near: number; far: number; fovDeg: number; workDistance: number }
export interface Checkpoint { taskId: string; summary: string; unresolved: string[]; evidence: string[]; source: 'model' | 'runtime'; cameraRevision: number; createdAt: string }
export interface PartialResult { observerId: string; taskId: string; completed: boolean; reason: string; summary: string; unresolved: string[]; evidence: string[]; latestFrameId: string | null; cameraActions: number; source: 'report' | 'checkpoint' | 'runtime' }
export interface ObserverMessage { messageId: string; observerId: string; taskId: string; text: string; frameIds: string[]; replay: boolean; createdAt: string }
export interface Observer { observerId: string; cameraId: string; hostSessionId: string; sceneId: string; parentId: string | null; investigationId: string; role: 'lead' | 'observer'; label: string; state: string; camera: CameraState; cameraRevision: number; frameId?: string; taskId: string; task?: string; report?: unknown; messages?: ObserverMessage[]; waitingMessageId?: string; checkpoints?: Checkpoint[]; partialResult?: PartialResult; progress?: { taskId: string; startedAt: number; cameraActions: number; frames: number } }
export interface SceneInfo { sceneId: string; sceneEpoch: string; sceneRevision: number; home: CameraState }
export interface RenderCommand { commandId: string; kind: 'capture' | 'pick'; scene: SceneInfo; camera: CameraState; width: number; height: number; point?: [number, number] }
export interface PublicState { protocolVersion: number; renderer: { online: boolean; scene?: SceneInfo }; observers: Observer[] }
