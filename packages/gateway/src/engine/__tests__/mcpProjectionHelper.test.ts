import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { McpServerConfig, OpenClaudeConfig } from '@openclaude/storage'

import { buildCodexLaunchOverrides } from '../../codexLaunchOverrides.js'
import { buildAntigravityProjectionFingerprint } from '../antigravity/projectionReuse.js'
import { cleanupAntigravityLaunch, projectAntigravityPlatform } from '../antigravityPlatform.js'
import {
  projectedMcpServersFingerprint,
  resolveProjectedMcpServers,
  toCodexMcpServerKey,
} from '../mcpProjectionHelper.js'
import { projectPiPlatform } from '../../session/piPlatform.js'

function sampleConfig(overrides: Partial<OpenClaudeConfig> = {}): Pick<
  OpenClaudeConfig,
  'mcpServers' | 'toolsets' | 'defaults' | 'provider'
> {
  return {
    defaults: {
      model: 'deepseek-v4-flash',
      permissionMode: 'bypassPermissions',
      toolsets: ['core'],
    },
    toolsets: {
      core: ['codebase-memory', 'context7'],
      browser: ['chrome-devtools'],
      extra: ['docs-http'],
    },
    mcpServers: [
      {
        id: 'codebase-memory',
        type: 'stdio',
        command: 'oc-codebase-memory-mcp',
        args: [],
        enabled: true,
        tools: ['search_graph'],
      },
      {
        id: 'context7',
        type: 'stdio',
        command: 'context7-mcp',
        args: [],
        enabled: true,
        tools: ['resolve-library-id', 'get-library-docs'],
      },
      {
        id: 'chrome-devtools',
        type: 'stdio',
        command: 'oc-chrome-devtools-mcp',
        args: [],
        enabled: true,
        tools: ['list_console_messages'],
      },
      {
        id: 'docs-http',
        type: 'http',
        url: 'https://mcp.example.test/mcp',
        headers: { 'X-Client': 'openclaude' },
        enabled: true,
      },
    ],
    ...overrides,
  }
}

