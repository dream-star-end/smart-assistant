// node --import tsx evals/context-skills/engine-matrix.mjs
// Measure selected *platform slots*, not the vendor preamble, transport or model.
// Synthetic registrations, project snapshots and resume receipts; no CLI launches.
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const entry = fileURLToPath(import.meta.url)
const repo = fileURLToPath(new URL('../../', import.meta.url))
const agentId = 'eval-main'
const projectId = '11111111-1111-4111-8111-111111111111'
const receipt = '22222222-2222-4222-8222-222222222222'
const projectRule = 'RULE_MATRIX_ANCHOR'
const projectNote = 'NOTE_MATRIX_ANCHOR'
const projectSkill = 'matrix-brief'
// The fixture's shared skills need not be authorized for eval-main. This
// platform skill is always in its actual catalog. Prose can name either item.
const platformSkill = 'web-context'
const directoryEntry = '- **Coding Assistant** (`coding-assistant`)'
const bytes = text => Buffer.byteLength(text, 'utf8')

function frozenProject(sha256) {
  const officialMemoryIndex = `- [Brief](memory/brief.md) — ${projectNote}`
  const skills = [{ name: projectSkill, description: 'Brief', skillMdSha256: sha256('Brief') }]
  return {
    boardProjectId: projectId, bound: true, contextVersion: 1, assetsRevision: 1, assets: [],
    workspaceSpec: null, workspaceCwd: null, cwdSource: null,
    instructions: projectRule, projectMdSha256: sha256(projectRule),
    skills, skillManifestSha256: sha256(JSON.stringify(skills)),
    officialMemory: [], officialMemoryIndex, officialMemoryManifestSha256: sha256(officialMemoryIndex),
  }
}

// Inspect final text (including any fallback added *after* initial sanitization).
// Do not serialize prompt bytes, digests, MCP names, tool arguments or paths.
export function observeContent(content, inventory, tools) {
  const claims = inventory.filter(name => new RegExp(`\\b${name}\\b`).test(content))
  return {
    unavailableClaims: claims.filter(name => !tools.includes(name)).length,
    claims: claims.length,
    ask: [
      content.includes('AskUserQuestion') && 'native-ccb',
      content.includes('request_user_input') && 'native-codex',
      content.includes('question?: string') && content.includes('options: Array<{label: string') && 'options',
    ].filter(Boolean),
    projectRule: content.includes(projectRule),
    projectNote: content.includes(projectNote),
    projectSkill: content.includes(projectSkill),
    skillExample: content.includes(`- **${platformSkill}** [platform] — `),
    directoryExample: content.includes(directoryEntry),
    directoryPointer: content.includes('OC_COLLABORATORS_FILE'),
    inlineIndex: content.includes('## 当前索引'),
    resident: ['oc-memory core-search', '/home/agent/.openclaude/generated/', '绝对路径',
      'browser_handoff', 'oc-muse video', 'oc-web parse', 'root = Col([...])', '"type":"next"']
      .every(marker => content.includes(marker)),
  }
}

