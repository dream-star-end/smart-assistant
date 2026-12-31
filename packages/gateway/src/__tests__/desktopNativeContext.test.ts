import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { probeDesktopNativeContext } from '../execEnv/desktopNativeContext.js'
import { desktopShellEnvironment } from '../execEnv/desktopNodeToolHelpers.js'
import { verifyDesktopNativeToolContext, writeLearningMcpConfig } from '../learningContextBuilder.js'
import { prepareLaneToolContext } from '../subprocess/remoteToolContext.js'

const config: OpenClaudeConfig = {
  version: 1,
  auth: { mode: 'custom_platform', claudeCodePath: '' },
  gateway: { bind: '127.0.0.1', port: 18789, accessToken: 'not-a-real-token' },
  channels: { webchat: { enabled: true } },
  defaults: { model: 'antigravity-gemini-helium-remote', permissionMode: 'default' },
  mcpServers: [
    { id: 'custom', type: 'http', url: 'https://example.invalid/rpc' },
    { id: 'disabled', command: 'unused', enabled: false },
    { id: 'filtered', command: 'unused' },
  ],
}

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'oc-desktop-probe-'))
  const workspaceDir = join(base, 'workspace')
  const laneRoot = join(base, '.cc5-native-tools')
  const project = join(base, 'user-project')
  await mkdir(workspaceDir)
  await mkdir(project)
  await writeFile(join(project, 'probe.txt'), 'preserve')
  const env = {
    OPENCLAUDE_HOME: base, OPENCLAUDE_DESKTOP_EXEC_ENV: '1',
    OPENCLAUDE_DEFAULT_WORKSPACE: workspaceDir, OPENCLAUDE_ENGINE_CWD: project,
    OPENCLAUDE_ADD_DIRS: project,
  }
  const saved = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
    await rm(base, { recursive: true, force: true })
  })
  return { base, workspaceDir, laneRoot, project, env }
}

test('desktop tool-only contexts ignore container helpers, retain scoped MCPs and never write delegate tokens', async t => {
  const { base } = await fixture(t)
  const write = (readOnly: boolean) => writeLearningMcpConfig({
    sessionDir: base,
    opts: {
      config, agentId: 'main', agentBaseDir: base, sessionKey: 'desktop:test',
      agentMcpServers: [{ id: 'local', command: 'explicit' }],
    },
    effectiveProvider: undefined, allowedMcpIds: new Set(['custom', 'disabled']),
    mcpLaunch: { command: 'node', args: ['container-entry'], entry: 'container-entry', bundled: true },
    toolOnly: true, readOnly, engineEnv: {}, log: { info() {}, warn(message) { assert.fail(message) } },
  })
  const writable = write(false)
  assert.equal(writable.delegateContextFile, null)
  assert.ok(writable.mcpConfigFile)
  assert.deepEqual(JSON.parse(await readFile(writable.mcpConfigFile, 'utf8')), { mcpServers: {
    custom: { type: 'http', url: 'https://example.invalid/rpc' },
    local: { type: 'stdio', command: 'explicit', args: [], env: {} },
  } })
  const restricted = write(true)
  assert.ok(restricted.mcpConfigFile)
  assert.deepEqual(JSON.parse(await readFile(restricted.mcpConfigFile, 'utf8')), { mcpServers: {} })
  assert.ok(!(await readdir(base)).includes('delegate-context'))
})

const failure = { message: 'DESKTOP_TOOL_CONTEXT_UNAVAILABLE' }

test('native shell drops desktop proxy credentials case-insensitively, preserving ordinary variables', () => {
  const system = { Path: 'tools', SystemRoot: 'system', HOME: 'home', LANG: 'zh_CN.UTF-8', CUSTOM: 'value' }
  const host = {
    ...system,
    OPENCLAUDE_LOCAL_BRIDGE_TOKEN: 'bridge', openclaude_v3_container_token: 'lane',
    OPENCLAUDE_GATEWAY_TOKEN: 'gateway', OC_DESKTOP_BOOT_ID: 'boot',
    Oc_Model_Authority_Keyring: 'authority', ANTHROPIC_AUTH_TOKEN: 'egress',
    ELECTRON_RUN_AS_NODE: '1', Node_Options: 'runtime', ANTHROPIC_BASE_URL: 'loopback',
  }
  assert.deepEqual(desktopShellEnvironment(host), system)
  assert.equal(host.OPENCLAUDE_LOCAL_BRIDGE_TOKEN, 'bridge')
})

test('startup exercises real settings, manifest and native tools without touching selected roots', async t => {
  const { workspaceDir, laneRoot, project } = await fixture(t)
  await verifyDesktopNativeToolContext({ workspaceDir, config })
  await verifyDesktopNativeToolContext({ workspaceDir, config })
  await assert.rejects(verifyDesktopNativeToolContext({ workspaceDir: project, config }), failure)
  assert.deepEqual(await readdir(laneRoot), [])
  assert.deepEqual(await readdir(workspaceDir), [])
  assert.deepEqual(await readdir(project), ['probe.txt'])
  assert.equal(await readFile(join(project, 'probe.txt'), 'utf8'), 'preserve')
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_DESKTOP_EXEC_ENV')
  await assert.rejects(verifyDesktopNativeToolContext({ workspaceDir, config }), failure)
})

