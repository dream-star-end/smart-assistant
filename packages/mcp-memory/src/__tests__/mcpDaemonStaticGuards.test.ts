/**
 * OCV5-1153 static guards for the shared-daemon design.
 *
 *  1. The per-connection server module may not read `process.env` or hold
 *     module-level mutable state — everything must flow through McpSessionContext.
 *  2. The thin proxy and its two helper modules may only import node builtins
 *     (+ each other): that is what keeps a proxy at ~12–15 MiB instead of a full
 *     Node + MCP SDK + @openclaude/storage instance.
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/mcpDaemonStaticGuards.test.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createMcpSessionContext } from '../sessionContext.js'

const src = (name: string) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), 'utf8')

/** Strip block/line comments so the guards only look at code. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const SERVER_FILES = [
  'memoryServer.ts',
  'memoryServerSession.ts',
  'memoryServerSkills.ts',
  'memoryServerDelegate.ts',
  'memoryServerReminders.ts',
  'localCliSession.ts',
]

describe('memoryServer*.ts is session-pure', () => {
  const body = SERVER_FILES.map((f) => code(src(f))).join('\n')

  test('no process.env reads', () => {
    assert.doesNotMatch(body, /process\.env/)
  })

  test('no module-level mutable state (let/var at column 0)', () => {
    assert.doesNotMatch(body, /^(let|var) /m)
  })

  test('every gateway helper is called with the connection env', () => {
    for (const fn of ['gatewayBaseUrl', 'gatewayDelegateHeaders', 'readGatewayToken', 'resolveCursorFastWaitMs', 'resolveDelegateMcpBudgetMs', 'shouldListProjectSearch', 'isRemoteSwarmEnabled']) {
      for (const m of body.matchAll(new RegExp(`\\b${fn}\\(([^)]*)\\)`, 'g'))) {
        if (m.index !== undefined && /(function|import)\s+$/.test(body.slice(Math.max(0, m.index - 12), m.index))) continue
        assert.match(m[1] ?? '', /s\.ctx\.env/, `${fn}(${m[1]}) must receive s.ctx.env`)
      }
    }
  })
})

describe('proxy dependency diet', () => {
  for (const file of ['stdioProxy.ts', 'stdioProxyEntry.ts', 'daemonProtocol.ts', 'sessionContext.ts']) {
    test(`${file} imports only node builtins and sibling helpers`, () => {
      const imports = [...src(file).matchAll(/^\s*(?:import|export)[^'"\n]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]!)
      for (const spec of imports) {
        assert.ok(
          spec.startsWith('node:') || /^\.\/(daemonProtocol|sessionContext|stdioProxy)\.js$/.test(spec),
          `${file} must stay dependency-free, found import '${spec}'`,
        )
      }
    })
  }
})

describe('McpSessionContext', () => {
  test('snapshot is frozen and independent of later env mutation', () => {
    const env: NodeJS.ProcessEnv = { OPENCLAUDE_AGENT_ID: 'x', OPENCLAUDE_SESSION_KEY: 'k', OPENCLAUDE_DELEGATION_DEPTH: '3' }
    const ctx = createMcpSessionContext(env, '/work')
    env.OPENCLAUDE_AGENT_ID = 'mutated'
    assert.equal(ctx.agentId, 'x')
    assert.equal(ctx.env.OPENCLAUDE_AGENT_ID, 'x')
    assert.equal(ctx.delegationDepth, 3)
    assert.equal(ctx.cwd, '/work')
    assert.throws(() => {
      ;(ctx.env as NodeJS.ProcessEnv).OPENCLAUDE_AGENT_ID = 'y'
    }, TypeError)
  })

  test('defaults mirror the legacy per-process constants', () => {
    const ctx = createMcpSessionContext({}, '/')
    assert.equal(ctx.agentId, 'main')
    assert.equal(ctx.gatewayPort, '18789')
    assert.equal(ctx.delegationDepth, 0)
    assert.equal(ctx.engineId, '')
    assert.equal(ctx.advisorReadOnly, false)
    assert.equal(ctx.skillEvalMode, false)
    assert.equal(ctx.skillTrainRunId, '')
  })
})
