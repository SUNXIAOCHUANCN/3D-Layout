import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, copyFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceRepository } from '../workspaces.mjs'
import { parseScene } from '../../src/core/scene-format.mjs'

for (const id of ['thecity-detail', 'thecity-simple']) test(id + ' persists tree history and nested projection', t => {
  const root = mkdtempSync(join(tmpdir(), 'semantic-tree-'))
  const repo = new WorkspaceRepository(root)
  t.after(() => { repo.close(); rmSync(root, { recursive: true, force: true }) })
  const dst = join(root, 'scenes', id)
  mkdirSync(dst, { recursive: true })
  const file = join(dst, 'scene.json')
  copyFileSync(new URL('../../scenes/' + id + '/scene.json', import.meta.url), file)
  const { workspace } = repo.get(id)
  const before = workspace.document.semanticTree, after = structuredClone(before)
  after.areas[0].name = '测试区域'
  workspace.document.semanticTree = after
  const meta = { source: 'human', txId: 1, label: '区域重命名' }
  workspace.journal = [{ ...meta, entries: [{ ...meta, time: Date.now(), cmd: 'edit_tree', before, after }] }]
  workspace.txCounter = 1
  repo.commit(id, { requestId: 'verify', workspace, baseRevision: 0 })
  assert.deepEqual(repo.get(id).workspace, workspace)
  assert.deepEqual(parseScene(JSON.parse(readFileSync(file, 'utf8')), id), workspace.document)
  after.unassigned = [workspace.document.assets[0].id, workspace.document.assets[0].id]
  assert.throws(() => repo.commit(id, { requestId: 'duplicate', workspace, baseRevision: 1 }), /重复/)
})
