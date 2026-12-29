/**
 * Marketplace skill-usage reporter tests.
 * Run: npx tsx --test packages/gateway/src/__tests__/skillUsageReporter.test.ts
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'

import type { ToolCalledEvent } from '@openclaude/protocol'

import {
  SKILL_FEEDBACK_PATH,
  SKILL_USAGE_PATH,
  SKILL_VIEW_TOOL,
  type SkillUsageReporter,
  SkillUsageReportError,
  defaultPlatformSkillsDir,
  extractSkillViewSlug,
  fetchUserSkillFeedbackRefs,
  isSkillUsageEnabled,
  makeSkillUsageReporter,
  normalizeTraceId,
  parseSkillFeedbackResponse,
  parseSkillSlug,
  readSkillUsageReportConfig,
  sendSkillUsageReport,
  startSkillUsageReporter,
} from '../skillUsageReporter.js'

const TRACE = 'a'.repeat(32)

let dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })))
  dirs = []
})

async function tmp(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

/** hub 目录带若干技能子目录(= slug 集)。 */
async function makeHub(slugs: string[]): Promise<string> {
  const hub = await tmp('oc-hub-')
  for (const s of slugs) await mkdir(join(hub, s), { recursive: true })
  return hub
}

/** 用户自建技能目录(= shared library),带若干技能子目录。 */
async function makeUserSkills(slugs: string[]): Promise<string> {
  const dir = await tmp('oc-userskills-')
  for (const s of slugs) await mkdir(join(dir, s), { recursive: true })
  return dir
}

/** 平台预置技能目录(= OPENCLAUDE_BASELINE_SKILLS_DIR),带若干技能子目录。 */
async function makePlatformSkills(slugs: string[]): Promise<string> {
  const dir = await tmp('oc-platformskills-')
  for (const s of slugs) await mkdir(join(dir, s), { recursive: true })
  return dir
}

