import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeLayoutCommand } from './command.mjs'

const input = () => ({ agent: { id: 'lead' }, rawInput: ' 检查通道 ', signal: new AbortController().signal })

test('an explicit scene command works from the parent workspace without changing it', async () => {
  let received
  const result = await executeLayoutCommand(input(), {
    workspaceRoot: 'G:/GraduateDesign/Softwares/3D-Layout',
    ensureDirectory: () => { throw new Error('default explicit command must not constrain cwd') },
    attach: async (agent, task) => { received = { agent, task } },
  })
  assert.equal(result.kind, 'success')
  assert.equal(received.task, '检查通道')
})

test('renderer failures expose their code and the exact configured browser address', async () => {
  const result = await executeLayoutCommand(input(), {
    sceneUrl: 'http://localhost:5173',
    attach: async () => { const error = new Error('请先打开观察页面'); error.code = 'RENDERER_OFFLINE'; throw error },
  })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /RENDERER_OFFLINE/)
  assert.match(result.text, /http:\/\/localhost:5173/)
})

test('empty tasks do not create an observer', async () => {
  let called = false
  const result = await executeLayoutCommand({ ...input(), rawInput: ' ' }, { attach: async () => { called = true } })
  assert.equal(result.kind, 'error')
  assert.equal(called, false)
})

test('an explicitly enabled workspace restriction reports both directories', async () => {
  const result = await executeLayoutCommand(input(), {
    restrictWorkspace: true,
    workspaceRoot: 'G:/GraduateDesign/Softwares/3D-Layout',
    ensureDirectory: async () => 'G:/GraduateDesign',
    attach: async () => { throw new Error('must not attach') },
  })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /当前目录/)
  assert.match(result.text, /允许目录/)
})
