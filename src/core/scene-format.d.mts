import type { SceneDocument } from './types'
export function parseScene(input: unknown, sceneId: string): SceneDocument
export function serializeScene(document: SceneDocument): unknown
