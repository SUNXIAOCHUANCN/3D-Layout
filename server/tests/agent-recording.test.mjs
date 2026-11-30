import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentRecording } from '../agent-recording.mjs'

test('recording preserves calls, PNGs, failed attempts and final state; duplicate receipts do not duplicate events', () => {
  const root = mkdtempSync(join(tmpdir(), 'layout-agent-recording-'))
  const service = createAgentRecording(root)
  try {
    assert.throws(() => service.submit('start', { goal: 'move', editIndex: 0, outputDir: 'dataset' }), /需要/)
    const start = service.submit('start', { goal: '移动椅子', editIndex: 2, outputDir: 'dataset', sceneId: 'room' })
    assert.equal(service.poll('other', 'garden'), null)
    assert.equal(service.poll('browser', 'room').commandId, start.commandId)
    const initial = { document: { meta: { id: 'room' }, assets: [] }, view: {} }
    service.reply(start.commandId, { owner: 'browser', data: { sceneId: 'room', initial } })
    const session = service.status()
    assert.equal(session.goal, '移动椅子')
    assert.equal(service.poll('other', 'room'), null)
    assert.throws(() => service.submit('start', { goal: 'other', editIndex: 1, outputDir: 'dataset' }), /进行中/)
    const input = { owner: 'browser', recordingId: session.recordingId, eventId: 'one', event: { type: 'tool.finished', result: { ok: false, image: 'data:image/png;base64,aGVsbG8=' } } }
    service.event(input); service.event(input)
    assert.throws(() => service.event({ ...input, owner: 'other' }), /身份/)
    const lines = readFileSync(join(session.directory, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(lines.length, 1)
    assert.equal(lines[0].result.ok, false)
    assert.equal(readFileSync(join(session.directory, lines[0].result.image.file), 'utf8'), 'hello')
    const tool = service.submit('tool', { recordingId: session.recordingId, name: 'asset.remove', args: {} })
    service.poll('browser', 'room')
    assert.throws(() => service.submit('stop', { recordingId: session.recordingId }), /上一条/)
    service.reply(tool.commandId, { owner: 'browser', data: { ok: false, error: 'missing asset' } })
    assert.equal(service.get(tool.commandId).result.ok, false)
    const stop = service.submit('stop', { recordingId: session.recordingId })
    service.poll('browser', 'room')
    service.reply(stop.commandId, { owner: 'browser', data: initial })
    service.reply(stop.commandId, { owner: 'browser', data: initial })
    assert.equal(service.status().status, 'completed')
    assert.deepEqual(JSON.parse(readFileSync(join(session.directory, 'final-scene.json'), 'utf8')), initial)
    assert.ok(readdirSync(session.directory).includes('session.json'))
  } finally { service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('server restart marks unfinished captures interrupted and preserves their files', () => {
  const root = mkdtempSync(join(tmpdir(), 'layout-agent-recording-'))
  const service = createAgentRecording(root)
  try {
    const cmd = service.submit('start', { goal: 'test', editIndex: 1, outputDir: join(root, 'absolute') })
    service.poll('browser', 'room')
    service.reply(cmd.commandId, { owner: 'browser', data: { sceneId: 'room', initial: { document: {} } } })
    const directory = service.status().directory
    const restarted = createAgentRecording(root)
    assert.equal(JSON.parse(readFileSync(join(directory, 'session.json'), 'utf8')).status, 'interrupted')
    restarted.close()
  } finally { service.close(); rmSync(root, { recursive: true, force: true }) }
})
