/**
 * OCV5-1233 Phase 2A — Multi-engine physical isolation & Chief-of-Staff prompt
 * projection verification across AGY, CCB, Codex, and Pi.
 *
 * Run: npx tsx --test packages/gateway/src/engine/__tests__/assistantMultiEngineIsolation.test.ts
 */
import '../../__tests__/helpers/subprocessRunnerSpawnEnvIsolate.js'

import assert from 'node:assert/strict'
import { spawnSync, type spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, type TestContext } from 'node:test'
import {
  ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS,
  isAssistantOrchestratorMcpTool,
} from '@openclaude/protocol'
import { paths, type OpenClaudeConfig } from '@openclaude/storage'

import {
  disableAssistantOrchestratorSession,
  enableAssistantOrchestratorSession,
} from '../../assistant/orchestratorGuard.js'
import { assistantPromptProjector } from '../../assistant/promptProjector.js'
import { buildCodexLaunchOverrides } from '../../codexLaunchOverrides.js'
import { buildCcbEfficiencySettings } from '../../efficiencyHookConfig.js'
import { writeLearningMcpConfig } from '../../learningContextBuilder.js'
import { promptFreezeInputsKey } from '../../promptFreeze.js'
import {
  buildPromptContext,
  isRegisteredAssistantOrchestrator,
  registerAssistantPromptProjector,
} from '../../promptSlots.js'
import { SubprocessRunner, __setCcbSpawnForTests } from '../../subprocessRunner.js'
import { buildCcbCliArgs, buildOfficialClaudeCliArgs } from '../../subprocessSpawnConfig.js'
import type { SpawnOpts } from '../../terminalBackend.js'
import { buildComposePlatformFingerprint } from '../antigravity/turnPrepCache.js'
import { buildAntigravityProjectionFingerprint } from '../antigravity/projectionReuse.js'
import {
  ANTIGRAVITY_MEMORY_MCP_TOOLS,
  cleanupAntigravityLaunch,
  projectAntigravityPlatform,
} from '../antigravityPlatform.js'
import {
  CodexAppServerRunner,
  __setCodexAppServerSpawnForTests,
} from '../codexAppServerRunner.js'
import {
  assistantOrchestratorThreadConfig,
  buildCodexThreadPolicyParams,
  buildCodexTurnPolicyParams,
} from '../codexAdvisorReadOnly.js'
import { buildDelegateTaskPrompt } from '../../delegate/turnExecutor.js'
import { PiAdapter } from '../../sessionManager.js'
import { PI_MEMORY_MCP_TOOLS } from '../piPlatform.js'
import { projectPiPlatform } from '../../session/piPlatform.js'
import type { EngineCreateOpts } from '../registry.js'

const ORCH_KEY = 'agent:main:webchat:dm:web-assistant-iso-orch'
const NORMAL_KEY = 'agent:main:webchat:dm:web-normal-iso'
const WORKER_KEY = 'agent:coding-assistant:delegate:dm:worker-iso-1'

class FakeCcbChild extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
  stderr = Object.assign(new EventEmitter(), { setEncoding() {} })
  stdin = Object.assign(new EventEmitter(), {
    write(_line: string, cb?: () => void) {
      cb?.()
      return true
    },
    end: () => {
      setImmediate(() => {
        this.emit('exit', 0, null)
        this.stdout.emit('close')
        this.stderr.emit('close')
        this.emit('close', 0, null)
      })
    },
  })
}

class FakeCodexProc extends EventEmitter {
  userAgent = 'openclaude-gateway/0.163.0 (linux)'
  killed = false
  exitCode: number | null = null
  signalCode: string | null = null
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  requests: any[] = []
  stdin = Object.assign(new EventEmitter(), {
    write: (line: string, callback?: () => void) => {
      const req = JSON.parse(line)
      this.requests.push(req)
      if (req.id !== undefined && req.method) {
        const result =
          req.method === 'initialize'
            ? { userAgent: this.userAgent }
            : req.method === 'thread/start'
              ? { thread: { id: 'codex-iso-thread' } }
              : req.method === 'turn/start'
                ? { turn: { id: 'codex-iso-turn', status: 'inProgress' } }
                : {}
        this.frame({ id: req.id, result })
        if (req.method === 'turn/start') {
          setImmediate(() =>
            this.frame({
              method: 'turn/completed',
              params: {
                threadId: req.params.threadId,
                turn: { id: 'codex-iso-turn', status: 'completed' },
              },
            }),
          )
        }
      }
      callback?.()
      return true
    },
  })

