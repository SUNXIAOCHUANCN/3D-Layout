import { assert, validateAction } from '../visual-observer-contracts/index.mjs'
export const DEFAULT_STEPS = Object.freeze({ pan: 0.2, turn: 15, zoom: 0.25 })
const add = (a,b) => a.map((n,i)=>n+b[i])
const sub = (a,b) => a.map((n,i)=>n-b[i])
const mul = (a,n) => a.map(v=>v*n)
const len = a => Math.hypot(...a)
const unit = a => mul(a,1/Math.max(len(a),1e-9))
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]]
export function homeCamera(bounds) {
  const center = bounds?.center ?? [0,0,0], radius = Math.max(bounds?.radius ?? 10, 2)
  const direction = unit([0, -1, -0.32]), distance = radius / Math.sin(25 * Math.PI/180) * 1.15
  return { projection:'perspective', position:sub(center,mul(direction,distance)), target:[...center], up:[0,1,0], near:0.05, far:Math.max(distance+radius*10,1000), fovDeg:50, workDistance:distance }
}
export function deployedCamera(parent, point) {
  const camera = structuredClone(parent), direction = unit(sub(parent.target,parent.position)), distance = Math.max(parent.workDistance*0.22,1)
  camera.position = sub(point,mul(direction,distance)); camera.target = [...point]; camera.workDistance = distance
  return camera
}
export function moveCamera(original, input, aspect = 4/3, hit) {
  validateAction(input)
  const camera = structuredClone(original), f = unit(sub(camera.target,camera.position)), right = unit(cross(f,[0,1,0])), up = unit(cross(right,f))
  const { action } = input, amount = input.amount ?? (action.startsWith('pan') ? DEFAULT_STEPS.pan : action.startsWith('turn') ? DEFAULT_STEPS.turn : DEFAULT_STEPS.zoom)
  let actual = amount, reason
  if (action.startsWith('pan')) {
    const height = 2*camera.workDistance*Math.tan(camera.fovDeg*Math.PI/360)
    const delta = mul(action.endsWith('left') || action.endsWith('right') ? right : up, amount*height*(action.endsWith('left') || action.endsWith('right') ? aspect : 1)*(action.endsWith('left') || action.endsWith('down') ? -1 : 1))
    camera.position=add(camera.position,delta);camera.target=add(camera.target,delta)
  } else if(action.startsWith('turn')) {
    let yaw=Math.atan2(f[0],-f[2]), pitch=Math.asin(Math.max(-1,Math.min(1,f[1])))
    const radians=amount*Math.PI/180
    if(action.endsWith('left')) yaw-=radians
    if(action.endsWith('right')) yaw+=radians
    if(action.endsWith('up') || action.endsWith('down')) {
      const proposed=pitch+(action.endsWith('up')?radians:-radians), limit=89*Math.PI/180
      const next=Math.max(-limit,Math.min(limit,proposed)); actual=Math.abs(next-pitch)*180/Math.PI
      if(next!==proposed) reason='俯仰限制为正负 89 度'
      pitch=next
    }
    const direction=[Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),-Math.cos(yaw)*Math.cos(pitch)]
    camera.target=add(camera.position,mul(direction,camera.workDistance))
  } else if(action==='zoom_to') {
    assert(hit?.point,'NO_HIT','选中位置未命中可见场景表面')
    const delta=sub(hit.point,camera.position), distance=len(delta), safety=Math.max(camera.near*4,0.1)
    assert(distance>safety,'NO_HIT','目标已在最小安全距离以内')
    actual=Math.min(amount,1-safety/distance);if(actual!==amount)reason='最小安全距离'
    camera.position=add(camera.position,mul(delta,actual));camera.target=[...hit.point];camera.workDistance=distance*(1-actual)
  } else {
    const safety=Math.max(camera.near*4,0.1), distance=camera.workDistance
    if(action==='zoom_in') { actual=Math.min(amount,Math.max(0,1-safety/distance));if(actual!==amount)reason='最小安全距离' }
    const delta=mul(f,distance*actual*(action==='zoom_in'?1:-1))
    camera.position=add(camera.position,delta);camera.workDistance=Math.max(safety,distance*(action==='zoom_in'?1-actual:1+actual))
    camera.target=add(camera.position,mul(f,camera.workDistance))
  }
  assert([...camera.position,...camera.target,camera.workDistance].every(Number.isFinite),'INVALID_ARGUMENT','镜头幅度超出可表示范围')
  return { camera, applied:{action,amount:actual,usedDefault:input.amount===undefined,...(reason?{reason}:{})} }
}
