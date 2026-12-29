/**
 * delegate 子会话计费归因 — spawn-time CLAUDE_CODE_EXTRA_METADATA env 注入测试。
 *
 * 验证(镜像 subprocessRunnerSpawnTraceEnv.test.ts 的三段式):
 *   1. `_buildCcbUsageAttributionEnv` 纯 helper:delegate tag → oc_* JSON;
 *      undefined → 空串(**不是** key-omission —— env 块以 `...process.env` 起,
 *      省 key 会让 gateway 进程 env 里意外的 CLAUDE_CODE_EXTRA_METADATA 泄进
 *      CCB;CCB 对空串按未设置处理)。
 *   2. 值截断:parentSessionId ≤128 / delegateAgentId ≤64,守 proxy 侧
 *      metadata.user_id 512 字节 zod 预算。
 *   3. **结构**断言:backend.spawn({ env: { … } }) 调用点只在 CCB
 *      harness spread `_buildCcbUsageAttributionEnv`;official Claude Code
 *      harness 显式写空串,避免把 CCB 专属归因元数据泄给官方 CLI。
 *
 * 与 resolveDelegateParentClientSessionId(server.ts,注入值的解析链)的测试
 * 在 delegateUsageAttribution.test.ts。
 *
 * Run:
 *   npx tsx --test packages/gateway/src/__tests__/subprocessRunnerUsageAttributionEnv.test.ts
 */
import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { _buildCcbUsageAttributionEnv, type UsageAttributionTag } from '../subprocessRunner.js'

// ── _buildCcbUsageAttributionEnv unit tests ──

test('buildCcbUsageAttributionEnv: 完整 delegate tag → oc_mode / oc_delegate_agent_id / oc_parent_session_id JSON', () => {
  const env = _buildCcbUsageAttributionEnv({
    mode: 'delegate',
    parentSessionId: 'web-mo7ho2z4-0fojstsu',
    delegateAgentId: 'hidden-reviewer',
  })
  assert.deepEqual(JSON.parse(env.CLAUDE_CODE_EXTRA_METADATA), {
    oc_mode: 'delegate',
    oc_delegate_agent_id: 'hidden-reviewer',
    oc_parent_session_id: 'web-mo7ho2z4-0fojstsu',
  })
})

test('buildCcbUsageAttributionEnv: 无 parentSessionId → 键省略(master 侧落 NULL),其余照常', () => {
  const env = _buildCcbUsageAttributionEnv({
    mode: 'delegate',
    delegateAgentId: 'coding-assistant',
  })
  const parsed = JSON.parse(env.CLAUDE_CODE_EXTRA_METADATA) as Record<string, string>
  assert.deepEqual(parsed, {
    oc_mode: 'delegate',
    oc_delegate_agent_id: 'coding-assistant',
  })
  assert.ok(!('oc_parent_session_id' in parsed))
})

test('buildCcbUsageAttributionEnv: undefined(普通 chat/cron/webhook 会话)→ 空串,NOT key omission', () => {
  const env = _buildCcbUsageAttributionEnv(undefined)
  assert.deepEqual(env, { CLAUDE_CODE_EXTRA_METADATA: '' })
  assert.ok(
    'CLAUDE_CODE_EXTRA_METADATA' in env,
    'key must be present even when value is empty(覆盖 process.env 继承)',
  )
})

test('buildCcbUsageAttributionEnv: exact turn keys are preserved for chat and delegate billing', () => {
  const turnKey = 'a'.repeat(64)
  const parentTurnKey = 'b'.repeat(64)
  assert.deepEqual(
    JSON.parse(_buildCcbUsageAttributionEnv(undefined, turnKey).CLAUDE_CODE_EXTRA_METADATA),
    { oc_turn_key: turnKey },
  )
  const delegate = JSON.parse(_buildCcbUsageAttributionEnv({
    mode: 'delegate',
    delegateAgentId: 'reviewer',
    parentTurnKey,
  }, turnKey).CLAUDE_CODE_EXTRA_METADATA)
  assert.equal(delegate.oc_turn_key, turnKey)
  assert.equal(delegate.oc_parent_turn_key, parentTurnKey)
})

test('buildCcbUsageAttributionEnv: 超长值截断(parent ≤128 / agent ≤64,守 512 字节 user_id 预算)', () => {
  const tag: UsageAttributionTag = {
    mode: 'delegate',
    parentSessionId: 'p'.repeat(300),
    delegateAgentId: 'a'.repeat(100),
  }
  const parsed = JSON.parse(
    _buildCcbUsageAttributionEnv(tag).CLAUDE_CODE_EXTRA_METADATA,
  ) as Record<string, string>
  assert.equal(parsed.oc_parent_session_id, 'p'.repeat(128))
  assert.equal(parsed.oc_delegate_agent_id, 'a'.repeat(64))
})

// ── 结构断言:spawn env 块 spread 恰好一次 ──

test('subprocessRunner.ts spawn env: CCB 注入归因，official Claude Code 显式清空', () => {
  const src = readFileSync(
    new URL('../engine/runner/spawnEnvBuilder.ts', import.meta.url),
    'utf8',
  )
  const guardedSpreads = src.match(
    /harness\s*===\s*['"]ccb['"]\s*\?\s*_buildCcbUsageAttributionEnv\(opts\.usageAttribution\)\s*:\s*\{\s*CLAUDE_CODE_EXTRA_METADATA:\s*['"]{2}\s*\}/g,
  )
  assert.equal(
    guardedSpreads?.length,
    1,
    'backend.spawn env 必须且只能有一个 harness 守卫：CCB 注入归因，official Claude Code 清空继承值',
  )
})
