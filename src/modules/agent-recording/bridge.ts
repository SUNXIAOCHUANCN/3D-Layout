import { edit } from '../../core/edit'
import { engine } from '../../core/engine'
import { flushWorkspace } from '../../core/persistence'
import { useSceneStore } from '../../core/store'
import { AGENT_TOOLS, runAgentTool } from '../llm-agent/tools'
import { abandonCapture, activateRecording, appendEvent, finishCapture, recordingActive, recordingApi } from './capture'

interface Command {
  commandId: string
  kind: 'start' | 'tool' | 'stop'
  input: { recordingId: string; name: string; args: Record<string, unknown> }
}

/** Runs independently of the AI panels, in dev and built deployments. */
export function startAgentRecordingBridge() {
  const owner = crypto.randomUUID()
  let disposed = false
  let timer: ReturnType<typeof setTimeout>
  const heartbeat = setInterval(() => {
    if (!recordingActive()) return
    void recordingApi<{ status: string; owner?: string }>('heartbeat', { owner, sceneId: useSceneStore.getState().sceneId }).then(result => {
      if (result.status !== 'recording' || result.owner !== owner) abandonCapture()
    }).catch(console.error)
  }, 2000)
  const poll = async () => {
    try {
      const state = useSceneStore.getState()
      if (!state.loading && state.document && engine.readViewport()) {
        const command = await recordingApi<Command | null>('poll', { owner, sceneId: state.sceneId })
        if (command) {
          let data: unknown
          let error: string | undefined
          try {
            if (command.kind === 'start') {
              if (recordingActive() || !edit.canBegin) throw new Error('已有录制或编辑事务，请先结束')
              data = { sceneId: state.sceneId, initial: structuredClone({ document: state.document, view: state.view }) }
            } else if (command.kind === 'stop') {
              if (!edit.canBegin) throw new Error('编辑事务尚未结束，请先完成编辑')
              await appendEvent({ type: 'recording.stop' })
              await flushWorkspace(state.sceneId!)
              data = structuredClone({ document: state.document, view: state.view })
            } else {
              const { name, args } = command.input
              const def = AGENT_TOOLS.find(t => t.name === name)
              if (def?.access === 'write') {
                const tx = edit.begin(`Agent: ${name}`, 'agent')
                try {
                  data = await runAgentTool(name, args, { tx })
                  if ((data as { ok: boolean }).ok) tx.commit()
                  else tx.rollback()
                } catch (e) { tx.rollback(); throw e }
              } else data = await runAgentTool(name, args, { tx: null })
              await appendEvent({ type: 'tool.settled', name, document: useSceneStore.getState().document })
            }
          } catch (e) { error = e instanceof Error ? e.message : String(e) }
          // Retry replies without executing a tool again.
          const reply = async () => {
            const result = await recordingApi<{ status: string; error?: string }>('reply/' + command.commandId, { owner, data, error })
            if (!error && result.status !== 'completed') throw new Error(result.error ?? '命令未完成')
          }
          try { await reply() } catch { await reply() }
          if (!error && command.kind === 'start') activateRecording({ recordingId: command.input.recordingId, owner, sceneId: state.sceneId! })
          if (!error && command.kind === 'stop') await finishCapture()
        }
      }
    } catch (error) { console.error('[agent-recording]', error) }
    if (!disposed) timer = setTimeout(() => { void poll() }, 500)
  }
  void poll()
  return () => { disposed = true; clearTimeout(timer); clearInterval(heartbeat) }
}