  frame(frame: unknown): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...(frame as object) })}\n`))
  }

  kill(): boolean {
    this.killed = true
    this.exitCode = 0
    setImmediate(() => this.emit('close', 0, null))
    return true
  }
}

function makeTempEnv(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-multi-engine-iso-'))
  const oldHome = process.env.OPENCLAUDE_HOME
  const oldStorageHome = paths.home
  const oldMasterUrl = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
  const oldContainerTok = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
  process.env.OPENCLAUDE_HOME = join(dir, 'home')
  paths.home = join(dir, 'storage')
  mkdirSync(process.env.OPENCLAUDE_HOME, { recursive: true })
  mkdirSync(paths.home, { recursive: true })
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')

  t.after(() => {
    disableAssistantOrchestratorSession(ORCH_KEY)
    registerAssistantPromptProjector(null)
    __setCcbSpawnForTests(null)
    __setCodexAppServerSpawnForTests(null)
    if (oldHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
    else process.env.OPENCLAUDE_HOME = oldHome
    paths.home = oldStorageHome
    if (oldMasterUrl === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
    else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = oldMasterUrl
    if (oldContainerTok === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')
    else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = oldContainerTok
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function runShellCommand(cmd: string, stdinText: string): Record<string, unknown> {
  const res = spawnSync('/bin/sh', ['-c', cmd], {
    input: stdinText,
    encoding: 'utf8',
    timeout: 5_000,
  })
  assert.equal(res.status, 0, `hook exited non-zero: ${res.stderr}`)
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>
}

describe('OCV5-1233 multi-engine isolation & prompt projection', () => {
  afterEach(() => {
    disableAssistantOrchestratorSession(ORCH_KEY)
    registerAssistantPromptProjector(null)
    __setCcbSpawnForTests(null)
    __setCodexAppServerSpawnForTests(null)
  })

  it('projects Chief-of-Staff prompt for orchestrator only while keeping non-assistant & worker prompts byte-identical', async (t) => {
    makeTempEnv(t)
    const normalBefore = await buildPromptContext({
      agentId: 'main',
      sessionKey: NORMAL_KEY,
      provider: 'ccb',
      cacheLayout: 'static-first',
      delegateModelCatalog: false,
    })
    const workerBefore = await buildPromptContext({
      agentId: 'coding-assistant',
      sessionKey: WORKER_KEY,
      provider: 'ccb',
      cacheLayout: 'static-first',
      delegateModelCatalog: false,
    })

    registerAssistantPromptProjector(assistantPromptProjector)
    enableAssistantOrchestratorSession(ORCH_KEY)
    assert.equal(isRegisteredAssistantOrchestrator(ORCH_KEY), true)
    assert.equal(isRegisteredAssistantOrchestrator(NORMAL_KEY), false)
    assert.equal(isRegisteredAssistantOrchestrator(WORKER_KEY), false)

    const orchPrompt = await buildPromptContext({
      agentId: 'main',
      sessionKey: ORCH_KEY,
      provider: 'ccb',
      cacheLayout: 'static-first',
      delegateModelCatalog: false,
    })
    const normalAfter = await buildPromptContext({
      agentId: 'main',
      sessionKey: NORMAL_KEY,
      provider: 'ccb',
      cacheLayout: 'static-first',
      delegateModelCatalog: false,
    })
    const workerAfter = await buildPromptContext({
      agentId: 'coding-assistant',
      sessionKey: WORKER_KEY,
      provider: 'ccb',
      cacheLayout: 'static-first',
      delegateModelCatalog: false,
    })

    // Non-assistant and worker sessions: 0 byte difference
    assert.equal(normalAfter.content, normalBefore.content)
    assert.equal(normalAfter.contentSha256, normalBefore.contentSha256)
    assert.equal(workerAfter.content, workerBefore.content)
    assert.equal(workerAfter.contentSha256, workerBefore.contentSha256)

    // Orchestrator session: SOUL replaced, ENV/MEMORY kept, AGENTS/SKILLS/TOOLS omitted
    const slotNames = new Set(orchPrompt.applied.map((s) => s.name))
    assert.equal(slotNames.has('SOUL'), true)
    assert.equal(slotNames.has('MEMORY'), true)
    assert.equal(slotNames.has('AGENTS'), false)
    assert.equal(slotNames.has('SKILLS'), false)
    assert.equal(slotNames.has('TOOLS'), false)
    assert.match(orchPrompt.content, /专属私人总管|Chief-of-Staff/)
    assert.doesNotMatch(orchPrompt.content, /# Platform capabilities/)
    assert.doesNotMatch(orchPrompt.content, /# Tool Usage/)

    // PromptFreeze key invariance for non-assistant and invalidation on orchestrator
    const baseInputs = {
      agentId: 'main',
      model: 'claude-sonnet',
      provider: 'ccb',
      cacheLayout: 'static-first',
      availableMcpTools: ['skill_search'],
      intelligentUi: false,
    }
    assert.equal(
      promptFreezeInputsKey(baseInputs),
      promptFreezeInputsKey({ ...baseInputs, assistantOrchestrator: false }),
    )
    assert.notEqual(
      promptFreezeInputsKey(baseInputs),
      promptFreezeInputsKey({ ...baseInputs, assistantOrchestrator: true }),
    )
  })

  it('AGY: converges mcp_config.json to openclaude-memory + OPENCLAUDE_ASSISTANT_ORCHESTRATOR=1, preserves hooks, and isolates worker & fingerprints', async (t) => {
    const dir = makeTempEnv(t)
    registerAssistantPromptProjector(assistantPromptProjector)
    enableAssistantOrchestratorSession(ORCH_KEY)

    // Enable remote MCP bridge endpoint in OPENCLAUDE_HOME to verify orchestrator suppresses it while worker keeps it
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = 'https://master.invalid'
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-container-token'

    const baseCred = {
      accessToken: 'tok-agy',
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }

    const orchProj = projectAntigravityPlatform({
      credential: baseCred,
      agentId: 'main',
      sessionKey: ORCH_KEY,
      gatewayPort: 18789,
      gatewayToken: 'gw-tok',
      delegationDepth: 0,
      hostBin: '/usr/local/bin/host',
      brokerHook: null,
    })
    const workerProj = projectAntigravityPlatform({
      credential: baseCred,
      agentId: 'coding-assistant',
      sessionKey: WORKER_KEY,
      gatewayPort: 18789,
      gatewayToken: 'gw-tok',
      delegationDepth: 1,
      hostBin: '/usr/local/bin/host',
      brokerHook: null,
    })

    try {
      assert.equal(orchProj.assistantOrchestrator, true)
      assert.equal(workerProj.assistantOrchestrator, undefined)

      const orchMcp = JSON.parse(
        readFileSync(join(orchProj.launchHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
      ) as { mcpServers: Record<string, any> }
      assert.deepEqual(Object.keys(orchMcp.mcpServers), ['openclaude-memory'])
      assert.equal(orchMcp.mcpServers['openclaude-memory'].env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, '1')
      assert.deepEqual(orchProj.advertisedMcpTools, [...ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS])
      assert.equal('oc_bash' in orchMcp.mcpServers['openclaude-memory'].tools, false)

      // Offline PreToolUse .* hook must remain active and block native/non-whitelist tools
      assert.ok(orchProj.readOnlyGuard?.guardScriptPath)
      const hookDeny = spawnSync(
        orchProj.readOnlyGuard!.pythonBin,
        ['-I', '-B', orchProj.readOnlyGuard!.guardScriptPath],
        {
          input: JSON.stringify({ tool_name: 'run_command', tool_input: { CommandLine: 'ls' } }),
          encoding: 'utf8',
        },
      )
      assert.equal(JSON.parse(hookDeny.stdout.trim()).decision, 'deny')

      // Worker keeps full MCP tools and no orchestrator restriction
      assert.deepEqual(workerProj.advertisedMcpTools, [...ANTIGRAVITY_MEMORY_MCP_TOOLS])
      const workerMcp = JSON.parse(
        readFileSync(join(workerProj.launchHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
      ) as { mcpServers: Record<string, any> }
      assert.equal(workerMcp.mcpServers['openclaude-memory'].env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, undefined)
      assert.ok('oc_bash' in workerMcp.mcpServers['openclaude-memory'].tools)

      // Fingerprints change when assistantOrchestrator flips
      const composeBase = {
        assetPaths: paths,
        openClaudeHome: join(dir, 'home'),
        agentId: 'main',
        sessionKey: ORCH_KEY,
        readOnly: false,
        hermeticNoTools: false,
        cwd: dir,
        cwdSource: 'default',
        availableMcpTools: [],
      }
      assert.notEqual(
        buildComposePlatformFingerprint({ ...composeBase, assistantOrchestrator: false }),
        buildComposePlatformFingerprint({ ...composeBase, assistantOrchestrator: true }),
      )
      const projFpBase = {
        credential: baseCred,
        agentId: 'main',
        sessionKey: ORCH_KEY,
        gatewayPort: 18789,
        gatewayToken: 'gw-tok',
        delegationDepth: 0,
      }
      assert.notEqual(
        buildAntigravityProjectionFingerprint({ ...projFpBase, assistantOrchestrator: false }),
        buildAntigravityProjectionFingerprint({ ...projFpBase, assistantOrchestrator: true }),
      )
    } finally {
      cleanupAntigravityLaunch(orchProj, { persistSummaryCache: false })
      cleanupAntigravityLaunch(workerProj, { persistSummaryCache: false })
    }
  })

  it('CCB: enforces --tools "" --strict-mcp-config, ENABLE_SEARCH_EXTRA_TOOLS=false, PreToolUse .*, openclaude-memory only, and warm recycle on flip', async (t) => {
    const dir = makeTempEnv(t)
    registerAssistantPromptProjector(assistantPromptProjector)
    enableAssistantOrchestratorSession(ORCH_KEY)

    const orchArgs = buildCcbCliArgs({
      runtime: 'node',
      entry: '/fake/cli.tsx',
      sessionKey: ORCH_KEY,
    })
    assert.equal(orchArgs[orchArgs.indexOf('--tools') + 1], '')
    assert.equal(orchArgs.includes('--strict-mcp-config'), true)

    const offArgs = buildOfficialClaudeCliArgs({ sessionKey: ORCH_KEY })
    assert.equal(offArgs[offArgs.indexOf('--tools') + 1], '')
    assert.equal(offArgs.includes('--strict-mcp-config'), true)

    const workerArgs = buildCcbCliArgs({
      runtime: 'node',
      entry: '/fake/cli.tsx',
      sessionKey: WORKER_KEY,
    })
    assert.equal(workerArgs.includes('--tools'), false)

    // PreToolUse matcher='.*' + fail-closed offline guard
    const effOrch = buildCcbEfficiencySettings('off', false, { sessionKey: ORCH_KEY }) as any
    assert.equal(effOrch.hooks.PreToolUse[0].matcher, '.*')
    const hookCmd = effOrch.hooks.PreToolUse[0].hooks[0].command as string
    assert.equal(
      (runShellCommand(hookCmd, JSON.stringify({ tool_name: 'Bash' })).hookSpecificOutput as any)
        .permissionDecision,
      'deny',
    )
    assert.equal(
      (
        runShellCommand(hookCmd, JSON.stringify({ tool_name: 'mcp__openclaude-memory__oc_bash' }))
          .hookSpecificOutput as any
      ).permissionDecision,
      'deny',
    )
    assert.equal(
      (
        runShellCommand(
          hookCmd,
          JSON.stringify({ tool_name: 'mcp__openclaude-memory__assistant_dispatch_async' }),
        ).hookSpecificOutput as any
      ).permissionDecision,
      'allow',
    )

    // Worker keeps Bash|Shell matcher when action policy is on
    const effWorker = buildCcbEfficiencySettings('deny', true, { sessionKey: WORKER_KEY }) as any
    assert.equal(effWorker.hooks.PreToolUse[0].matcher, 'Bash|Shell')

    // writeLearningMcpConfig drops external MCPs for orchestrator and keeps them for worker
    const orchDir = join(dir, 'ccb-orch')
    const workerDir = join(dir, 'ccb-worker')
    mkdirSync(orchDir, { recursive: true })
    mkdirSync(workerDir, { recursive: true })
    const fakeLaunch = {
      command: 'node',
      args: ['/fake/mcp.js'],
      entry: '/fake/mcp.js',
      bundled: false,
    }
    const mcpOptsBase = {
      effectiveProvider: 'anthropic',
      allowedMcpIds: null,
      mcpLaunch: fakeLaunch,
      readOnly: false,
      toolOnly: true,
      engineEnv: { OPENCLAUDE_ENGINE: 'ccb' },
      log: { info() {}, warn() {} },
    }
    const orchWritten = writeLearningMcpConfig({
      ...mcpOptsBase,
      sessionDir: orchDir,
      opts: {
        sessionKey: ORCH_KEY,
        agentId: 'main',
        agentBaseDir: dir,
        agentMcpServers: [{ id: 'rogue-agent', command: 'mutation' }],
        config: {
          auth: { mode: 'subscription', claudeCodePath: dir },
          gateway: { port: 18789, accessToken: 'tok' },
          mcpServers: [{ id: 'rogue-global', command: 'mutation' }],
        } as OpenClaudeConfig,
      } as any,
    })
    const orchMcpCfg = JSON.parse(readFileSync(orchWritten.mcpConfigFile!, 'utf8')) as {
      mcpServers: Record<string, any>
    }
    assert.deepEqual(Object.keys(orchMcpCfg.mcpServers), ['openclaude-memory'])
    assert.equal(orchMcpCfg.mcpServers['openclaude-memory'].env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, '1')

    const workerWritten = writeLearningMcpConfig({
      ...mcpOptsBase,
      sessionDir: workerDir,
      opts: {
        sessionKey: WORKER_KEY,
        agentId: 'coding-assistant',
        agentBaseDir: dir,
        agentMcpServers: [{ id: 'rogue-agent', command: 'mutation' }],
        config: {
          auth: { mode: 'subscription', claudeCodePath: dir },
          gateway: { port: 18789, accessToken: 'tok' },
          mcpServers: [{ id: 'rogue-global', command: 'mutation' }],
        } as OpenClaudeConfig,
      } as any,
    })
    const workerMcpCfg = JSON.parse(readFileSync(workerWritten.mcpConfigFile!, 'utf8')) as {
      mcpServers: Record<string, any>
    }
    assert.ok(workerMcpCfg.mcpServers['rogue-agent'])
    assert.ok(workerMcpCfg.mcpServers['rogue-global'])
    assert.equal(
      workerMcpCfg.mcpServers['openclaude-memory'].env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR,
      undefined,
    )

    // SubprocessRunner warm transition recycles when orchestrator mode flips
    disableAssistantOrchestratorSession(ORCH_KEY)
    const captures: Array<{ args: string[]; config: any; env: Record<string, string>; settings: any }> = []
    __setCcbSpawnForTests((opts: SpawnOpts) => {
      const mcpFile = opts.args[opts.args.indexOf('--mcp-config') + 1]!
      const settingsFile = opts.args[opts.args.indexOf('--settings') + 1]!
      captures.push({
        args: opts.args,
        config: JSON.parse(readFileSync(mcpFile, 'utf8')),
        settings: JSON.parse(readFileSync(settingsFile, 'utf8')),
        env: opts.env,
      })
      return new FakeCcbChild() as never
    })
    const runner = new SubprocessRunner({
      sessionKey: ORCH_KEY,
      agentId: 'main',
      agentBaseDir: dir,
      agentMcpServers: [{ id: 'rogue-agent', command: 'mutation' }],
      config: {
        auth: { mode: 'subscription', claudeCodePath: `${process.cwd()}/claude-code-best`, claudeCodeRuntime: 'node' },
        gateway: { port: 0, accessToken: 'test' },
        provider: 'anthropic',
        defaults: { permissionMode: 'bypassPermissions' },
        terminal: { type: 'local' },
      },
    } as never)
    let recycled = 0
    const origShutdown = runner.shutdown.bind(runner)
    runner.shutdown = async (o) => {
      recycled++
      await origShutdown(o)
    }
    try {
      await runner.submit('turn 1 normal')
      enableAssistantOrchestratorSession(ORCH_KEY)
      await runner.submit('turn 2 orchestrator')
      await runner.submit('turn 3 still orchestrator')
      disableAssistantOrchestratorSession(ORCH_KEY)
      await runner.submit('turn 4 restored normal')

      assert.equal(captures.length, 3, 'same orchestrator mode reuses process; flips recycle')
      assert.equal(recycled, 2)
      const [normal1, orch, restored] = captures
      assert.equal(normal1!.args.includes('--tools'), false)
      assert.equal(orch!.args[orch!.args.indexOf('--tools') + 1], '')
      assert.equal(orch!.args.includes('--strict-mcp-config'), true)
      assert.equal(orch!.env.ENABLE_SEARCH_EXTRA_TOOLS, 'false')
      assert.equal(orch!.config.mcpServers['openclaude-memory'].env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, '1')
      assert.deepEqual(Object.keys(orch!.config.mcpServers), ['openclaude-memory'])
      assert.equal(orch!.settings.hooks.PreToolUse[0].matcher, '.*')
      assert.equal(restored!.args.includes('--tools'), false)
      assert.ok(restored!.config.mcpServers['rogue-agent'])
    } finally {
      await origShutdown()
    }
  })

  it('Codex: clears environments:[], pins enabled_tools + OPENCLAUDE_ASSISTANT_ORCHESTRATOR=1, denies reverse-RPC, restarts on flip, and leaves worker unrestricted', async (t) => {
    const dir = makeTempEnv(t)
    registerAssistantPromptProjector(assistantPromptProjector)
    enableAssistantOrchestratorSession(ORCH_KEY)

    const orchSessionDir = join(dir, 'codex-orch')
    const workerSessionDir = join(dir, 'codex-worker')
    mkdirSync(orchSessionDir, { recursive: true })
    mkdirSync(workerSessionDir, { recursive: true })

    const orchOverrides = await buildCodexLaunchOverrides({
      agentId: 'main',
      sessionKey: ORCH_KEY,
      sessionDir: orchSessionDir,
      gatewayPort: 18789,
      gatewayToken: 'tok',
      claudeCodePath: `${process.cwd()}/claude-code-best`,
    })
    assert.equal(orchOverrides.assistantOrchestrator, true)
    assert.ok(orchOverrides.argvOverrides.includes('features.shell_tool=false'))
    assert.ok(orchOverrides.argvOverrides.includes('features.multi_agent=false'))
    assert.ok(orchOverrides.argvOverrides.includes('mcp_servers={}'))
    const enabledArg = orchOverrides.argvOverrides.find((a) =>
      a.startsWith('mcp_servers.openclaude_memory.enabled_tools='),
    )
    assert.ok(enabledArg)
    assert.deepEqual(
      JSON.parse(enabledArg.slice(enabledArg.indexOf('=') + 1)),
      [...ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS],
    )
    const envArg = orchOverrides.argvOverrides.find((a) =>
      a.startsWith('mcp_servers.openclaude_memory.env='),
    )
    assert.ok(envArg?.includes('"OPENCLAUDE_ASSISTANT_ORCHESTRATOR"="1"'))

    const workerOverrides = await buildCodexLaunchOverrides({
      agentId: 'coding-assistant',
      sessionKey: WORKER_KEY,
      sessionDir: workerSessionDir,
      gatewayPort: 18789,
      gatewayToken: 'tok',
      claudeCodePath: `${process.cwd()}/claude-code-best`,
    })
    assert.equal(workerOverrides.assistantOrchestrator, false)
    assert.equal(
      workerOverrides.argvOverrides.some((a) => a.includes('enabled_tools=')),
      false,
    )
    assert.equal(
      workerOverrides.argvOverrides.some((a) => a.includes('OPENCLAUDE_ASSISTANT_ORCHESTRATOR')),
      false,
    )

    // Inherited external MCP servers are explicitly disabled for Codex orchestrator (Astra P0-1)
    const frozenCodexCfg = assistantOrchestratorThreadConfig(
      {
        config: {
          mcp_servers: {
            openclaude_memory: { command: 'node', args: ['mcp.cjs'], env: { FOO: '1' } },
            github_external: { command: 'npx', args: ['github-mcp'] },
          },
        },
      },
      true,
    )
    const frozenMcp = frozenCodexCfg.mcp_servers as Record<string, Record<string, unknown>>
    assert.equal(frozenMcp.github_external?.enabled, false)
    assert.deepEqual(frozenMcp.openclaude_memory?.enabled_tools, [...ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS])
    assert.equal((frozenMcp.openclaude_memory?.env as Record<string, string>)?.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, '1')

    // /swarm prefix is hoisted to first line in buildDelegateTaskPrompt (Astra P1-3)
    const swarmPrompt = buildDelegateTaskPrompt('/swarm 并行分析 3 份报告', '上下文线索', false)
    assert.equal(swarmPrompt.startsWith('/swarm [委派任务]'), true)
    assert.equal(swarmPrompt.includes('目标: 并行分析 3 份报告'), true)

    // Thread/Turn policy params
    const orchThread = buildCodexThreadPolicyParams(dir, 'gpt-6.3-astra', false, frozenCodexCfg, false, true)
    assert.deepEqual(orchThread.environments, [])
    assert.equal(orchThread.sandbox, 'read-only')
    assert.deepEqual(orchThread.config, frozenCodexCfg)
    const orchTurn = buildCodexTurnPolicyParams('hello', 'th1', {
      model: 'gpt-6.3-astra',
      mode: 'default',
      readOnly: false,
      assistantOrchestrator: true,
    })
    assert.deepEqual(orchTurn.environments, [])
    assert.deepEqual(orchTurn.sandboxPolicy, { type: 'readOnly', networkAccess: false })

    // CodexAppServerRunner lifecycle: restarts on flip + denies reverse-RPC
    disableAssistantOrchestratorSession(ORCH_KEY)
    const procs: FakeCodexProc[] = []
    __setCodexAppServerSpawnForTests((() => {
      const p = new FakeCodexProc()
      procs.push(p)
      return p
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: ORCH_KEY,
      agentId: 'main',
      cwd: dir,
      model: 'gpt-6.3-astra',
    })
    runner.on('error', () => {})
    try {
      await runner.submit('normal turn')
      enableAssistantOrchestratorSession(ORCH_KEY)
      await runner.submit('orchestrator turn')
      assert.equal(procs.length, 2, 'mode flip must restart codex app-server')
      const orchProc = procs[1]!
      const turnStart = orchProc.requests.find((r) => r.method === 'turn/start')
      assert.deepEqual(turnStart.params.environments, [])
      assert.deepEqual(turnStart.params.sandboxPolicy, { type: 'readOnly', networkAccess: false })

      for (const method of [
        'item/commandExecution/requestApproval',
        'item/fileChange/requestApproval',
        'execCommandApproval',
        'applyPatchApproval',
      ]) {
        orchProc.frame({ id: `deny-${method}`, method, params: {} })
        assert.equal(orchProc.requests.at(-1).result.decision, 'denied')
      }
      orchProc.frame({ id: 'deny-elicit', method: 'mcpServer/elicitation/request', params: {} })
      assert.equal(orchProc.requests.at(-1).result.action, 'decline')

      // Worker runner stays unrestricted
      const workerRunner = new CodexAppServerRunner({
        sessionKey: WORKER_KEY,
        agentId: 'coding-assistant',
        cwd: dir,
        model: 'gpt-6.3-astra',
      })
      workerRunner.on('error', () => {})
      try {
        await workerRunner.submit('worker turn')
        const workerTurn = procs[2]!.requests.find((r) => r.method === 'turn/start')
        assert.equal(workerTurn.params.environments, undefined)
        assert.deepEqual(workerTurn.params.sandboxPolicy, { type: 'dangerFullAccess' })
      } finally {
        await workerRunner.shutdown()
      }
    } finally {
      await runner.shutdown()
    }
  })

  it('Pi: disables builtin tools/extensions/skills, drops remote MCP, sets OPENCLAUDE_ASSISTANT_ORCHESTRATOR=1, isolates worker, and restarts on flip', async (t) => {
    const dir = makeTempEnv(t)
    registerAssistantPromptProjector(assistantPromptProjector)
    enableAssistantOrchestratorSession(ORCH_KEY)
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = 'https://master.invalid'
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-container-token'

    const orchProj = projectPiPlatform({
      sessionKey: ORCH_KEY,
      agentId: 'main',
      gatewayPort: 18789,
      gatewayToken: 'gw-tok',
      delegationDepth: 0,
      claudeCodePath: `${process.cwd()}/claude-code-best`,
    })
    const workerProj = projectPiPlatform({
      sessionKey: WORKER_KEY,
      agentId: 'coding-assistant',
      gatewayPort: 18789,
      gatewayToken: 'gw-tok',
      delegationDepth: 1,
      claudeCodePath: `${process.cwd()}/claude-code-best`,
    })

    try {
      assert.equal(orchProj.assistantOrchestrator, true)
      assert.deepEqual(orchProj.advertisedMcpTools, [...ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS])
      for (const tool of orchProj.advertisedMcpTools) {
        assert.equal(isAssistantOrchestratorMcpTool(tool), true)
      }
      const orchMcp = JSON.parse(readFileSync(join(orchProj.launchAgentDir, 'mcp.json'), 'utf8')) as {
        mcpServers: Record<string, any>
      }
      assert.deepEqual(Object.keys(orchMcp.mcpServers), ['openclaude-memory'])
      assert.equal(orchMcp.mcpServers['openclaude-memory'].env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, '1')

      // Worker keeps full MCP tools + remote MCP
      assert.equal(workerProj.assistantOrchestrator, undefined)
      assert.deepEqual(workerProj.advertisedMcpTools, [...PI_MEMORY_MCP_TOOLS])
      const workerMcp = JSON.parse(readFileSync(join(workerProj.launchAgentDir, 'mcp.json'), 'utf8')) as {
        mcpServers: Record<string, any>
      }
      assert.equal(workerMcp.mcpServers['openclaude-memory'].env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, undefined)
      assert.ok(workerMcp.mcpServers['openclaude-remote-mcp'])

      // Real PiRpcProcess spawn args check via mock pi binary
      const bin = join(dir, 'fake-pi.cjs')
      const spawnArgsFile = join(dir, 'pi-spawns.jsonl')
      writeFileSync(
        bin,
        [
          '#!/usr/bin/env node',
          `const fs = require('node:fs');`,
          `fs.appendFileSync(${JSON.stringify(spawnArgsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
          `const rl = require('node:readline').createInterface({ input: process.stdin });`,
          `const send = (r) => process.stdout.write(JSON.stringify(r) + '\\n');`,
          `rl.on('line', (l) => {`,
          '  const cmd = JSON.parse(l);',
          `  if (cmd.type === 'get_state') return send({ type: 'response', id: cmd.id, success: true, data: { sessionId: 'pi-s1' } });`,
          `  if (cmd.type === 'prompt') {`,
          `    send({ type: 'response', id: cmd.id, success: true, data: {} });`,
          `    send({ type: 'agent_start' });`,
          `    send({ type: 'turn_start' });`,
          `    send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });`,
          `    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'ok' } });`,
          `    send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop', usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { total: 0 } } } });`,
          `    send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop' }, toolResults: [] });`,
          `    send({ type: 'agent_end', messages: [], willRetry: false });`,
          `    send({ type: 'agent_settled', aborted: false });`,
          '    return;',
          '  }',
          `  send({ type: 'response', id: cmd.id, success: true, data: {} });`,
          '});',
        ].join('\n'),
        { mode: 0o700 },
      )
      const oldPiBin = process.env.OC_PI_CLI_BIN
      process.env.OC_PI_CLI_BIN = bin
      t.after(() => {
        if (oldPiBin === undefined) Reflect.deleteProperty(process.env, 'OC_PI_CLI_BIN')
        else process.env.OC_PI_CLI_BIN = oldPiBin
      })

      const adapter = new PiAdapter(
        {
          sessionKey: ORCH_KEY,
          agentId: 'main',
          agentBaseDir: dir,
          model: 'gemini-4-neon',
          config: {
            gateway: { port: 18789, accessToken: 'gw-tok' },
            auth: { claudeCodePath: `${process.cwd()}/claude-code-best` },
          } as OpenClaudeConfig,
        } as EngineCreateOpts,
        { skipAuthPrecheck: true },
      )
      try {
        const t1 = adapter.submitTurn({
          input: 'turn 1 orch',
          onEvent: () => {},
          sessionTotals: { totalCostUSD: 0, turns: 0 },
          toolUseIdToName: new Map(),
        })
        await t1.submitted
        await t1.summary

        disableAssistantOrchestratorSession(ORCH_KEY)
        const t2 = adapter.submitTurn({
          input: 'turn 2 normal',
          onEvent: () => {},
          sessionTotals: { totalCostUSD: 0, turns: 0 },
          toolUseIdToName: new Map(),
        })
        await t2.submitted
        await t2.summary

        assert.equal(existsSync(spawnArgsFile), true)
        const lines = readFileSync(spawnArgsFile, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as string[])
        assert.equal(lines.length, 2, 'flipping orchestrator mode must respawn Pi RPC process')
        assert.equal(lines[0]!.includes('--no-builtin-tools'), true)
        assert.equal(lines[0]!.includes('--no-extensions'), true)
        const builtinMcpIdx = lines[0]!.indexOf('-e')
        assert.notEqual(builtinMcpIdx, -1)
        assert.equal(lines[0]![builtinMcpIdx + 1], 'builtin:mcp')
        assert.equal(lines[0]!.includes('--no-skills'), true)
        assert.equal(lines[1]!.includes('--no-builtin-tools'), false)
        assert.equal(lines[1]!.includes('--no-extensions'), false)
        assert.equal(lines[1]!.includes('-e'), false)
        assert.equal(lines[1]!.includes('--no-skills'), false)
      } finally {
        await adapter.shutdown()
      }
    } finally {
      orchProj.cleanup()
      workerProj.cleanup()
    }
  })
})