test('blocked and redirected lane or workspace roots fail before staging and redact local paths', async t => {
  const { workspaceDir, laneRoot, project } = await fixture(t)
  await writeFile(laneRoot, 'blocked')
  await assert.rejects(verifyDesktopNativeToolContext({ workspaceDir, config }), failure)
  assert.equal(await readFile(laneRoot, 'utf8'), 'blocked')
  await rm(laneRoot)
  await symlink(project, laneRoot, 'junction')
  await assert.rejects(verifyDesktopNativeToolContext({ workspaceDir, config }), failure)
  await rm(laneRoot)
  await rm(workspaceDir, { recursive: true })
  await symlink(project, workspaceDir, 'junction')
  await assert.rejects(verifyDesktopNativeToolContext({ workspaceDir, config }), failure)
  assert.deepEqual(await readdir(project), ['probe.txt'])
})

test('both hosts require complete lane artifacts and clean up failed preparation; prompt-only never inherits a lane', async t => {
  const { workspaceDir } = await fixture(t)
  let cleaned = 0
  const common = {
    opts: { config, agentId: 'main', agentBaseDir: workspaceDir, sessionKey: 'desktop:test' },
    promptOnly: false,
    refreshMcpCaller() {}, async refreshBrokerHook() {}, revokeBrokerHook() {},
    cleanup() { cleaned++ },
  }
  for (const flag of ['1', '0']) {
    process.env.OPENCLAUDE_DESKTOP_EXEC_ENV = flag
    for (const partial of [{ mcpConfigFile: 'mcp' }, { settingsFile: 'settings' }]) {
      await assert.rejects(prepareLaneToolContext({ ...common, build: async () => partial }), {
        message: 'CC5_TOOL_CONTEXT_UNAVAILABLE',
      })
    }
  }
  await assert.rejects(prepareLaneToolContext({ ...common, async build() { throw new Error('failed') } }), /failed/)
  assert.equal(cleaned, 5)
  const prompt = await prepareLaneToolContext({ ...common, promptOnly: true, build: async () => ({}) })
  assert.deepEqual(prompt.env, {})
  assert.equal(prompt.profile.settingsPath, null)
  assert.equal(prompt.refreshBrokerHook, undefined)
  prompt.cleanup()
  const lane = await prepareLaneToolContext({
    ...common, build: async () => ({ mcpConfigFile: 'mcp', settingsFile: 'settings' }),
  })
  assert.equal(lane.profile.mcpConfigPath, 'mcp')
  assert.equal(lane.profile.settingsPath, 'settings')
  assert.equal(lane.profile.cwd, workspaceDir)
  assert.equal(lane.env.OPENCLAUDE_SESSION_KEY, 'desktop:test')
  assert.equal(lane.refreshBrokerHook, common.refreshBrokerHook)
  assert.equal(cleaned, 6)
  lane.cleanup()
  assert.equal(cleaned, 7)
})

test('invalid settings, corrupt manifest and missing required native tools block readiness and clean up', async t => {
  const { env, workspaceDir } = await fixture(t)
  for (const broken of ['settings', 'manifest', 'tools']) {
    let prepared = ''
    await assert.rejects(probeDesktopNativeContext({
      env, workspaceDir, disallowedTools: broken === 'tools' ? ['Write'] : [],
      async prepare(sessionDir) {
        prepared = sessionDir
        const mcpConfigPath = join(sessionDir, 'mcp-config.json')
        const settingsPath = join(sessionDir, 'settings.json')
        await writeFile(mcpConfigPath, broken === 'manifest' ? '{' : '{"mcpServers":{}}')
        await writeFile(settingsPath, broken === 'settings' ? '{}' : '{"cleanupPeriodDays":1}')
        return { mcpConfigPath, settingsPath }
      },
    }), failure)
    assert.ok(prepared)
    await assert.rejects(readdir(prepared), { code: 'ENOENT' })
    assert.deepEqual(await readdir(workspaceDir), [])
  }
})

test('remote tool lane env isolates assistant orchestrator and forwards eager MCP flags via standby bind', async t => {
  const { registerAssistantOrchestratorChecker } = await import('../engine/assistantOrchestratorHook.js')
  const { computeStandbyEnvOverrides } = await import('../execEnv/remoteToolHost.js')
  const { buildStandbyBaseEnv } = await import('../execEnv/remoteToolHostPool.js')
  const { workspaceDir } = await fixture(t)
  const orchKey = 'agent:main:webchat:dm:web-assistant-remote-1'
  const normalKey = 'agent:main:webchat:dm:web-normal-remote-1'
  registerAssistantOrchestratorChecker(key => key === orchKey)
  t.after(() => registerAssistantOrchestratorChecker(null))

  const baseCommon = {
    promptOnly: false,
    refreshMcpCaller() {},
    async refreshBrokerHook() {},
    revokeBrokerHook() {},
    cleanup() {},
    build: async () => ({ mcpConfigFile: '/tmp/mcp.json', settingsFile: '/tmp/settings.json' }),
  }
  const orchLane = await prepareLaneToolContext({
    ...baseCommon,
    opts: { config, agentId: 'main', agentBaseDir: workspaceDir, sessionKey: orchKey },
  })
  assert.equal(orchLane.env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, '1')
  assert.equal(orchLane.env.ENABLE_SEARCH_EXTRA_TOOLS, 'false')
  assert.equal(orchLane.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, '1')

  const overrides = computeStandbyEnvOverrides(buildStandbyBaseEnv({}), orchLane.env)
  assert.equal(overrides.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, '1')
  assert.equal(overrides.ENABLE_SEARCH_EXTRA_TOOLS, 'false')
  assert.equal(overrides.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, '1')

  const normalLane = await prepareLaneToolContext({
    ...baseCommon,
    opts: { config, agentId: 'main', agentBaseDir: workspaceDir, sessionKey: normalKey },
  })
  assert.equal(normalLane.env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR, undefined)
  assert.equal(normalLane.env.ENABLE_SEARCH_EXTRA_TOOLS, undefined)
})
