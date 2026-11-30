import type { IncomingMessage, ServerResponse } from 'node:http'
export function createObservationApi(root: string): { handle(req: IncomingMessage, res: ServerResponse): boolean; close(): void }
