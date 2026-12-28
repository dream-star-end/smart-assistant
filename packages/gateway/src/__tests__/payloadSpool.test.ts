import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { planPayload } from '../contracts/payloadPreview.js'
import { spoolPayload } from '../engine/payloadSpool.js'
import {
  SESSION_ARTIFACTS_DIR_NAME,
  offloadPayloadIfOversized,
  sessionArtifactScopeId,
} from '../payloadOffloadGate.js'

test('standalone web spool and synchronous session gate share file ownership and a bounded preview', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'payload-compat-'))
  t.after(() => rm(workspaceDir, { recursive: true, force: true }))
  const opts = {
    workspaceDir,
    content: 'abc📎'.repeat(300),
    sessionKey: 'agent:main:webchat:dm:one',
    category: 'web-context',
    inlineMaxChars: 300,
  }
  const plan = planPayload(opts)
  assert.ok(plan.offloaded)
  const file = await spoolPayload(opts, plan)
  const sync = offloadPayloadIfOversized(opts)
  assert.ok(sync.artifactPath)
  assert.equal(
    dirname(file),
    join(workspaceDir, SESSION_ARTIFACTS_DIR_NAME, sessionArtifactScopeId(opts.sessionKey)),
  )
  assert.equal(dirname(file), dirname(sync.artifactPath))
  assert.equal(plan.preview(file).text, sync.text.replace(sync.artifactPath, file))
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal(await readFile(file, 'utf8'), opts.content)
  assert.equal(planPayload({ ...opts, content: 'small' }).offloaded, false)
})

test('a web session artifact link outside its root is rejected; no content leaks and preview remains available', async (t) => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'payload-link-'))
  t.after(() => rm(workspaceDir, { recursive: true, force: true }))
  const outside = join(workspaceDir, 'unexpected')
  const root = join(workspaceDir, SESSION_ARTIFACTS_DIR_NAME)
  await mkdir(outside)
  await mkdir(root)
  const opts = {
    workspaceDir,
    content: 'x'.repeat(900),
    sessionKey: 'one',
    category: 'web-context',
    inlineMaxChars: 300,
  }
  await symlink(outside, join(root, sessionArtifactScopeId(opts.sessionKey)))
  const plan = planPayload(opts)
  assert.ok(plan.offloaded)
  await assert.rejects(spoolPayload(opts, plan), /ARTIFACT_DIRECTORY_UNSAFE/)
  assert.deepEqual(await readdir(outside), [])
  assert.deepEqual(plan.preview(), offloadPayloadIfOversized(opts))
})
