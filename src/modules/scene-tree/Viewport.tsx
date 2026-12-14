import { OrthographicCamera } from '@react-three/drei'
import { useThree } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useRef } from 'react'
import {
  Box3,
  Color,
  Material,
  Mesh,
  Object3D,
  OrthographicCamera as Ortho,
  PerspectiveCamera,
  Vector3,
} from 'three'
import { assetHierarchy } from '../../core/assetHierarchy'
import { bus } from '../../core/events'
import { useSceneStore } from '../../core/store'
import type { Controller } from './controller'

type Controls = { target: Vector3; update: () => void }
function fit(scene: Object3D, camera: Ortho | PerspectiveCamera, controls: Controls, ids: Set<string>) {
  const bounds = new Box3()
  scene.traverseVisible((o) => {
    if (ids.has(o.userData.assetId)) bounds.expandByObject(o)
  })
  if (bounds.isEmpty()) {
    for (const a of useSceneStore.getState().document?.assets ?? [])
      if (ids.has(a.id)) bounds.expandByPoint(new Vector3(...a.transform.position))
  }
  if (bounds.isEmpty()) return
  const center = bounds.getCenter(new Vector3()),
    size = bounds.getSize(new Vector3())
  if (camera instanceof Ortho) {
    camera.position.copy(center).add(new Vector3(0, Math.max(5000, size.y + 10), 0))
    camera.zoom =
      0.86 *
      Math.min(
        (camera.right - camera.left) / Math.max(4, size.x),
        (camera.top - camera.bottom) / Math.max(4, size.z),
      )
  } else {
    const offset = camera.position.clone().sub(controls.target).normalize()
    const distance = Math.max(
      5,
      (size.length() / Math.min(camera.aspect, 1) / Math.tan((camera.fov * Math.PI) / 360)) * 0.65,
    )
    camera.position.copy(center).addScaledVector(offset, distance)
    camera.far = Math.max(camera.far, distance * 3)
  }
  controls.target.copy(center)
  camera.lookAt(center)
  camera.updateProjectionMatrix()
  controls.update()
}

