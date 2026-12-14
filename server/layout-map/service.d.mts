export const PROTOCOL_VERSION = 1
export const PILOT_ACTIONS: string[]
export const MAP_SIZE: number
export const PILOT_SIZE: { width: number; height: number }
export class MapError extends Error { code: string; status: number; constructor(code: string, message: string, status?: number) }
export class MapService {
  constructor(root: string, options?: { timeout?: number; leaseMs?: number })
  online(): boolean
  snapshot(): unknown
  control(sessionId: string, operation: string, args?: Record<string, unknown>, requestId?: string): Promise<unknown>
  close(): void
}
export function createLayoutMapApi(root: string, options?: { timeout?: number; leaseMs?: number }): {
  service: MapService
  close: () => void
  handle: (req: unknown, res: unknown) => boolean
}
