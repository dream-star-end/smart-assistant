// Import first: @openclaude/storage snapshots OPENCLAUDE_HOME on module load.
// Each node:test file runs in its own process, but otherwise shares the same
// persistent output-asset retry spool (and generated files) with other files.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-gateway-home-'))
process.env.OPENCLAUDE_HOME = home
process.once('exit', () => rmSync(home, { recursive: true, force: true }))

before(async () => {
  const { paths } = await import('@openclaude/storage')
  assert.equal(paths.home, home, 'storage must not reuse another test’s output-asset spool')
})
