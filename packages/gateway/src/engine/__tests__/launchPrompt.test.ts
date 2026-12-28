import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLaunchPrompts, type PromptRuntime } from '../launchPrompt.js'

function runtime() {
  const actions: string[] = []
  const inputSlots: Parameters<PromptRuntime['select']>[0][] = []
  let policy = 'before'
  const prompts = createLaunchPrompts({
    async select(input) {
      inputSlots.push(input)
      actions.push('build')
      return {
        platform: { content: '正文', contentSha256: 'selected', applied: [] },
        preamble: 'prefix:',
        async persistRunContextSnapshot(target) {
          actions.push(`persist:${target.cwdSource}`)
          policy = 'after'
          return { wrote: true }
        },
      }
    },
    memoryInstructionsFingerprint: () => {
      actions.push(`fingerprint:${policy}`)
      return policy
    },
    resolveHostBin: () => null,
  })
  return { prompts, actions, inputSlots }
}

const opts = { agentId: 'main', sessionKey: 'launch-key', sessionId: 'client', projectId: 'project' }
const cwdDecision = { cwd: '/work', source: 'project_workspace', sessionRepoOverlay: false } as const

test('the adapter commits the selected snapshot before deriving a memory-sensitive resume key', async () => {
  const { prompts, actions, inputSlots } = runtime()
  const args = {
    engine: 'grok' as const,
    opts, model: 'test-model', availableMcpTools: ['skill_view'], preamble: 'grok',
    cwdDecision, readOnly: false, repoSnapshot: null,
  }
  const plan = await prompts.resumed(args)
  assert.deepEqual(actions, ['build'])
  await plan.persistRunContextSnapshot()
  const { prefix, platformBytes, inputsKey } = plan.envelope()
  assert.deepEqual(actions, ['build', 'persist:project_workspace', 'fingerprint:after'])
  assert.equal(prefix, '正文')
  assert.equal(platformBytes, Buffer.byteLength(prefix))
  assert.equal(inputSlots[0]?.sessionId, 'client')
  assert.deepEqual(inputSlots[0]?.availableMcpTools, ['skill_view'])
  const restricted = await prompts.resumed({ ...args, readOnly: true })
  await restricted.persistRunContextSnapshot()
  assert.notEqual(restricted.envelope().inputsKey, inputsKey)
})

test('no ZCode repo overlay; Antigravity retains its own conditional snapshot point', async () => {
  const { prompts, actions, inputSlots } = runtime()
  const input = { opts, model: undefined, availableMcpTools: [] }
  await prompts.resumed({ ...input, engine: 'zcode', cwdDecision, preamble: '' })
  assert.equal(Object.hasOwn(inputSlots[0]!, 'repoSnapshot'), false)
  const bound = await prompts.native({ ...input, engine: 'antigravity' })
  assert.deepEqual(actions, ['build', 'build'])
  assert.equal(bound.platform.contentSha256, 'selected')
  assert.equal(inputSlots[1]?.provider, 'antigravity')
})

test('Codex keeps the deferred directory out of non-progressive launches and secrets out of slots', async () => {
  const { prompts, inputSlots } = runtime()
  const selection = {
    ctx: { ...opts, sessionDir: '/work', openclaudeHome: '/home', gatewayPort: 18789, gatewayToken: 'fixture' },
    cacheLayout: 'static-first' as const,
    assistantOrchestrator: false, availableMcpTools: ['skill_view'],
    fallbackPreamble: 'fallback', onFreezeError: () => assert.fail('unexpected freeze error'),
  }
  const deferred = { deferCollaborators: () => assert.fail(), deferSkills: () => assert.fail() }
  const normal = await prompts.codex({ ...selection, progressive: false }, deferred)
  assert.equal(normal.instructionsContent, 'prefix:正文')
  assert.equal(Object.hasOwn(inputSlots[0]!, 'cacheLayout'), false)
  assert.equal(Object.hasOwn(inputSlots[0]!, 'deferCollaborators'), false)
  await prompts.codex({ ...selection, progressive: true }, deferred)
  assert.equal(inputSlots[1]?.cacheLayout, 'static-first')
  assert.equal(inputSlots[1]?.deferSkills, deferred.deferSkills)
  assert.equal(Object.hasOwn(inputSlots[1]!, 'gatewayToken'), false)
})
