import { assert } from '../../packages/visual-observer-contracts/index.mjs'

// Host configuration only. Never include this object in model-facing state or frames.
export function explorationPolicy(input={}) {
  const positive=(name,fallback)=>{
    const value=input[name]??fallback
    assert(value===null || (Number.isSafeInteger(value) && value>0),'INVALID_ARGUMENT',`无效探索配置：${name}`)
    return value
  }
  return {maxCameraActions:positive('maxCameraActions',null),maxDurationMs:positive('maxDurationMs',null),checkpointEveryActions:positive('checkpointEveryActions',12)}
}

export function beginProgress(observer,now=Date.now()) {
  observer.progress={taskId:observer.taskId,startedAt:now,cameraActions:0,frames:0}
  observer.checkpoints=[]
  delete observer.partialResult
}

export function exhausted(observer,now=Date.now()) {
  const policy=observer.explorationPolicy,progress=observer.progress
  if(observer.role!=='observer' || !policy || !progress || observer.report || observer.state!=='running')return false
  return (policy.maxCameraActions!==null && progress.cameraActions>=policy.maxCameraActions)
    || (policy.maxDurationMs!==null && now-progress.startedAt>=policy.maxDurationMs)
}

export function checkpoint(observer,{summary,unresolved=[],evidence=[],source='model'},now=Date.now()) {
  const record={taskId:observer.taskId,summary,unresolved,evidence,source,cameraRevision:observer.cameraRevision,createdAt:new Date(now).toISOString()}
  ;(observer.checkpoints??=[]).push(record)
  return record
}

export function stoppedResult(observer,reason) {
  const records=(observer.checkpoints??[]).filter(c=>c.taskId===observer.taskId)
  const latest=records.findLast(c=>c.source==='model')
  const report=observer.report?.taskId===observer.taskId?observer.report:undefined
  const completed=!!report
  return {
    observerId:observer.observerId,taskId:observer.taskId,completed,reason,
    summary:report?.phenomenon??latest?.summary??'探索尚未完成，子代理尚未留下文字发现；不能仅根据已采集图像推断结论。',
    unresolved:completed?[]:latest?.unresolved?.length?latest.unresolved:['原观察任务尚未完成；未记录部分需要继续核查。'],
    evidence:report?.evidence??latest?.evidence??[],
    latestFrameId:observer.frameId??null,
    cameraActions:observer.progress?.cameraActions??0,
    source:completed?'report':latest?'checkpoint':'runtime',
  }
}

export function publicObserver(observer) {
  const {explorationPolicy:privatePolicy,...visible}=observer
  return structuredClone(visible)
}
