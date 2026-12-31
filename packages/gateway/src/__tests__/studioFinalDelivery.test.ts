import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TurnToolEntry } from '../engine/engineEvents.js'
import { verifiedStudioCut } from '../session/studioFinalDelivery.js'

test('Studio delivery accepts only fresh, verified originals, never shots, stale releases or symlinks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-cut-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bytes = 'isolated studio cut'
  const sha = createHash('sha256').update(bytes).digest('hex')
  const file = join(dir, 'studio-' + sha.slice(0, 12) + '.mp4')
  const receipt = { toolName: 'mcp__openclaude-memory__oc_bash', isError: false,
    completed: true, output: 'studioFinalSha256=' + sha } as TurnToolEntry
  const legacy = { ...receipt, output: 'exit=0\nCOMPOSE RESULT: ' + JSON.stringify({
    status: 'succeeded', blobSha: sha, qa: { passed: true, hasVideo: true },
  }) + '\nDownloaded: ' + file + ' (19 bytes, sha=' + sha + ')' }
  assert.equal(await verifiedStudioCut([receipt], 0, dir), undefined)
  await writeFile(file, bytes)
  assert.equal(await verifiedStudioCut([receipt], 0, dir), file)
  assert.equal(await verifiedStudioCut([legacy], 0, dir), file)
  assert.equal(await verifiedStudioCut([receipt], Date.now() + 60_000, dir), undefined)
  for (const tool of [
    { ...receipt, completed: false }, { ...receipt, isError: true }, { ...receipt, toolName: 'Read' },
    { ...receipt, output: 'Downloaded: ' + file }, { ...legacy, output: legacy.output.replace('true', 'false') },
    { ...receipt, output: 'studioFinalSha256=../' + sha },
  ]) assert.equal(await verifiedStudioCut([tool], 0, dir), undefined)
  await writeFile(file, 'changed')
  assert.equal(await verifiedStudioCut([receipt], 0, dir), undefined)
  const other = join(dir, 'other.mp4')
  await writeFile(other, bytes)
  await unlink(file)
  await symlink(other, file)
  assert.equal(await verifiedStudioCut([receipt], 0, dir), undefined)
})