async function runtime() {
  // No caller HOME, service endpoints, account settings or credentials. Storage
  // binds paths at import time: this module only runs in a fresh process.
  process.env = { PATH: process.env.PATH, OPENCLAUDE_LOG_LEVEL: 'error' }
  const fixtures = await import('../../scripts/lib/contextStaticFixtures.ts')
  const home = fixtures.ensureSandboxHome()
  Object.assign(process.env, { HOME: home, OC_MEMORY_POLICY_HOME: home })
  fixtures.seedDeterministicSandbox(home)
  const { paths } = await import('@openclaude/storage')
  if (paths.home !== home) throw Error('storage not isolated')
  const { promptSlots: slots, promptFreeze: freeze, envProbe, platformPrompts } = await fixtures.loadGatewayModules()
  envProbe.resetEnvFactsCache()
  envProbe.probeEnvFacts({
    env: { OC_USER_ID: '1000', OC_CONTAINER_ID: 'eval', OPENCLAUDE_HOME: '/home/agent/.openclaude', OC_USER_TZ: 'UTC' },
    exists: () => false, isExecutable: () => false, readPrefix: () => null,
    initEnvironPath: null, now: new Date('2026-01-01T00:00:00Z'),
  })
  const protocol = await import('@openclaude/protocol')
  const { createLaunchPrompts } = await import('../../packages/gateway/src/engine/launchPrompt.ts')
  const { projectCcbMcpAvailability } = await import('../../packages/gateway/src/ccbMcpAvailability.ts')
  const { usesStaticFirstPromptLayout } = await import('../../packages/gateway/src/subprocessSpawnConfig.ts')
  const { isPersonalAstra } = await import('../../packages/gateway/src/engine/codexShared.ts')
  const { AstraTurnRecall } = await import('../../packages/gateway/src/engine/astraTurnRecall.ts')
  const resumed = await import('../../packages/gateway/src/engine/resumedEnvelopeDedup.ts')
  const ag = await import('../../packages/gateway/src/engine/antigravityPromptState.ts')
  const { GROK_PREAMBLE, GROK_MEMORY_MCP_TOOLS } = await import('../../packages/gateway/src/engine/grokPlatform.ts')
  const { ANTIGRAVITY_MEMORY_MCP_TOOLS } = await import('../../packages/gateway/src/engine/antigravityPlatform.ts')
  const { PI_MEMORY_MCP_TOOLS } = await import('../../packages/gateway/src/engine/piPlatform.ts')
  const { ZCODE_MEMORY_MCP_TOOLS } = await import('../../packages/gateway/src/engine/zcodePlatform.ts')
  const codexPreamble = readFileSync(join(repo, 'packages/commercial/agent-sandbox/platform-runtime/prompts/codex-preamble.md'), 'utf8')
  const profiles = {
    ccb: ['claude-sonnet-4-6', projectCcbMcpAvailability({ configuredTools: [], mcpLaunch: {}, projectSearchEnabled: true })],
    codex: [protocol.DEFAULT_CODEX_ENGINE_MODEL, slots.PLATFORM_MCP_TOOL_NAMES],
    grok: [protocol.DEFAULT_GROK_ENGINE_MODEL, GROK_MEMORY_MCP_TOOLS],
    antigravity: [protocol.DEFAULT_ANTIGRAVITY_ENGINE_MODEL, ANTIGRAVITY_MEMORY_MCP_TOOLS],
    pi: [protocol.DEFAULT_PI_ENGINE_MODEL, PI_MEMORY_MCP_TOOLS],
    zcode: [protocol.DEFAULT_ZCODE_ENGINE_MODEL, ZCODE_MEMORY_MCP_TOOLS],
  }
  const inventory = [...new Set(Object.values(profiles).flatMap(([, names]) => names))]
  return { fixtures, home, slots, freeze, platformPrompts, protocol, createLaunchPrompts, usesStaticFirstPromptLayout,
    isPersonalAstra, AstraTurnRecall, resumed, ag, GROK_PREAMBLE, codexPreamble, profiles, inventory }
}