async function withTempHome(fn: (home: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-proj-'))
  const prevHome = process.env.OPENCLAUDE_HOME
  process.env.OPENCLAUDE_HOME = dir
  try {
    await fn(dir)
  } finally {
    if (prevHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
    else process.env.OPENCLAUDE_HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('mcpProjectionHelper', () => {
  it('filters global mcpServers by agentToolsets and falls back to defaults.toolsets', () => {
    const config = sampleConfig()

    const defaultCore = resolveProjectedMcpServers({ config })
    assert.deepEqual(
      defaultCore.map((s) => s.id),
      ['codebase-memory', 'context7'],
    )

    const withBrowser = resolveProjectedMcpServers({
      config,
      agentToolsets: ['core', 'browser'],
    })
    assert.deepEqual(
      withBrowser.map((s) => s.id),
      ['codebase-memory', 'context7', 'chrome-devtools'],
    )

    const withHttp = resolveProjectedMcpServers({
      config,
      agentToolsets: ['extra'],
    })
    assert.equal(withHttp.length, 1)
    assert.equal(withHttp[0]?.type, 'http')
    if (withHttp[0]?.type === 'http') {
      assert.equal(withHttp[0].url, 'https://mcp.example.test/mcp')
      assert.deepEqual(withHttp[0].headers, { 'X-Client': 'openclaude' })
    }
  })

  it('respects provider scoping and allows agentMcpServers to override and bypass toolsets', () => {
    const config = sampleConfig({
      toolsets: { core: ['codebase-memory', 'minimax-only'] },
      mcpServers: [
        { id: 'codebase-memory', command: 'oc-codebase-memory-mcp', args: [] },
        { id: 'minimax-only', command: 'mmx-mcp', provider: 'minimax' },
      ],
    })

    const nonMinimax = resolveProjectedMcpServers({
      config,
      effectiveProvider: 'antigravity',
      agentToolsets: ['core'],
      agentMcpServers: [
        { id: 'codebase-memory', command: '/custom/cbm', args: ['--fast'] },
        { id: 'agent-private', command: 'private-mcp', env: { FOO: 'bar' } },
      ],
      stdioBaseEnv: { OPENCLAUDE_AGENT_ID: 'coder', FOO: 'base' },
    })

    assert.deepEqual(
      nonMinimax.map((s) => s.id),
      ['codebase-memory', 'agent-private'],
    )
    const overridden = nonMinimax[0]
    assert.equal(overridden?.type, 'stdio')
    if (overridden?.type === 'stdio') {
      assert.equal(overridden.command, '/custom/cbm')
      assert.deepEqual(overridden.args, ['--fast'])
      assert.equal(overridden.env.OPENCLAUDE_AGENT_ID, 'coder')
    }
    const priv = nonMinimax[1]
    assert.equal(priv?.type, 'stdio')
    if (priv?.type === 'stdio') {
      assert.equal(priv.env.FOO, 'bar')
      assert.equal(priv.env.OPENCLAUDE_AGENT_ID, 'coder')
    }
  })

  it('defensively filters illegal commands, reserved IDs, invalid URLs, disabled and duplicate servers', () => {
    const dirty: McpServerConfig[] = [
      { id: 'openclaude-memory', command: 'hijack' },
      { id: 'openclaude_memory', command: 'hijack2' },
      { id: 'openclaude-remote-mcp', command: 'hijack3' },
      { id: 'bad id with space', command: 'ok' },
      { id: 'bad-empty-cmd', command: '   ' },
      { id: 'bad-dash-cmd', command: '--evil' },
      { id: 'bad-newline-cmd', command: 'foo\nbar' },
      { id: 'bad-null-arg', command: 'ok', args: ['a\0b'] },
      { id: 'bad-http-scheme', type: 'http', url: 'file:///etc/passwd' },
      { id: 'bad-http-empty', type: 'sse', url: '' },
      { id: 'disabled-srv', command: 'ok', enabled: false },
      { id: 'good-srv', command: 'first-cmd', args: ['1'] },
      { id: 'good-srv', command: 'duplicate-cmd', args: ['2'] },
    ]
    const result = resolveProjectedMcpServers({
      config: { mcpServers: dirty },
    })
    assert.equal(result.length, 1)
    assert.equal(result[0]?.id, 'good-srv')
    if (result[0]?.type === 'stdio') {
      assert.equal(result[0].command, 'first-cmd')
    }
  })

  it('returns empty list on readOnly, assistantOrchestrator, or hermeticNoTools turns', () => {
    const config = sampleConfig()
    assert.deepEqual(resolveProjectedMcpServers({ config, readOnly: true }), [])
    assert.deepEqual(resolveProjectedMcpServers({ config, assistantOrchestrator: true }), [])
    assert.deepEqual(resolveProjectedMcpServers({ config, hermeticNoTools: true }), [])
  })

  it('normalizes Codex TOML keys and produces stable fingerprints', () => {
    assert.equal(toCodexMcpServerKey('codebase-memory'), 'codebase_memory')
    assert.equal(toCodexMcpServerKey('chrome-devtools'), 'chrome_devtools')
    assert.equal(toCodexMcpServerKey('my.srv-1'), 'my_srv_1')

    const a = projectedMcpServersFingerprint(
      resolveProjectedMcpServers({ config: sampleConfig(), agentToolsets: ['core'] }),
    )
    const b = projectedMcpServersFingerprint(
      resolveProjectedMcpServers({ config: sampleConfig(), agentToolsets: ['core', 'browser'] }),
    )
    assert.ok(a.length === 16)
    assert.notEqual(a, b)
  })
})

describe('unified local engine MCP projections', () => {
  it('Antigravity projects configured stdio/http MCPs by toolset, injects agent env, and suppresses on readOnly', async () => {
    await withTempHome((home) => {
      const config = sampleConfig()
      const baseCred = {
        accessToken: 'tok-agy',
        accessTokenExpiresAt: '2026-12-31T00:00:00Z',
      }
      const coreProj = projectAntigravityPlatform({
        credential: baseCred,
        agentId: 'main',
        sessionKey: 'agent:main:webchat:dm:mcp-proj-core',
        gatewayPort: 18789,
        gatewayToken: '',
        delegationDepth: 0,
        hostBin: null,
        brokerHook: null,
        config,
        agentToolsets: ['core'],
      })
      const browserProj = projectAntigravityPlatform({
        credential: baseCred,
        agentId: 'frontend-site-builder',
        sessionKey: 'agent:frontend-site-builder:webchat:dm:mcp-proj-browser',
        gatewayPort: 18789,
        gatewayToken: '',
        delegationDepth: 0,
        hostBin: null,
        brokerHook: null,
        config,
        agentToolsets: ['core', 'browser', 'extra'],
      })
      const roProj = projectAntigravityPlatform({
        credential: baseCred,
        agentId: 'main',
        sessionKey: 'agent:main:webchat:dm:mcp-proj-ro',
        gatewayPort: 18789,
        gatewayToken: '',
        delegationDepth: 0,
        hostBin: null,
        brokerHook: null,
        readOnly: true,
        config,
        agentToolsets: ['core', 'browser'],
      })
      try {
        const coreCfg = JSON.parse(
          readFileSync(join(coreProj.launchHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
        ) as { mcpServers: Record<string, any> }
        assert.deepEqual(Object.keys(coreCfg.mcpServers).sort(), ['codebase-memory', 'context7'])
        assert.equal(coreCfg.mcpServers['codebase-memory'].command, 'oc-codebase-memory-mcp')
        assert.equal(coreCfg.mcpServers['codebase-memory'].env.OPENCLAUDE_AGENT_ID, 'main')
        assert.equal(coreCfg.mcpServers['codebase-memory'].env.OPENCLAUDE_HOME, home)

        const browserCfg = JSON.parse(
          readFileSync(join(browserProj.launchHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
        ) as { mcpServers: Record<string, any> }
        assert.deepEqual(Object.keys(browserCfg.mcpServers).sort(), [
          'chrome-devtools',
          'codebase-memory',
          'context7',
          'docs-http',
        ])
        assert.equal(browserCfg.mcpServers['chrome-devtools'].command, 'oc-chrome-devtools-mcp')
        assert.equal(
          browserCfg.mcpServers['chrome-devtools'].env.OPENCLAUDE_AGENT_ID,
          'frontend-site-builder',
        )
        assert.equal(browserCfg.mcpServers['docs-http'].url, 'https://mcp.example.test/mcp')

        const roCfg = JSON.parse(
          readFileSync(join(roProj.launchHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
        ) as { mcpServers: Record<string, any> }
        assert.deepEqual(Object.keys(roCfg.mcpServers), [])

        const fpCore = buildAntigravityProjectionFingerprint({
          agentId: 'main',
          sessionKey: 'agent:main:webchat:dm:fp',
          gatewayPort: 18789,
          gatewayToken: '',
          delegationDepth: 0,
          hostBin: null,
          brokerHook: null,
          config,
          agentToolsets: ['core'],
        })
        const fpBrowser = buildAntigravityProjectionFingerprint({
          agentId: 'main',
          sessionKey: 'agent:main:webchat:dm:fp',
          gatewayPort: 18789,
          gatewayToken: '',
          delegationDepth: 0,
          hostBin: null,
          brokerHook: null,
          config,
          agentToolsets: ['core', 'browser'],
        })
        assert.notEqual(fpCore, fpBrowser)
      } finally {
        cleanupAntigravityLaunch(coreProj)
        cleanupAntigravityLaunch(browserProj)
        cleanupAntigravityLaunch(roProj)
      }
    })
  })

  it('Codex projects configured MCP servers as -c mcp_servers.<key>.* overrides and suppresses on readOnly', async () => {
    await withTempHome(async (home) => {
      const sessionDir = mkdtempSync(join(home, 'codex-sess-'))
      const config = sampleConfig()
      const res = await buildCodexLaunchOverrides({
        agentId: 'qa-automation-engineer',
        sessionKey: 'agent:qa-automation-engineer:webchat:dm:codex-mcp',
        provider: 'codex-native',
        model: 'gpt-6.3-astra',
        sessionDir,
        gatewayPort: 18789,
        gatewayToken: 'gw-tok',
        openclaudeHome: home,
        config,
        agentToolsets: ['core', 'browser', 'extra'],
        agentMcpServers: [
          // Collision test: foo-bar and foo_bar normalize to the same Codex TOML key `foo_bar`.
          { id: 'foo-bar', command: 'first-foo' },
          { id: 'foo_bar', command: 'second-foo' },
        ],
      })

      assert.ok(res.argvOverrides[1]?.startsWith('model_instructions_file='))
      const joined = res.argvOverrides.join('\n')
      assert.match(joined, /mcp_servers\.codebase_memory\.command="oc-codebase-memory-mcp"/)
      assert.match(joined, /mcp_servers\.context7\.command="context7-mcp"/)
      assert.match(joined, /mcp_servers\.chrome_devtools\.command="oc-chrome-devtools-mcp"/)
      assert.match(joined, /mcp_servers\.chrome_devtools\.env=\{.*"OPENCLAUDE_AGENT_ID"="qa-automation-engineer"/)
      assert.match(joined, /mcp_servers\.docs_http\.url="https:\/\/mcp\.example\.test\/mcp"/)
      assert.match(joined, /mcp_servers\.docs_http\.http_headers=\{"X-Client"="openclaude"\}/)
      assert.match(joined, /mcp_servers\.foo_bar\.command="first-foo"/)
      assert.doesNotMatch(joined, /second-foo/)

      const roRes = await buildCodexLaunchOverrides({
        agentId: 'qa-automation-engineer',
        sessionKey: 'agent:qa-automation-engineer:webchat:dm:codex-mcp-ro',
        provider: 'codex-native',
        model: 'gpt-6.3-astra',
        sessionDir,
        gatewayPort: 18789,
        gatewayToken: 'gw-tok',
        openclaudeHome: home,
        readOnly: true,
        config,
        agentToolsets: ['core', 'browser'],
      })
      const roJoined = roRes.argvOverrides.join('\n')
      assert.doesNotMatch(roJoined, /mcp_servers\.codebase_memory/)
      assert.doesNotMatch(roJoined, /mcp_servers\.chrome_devtools/)
    })
  })

  it('Pi projects configured stdio/http MCP servers into mcp.json by toolset and suppresses for assistantOrchestrator', async () => {
    await withTempHome((home) => {
      const config = sampleConfig()
      const proj = projectPiPlatform({
        sessionKey: 'agent:frontend-site-builder:webchat:dm:pi-mcp',
        agentId: 'frontend-site-builder',
        gatewayPort: 18789,
        gatewayToken: '',
        delegationDepth: 0,
        openClaudeHome: home,
        config,
        agentToolsets: ['core', 'browser', 'extra'],
      })
      const orchProj = projectPiPlatform({
        sessionKey: 'agent:main:webchat:dm:pi-mcp-orch',
        agentId: 'main',
        gatewayPort: 18789,
        gatewayToken: '',
        delegationDepth: 0,
        openClaudeHome: home,
        assistantOrchestrator: true,
        config,
        agentToolsets: ['core', 'browser'],
      })
      try {
        const mcp = JSON.parse(readFileSync(join(proj.launchAgentDir, 'mcp.json'), 'utf8')) as {
          mcpServers: Record<string, any>
        }
        assert.deepEqual(Object.keys(mcp.mcpServers).sort(), [
          'chrome-devtools',
          'codebase-memory',
          'context7',
          'docs-http',
        ])
        assert.equal(mcp.mcpServers['codebase-memory'].command, 'oc-codebase-memory-mcp')
        assert.equal(mcp.mcpServers['chrome-devtools'].command, 'oc-chrome-devtools-mcp')
        assert.equal(
          mcp.mcpServers['chrome-devtools'].env.OPENCLAUDE_AGENT_ID,
          'frontend-site-builder',
        )
        assert.equal(mcp.mcpServers['docs-http'].type, 'http')
        assert.equal(mcp.mcpServers['docs-http'].url, 'https://mcp.example.test/mcp')

        const orchMcp = JSON.parse(
          readFileSync(join(orchProj.launchAgentDir, 'mcp.json'), 'utf8'),
        ) as { mcpServers: Record<string, any> }
        assert.deepEqual(Object.keys(orchMcp.mcpServers), [])
      } finally {
        proj.cleanup()
        orchProj.cleanup()
      }
    })
  })
})