// Concurrent enqueues can coalesce into another drain 1s after the current
// request finishes. Wait for both delivery and queue cleanup, not one tick.
async function waitForReports(
  reporter: SkillUsageReporter,
  posts: { events: unknown[] }[],
  expected: number,
): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const sent = posts.reduce((n, post) => n + post.events.length, 0)
    if (sent >= expected && (await reporter.pendingCount()) === 0) return
    if (Date.now() >= deadline) {
      assert.fail(`skill usage: expected ${expected}, posted ${sent}, pending ${await reporter.pendingCount()}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function skillViewEvent(overrides: Partial<ToolCalledEvent> = {}): ToolCalledEvent {
  return {
    id: 'evt-1',
    type: 'tool.called',
    timestamp: 123,
    schemaVersion: 1,
    agentId: 'main',
    sessionKey: 'agent:main:webchat:dm:sess1',
    turnIndex: 2,
    toolName: SKILL_VIEW_TOOL,
    durationMs: 5,
    isError: false,
    inputPreview: '{"name":"browser"}',
    ...overrides,
  } as ToolCalledEvent
}

/** 可控 eventBus:捕获 tool.called listener 供测试手动触发。 */
function fakeBus() {
  let listener: ((ev: ToolCalledEvent) => void) | null = null
  return {
    bus: {
      on(_e: string, cb: (ev: ToolCalledEvent) => void) {
        listener = cb
      },
      off() {
        listener = null
      },
    },
    emit(ev: ToolCalledEvent) {
      listener?.(ev)
    },
  }
}

describe('skillUsageReporter', () => {
  test('gate is default-on: only explicit "0" disables', () => {
    assert.equal(isSkillUsageEnabled({}), true) // 未设 → 开
    assert.equal(isSkillUsageEnabled({ OC_MARKET_SKILL_USAGE: '1' }), true)
    assert.equal(isSkillUsageEnabled({ OC_MARKET_SKILL_USAGE: 'anything' }), true)
    assert.equal(isSkillUsageEnabled({ OC_MARKET_SKILL_USAGE: '0' }), false) // 显式 0 → 关
  })

  test('readConfig requires gate-on plus master base and token', () => {
    // 默认开:base+token 齐全即成立(与 tool-failure 语义相反)。
    assert.deepEqual(
      readSkillUsageReportConfig({
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://m///',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok',
      }),
      { masterBaseUrl: 'http://m', containerToken: 'tok' },
    )
    // 显式关 → 无条件 null,即使 env 齐全。
    assert.equal(
      readSkillUsageReportConfig({
        OC_MARKET_SKILL_USAGE: '0',
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://m',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok',
      }),
      null,
    )
    // 缺 token → null。
    assert.equal(readSkillUsageReportConfig({ OPENCLAUDE_V3_MASTER_BASE_URL: 'http://m' }), null)
  })

  test('parseSkillSlug reads name from JSON, regex-falls-back on truncation', () => {
    assert.equal(parseSkillSlug('{"name":"demo","subfile":"@section/0123456789abcdef/server"}'), null)
    assert.equal(parseSkillSlug('{"name":"demo","subfile":"@section/0123456789abcdef/server","x":"trunc'), null)
    assert.equal(parseSkillSlug('{"name":"demo","subfile":"references/normal.md"}'), 'demo')
    assert.equal(parseSkillSlug('{"name":"browser"}'), 'browser')
    assert.equal(parseSkillSlug('{"name":"web-context","path":"references/x.md"}'), 'web-context')
    // 截断的 JSON(path 值被切断)→ 正则仍能抓到 name。
    assert.equal(parseSkillSlug('{"name":"oc-memory","path":"references/verylongpath-that-is-'), 'oc-memory')
    assert.equal(parseSkillSlug('{"path":"x"}'), null) // 无 name
    assert.equal(parseSkillSlug(''), null)
    assert.equal(parseSkillSlug(undefined), null)
  })

  test('extractSkillViewSlug handles direct MCP, Codex, and Antigravity Remote shapes (including truncation & @section skip)', () => {
    // Direct MCP (hyphen and underscore server variants)
    assert.equal(extractSkillViewSlug('mcp__openclaude-memory__skill_view', '{"name":"browser"}'), 'browser')
    assert.equal(extractSkillViewSlug('mcp__openclaude_memory__skill_view', '{"name":"browser"}'), 'browser')
    assert.equal(
      extractSkillViewSlug('mcp__openclaude_memory__skill_view', '{"name":"browser","subfile":"@section/0123456789abcdef/part"}'),
      null,
    )
    assert.equal(
      extractSkillViewSlug('mcp__openclaude-memory__skill_view', '{"name":"browser","subfile":"references/guide.md"}'),
      'browser',
    )
    assert.equal(
      extractSkillViewSlug('mcp__openclaude_memory__skill_view', '{"name":"oc-memory","path":"references/long-trunc'),
      'oc-memory',
    )

    // Codex: codex:mcpToolCall
    assert.equal(
      extractSkillViewSlug(
        'codex:mcpToolCall',
        JSON.stringify({
          id: 'mc1',
          type: 'mcpToolCall',
          server: 'openclaude_memory',
          tool: 'skill_view',
          arguments: { name: 'office-suite' },
        }),
      ),
      'office-suite',
    )
    assert.equal(
      extractSkillViewSlug(
        'codex:mcpToolCall',
        JSON.stringify({
          id: 'mc2',
          type: 'mcpToolCall',
          server: 'openclaude-memory',
          tool: 'skill_view',
          arguments: { name: 'office-suite', subfile: 'references/guide.md' },
        }),
      ),
      'office-suite',
    )
    assert.equal(
      extractSkillViewSlug(
        'codex:mcpToolCall',
        JSON.stringify({
          server: 'openclaude_memory',
          tool: 'skill_view',
          arguments: { name: 'office-suite', subfile: '@section/0123456789abcdef/server' },
        }),
      ),
      null,
    )
    // Codex truncated JSON fallback + @section skip
    assert.equal(
      extractSkillViewSlug(
        'codex:mcpToolCall',
        '{"id":"mc3","server":"openclaude_memory","tool":"skill_view","arguments":{"name":"site-publishing","subfile":"references/long-trunc',
      ),
      'site-publishing',
    )
    assert.equal(
      extractSkillViewSlug(
        'codex:mcpToolCall',
        '{"id":"mc4","server":"openclaude-memory","tool":"skill_view","arguments":{"name":"site-publishing","subfile":"@section/0123456789abcdef/part","extra":"trunc',
      ),
      null,
    )
    // Codex wrong server / wrong tool / empty arguments with sibling name
    assert.equal(
      extractSkillViewSlug(
        'codex:mcpToolCall',
        JSON.stringify({ server: 'other_mcp', tool: 'skill_view', arguments: { name: 'office-suite' } }),
      ),
      null,
    )
    assert.equal(
      extractSkillViewSlug(
        'codex:mcpToolCall',
        JSON.stringify({ server: 'openclaude_memory', tool: 'skill_search', arguments: { name: 'office-suite' } }),
      ),
      null,
    )
    assert.equal(
      extractSkillViewSlug(
        'codex:mcpToolCall',
        '{"arguments":{},"server":"openclaude_memory","tool":"skill_view","meta":{"name":"wrong-sibling',
      ),
      null,
    )

    // Antigravity Remote: ExecuteExtraTool / mcp__ocbridge__ExecuteExtraTool
    assert.equal(
      extractSkillViewSlug(
        'ExecuteExtraTool',
        JSON.stringify({ tool_name: 'mcp__openclaude-memory__skill_view', params: { name: 'document-writing' } }),
      ),
      'document-writing',
    )
    assert.equal(
      extractSkillViewSlug(
        'mcp__ocbridge__ExecuteExtraTool',
        JSON.stringify({
          tool_name: 'mcp__openclaude_memory__skill_view',
          params: { name: 'document-writing', subfile: 'references/x.md' },
        }),
      ),
      'document-writing',
    )
    assert.equal(
      extractSkillViewSlug(
        'ExecuteExtraTool',
        JSON.stringify({
          tool_name: 'mcp__openclaude-memory__skill_view',
          params: { name: 'document-writing', subfile: '@section/0123456789abcdef/sec1' },
        }),
      ),
      null,
    )
    // ExecuteExtraTool truncated JSON fallback + @section skip
    assert.equal(
      extractSkillViewSlug(
        'mcp__ocbridge__ExecuteExtraTool',
        '{"tool_name":"mcp__openclaude-memory__skill_view","params":{"name":"platform-guide","subfile":"references/long-trunc',
      ),
      'platform-guide',
    )
    assert.equal(
      extractSkillViewSlug(
        'ExecuteExtraTool',
        '{"tool_name":"mcp__openclaude_memory__skill_view","params":{"name":"platform-guide","subfile":"@section/0123456789abcdef/sec1","x":"trunc',
      ),
      null,
    )
    // ExecuteExtraTool non-skill_view or spoofed escaped tool_name inside command
    assert.equal(
      extractSkillViewSlug(
        'ExecuteExtraTool',
        JSON.stringify({ tool_name: 'mcp__openclaude-memory__skill_search', params: { name: 'document-writing' } }),
      ),
      null,
    )
    assert.equal(
      extractSkillViewSlug(
        'ExecuteExtraTool',
        '{"tool_name":"mcp__openclaude-memory__oc_bash","params":{"command":"echo \'{\\"tool_name\\":\\"mcp__openclaude-memory__skill_view\\"}\'","name":"fake',
      ),
      null,
    )

    // Unrelated tools / empty input
    assert.equal(extractSkillViewSlug('Bash', '{"name":"browser"}'), null)
    assert.equal(extractSkillViewSlug('skill_view', '{"name":"browser"}'), null)
    assert.equal(extractSkillViewSlug('mcp__openclaude-memory__skill_view', ''), null)
    assert.equal(extractSkillViewSlug('mcp__openclaude-memory__skill_view', undefined), null)
  })

  test('normalizeTraceId only passes valid 32hex, else null (never mints)', () => {
    assert.equal(normalizeTraceId(TRACE), TRACE)
    assert.equal(normalizeTraceId(TRACE.toUpperCase()), null) // 大写不合法
    assert.equal(normalizeTraceId('short'), null)
    assert.equal(normalizeTraceId(undefined), null)
    assert.equal(normalizeTraceId(null), null)
  })

  test('sender posts batch to master endpoint with container bearer and classifies failures', async () => {
    let seenUrl = ''
    let seenAuth = ''
    let seenBody: any = null
    await sendSkillUsageReport(
      [{ eventId: 'e1', slug: 'browser', agentId: 'main', sessionKey: 's', traceId: TRACE, layer: 'hub', at: '2026-07-10T00:00:00Z' }],
      { masterBaseUrl: 'http://master', containerToken: 'tok' },
      {
        fetchImpl: async (input, init) => {
          seenUrl = String(input)
          seenAuth = new Headers(init.headers).get('authorization') ?? ''
          seenBody = JSON.parse(String(init.body))
          return new Response('{"ok":true,"accepted":1,"duplicate":0}', { status: 200 })
        },
      },
    )
    assert.equal(seenUrl, `http://master${SKILL_USAGE_PATH}`)
    assert.equal(seenAuth, 'Bearer tok')
    assert.equal(seenBody.events.length, 1)
    assert.equal(seenBody.events[0].slug, 'browser')

    await assert.rejects(
      () =>
        sendSkillUsageReport([], { masterBaseUrl: 'http://m', containerToken: 't' }, {
          fetchImpl: async () => new Response('{}', { status: 400 }),
        }),
      (err) => err instanceof SkillUsageReportError && err.retryable === false,
    )
    await assert.rejects(
      () =>
        sendSkillUsageReport([], { masterBaseUrl: 'http://m', containerToken: 't' }, {
          fetchImpl: async () => new Response('{}', { status: 503 }),
        }),
      (err) => err instanceof SkillUsageReportError && err.retryable === true,
    )
  })

  test('reports only successful hub skill_view; filters errors, non-skill_view, non-hub; carries traceId', async () => {
    const queueDir = await tmp('oc-usage-')
    const hubDir = await makeHub(['browser']) // 'browser' 在 hub;'platform-capabilities' 不在
    const userDir = await makeUserSkills([]) // 空用户层,判定隔离于宿主机真实 ~/.openclaude/skills
    const { bus, emit } = fakeBus()
    const posts: any[] = []
    const reporter = makeSkillUsageReporter({
      config: { masterBaseUrl: 'http://master', containerToken: 'tok' },
      queueDir,
      hubSkillsDir: hubDir,
      userSkillsDir: userDir,
      platformSkillsDir: null, // 显式隔离于宿主机真实 OPENCLAUDE_BASELINE_SKILLS_DIR
      eventBus: bus as any,
      drainIntervalMs: 60_000,
      resolveTraceId: () => TRACE,
      fetchImpl: async (_i, init) => {
        posts.push(JSON.parse(String(init.body)))
        return new Response('{"ok":true,"accepted":1,"duplicate":0}', { status: 200 })
      },
    })
    reporter.start()

    emit(skillViewEvent({ isError: true })) // 失败 → 丢弃
    emit(skillViewEvent({ toolName: 'Bash', inputPreview: '{"command":"ls"}' })) // 非 skill_view → 丢弃
    emit(skillViewEvent({ inputPreview: '{"name":"platform-capabilities"}' })) // 三层均不中 → 丢弃

    emit(skillViewEvent()) // A valid final event fences the earlier filtered inputs.
    await waitForReports(reporter, posts, 1)

    assert.equal(posts.length, 1)
    const events = posts.flatMap((p) => p.events)
    assert.equal(events.length, 1)
    assert.equal(events[0].slug, 'browser')
    assert.equal(events[0].agentId, 'main')
    assert.equal(events[0].sessionKey, 'agent:main:webchat:dm:sess1')
    assert.equal(events[0].traceId, TRACE)
    assert.equal(typeof events[0].eventId, 'string')
    assert.ok(events[0].eventId.length > 0)
    assert.ok(!Number.isNaN(Date.parse(events[0].at)))
    assert.equal(await reporter.pendingCount(), 0)
    reporter.stop()
  })

  test('layer precedence strictly follows user > hub > platform; unknown dropped', async () => {
    const queueDir = await tmp('oc-usage-')
    // 遮蔽矩阵:
    //  - my-skill: 仅 user → user
    //  - browser: 仅 hub → hub
    //  - office-suite: 仅 platform → platform
    //  - shared-uh: user + hub → user
    //  - shared-up: user + platform → user
    //  - shared-hp: hub + platform → hub
    //  - shared-all: user + hub + platform → user
    //  - ghost-skill: 三层都不中 → 丢弃
    const userDir = await makeUserSkills(['my-skill', 'shared-uh', 'shared-up', 'shared-all'])
    const hubDir = await makeHub(['browser', 'shared-uh', 'shared-hp', 'shared-all'])
    const platformDir = await makePlatformSkills(['office-suite', 'shared-up', 'shared-hp', 'shared-all'])
    const { bus, emit } = fakeBus()
    const posts: any[] = []
    const reporter = makeSkillUsageReporter({
      config: { masterBaseUrl: 'http://master', containerToken: 'tok' },
      queueDir,
      hubSkillsDir: hubDir,
      userSkillsDir: userDir,
      platformSkillsDir: platformDir,
      eventBus: bus as any,
      drainIntervalMs: 60_000,
      resolveTraceId: () => TRACE,
      fetchImpl: async (_i, init) => {
        posts.push(JSON.parse(String(init.body)))
        return new Response('{"ok":true,"accepted":1,"duplicate":0}', { status: 200 })
      },
    })
    reporter.start()

    for (const name of [
      'my-skill',
      'browser',
      'office-suite',
      'shared-uh',
      'shared-up',
      'shared-hp',
      'ghost-skill',
      'shared-all', // FIFO: the unknown slug has been processed before this report.
    ]) {
      emit(skillViewEvent({ inputPreview: JSON.stringify({ name }) }))
    }

    await waitForReports(reporter, posts, 7)

    const events = posts.flatMap((p) => p.events)
    assert.equal(events.length, 7)
    const layerBySlug = Object.fromEntries(events.map((e: any) => [e.slug, e.layer]))
    assert.equal(layerBySlug['my-skill'], 'user')
    assert.equal(layerBySlug.browser, 'hub')
    assert.equal(layerBySlug['office-suite'], 'platform')
    assert.equal(layerBySlug['shared-uh'], 'user')
    assert.equal(layerBySlug['shared-up'], 'user')
    assert.equal(layerBySlug['shared-hp'], 'hub')
    assert.equal(layerBySlug['shared-all'], 'user')
    assert.ok(!('ghost-skill' in layerBySlug))
    reporter.stop()
  })

  test('platformSkillsDir missing/unset fails open without caching failure; recovers once dir appears', async () => {
    const queueDir = await tmp('oc-usage-')
    const hubDir = await makeHub([])
    const userDir = await makeUserSkills([])
    const parentDir = await tmp('oc-plat-parent-')
    const missingPlatformDir = join(parentDir, 'late-baseline')
    let nowMs = 1_000_000
    const { bus, emit } = fakeBus()
    const posts: any[] = []
    const reporter = makeSkillUsageReporter({
      config: { masterBaseUrl: 'http://master', containerToken: 'tok' },
      queueDir,
      hubSkillsDir: hubDir,
      userSkillsDir: userDir,
      platformSkillsDir: missingPlatformDir,
      now: () => nowMs,
      eventBus: bus as any,
      drainIntervalMs: 60_000,
      resolveTraceId: () => TRACE,
      fetchImpl: async (_i, init) => {
        posts.push(JSON.parse(String(init.body)))
        return new Response('{"ok":true,"accepted":1,"duplicate":0}', { status: 200 })
      },
    })
    reporter.start()

    // 目录尚不存在 → fail-open 静默丢弃,且绝不缓存失败。
    emit(skillViewEvent({ inputPreview: '{"name":"site-publishing"}' }))
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(posts.flatMap((p) => p.events).length, 0)

    // 同一时刻(TTL 未推进)目录落地后,下个事件即刻识别为 platform 层。
    await mkdir(join(missingPlatformDir, 'site-publishing'), { recursive: true })
    emit(skillViewEvent({ inputPreview: '{"name":"site-publishing"}' }))
    await waitForReports(reporter, posts, 1)
    const events = posts.flatMap((p) => p.events)
    assert.equal(events.length, 1)
    assert.equal(events[0].slug, 'site-publishing')
    assert.equal(events[0].layer, 'platform')

    // 60s TTL 内缓存命中:新增目录暂不被读取;超过 60s 后刷新可见。
    await mkdir(join(missingPlatformDir, 'document-writing'), { recursive: true })
    nowMs += 30_000
    emit(skillViewEvent({ inputPreview: '{"name":"document-writing"}' }))
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(posts.flatMap((p) => p.events).length, 1)

    nowMs += 31_000 // 总计 61s > 60s TTL
    emit(skillViewEvent({ inputPreview: '{"name":"document-writing"}' }))
    await waitForReports(reporter, posts, 2)
    assert.equal(posts.flatMap((p) => p.events)[1].slug, 'document-writing')
    assert.equal(posts.flatMap((p) => p.events)[1].layer, 'platform')
    reporter.stop()
  })

  test('reports cross-engine skill_view events (CCB, Codex, Antigravity Remote) into queue', async () => {
    const queueDir = await tmp('oc-usage-')
    const userDir = await makeUserSkills(['user-custom'])
    const hubDir = await makeHub(['hub-browser'])
    const platformDir = await makePlatformSkills(['platform-guide', 'office-suite'])
    const { bus, emit } = fakeBus()
    const posts: any[] = []
    let tick = 1_700_000_000_000
    const reporter = makeSkillUsageReporter({
      config: { masterBaseUrl: 'http://master', containerToken: 'tok' },
      queueDir,
      hubSkillsDir: hubDir,
      userSkillsDir: userDir,
      platformSkillsDir: platformDir,
      eventBus: bus as any,
      now: () => ++tick,
      drainIntervalMs: 60_000,
      resolveTraceId: () => TRACE,
      fetchImpl: async (_i, init) => {
        posts.push(JSON.parse(String(init.body)))
        return new Response('{"ok":true,"accepted":1,"duplicate":0}', { status: 200 })
      },
    })
    reporter.start()

    // 1. Direct underscore MCP → user
    emit(skillViewEvent({ toolName: 'mcp__openclaude_memory__skill_view', inputPreview: '{"name":"user-custom"}' }))
    // 2. Codex mcpToolCall → platform
    emit(
      skillViewEvent({
        toolName: 'codex:mcpToolCall',
        inputPreview: JSON.stringify({
          type: 'mcpToolCall',
          server: 'openclaude_memory',
          tool: 'skill_view',
          arguments: { name: 'office-suite' },
        }),
      }),
    )
    // 3. Antigravity Remote ExecuteExtraTool → platform
    emit(
      skillViewEvent({
        toolName: 'ExecuteExtraTool',
        inputPreview: JSON.stringify({
          tool_name: 'mcp__openclaude-memory__skill_view',
          params: { name: 'platform-guide' },
        }),
      }),
    )
    // 4. Antigravity Remote mcp__ocbridge__ExecuteExtraTool → hub
    emit(
      skillViewEvent({
        toolName: 'mcp__ocbridge__ExecuteExtraTool',
        inputPreview: JSON.stringify({
          tool_name: 'mcp__openclaude_memory__skill_view',
          params: { name: 'hub-browser' },
        }),
      }),
    )
    // 4b. Antigravity single-underscore mcp_ocbridge_ExecuteExtraTool → platform
    emit(
      skillViewEvent({
        toolName: 'mcp_ocbridge_ExecuteExtraTool',
        inputPreview: JSON.stringify({
          tool_name: 'mcp__openclaude-memory__skill_view',
          params: { name: 'platform-guide' },
        }),
      }),
    )
    // 5. Codex @section continuation → skipped
    emit(
      skillViewEvent({
        toolName: 'codex:mcpToolCall',
        inputPreview: JSON.stringify({
          server: 'openclaude_memory',
          tool: 'skill_view',
          arguments: { name: 'office-suite', subfile: '@section/0123456789abcdef/part' },
        }),
      }),
    )
    // 6. ExecuteExtraTool error → skipped
    emit(
      skillViewEvent({
        toolName: 'ExecuteExtraTool',
        isError: true,
        inputPreview: JSON.stringify({
          tool_name: 'mcp__openclaude-memory__skill_view',
          params: { name: 'platform-guide' },
        }),
      }),
    )

    // 7. Direct mcp_ocbridge_ prefixed skill_view → platform
    emit(
      skillViewEvent({
        toolName: 'mcp_ocbridge_mcp__openclaude-memory__skill_view',
        inputPreview: JSON.stringify({ name: 'office-suite' }),
      }),
    )

    await waitForReports(reporter, posts, 6)
    const events = posts.flatMap((p) => p.events)
    assert.equal(events.length, 6)
    assert.deepEqual(
      events.map((e: any) => [e.slug, e.layer]),
      [
        ['user-custom', 'user'],
        ['office-suite', 'platform'],
        ['platform-guide', 'platform'],
        ['hub-browser', 'hub'],
        ['platform-guide', 'platform'],
        ['office-suite', 'platform'],
      ],
    )
    reporter.stop()
  })

  test('defaultPlatformSkillsDir delegates to gatewayRuntimeSettings baselineSkillsDirSetting', () => {
    const prev = process.env.OPENCLAUDE_BASELINE_SKILLS_DIR
    try {
      Reflect.deleteProperty(process.env, 'OPENCLAUDE_BASELINE_SKILLS_DIR')
      assert.equal(defaultPlatformSkillsDir(), undefined)
      process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = '   '
      assert.equal(defaultPlatformSkillsDir(), undefined)
      process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = ' /opt/openclaude/skills '
      assert.equal(defaultPlatformSkillsDir(), '/opt/openclaude/skills')
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_BASELINE_SKILLS_DIR')
      else process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = prev
    }
  })

  test('non-32hex resolved traceId is coerced to null (best-effort, never mints)', async () => {
    const queueDir = await tmp('oc-usage-')
    const hubDir = await makeHub(['browser'])
    const userDir = await makeUserSkills([]) // 空用户层,判定隔离于宿主机真实目录
    const { bus, emit } = fakeBus()
    const posts: any[] = []
    const reporter = makeSkillUsageReporter({
      config: { masterBaseUrl: 'http://master', containerToken: 'tok' },
      queueDir,
      hubSkillsDir: hubDir,
      userSkillsDir: userDir,
      platformSkillsDir: null,
      eventBus: bus as any,
      drainIntervalMs: 60_000,
      resolveTraceId: () => 'not-a-valid-trace', // 非法 → null
      fetchImpl: async (_i, init) => {
        posts.push(JSON.parse(String(init.body)))
        return new Response('{"ok":true}', { status: 200 })
      },
    })
    reporter.start()
    emit(skillViewEvent())
    await waitForReports(reporter, posts, 1)
    assert.equal(posts.flatMap((p) => p.events)[0].traceId, null)
    reporter.stop()
  })

  test('drainOnce batches multiple queued events into a single POST (<=100)', async () => {
    const queueDir = await tmp('oc-usage-')
    const hubDir = await makeHub(['browser'])
    // 预置 5 条队列条目(直接落盘),绕过事件管道以确定性检验批量 drain。
    for (let i = 0; i < 5; i += 1) {
      await writeFile(
        join(queueDir, `${1_000_000 + i}-seed${i}.json`),
        JSON.stringify({
          schemaVersion: 1,
          payload: { eventId: `e${i}`, slug: 'browser', agentId: 'main', sessionKey: 's', traceId: TRACE, at: '2026-07-10T00:00:00Z' },
          firstSeenAt: Date.now(),
          attempts: 0,
        }),
        'utf8',
      )
    }
    let calls = 0
    let batchSize = 0
    const reporter = makeSkillUsageReporter({
      config: { masterBaseUrl: 'http://master', containerToken: 'tok' },
      queueDir,
      hubSkillsDir: hubDir,
      eventBus: fakeBus().bus as any,
      drainIntervalMs: 60_000,
      fetchImpl: async (_i, init) => {
        calls += 1
        batchSize = JSON.parse(String(init.body)).events.length
        return new Response('{"ok":true,"accepted":5,"duplicate":0}', { status: 200 })
      },
    })
    const stats = await reporter.drainOnce()
    assert.equal(calls, 1) // 5 条一次 POST
    assert.equal(batchSize, 5)
    assert.equal(stats.sent, 5)
    assert.equal(await reporter.pendingCount(), 0)
  })

  test('startSkillUsageReporter no-ops when OC_MARKET_SKILL_USAGE=0, starts when default-on', async () => {
    const home = await tmp('oc-usage-home-')
    const saved = {
      OC_MARKET_SKILL_USAGE: process.env.OC_MARKET_SKILL_USAGE,
      OPENCLAUDE_V3_MASTER_BASE_URL: process.env.OPENCLAUDE_V3_MASTER_BASE_URL,
      OPENCLAUDE_V3_CONTAINER_TOKEN: process.env.OPENCLAUDE_V3_CONTAINER_TOKEN,
      OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME,
    }
    try {
      process.env.OPENCLAUDE_HOME = home
      process.env.OPENCLAUDE_V3_MASTER_BASE_URL = 'http://master'
      process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'tok'

      process.env.OC_MARKET_SKILL_USAGE = '0'
      assert.equal(startSkillUsageReporter(), null) // 门控关 → 零上报

      delete process.env.OC_MARKET_SKILL_USAGE // 未设 = 默认开
      const reporter = startSkillUsageReporter()
      assert.notEqual(reporter, null)
      reporter!.stop()
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})

describe('skill-feedback refs (training material fetch, fail-open)', () => {
  test('parseSkillFeedbackResponse: keeps valid refs + total, drops malformed', () => {
    const parsed = parseSkillFeedbackResponse({
      refs: [
        { sessionKey: 's1', traceId: TRACE, at: '2026-07-10T00:00:00Z' },
        { sessionKey: '  s2  ', traceId: 'not-hex', at: 123 }, // traceId 非法→null;at 非串→null;sessionKey 去空白
        { traceId: TRACE }, // 缺 sessionKey → 丢弃
        'x', // 非对象 → 丢弃
        null,
      ],
      total: 5,
    })
    assert.equal(parsed.total, 5)
    assert.equal(parsed.refs.length, 2)
    assert.deepEqual(parsed.refs[0], { sessionKey: 's1', traceId: TRACE, at: '2026-07-10T00:00:00Z' })
    assert.deepEqual(parsed.refs[1], { sessionKey: 's2', traceId: null, at: null })
  })

  test('parseSkillFeedbackResponse: structural garbage → empty result', () => {
    assert.deepEqual(parseSkillFeedbackResponse(null), { refs: [], total: 0 })
    assert.deepEqual(parseSkillFeedbackResponse('nope'), { refs: [], total: 0 })
    assert.deepEqual(parseSkillFeedbackResponse({ refs: 'not-array' }), { refs: [], total: 0 })
    // total 缺省/非数 → 回落为 refs 条数。
    assert.deepEqual(parseSkillFeedbackResponse({ refs: [{ sessionKey: 's1' }] }), {
      refs: [{ sessionKey: 's1', traceId: null, at: null }],
      total: 1,
    })
  })

  test('fetch: success sends container bearer + slug/layer query, returns refs', async () => {
    let seenUrl = ''
    let seenAuth = ''
    let seenMethod = ''
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master//', // 尾斜杠应被裁掉
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok',
    }
    const out = await fetchUserSkillFeedbackRefs('web-context', {
      env,
      fetchImpl: async (input, init) => {
        seenUrl = String(input)
        seenAuth = new Headers(init.headers).get('authorization') ?? ''
        seenMethod = String(init.method)
        return new Response(
          JSON.stringify({ refs: [{ sessionKey: 's1', traceId: TRACE, at: 'x' }], total: 1 }),
          { status: 200 },
        )
      },
    })
    assert.equal(
      seenUrl,
      `http://master${SKILL_FEEDBACK_PATH}?slug=web-context&layer=user`,
    )
    assert.equal(seenAuth, 'Bearer tok')
    assert.equal(seenMethod, 'GET')
    assert.equal(out.total, 1)
    assert.equal(out.refs.length, 1)
    assert.equal(out.refs[0].sessionKey, 's1')
  })

  test('fetch fail-open: missing env / non-ok / thrown fetch all yield empty', async () => {
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master',
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok',
    }
    // 缺 env(非 commercial 容器)→ 空,且根本不发请求。
    let called = false
    assert.deepEqual(
      await fetchUserSkillFeedbackRefs('browser', {
        env: {},
        fetchImpl: async () => {
          called = true
          return new Response('{}', { status: 200 })
        },
      }),
      { refs: [], total: 0 },
    )
    assert.equal(called, false)
    // 空 slug → 空。
    assert.deepEqual(await fetchUserSkillFeedbackRefs('   ', { env }), { refs: [], total: 0 })
    // 端点未上线 / 404 → 空(fail-open)。
    assert.deepEqual(
      await fetchUserSkillFeedbackRefs('browser', {
        env,
        fetchImpl: async () => new Response('not found', { status: 404 }),
      }),
      { refs: [], total: 0 },
    )
    // fetch 抛(网络/超时)→ 空(fail-open,绝不上抛)。
    assert.deepEqual(
      await fetchUserSkillFeedbackRefs('browser', {
        env,
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED')
        },
      }),
      { refs: [], total: 0 },
    )
  })
})
