import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'launch-prompt-'))
process.env.OPENCLAUDE_HOME = home
process.env.OC_PROJECT_CONTEXT = '1'
process.env.OC_PROMPT_FREEZE = 'enforce'
const { bindLaunchPrompt } = await import('../promptSlots.js')
const { createRunContextDescriptor, readProjectRunContextFile } = await import('../runContextPersist.js')

test('launch snapshots use the chosen prompt, not the rebuilt one, without serializing the writer', async () => {
  const boardProjectId = '11111111-1111-4111-8111-111111111111'
  const sessionKey = 'agent:main:webchat:dm:launch-binding'
  const selection = {
    ctx: { agentId: 'main', sessionDir: home, openclaudeHome: home, sessionKey, gatewayPort: 18789, gatewayToken: 'fixture' },
    cacheLayout: 'static-first' as const,
    progressive: true, assistantOrchestrator: false, availableMcpTools: ['skill_search'],
    fallbackPreamble: 'preamble', onFreezeError: () => assert.fail('unexpected freeze failure'),
  }
  function prompt(content: string) {
    const contentSha256 = createHash('sha256').update(content).digest('hex')
    return {
      content, contentSha256,
      applied: [{ name: 'PROJECT', bytes: Buffer.byteLength(content), sha256: contentSha256 }],
      frozenProjectContext: {
        contextVersion: 7, assetsRevision: 2, projectMdSha256: 'project',
        skillManifestSha256: 'skills', officialMemoryManifestSha256: 'memory',
      },
    }
  }
  const original = prompt('original')
  bindLaunchPrompt(original, selection)
  const bound = bindLaunchPrompt(prompt('rebuilt'), selection)
  assert.equal(bound.platform.content, original.content)
  assert.deepEqual(structuredClone(bound.platform), bound.platform)
  assert.equal((await bound.persistRunContextSnapshot({ descriptor: null, cwd: home })).wrote, false)
  const descriptor = createRunContextDescriptor({
    runId: 'launch-proof', boardProjectId, channel: 'webchat',
    agentId: 'main', sessionKey, persistSnapshot: true,
  })
  const receipt = await bound.persistRunContextSnapshot({ descriptor, cwd: home, cwdSource: 'project_workspace' })
  assert.equal(receipt.wrote, true)
  const saved = await readProjectRunContextFile(boardProjectId, descriptor.runId)
  assert.equal(saved?.contextVersion, 7)
  assert.equal(saved?.hashes.promptContentSha256, original.contentSha256)
  assert.equal(saved?.hashes.slots[0]?.sha256, original.contentSha256)
})

test('the adapter sees the same board and per-session MCP context as the runtime owner', async () => {
  const { engineSwarmReads } = await import('../engine/swarmMcpView.js')
  const runtime = await import('../remoteSwarmRuntime.js')
  const delegates = await import('../execEnv/swarmProjection.js')
  assert.equal(engineSwarmReads, runtime.engineSwarmReads)
  assert.equal(engineSwarmReads.lookupMcpContext, runtime.lookupRemoteSwarmMcpContext)
  assert.equal(engineSwarmReads.delegates.has, delegates.hasProjectedDelegatesForParent)
  assert.equal(engineSwarmReads.delegates.merge, delegates.mergeProjectedDelegatesIntoSwarmSnapshot)
  assert.equal(engineSwarmReads.delegates.subscribe, delegates.subscribeProjectedDelegatesForParent)
})

test('session composition pins the resident bindings and keeps old runner exports identical', async () => {
  const session = await import('../sessionManager.js')
  const { resolveGatewayPort } = await import('../gatewayTypes.js')
  const { isEngineEnabled, registeredEngines } = await import('../engine/registry.js')
  const execution = await import('../localExecution.js')
  assert.equal(resolveGatewayPort('resolveExecutionModel'), execution.resolveExecutionModel)
  assert.equal(resolveGatewayPort('resolveDefaultWorkspaceCwd'), session.resolveDefaultWorkspaceCwd)
  assert.equal(resolveGatewayPort('isTempSessionKey'), session.isTempSessionKey)
  assert.equal(resolveGatewayPort('resolveEnginePreheatDeadlineMs'), session.resolveEnginePreheatDeadlineMs)
  const expected = ['ccb', 'codex', 'grok', 'zcode', 'antigravity', 'pi'].filter(id => isEngineEnabled(id))
  assert.deepEqual(registeredEngines(), expected)
  const builder = await import('../learningContextBuilder.js')
  const runner = await import('../subprocessRunner.js')
  assert.equal(runner.launchPrompts, builder.launchPrompts)
  assert.equal(runner.recordContextEvalEvent, builder.recordContextEvalEvent)
  assert.equal(runner.recordContextEvalEvent, builder.learningPromptRuntime.recordContextEvalEvent)
  const cancellation = await import('../engine/ccbCancellation.js')
  const policy = await import('../engine/codexMcpPolicy.js')
  assert.equal((await import('../engine/ccbAdapter.js')).isCcbUserCancellationDiagnostic, cancellation.isCcbUserCancellationDiagnostic)
  assert.equal((await import('../codexLaunchOverrides.js')).shouldOmitPlatformMcp, policy.shouldOmitPlatformMcp)
})
