import * as assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-preview-'))
process.env.OPENCLAUDE_HOME = home
process.env.OC_PROJECT_CONTEXT = '1'
delete process.env.OPENCLAUDE_PLATFORM_PROMPTS_DIR

const { createProjectPreview, installProjectInspection } = await import('../projectContextPreview.js')
const { installAssistantBoardPort } = await import('../taskboard/hostBindings.js')
const { readProjectPromptSlots } = await import('../promptSlots.js')
const { projectInspection } = await import('../contracts/featurePorts.js')
installAssistantBoardPort()
installProjectInspection(readProjectPromptSlots)
const { previewProjectContext } = projectInspection()
const { writeProjectInstructions } = await import('@openclaude/storage')

const ID = '12345678-1234-4234-8234-123456789012'

describe('project context preview', () => {
  it('requests only the selected project and never publishes private slot content', async () => {
    const preview = createProjectPreview(async input => {
      assert.deepEqual(input, { agentId: 'main', projectId: ID })
      return ['USER', 'SOUL', 'PROJECT'].map(name => ({
        name, bytes: 17, sha256: 'a'.repeat(64), content: 'private-preview-sentinel',
      }))
    })
    const result = await preview({ boardProjectId: ID })
    assert.ok('slots' in result)
    assert.deepEqual(result.slots.map(s => s.preview), [null, null, 'PROJECT (17 bytes)'])
    assert.doesNotMatch(JSON.stringify(result), /private-preview-sentinel/)
  })

  it('redacts USER/SOUL and never returns a full prompt', async () => {
    await writeProjectInstructions(ID, 'board instructions for preview', 0)
    const out = await previewProjectContext({ boardProjectId: ID, agentId: 'preview-agent' })
    if (!('slots' in out)) {
      assert.fail('expected enabled preview')
    }
    assert.equal(out.enabled, true)
    assert.match(out.disclaimer, /仅审计/)
    const user = out.slots.find((s) => s.name === 'USER')
    if (user) {
      assert.equal(user.redacted, true)
      assert.equal(user.preview, null)
    }
    const joined = JSON.stringify(out)
    assert.doesNotMatch(joined, /oc-user-always/)
    assert.equal('content' in out, false)
  })
})
