import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ApiError } from './workspaces.mjs'

/** Local dataset recorder. A browser owns capture; the server owns durable files. */
export function createAgentRecording(root) {
  let active = null
  let lastSeen = Date.now()
  const commands = new Map()
  const index = join(root, '.data', 'agent-recording.json')
  mkdirSync(join(root, '.data'), { recursive: true })
  try {
    const previous = JSON.parse(readFileSync(index, 'utf8'))
    if (previous.status === 'recording') {
      previous.status = 'interrupted'
      writeFileSync(join(previous.directory, 'session.json'), JSON.stringify(previous, null, 2))
      writeFileSync(index, JSON.stringify(previous))
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const save = () => {
    writeFileSync(join(active.directory, 'session.json'), JSON.stringify(active, null, 2))
    writeFileSync(index, JSON.stringify(active))
  }
  const interrupt = reason => {
    if (active?.status !== 'recording') return
    active.status = 'interrupted'; active.reason = reason; save()
    for (const command of commands.values()) {
      if (['pending', 'running'].includes(command.status)) {
        command.status = 'failed'; command.error = reason + '；不会自动重放工具'
      }
    }
  }
  const checkConnection = () => {
    if (Date.now() - lastSeen > 30_000) interrupt('录制页面已断开')
  }
  const status = () => {
    checkConnection()
    if (!active) return { status: 'idle' }
    const { eventIds, ...publicSession } = active
    return { ...publicSession, eventCount: eventIds.length }
  }
  const event = (input) => {
    if (!active || active.status !== 'recording' || input.recordingId !== active.recordingId || input.owner !== active.owner) throw new ApiError(409, '录制身份不匹配或录制未开启')
    if (typeof input.eventId !== 'string' || !input.eventId || !input.event || typeof input.event !== 'object') throw new ApiError(400, '非法事件')
    if (active.eventIds.includes(input.eventId)) return { ok: true }
    const seq = active.eventIds.length + 1
    // Extract original image bytes without re-encoding.
    const extract = value => {
      const image = typeof value === 'string' ? value.match(/^data:image\/(png|jpeg|webp);base64,([\s\S]+)$/) : null
      if (image) {
        const file = `image-${seq}-${randomUUID()}.${image[1] === 'jpeg' ? 'jpg' : image[1]}`
        writeFileSync(join(active.directory, file), Buffer.from(image[2], 'base64'))
        return { file, encoding: image[1] }
      }
      if (Array.isArray(value)) return value.map(extract)
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, extract(v)]))
      return value
    }
    appendFileSync(join(active.directory, 'events.jsonl'), JSON.stringify({ ...extract(input.event), eventId: input.eventId, seq, receivedAt: new Date().toISOString() }) + '\n')
    active.eventIds.push(input.eventId)
    save()
    return { ok: true, seq }
  }
  return {
    status,
    event,
    heartbeat(owner, sceneId) {
      if (active?.status === 'recording' && active.owner === owner) {
        if (active.sceneId !== sceneId) interrupt('录制期间切换了场景')
        else lastSeen = Date.now()
      }
      return status()
    },
    submit(kind, input) {
      checkConnection()
      if (!['start', 'tool', 'stop'].includes(kind)) throw new ApiError(400, '未知命令')
      if ([...commands.values()].some(c => c.status === 'pending' || c.status === 'running')) throw new ApiError(409, '请等待上一条命令完成')
      if (kind === 'start') {
        if (active?.status === 'recording') throw new ApiError(409, '已有进行中的录制')
        if (typeof input.goal !== 'string' || !input.goal.trim() || !Number.isSafeInteger(input.editIndex) || input.editIndex < 1 || typeof input.outputDir !== 'string' || !input.outputDir.trim()) throw new ApiError(400, '需要 goal、正整数 editIndex 和 outputDir')
        input = { ...input, recordingId: randomUUID() }
      } else {
        if (!active || active.status !== 'recording' || input.recordingId !== active.recordingId) throw new ApiError(409, '录制编号不匹配')
        if (kind === 'tool' && (typeof input.name !== 'string' || !input.args || Array.isArray(input.args) || typeof input.args !== 'object')) throw new ApiError(400, '需要工具 name 和对象 args')
      }
      const command = { commandId: randomUUID(), kind, input, status: 'pending', createdAt: Date.now() }
      commands.set(command.commandId, command)
      return command
    },
    get(id) {
      checkConnection()
      const command = commands.get(id)
      if (!command) throw new ApiError(404, '命令不存在（服务重启后命令不会重放）')
      if (command.status === 'pending' && Date.now() - command.createdAt > 30_000) {
        command.status = 'failed'; command.error = '30 秒内没有就绪的场景页面接收命令'
      }
      if (command.status === 'running' && active?.status !== 'recording' && Date.now() - command.createdAt > 30_000) {
        command.status = 'failed'; command.error = '命令未完成，页面可能已断开；不会自动重放'
      }
      return command
    },
    poll(owner, sceneId) {
      checkConnection()
      if (typeof owner !== 'string' || !owner || typeof sceneId !== 'string' || !sceneId) throw new ApiError(400, '缺少页面身份')
      if (active?.status === 'recording' && active.owner !== owner) return null
      const command = [...commands.values()].find(c => c.status === 'pending')
      if (!command) return null
      if (Date.now() - command.createdAt > 30_000) { command.status = 'failed'; command.error = '页面接收命令超时'; return null }
      if (command.input.sceneId && command.input.sceneId !== sceneId) return null
      command.status = 'running'; command.owner = owner
      return command
    },
    reply(id, input) {
      const command = commands.get(id)
      if (!command || command.owner !== input.owner) throw new ApiError(409, '命令身份不匹配')
      if (command.status !== 'running') return command
      if (input.error) { command.status = 'failed'; command.error = input.error; return command }
      if (command.kind === 'start') {
        const { goal, editIndex, outputDir, recordingId } = command.input
        if (!input.data?.initial?.document || !input.data.sceneId) throw new ApiError(400, '缺少初始场景')
        const parent = isAbsolute(outputDir) ? outputDir : resolve(root, outputDir)
        const directory = join(parent, `edit-${editIndex}-${recordingId}`)
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'initial-scene.json'), JSON.stringify(input.data.initial, null, 2))
        writeFileSync(join(directory, 'events.jsonl'), '', { flag: 'wx' })
        active = { schemaVersion: 1, recordingId, goal, editIndex, directory, sceneId: input.data.sceneId, owner: input.owner, startedAt: new Date().toISOString(), status: 'recording', eventIds: [] }
        lastSeen = Date.now()
        save()
        command.result = status()
      } else if (command.kind === 'stop') {
        writeFileSync(join(active.directory, 'final-scene.json'), JSON.stringify(input.data, null, 2))
        active.status = 'completed'; active.endedAt = new Date().toISOString(); save()
        command.result = status()
      } else command.result = input.data
      command.status = 'completed'
      return command
    },
    close() {
      if (active?.status === 'recording') { active.status = 'interrupted'; save() }
    },
  }
}
