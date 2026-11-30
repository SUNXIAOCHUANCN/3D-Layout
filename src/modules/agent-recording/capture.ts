import { bus } from '../../core/events'
import { useSceneStore } from '../../core/store'

export async function recordingApi<T = unknown>(action: string, input: unknown): Promise<T> {
  const response = await fetch('/api/agent-recording/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' }, body: JSON.stringify(input),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? `录制接口失败：${response.status}`)
  return data as T
}

let active: { recordingId: string; owner: string; sceneId: string } | null = null
let pending = Promise.resolve()
let failure: unknown = null

export function activateRecording(value: NonNullable<typeof active>) {
  active = value; pending = Promise.resolve(); failure = null
}
export function recordingActive() { return active !== null }
export function abandonCapture() { active = null }
export async function finishCapture() {
  await pending
  if (failure) throw failure
  active = null
}
export function appendEvent(event: Record<string, unknown>) {
  if (!active) return Promise.resolve()
  const input = { ...active, eventId: crypto.randomUUID(), event: structuredClone({ ...event, time: new Date().toISOString() }) }
  pending = pending.then(async () => {
    if (failure) throw failure
    // Retry the same event ID: a lost HTTP reply must not duplicate an action.
    try { await recordingApi('event', input) }
    catch { await recordingApi('event', input) }
  }).catch(error => { failure = error })
  return pending.then(() => { if (failure) throw failure })
}

/** Wrap both existing registries, including rejected and failed calls. */
export async function captureTool<T>(name: unknown, args: unknown, execute: () => Promise<T>): Promise<T> {
  if (!active) return execute()
  if (useSceneStore.getState().sceneId !== active.sceneId) throw new Error('录制场景已切换，请结束本次录制')
  const callId = crypto.randomUUID()
  const before = structuredClone(useSceneStore.getState().document)
  await appendEvent({ type: 'tool.started', callId, name: String(name), args, before })
  try {
    const result = await execute()
    await appendEvent({ type: 'tool.finished', callId, result, after: useSceneStore.getState().document })
    return result
  } catch (error) {
    await appendEvent({ type: 'tool.failed', callId, error: error instanceof Error ? error.message : String(error), after: useSceneStore.getState().document })
    throw error
  }
}

bus.on('edit:applied', event => { void appendEvent({ type: 'scene.edit', event }).catch(console.error) })
bus.on('scene:will-change', () => { void appendEvent({ type: 'scene.will-change' }).catch(console.error) })
