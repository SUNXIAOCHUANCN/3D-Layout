import { create } from 'zustand'
import type { PublicState } from '../../../packages/visual-observer-contracts/index.mjs'

interface State { snapshot: PublicState; follow: string | null; error: string | null; setSnapshot: (snapshot: PublicState) => void; setFollow: (id: string | null) => void }
export const useVisualObserver = create<State>(set => ({
  snapshot: {protocolVersion:1,renderer:{online:false},observers:[]},follow:'lead',error:null,
  setSnapshot:snapshot=>set({snapshot}),setFollow:follow=>set({follow}),
}))
export function followedObserver() {
  const {snapshot,follow}=useVisualObserver.getState()
  return [...snapshot.observers].reverse().find(o=>o.state!=='removed' && (follow==='lead'?o.role==='lead':o.observerId===follow))
}