export function TreeViewport({ tree }: { tree: Controller }) {
  const { scene, camera, gl } = useThree()
  const controls = useThree((s) => s.controls) as unknown as Controls | null
  const live = useRef(tree)
  live.current = tree
  const { index, panel, focus } = tree
  const { level, hover, selected, top } = panel
  useEffect(() => {
    if (!controls || !(camera instanceof Ortho) || !top) return
    fit(scene, camera, controls, new Set(live.current.index.owners.keys()))
  }, [camera, controls, scene, top])
  useEffect(() => {
    if (!focus || !controls) return
    fit(scene, camera as Ortho | PerspectiveCamera, controls, new Set(live.current.index.members.get(focus.key)))
  }, [focus, scene, controls, camera])

  // Cache original material references, never change shared model materials.
  const paint = useRef(() => {})
  useLayoutEffect(() => {
    const meshes = new Map<Mesh, { id: string; original: Material | Material[]; last?: string }>()
    const cache = new Map<string, Material>()
    function tint(m: Material, color: string) {
      const key = m.uuid + color
      let result = cache.get(key)
      if (!result) {
        result = m.clone()
        if ('color' in result && result.color instanceof Color) result.color.lerp(new Color(color), 0.86)
        if ('emissive' in result && result.emissive instanceof Color)
          result.emissive.set(color).multiplyScalar(0.44)
        cache.set(key, result)
      }
      return result
    }
    paint.current = () => {
      const { index, panel, target } = live.current
      const chosen = new Set(panel.selected.flatMap((k) => index.members.get(k) ?? []))
      const hot = new Set(
        index.members.get(
          panel.hover?.startsWith('Object:') ? target(panel.hover.slice(7)) : (panel.hover ?? ''),
        ) ?? [],
      )
      for (const [mesh, state] of meshes) {
        const id = state.id,
          key = target(id),
          path = index.owners.get(id)
        const pending = path?.some((k) => k === 'unassigned' || k.startsWith('pending:'))
        const color = hot.has(id)
          ? '#ffdb72'
          : chosen.has(id)
            ? '#35dcff'
            : panel.level === 'Unassigned'
              ? pending
                ? '#ff7744'
                : undefined
              : ['Area', 'Block', 'Group'].includes(panel.level)
                ? pending
                  ? '#888888'
                  : path?.[1]?.startsWith('base:')
                    ? '#343e48'
                    : key !== path?.[0]
                      ? index.byKey.get(key)?.color
                      : undefined
                : undefined
        if (color === state.last) continue
        state.last = color
        const m = state.original
        mesh.material = !color ? m : Array.isArray(m) ? m.map((x) => tint(x, color)) : tint(m, color)
      }
    }
    function scan() {
      for (const [mesh, state] of meshes) mesh.material = state.original
      meshes.clear()
      scene.traverse((o) => {
        const id = o.userData.assetId
        if (!id) return
        o.traverse((m) => {
          if (m instanceof Mesh) meshes.set(m, { id, original: m.material })
        })
      })
      paint.current()
    }
    let frame = 0
    scan()
    frame = requestAnimationFrame(scan)
    const off = bus.on('asset:loaded', () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(scan)
    })
    return () => {
      off()
      cancelAnimationFrame(frame)
      for (const [m, s] of meshes) m.material = s.original
      cache.forEach((m) => m.dispose())
    }
  }, [scene, index])
  useLayoutEffect(() => paint.current(), [hover, level, selected])
  useEffect(() => {
    const canvas = gl.domElement
    let drag: { x: number; y: number; rect: HTMLDivElement } | undefined
    function cancel() {
      drag?.rect.remove()
      drag = undefined
    }
    function down(e: PointerEvent) {
      if (e.button !== 0 || !live.current.panel.box) return
      e.stopImmediatePropagation()
      canvas.setPointerCapture(e.pointerId)
      const rect = document.createElement('div')
      rect.style.cssText =
        'pointer-events:none;position:fixed;z-index:2000;background:#56b7df30;border:1px solid #56b7df'
      document.body.append(rect)
      drag = { x: e.clientX, y: e.clientY, rect }
    }
    function move(e: PointerEvent) {
      if (!drag) return
      Object.assign(drag.rect.style, {
        left: Math.min(e.clientX, drag.x) + 'px',
        top: Math.min(e.clientY, drag.y) + 'px',
        width: Math.abs(e.clientX - drag.x) + 'px',
        height: Math.abs(e.clientY - drag.y) + 'px',
      })
    }
    function up(e: PointerEvent) {
      if (!drag) return
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId)
      e.stopImmediatePropagation()
      const r = canvas.getBoundingClientRect(),
        keys = new Set<string>(),
        t = live.current
      const assets = useSceneStore.getState().document?.assets ?? []
      const hierarchy = assetHierarchy(assets)
      const hidden = new Set<string>()
      for (const a of assets) {
        if (a.terrain || a.group || !hierarchy.visible(a, hidden)) continue
        const p = new Vector3(...a.transform.position).project(camera)
        const x = r.left + ((1 + p.x) * r.width) / 2,
          y = r.top + ((1 - p.y) * r.height) / 2
        if (Math.abs(p.z) <= 1 && (x - drag.x) * (x - e.clientX) <= 0 && (y - drag.y) * (y - e.clientY) <= 0)
          keys.add(t.target(a.id))
      }
      t.select((prev) => [...new Set([...(e.shiftKey || e.ctrlKey ? prev : []), ...keys])])
      cancel()
    }
    function leave() {
      live.current.panel.onHover(null)
    }
    canvas.addEventListener('pointerleave', leave)
    const off = bus.on('asset:clicked', ({ assetId, additive }) => {
      const t = live.current
      if (!t.panel.box && t.index.owners.has(assetId)) t.panel.onSelect(t.target(assetId), !!additive)
    })
    const unhover = bus.on('tree:hover', ({ id }) => live.current.panel.onHover(id ? 'Object:' + id : null))
    const empty = bus.on('viewport:empty-click', () => {
      if (!live.current.panel.box) live.current.panel.onClear()
    })
    canvas.addEventListener('pointerdown', down, true)
    canvas.addEventListener('pointermove', move, true)
    canvas.addEventListener('pointerup', up, true)
    canvas.addEventListener('pointercancel', cancel)
    return () => {
      cancel()
      off()
      unhover()
      empty()
      canvas.removeEventListener('pointerleave', leave)
      canvas.removeEventListener('pointerdown', down, true)
      canvas.removeEventListener('pointermove', move, true)
      canvas.removeEventListener('pointerup', up, true)
      canvas.removeEventListener('pointercancel', cancel)
    }
  }, [gl, camera])
  return top ? (
    <OrthographicCamera makeDefault up={[0, 0, -1]} position={[0, 5000, 0]} near={0.01} far={1e6} />
  ) : null
}
