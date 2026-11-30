export const PROTOCOL_VERSION = 1
export const ACTIONS = ['pan_left', 'pan_right', 'pan_up', 'pan_down', 'turn_left', 'turn_right', 'turn_up', 'turn_down', 'zoom_in', 'zoom_out', 'zoom_to']
export class ObservationError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status }
}
export function assert(condition, code, message, status) { if (!condition) throw new ObservationError(code, message, status) }
export function validateAction(input) {
  assert(input && ACTIONS.includes(input.action), 'INVALID_ARGUMENT', '未知镜头动作')
  if (input.amount !== undefined) {
    assert(typeof input.amount === 'number' && Number.isFinite(input.amount) && input.amount > 0, 'INVALID_ARGUMENT', 'amount 必须为有限正数')
    if (input.action === 'zoom_to' || input.action === 'zoom_in') assert(input.amount < 1, 'INVALID_ARGUMENT', '前进比例必须小于 1')
  }
  if (input.action === 'zoom_to') validatePoint(input)
  return input
}
export function validatePoint(input) {
  assert(typeof input.frameId === 'string' && input.frameId.length > 0, 'INVALID_ARGUMENT', '必须提供 frameId')
  assert(Array.isArray(input.point) && input.point.length === 2 && input.point.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1), 'INVALID_ARGUMENT', 'point 必须为 [0,1] 范围的二维坐标')
}
