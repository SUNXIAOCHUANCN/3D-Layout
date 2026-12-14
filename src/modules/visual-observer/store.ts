import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Observer, PublicState } from '../../../packages/visual-observer-contracts/index.mjs'

interface State {
  snapshot: PublicState
  follow: string | null
  hiddenIds: string[]
  error: string | null
  setSnapshot: (snapshot: PublicState) => void
  setFollow: (id: string | null) => void
  setHidden: (ids: string[], hidden: boolean) => void
}

export function selectFollowedObserver({ snapshot, follow }: Pick<State, 'snapshot' | 'follow'>): Observer | undefined {
  if (!snapshot.renderer.online || !follow) return undefined
  return snapshot.observers.find(o => o.observerId === follow && !['removed', 'ended'].includes(o.state) && o.sceneId === snapshot.renderer.scene?.sceneId)
}

export const useVisualObserver = create<State>()(persist((set) => ({
  snapshot: { protocolVersion: 1, renderer: { online: false }, observers: [] },
  follow: null,
  hiddenIds: [],
  error: null,
  setSnapshot: snapshot => set(state => ({ snapshot, follow: selectFollowedObserver({ snapshot, follow: state.follow })?.observerId ?? null })),
  setFollow: follow => set(state => ({ follow: selectFollowedObserver({ snapshot: state.snapshot, follow })?.observerId ?? null })),
  setHidden: (ids, hidden) => set(state => ({ hiddenIds: hidden ? [...new Set([...state.hiddenIds, ...ids])] : state.hiddenIds.filter(id => !ids.includes(id)) })),
}), {
  name: 'layout-observer-display',
  // Display preferences survive refresh; camera control always starts in free browsing.
  partialize: state => ({ hiddenIds: state.hiddenIds }),
}))

export function followedObserver() { return selectFollowedObserver(useVisualObserver.getState()) }
