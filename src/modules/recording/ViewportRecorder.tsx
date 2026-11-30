import { useEffect } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { sampleViewport } from './recording'
export function ViewportRecorder() {
  const { width, height } = useThree(state => state.size)
  useEffect(() => { sampleViewport(performance.now(), true) }, [width, height])
  useFrame(() => sampleViewport(performance.now()))
  return null
}

