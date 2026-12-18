import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  disableAssistantOrchestratorSession,
  enableAssistantOrchestratorSession,
} from '../orchestratorGuard.js'
import {
  assistantPromptProjector,
  buildAssistantOrchestratorPrompt,
} from '../promptProjector.js'

test('buildAssistantOrchestratorPrompt enforces Chief-of-Staff persona, async dispatch, confirmation and jargon hiding', () => {
  const prompt = buildAssistantOrchestratorPrompt()
  assert.match(prompt, /私人总管|Chief-of-Staff/)
  assert.match(prompt, /绝不亲手干活/)
  assert.match(prompt, /assistant_dispatch_async/)
  assert.match(prompt, /assistant_worker_steer/)
  assert.match(prompt, /assistant_confirmation_resolve/)
  assert.match(prompt, /task_approve/)
  assert.match(prompt, /requiresConfirmation/)
  assert.match(prompt, /原确认卡/)
  assert.match(prompt, /用户当前屏幕可见状态/)
  assert.match(prompt, /额度异常消耗提醒/)
  assert.doesNotMatch(prompt, /轻量快速执行|预算预警/)
  assert.doesNotMatch(prompt, /confirmed:\s*true/)
  assert.match(prompt, /memory_core_search/)
  assert.match(prompt, /memory_session_search/)
  assert.match(prompt, /memory_archival_search/)
  assert.match(prompt, /create_reminder/)
  assert.match(prompt, /oneshot:\s*false/)
  assert.match(prompt, /周期简报|定期巡检/)
  assert.match(prompt, /预期/)
  assert.match(prompt, /破坏性删除/)
  assert.match(prompt, /批量覆盖/)
  assert.match(prompt, /对外不可逆动作/)
  assert.match(prompt, /不要仅停留在纯文本拒答/)
  assert.match(prompt, /结构化高危风险拦截/)
  assert.match(prompt, /更安全的替代方案/)
  assert.match(prompt, /严禁向用户暴露/)
  assert.match(prompt, /cron/)
})

test('personal prefix precedes release-specific ENV without freezing the live slot', async t => {
  const { buildPromptContext, registerAssistantPromptProjector } = await import('../../promptSlots.js')
  const key = 'agent:main:webchat:dm:web-assistant-prefix'
  enableAssistantOrchestratorSession(key)
  t.after(() => {
    registerAssistantPromptProjector(null)
    disableAssistantOrchestratorSession(key)
  })
  registerAssistantPromptProjector(k => assistantPromptProjector(k, true))
  const built = await buildPromptContext({ sessionKey: key, agentId: 'main' })
  assert.deepEqual(built.applied.slice(0, 2).map(slot => slot.name), ['SOUL', 'MEMORY'])
  const env = built.applied.findIndex(slot => slot.name === 'ENV')
  if (env !== -1) assert.equal(env, built.applied.length - 1)
})

test('personal desk answers short requests first and treats missing state as unknown', () => {
  const text = buildAssistantOrchestratorPrompt(true)
  assert.match(text, /简单问题直接给答案/)
  assert.match(text, /先说一句要核对的重点/)
  assert.match(text, /屏幕状态未同步或只列部分时不得推断/)
  assert.doesNotMatch(buildAssistantOrchestratorPrompt(false), /先给有用信息/)
})

test('assistantPromptProjector activates strictly for registered orchestrator sessions and returns null otherwise', () => {
  const key = 'agent:main:webchat:dm:web-assistant-projector-test'
  const workerKey = 'agent:coding-assistant:delegate:dm:worker-1'
  assert.equal(assistantPromptProjector(undefined), null)
  assert.equal(assistantPromptProjector(''), null)
  assert.equal(assistantPromptProjector(key), null)
  assert.equal(assistantPromptProjector(workerKey), null)

  enableAssistantOrchestratorSession(key)
  try {
    const projected = assistantPromptProjector(key)
    assert.ok(projected)
    assert.equal(projected.enabled, true)
    assert.equal(projected.systemPrompt, buildAssistantOrchestratorPrompt())
    assert.equal(assistantPromptProjector(workerKey), null)
  } finally {
    disableAssistantOrchestratorSession(key)
  }
  assert.equal(assistantPromptProjector(key), null)
})

test('personal inline reasoning is distinct from actual execution', () => {
  const prompt = buildAssistantOrchestratorPrompt(true)
  assert.match(prompt, /看图识字、翻译、总结/)
  assert.match(prompt, /修改项目并验证则派发/)
  assert.match(prompt, /未派单/)
  assert.doesNotMatch(prompt, /绝不亲手干活|动手任务立刻异步派发/)
  assert.match(prompt, /不直接读写文件/)
})