async function sequence(rt, engine, compactGuide) {
  const { home, slots, freeze, protocol, resumed, ag } = rt
  const [model, tools] = rt.profiles[engine]
  if (!model || !tools.length) throw Error('empty launch profile')
  const provider = engine === 'codex' ? 'codex-native' : engine
  const sessionId = `matrix-${engine}-${Number(compactGuide)}`
  const sessionKey = `agent:${agentId}:webchat:${sessionId}`
  const cwd = join(home, 'workspace')
  const frozen = frozenProject(rt.fixtures.sha256)
  const native = { sessionKey, openClaudeHome: home, engine }
  const agRoot = join(home, 'ag')
  const state = { v: 1, sessionKey, updatedAt: Date.now() }
  const recall = new rt.AstraTurnRecall()

  async function assemble(phase, availableMcpTools, maxTotalBytes) {
    const bound = phase === 'bound'
    // maxTotalBytes is a fixture override, not an input to CCB's freeze key.
    // Use a cold launch for this one control, or we measure the warm untrimmed
    // noMcp prompt rather than what the budget arbiter actually delivered.
    const cold = engine === 'ccb' && phase === 'degraded'
    const opts = { agentId, projectId: bound ? projectId : undefined,
      sessionId: cold ? sessionId + '-cold' : sessionId,
      sessionKey: cold ? sessionKey + '-cold' : sessionKey }
    const catalog = { skills: [], directory: '' }
    let platform
    let boundary = null
    const build = input => slots.buildPromptContext({
      ...input, maxTotalBytes, promptPolicy: protocol.DEFAULT_PROMPT_PRIVACY,
      projectContext: null, frozenProjectContext: bound ? frozen : null,
      ...(!bound && { projectInstructions: null, projectAssets: null }),
      skillUsageMap: new Map(), delegateModelCatalog: null,
    })
    // Use the adapter selectors and real builder; only the store inputs above
    // are supplied by the fixture. No run-context persistence or broker setup.
    const launch = rt.createLaunchPrompts({
      memoryInstructionsFingerprint: slots.memoryInstructionsFingerprint,
      async select(input, selection) {
        const result = slots.bindLaunchPrompt(await build(input), selection)
        platform = result.platform
        return result
      },
    })
    const input = { ...opts, provider, model, availableMcpTools }
    const args = { engine, opts, model, availableMcpTools }
    if (engine === 'codex') {
      const progressive = rt.isPersonalAstra(model) && availableMcpTools.includes('skill_search') &&
        availableMcpTools.includes('skill_view')
      const previous = freeze.readFrozenPrompt(home, sessionKey)
      await launch.codex({
        ctx: { ...input, localShell: true, openclaudeHome: home, cwd, frozenProjectContext: bound ? frozen : null },
        availableMcpTools, cacheLayout: 'static-first', progressive, assistantOrchestrator: false,
        fallbackPreamble: rt.codexPreamble, onFreezeError() { throw Error('codex freeze unavailable') },
      }, {
        deferSkills(skills) { catalog.skills = skills },
        deferCollaborators(directory) { catalog.directory = directory },
      })
      if (progressive) {
        const current = freeze.readFrozenPrompt(home, sessionKey)
        if (!current || current.record.content !== platform.content) throw Error('codex freeze selection mismatch')
        boundary = !previous ? 'first' : previous.record.inputsKey === current.record.inputsKey ? 'same-key' : 'changed-key'
      } else boundary = 'non-progressive'
    } else if (engine === 'ccb') {
      const cacheLayout = rt.usesStaticFirstPromptLayout('ccb', false) ? 'static-first' : 'legacy'
      const fresh = await build({ ...input, cacheLayout })
      const inputsKey = freeze.promptFreezeInputsKey({ ...input, cacheLayout, cwd, intelligentUi: fresh.intelligentUi,
        promptPolicyFingerprint: fresh.promptPolicyFingerprint })
      const result = freeze.applyPromptFreeze({ home, sessionKey: opts.sessionKey, mode: 'enforce', inputsKey, fresh })
      platform = result.chosen
      boundary = result.decision
    } else if (engine === 'grok' || engine === 'zcode') {
      const built = await launch.resumed({ ...args, preamble: engine === 'grok' ? rt.GROK_PREAMBLE : '',
        cwdDecision: { cwd, source: 'default', sessionRepoOverlay: false } })
      const { inputsKey, prefix } = built.envelope()
      if (prefix !== platform.content) throw Error('envelope mismatch')
      const request = { ...native, inputsKey, requestedResumeId: phase === 'first' ? null : receipt }
      boundary = resumed.decideResumedEnvelopeElision(request).reason
      if (phase === 'first') resumed.writeResumedEnvelopeState(home, { ...state, engine, inputsKey, resumeId: receipt })
      if (phase === 'repeat') {
        boundary += '/' + resumed.decideResumedEnvelopeElision({ ...request, compactedAtMs: state.updatedAt + 1 }).reason
      }
    } else if (engine === 'antigravity') {
      await launch.native(args)
      const inputsKey = ag.buildAntigravityPromptInputsKey({
        ...opts, cwd, cwdSource: 'default', sessionRepoOverlay: false, availableMcpTools: [...availableMcpTools, 'mode:rw'],
        intelligentUi: platform.intelligentUi, promptPolicyFingerprint: platform.promptPolicyFingerprint,
        frozenProjectContext: platform.frozenProjectContext, applied: platform.applied,
        memoryInstructionsFingerprint: slots.memoryInstructionsFingerprint(agentId, sessionKey),
      })
      // No conversation DB is fabricated: a matching key without verifiable
      // native history must re-inject, never behave like a confirmed elision.
      boundary = ag.decideAntigravityPromptElision({ ...native, antigravityRootDir: agRoot,
        conversationsDir: join(agRoot, 'empty'), inputsKey, requestedConversationId: phase === 'first' ? null : receipt }).reason
      if (phase === 'first') ag.writeAntigravityPromptState(agRoot, { ...state, inputsKey, conversationId: receipt, injectedAfterBaseline: 0 })
    } else {
      // Pi fingerprints the selected content (piAdapter.resolveLaunchContext).
      platform = await build(input)
      boundary = 'content-hash-only'
    }
    const { content, applied } = platform
    if (rt.fixtures.sha256(content) !== platform.contentSha256) throw Error('selected digest mismatch')
    const split = content.split(slots.PROMPT_SESSION_CONTEXT_MARKER)
    if (split.length > 2) throw Error('ambiguous prefix')
    const prefix = split.length === 2 ? split[0] : null
    const observed = observeContent(content, rt.inventory, availableMcpTools)
    const slot = name => applied.find(s => s.name === name)
    const summary = {
      bytes: bytes(content), tokensEstimate: protocol.estimateModelHistoryTokens(content),
      staticBytes: prefix === null ? null : bytes(prefix), agentsBytes: slot('AGENTS')?.bytes,
      skillsBytes: slot('SKILLS')?.bytes, boundary, ...observed,
      deferredSkills: catalog.skills.length, deferredDirectory: catalog.directory.includes(directoryEntry),
      deferredProject: catalog.skills.some(s => s.name === projectSkill),
    }
    if (catalog.skills.length) {
      const release = await recall.bind(phase === 'first' ? `${platformSkill} coding-assistant` :
        bound ? projectSkill : '继续', false, async () => { throw Error('unexpected memory read') })
      try {
        const suffix = recall.append('', catalog)
        summary.turnSkill = suffix.includes(`${platformSkill} — `)
        summary.turnExpert = suffix.includes('coding-assistant')
        summary.turnProject = suffix.includes(projectSkill)
      } finally { release?.() }
    }
    return { content, prefix, summary, applied }
  }

  const first = await assemble('first', tools)
  const repeat = await assemble('repeat', tools)
  const bound = await assemble('bound', tools)
  const detached = await assemble('detached', tools)
  const noMcp = await assemble('noMcp', [])
  const degraded = await assemble('degraded', [], noMcp.summary.bytes - 1)
  const cases = { first, repeat, bound, detached, noMcp, degraded }
  return {
    cases,
    report: {
      ...Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, v.summary])),
      repeatIdentical: first.content === repeat.content,
      detachedRestored: first.content === detached.content,
      projectPrefixStable: first.prefix === null ? null : first.prefix === bound.prefix && !bound.prefix?.includes(projectRule),
      piHashStable: engine === 'pi' ? rt.fixtures.sha256(first.content).slice(0, 16) === rt.fixtures.sha256(repeat.content).slice(0, 16) : null,
    },
  }
}

