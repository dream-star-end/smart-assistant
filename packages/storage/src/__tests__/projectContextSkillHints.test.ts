import * as assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'oc-skillhint-'))
process.env.OPENCLAUDE_HOME = home
const { suggestSkills } = await import('../projectContextMigrate.js')

describe('suggestSkills hint pattern', () => {
  it('default recognises v5/dogfood/selfhost/taskboard markers', async () => {
    for (const n of ['my-selfhost-tool', 'dogfood-x', 'v5-skill', 'taskboard', 'unrelated']) {
      mkdirSync(join(home, 'skills', n), { recursive: true })
    }
    assert.deepEqual(await suggestSkills(home), ['dogfood-x', 'my-selfhost-tool', 'taskboard', 'v5-skill'])
  })
  it('custom pattern overrides (sticky/global flags are safe)', async () => {
    assert.deepEqual(await suggestSkills(home, /unrelated/g), ['unrelated'])
  })
})