function differences(off, on) {
  return Object.fromEntries(Object.entries(off.cases).map(([phase, a]) => {
    const b = on.cases[phase]
    const hashes = row => new Map(row.applied.map(slot => [slot.name, slot.sha256]))
    const x = hashes(a)
    const y = hashes(b)
    return [phase, {
      identical: a.content === b.content,
      bytes: b.summary.bytes - a.summary.bytes,
      tokensEstimate: b.summary.tokensEstimate - a.summary.tokensEstimate,
      changedSlots: [...new Set([...x.keys(), ...y.keys()])].filter(k => x.get(k) !== y.get(k)),
    }]
  }))
}

async function evaluate() {
  const rt = await runtime()
  const { buildIntelligentUiPrompt } = await import('../../packages/commercial/src/intelligentUi/index.ts')
  const iui = buildIntelligentUiPrompt({ componentsEnabled: true, predictionEnabled: true, surface: 'webchat' })
  return rt.fixtures.withLoopbackIuiServer(iui, async baseUrl => {
    const rows = []
    for (const engine of Object.keys(rt.profiles)) {
      const run = enabled => rt.fixtures.withNormalizedPromptEnv({
        OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl, OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.eval-static-token',
        OC_PROJECT_CONTEXT: '1', OC_P5_PROJECT_SEARCH: '1', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
        OC_CONTEXT_GOVERNANCE: `decisions=on,projectState=on,toolClaims=on,compactGuide=${enabled ? 'on' : 'off'}`,
      }, async () => {
        rt.platformPrompts._internals.resetForTests()
        return sequence(rt, engine, enabled)
      })
      const off = await run(false)
      const on = await run(true)
      rows.push({ engine, registered: rt.profiles[engine][1].length, off: off.report, on: on.report, delta: differences(off, on) })
    }
    return {
      schemaVersion: 1, modelRuns: 0, scope: 'offline-platform-assembly-only',
      limitations: [
        'Synthetic inputs and MCP projections. No vendor E2E, tool execution, transport, inference, billing or cache-hit measurement.',
        'Bytes and estimated tokens describe selected platform slots before any envelope elision, excluding adapter preambles and turn recall.',
        'Resume receipts are synthetic. Antigravity has no native history DB; Pi compares only context hashes.',
      ], rows,
    }
  })
}

export async function buildEngineMatrix() {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', entry], {
    cwd: repo, env: { PATH: process.env.PATH }, timeout: 120000,
  })
  return JSON.parse(stdout)
}

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  process.stdout.write(`${JSON.stringify(await evaluate())}\n`)
}
