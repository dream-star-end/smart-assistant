/**
 * FINDINGS §7.5 step 2b (OCV5-468): the Gateway._handleHttpAfterCommercial if-chain became ordered
 * route tables (routes/preAuth|platform|system|appConfig|agents|workspaceApi.ts). Release gate
 * required by the 2b approval:
 *  - every table has the original routes in the original order;
 *  - over every route's sample paths and their near misses × 7 methods, the routes that match —
 *    across the whole chain, in order — are identical between the frozen original predicates
 *    (fixtures/legacyHttpDispatch.ts) and the tables;
 *  - every route is reached by a sample;
 *  - thin-dispatch routes call the same Gateway handler as the original branch;
 *  - server.ts dispatches each table at its original spot; the pre-auth table (local relays,
 *    project search, login) stays BEFORE the auth gate.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/httpRouteTables.test.ts
 */
import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AGENT_ROUTES } from '../routes/agents.js'
import { APP_CONFIG_ROUTES } from '../routes/appConfig.js'
import { ASSISTANT_ROUTES } from '../routes/assistant.js'
import { PLATFORM_ROUTES } from '../routes/platform.js'
import { PRE_AUTH_ROUTES } from '../routes/preAuth.js'
import { dispatchRoutes, type HttpRoute, matchingRouteIds } from '../routes/routeTable.js'
import { SYSTEM_ROUTES } from '../routes/system.js'
import { WORKSPACE_API_ROUTES, type WorkspaceApiRoutesIo } from '../routes/workspaceApi.js'
import { LEGACY_HTTP_DISPATCH, type LegacyGroup } from './fixtures/legacyHttpDispatch.js'

const here = dirname(fileURLToPath(import.meta.url))
// Preserve the frozen extraction baseline; specify later route additions independently.
const CURRENT_HTTP_DISPATCH: Record<string, LegacyGroup> = {
  ...LEGACY_HTTP_DISPATCH,
  PRE_AUTH_ROUTES: (() => {
    const base = LEGACY_HTTP_DISPATCH.PRE_AUTH_ROUTES
    const afterProjectSearch = base.routes.findIndex((r) => r.id === 'PROJECT_SEARCH_LOCAL_PATH') + 1
    const qmdEmbedLocalRoute = {
      id: 'QMD_EMBED_LOCAL_PATH',
      line: 0,
      calls: ['handleQmdEmbedLocal', 'sendJson', 'sendInternalError'],
      match: (_req: { method?: string }, url: URL) =>
        url.pathname === '/internal/v3/qmd-embed-local',
    }
    const memoryEmbedLocalRoute = {
      id: 'MEMORY_EMBED_LOCAL_PATH',
      line: 0,
      calls: ['memoryEmbedLocal', 'sendJson', 'sendInternalError'],
      match: (_req: { method?: string }, url: URL) =>
        url.pathname === '/internal/v3/memory-embed-local',
    }
    const memoryDecideLocalRoute = {
      id: 'MEMORY_DECIDE_LOCAL_PATH',
      line: 0,
      calls: ['memoryDecideLocal', 'sendJson', 'sendInternalError'],
      match: (_req: { method?: string }, url: URL) =>
        url.pathname === '/internal/v3/memory-decide-local',
    }
    const remoteSwarmRoute = {
      id: 'REMOTE_SWARM_LOCAL_PREFIX',
      line: 0,
      calls: ['handleRemoteSwarmLocal', 'sendInternalError'],
      match: (_req: { method?: string }, url: URL) =>
        url.pathname.startsWith('/internal/v3/remote-swarm/'),
    }
    const sessionBgInternalRoutes = [
      {
        id: 'POST /internal/sessions/:id/codex-ultra',
        line: 0,
        calls: ['handleInternalUltraConsent'],
        match: (req: { method?: string }, url: URL) =>
          /^\/internal\/sessions\/([^/]+)\/codex-ultra$/.test(url.pathname) && req.method === 'POST',
      },
      {
        id: 'GET /internal/sessions/:id/background-state',
        line: 0,
        calls: ['handleInternalSessionBackgroundState'],
        match: (req: { method?: string }, url: URL) =>
          /^\/internal\/sessions\/([^/]+)\/background-state$/.test(url.pathname) &&
          req.method === 'GET',
      },
      {
        id: 'POST /internal/sessions/:id/inflight-delegates/:jobId/cancel',
        line: 0,
        calls: ['handleInternalSessionDelegateCancel'],
        match: (req: { method?: string }, url: URL) =>
          /^\/internal\/sessions\/([^/]+)\/inflight-delegates\/([^/]+)\/cancel$/.test(
            url.pathname,
          ) && req.method === 'POST',
      },
      {
        id: 'POST /internal/sessions/:id/bg-commands/:jobId/cancel',
        line: 0,
        calls: ['handleInternalSessionBgCmdCancel'],
        match: (req: { method?: string }, url: URL) =>
          /^\/internal\/sessions\/([^/]+)\/bg-commands\/([^/]+)\/cancel$/.test(url.pathname) &&
          req.method === 'POST',
      },
    ]
    const toolBrokerLocalRoute = {
      id: 'TOOL_BROKER_LOCAL_PREFIX',
      line: 0,
      calls: ['handleToolBrokerLocal', 'sendInternalError'],
      match: (_req: { method?: string }, url: URL) =>
        url.pathname.startsWith('/internal/v3/tool-broker/'),
    }
    return {
      ...base,
      routes: [
        {
          id: 'SYSTEM_HELP_LOCAL',
          line: 0,
          calls: ['handleSystemHelp'],
          match: (_req: { method?: string }, url: URL) => url.pathname === '/api/internal/system-help',
        },
        ...base.routes.slice(0, afterProjectSearch),
        qmdEmbedLocalRoute,
        memoryEmbedLocalRoute,
        memoryDecideLocalRoute,
        remoteSwarmRoute,
        ...sessionBgInternalRoutes,
        toolBrokerLocalRoute,
        ...base.routes.slice(afterProjectSearch),
        {
          id: 'POST /api/assistant/cluster/webhooks/:hookId',
          line: 0,
          calls: ['rateLimiter', 'checkBridgeBypass', 'handleClusterWebhookIngress', 'sendJson', 'sendInternalError'],
          match: (req: { method?: string }, url: URL) =>
            req.method === 'POST' && /^\/api\/assistant\/cluster\/webhooks\/([a-zA-Z0-9_-]+)$/.test(url.pathname),
        },
      ],
      samples: [
        '/api/internal/system-help',
        '/internal/v3/qmd-embed-local',
        '/internal/v3/memory-embed-local',
        '/internal/v3/memory-decide-local',
        '/internal/v3/remote-swarm/swarm',
        '/internal/v3/remote-swarm/post_message',
        '/internal/sessions/web-sess-1/codex-ultra',
        '/internal/sessions/web-sess-1/background-state',
        '/internal/sessions/web-sess-1/inflight-delegates/dlgjob-abc/cancel',
        '/internal/sessions/web-sess-1/bg-commands/1234-ocb_1/cancel',
        '/internal/v3/tool-broker/invoke',
        '/internal/v3/tool-broker/hook-evaluate',
        '/internal/v3/tool-broker/mcp-execute',
        '/internal/v3/tool-broker/spill-read',
        '/api/assistant/cluster/webhooks/cwh_abc123def456',
        ...base.samples,
      ],
    }
  })(),
  PLATFORM_ROUTES: {
    ...LEGACY_HTTP_DISPATCH.PLATFORM_ROUTES,
    routes: [
      ...LEGACY_HTTP_DISPATCH.PLATFORM_ROUTES.routes,
      {
        id: 'INTERNAL /internal/office-preview',
        line: 0,
        calls: ['handleInternalOfficePreview'],
        match: (req: { method?: string }, url: URL) =>
          url.pathname === '/internal/office-preview' &&
          (req.method === 'GET' || req.method === 'POST'),
      },
      {
        id: 'GET /internal/office-preview/page',
        line: 0,
        calls: ['handleInternalOfficePreviewPage'],
        match: (req: { method?: string }, url: URL) =>
          url.pathname === '/internal/office-preview/page' && req.method === 'GET',
      },
      {
        id: 'POST /internal/swarm/command',
        line: 0,
        calls: ['handleInternalSwarmCommand'],
        match: (req: { method?: string }, url: URL) =>
          /^\/internal\/swarm\/command(?:\/([^/]+))?\/?$/.test(url.pathname) &&
          req.method === 'POST',
      },
      {
        id: 'POST /internal/v3/runtime-config-invalidate',
        line: 0,
        calls: ['checkInboundBypass', 'refreshRuntimeConfig', 'sendJson'],
        match: (req: { method?: string }, url: URL) =>
          url.pathname === '/internal/v3/runtime-config-invalidate' && req.method === 'POST',
      },
    ],
    samples: [
      ...LEGACY_HTTP_DISPATCH.PLATFORM_ROUTES.samples,
      '/internal/office-preview',
      '/internal/office-preview/page',
      '/internal/swarm/command',
      '/internal/swarm/command/sess-1',
      '/internal/v3/runtime-config-invalidate',
    ],
  },
  AGENT_ROUTES: (() => {
    const agents = LEGACY_HTTP_DISPATCH.AGENT_ROUTES
    const afterPersona = agents.routes.findIndex((r) => r.id === '/api/agents/:1/persona') + 1
    const liveBrowserRoutes = [
      {
        id: '/api/agents/:1/browser/live',
        line: 0,
        calls: ['handleLiveBrowserLive', 'sendInternalError'],
        match: (_req: { method?: string }, url: URL) =>
          /^\/api\/agents\/([a-zA-Z0-9_-]+)\/browser\/live$/.test(url.pathname),
      },
      {
        id: '/api/agents/:1/browser/action',
        line: 0,
        calls: ['handleLiveBrowserAction', 'sendInternalError'],
        match: (_req: { method?: string }, url: URL) =>
          /^\/api\/agents\/([a-zA-Z0-9_-]+)\/browser\/action$/.test(url.pathname),
      },
    ]
    const withBrowser = [
      ...agents.routes.slice(0, afterPersona),
      ...liveBrowserRoutes,
      ...agents.routes.slice(afterPersona),
    ]
    const at = withBrowser.findIndex((r) => r.id === '/api/agents/:1/memory/usage') + 1
    // OpenViking B1 façade view (gateway-only), right after memory/usage.
    const memoryContext = { id: '/api/agents/:1/memory/context', line: 0, calls: ['handleMemoryContext', 'sendInternalError'],
      match: (_req: { method?: string }, url: URL) => /^\/api\/agents\/([a-zA-Z0-9_-]+)\/memory\/context$/.test(url.pathname) }
    // OCV5-840: Context governance control-plane routes right after memory/context.
    const agentContextGovRoutes = [
      { id: '/api/agents/main/memory/media', line: 0, calls: ['handleMediaAlbum'],
        match: (_req: { method?: string }, url: URL) => url.pathname === '/api/agents/main/memory/media' },
      { id: '/api/agents/:1/memory/archive/restore', line: 0, calls: ['handleAgentMemoryArchiveRestore'],
        match: (_req: { method?: string }, url: URL) => /^\/api\/agents\/([a-zA-Z0-9_-]+)\/memory\/archive\/restore$/.test(url.pathname) },
      { id: '/api/agents/:1/memory/archive', line: 0, calls: ['handleAgentMemoryArchive'],
        match: (_req: { method?: string }, url: URL) => /^\/api\/agents\/([a-zA-Z0-9_-]+)\/memory\/archive$/.test(url.pathname) },
      { id: '/api/agents/:1/context-health', line: 0, calls: ['handleAgentContextHealth'],
        match: (_req: { method?: string }, url: URL) => /^\/api\/agents\/([a-zA-Z0-9_-]+)\/context-health$/.test(url.pathname) },
      { id: '/api/agents/:1/context-hygiene/run', line: 0, calls: ['handleAgentContextHygieneRun'],
        match: (_req: { method?: string }, url: URL) => /^\/api\/agents\/([a-zA-Z0-9_-]+)\/context-hygiene\/run$/.test(url.pathname) },
      { id: '/api/agents/:1/context-hygiene/history', line: 0, calls: ['handleAgentContextHygieneHistory'],
        match: (_req: { method?: string }, url: URL) => /^\/api\/agents\/([a-zA-Z0-9_-]+)\/context-hygiene\/history$/.test(url.pathname) },
    ]
    const withAgentGov = [...withBrowser.slice(0, at), memoryContext, ...agentContextGovRoutes, ...withBrowser.slice(at)]
    const beforeMemoryFile = withAgentGov.findIndex((r) => r.id === '/api/agents/:1/memory/files/:2')
    const batchDeleteRoute = {
      id: '/api/agents/:1/memory/files/batch-delete',
      line: 0,
      calls: ['handleAgentMemoryFilesBatchDelete'],
      match: (_req: { method?: string }, url: URL) =>
        /^\/api\/agents\/([a-zA-Z0-9_-]+)\/memory\/files\/batch-delete$/.test(url.pathname),
    }
    const withBatchDelete = [
      ...withAgentGov.slice(0, beforeMemoryFile),
      batchDeleteRoute,
      ...withAgentGov.slice(beforeMemoryFile),
    ]
    const afterSkills = withBatchDelete.findIndex((r) => r.id === '/api/skills') + 1
    const skillArchiveRoutes = [
      { id: '/api/skills/archive', line: 0, calls: ['handleSkillsArchiveList'],
        match: (_req: { method?: string }, url: URL) => url.pathname === '/api/skills/archive' },
      { id: '/api/skills/archive/restore', line: 0, calls: ['handleSkillsArchiveRestore'],
        match: (_req: { method?: string }, url: URL) => url.pathname === '/api/skills/archive/restore' },
      { id: '/api/skills/:1/archive', line: 0, calls: ['handleSkillArchiveItem'],
        match: (_req: { method?: string }, url: URL) => /^\/api\/skills\/([a-z0-9-]+)\/archive$/.test(url.pathname) },
    ]
    return {
      ...agents,
      routes: [...withBatchDelete.slice(0, afterSkills), ...skillArchiveRoutes, ...withBatchDelete.slice(afterSkills)],
      samples: [
        ...agents.samples,
        '/api/agents/a/browser/live',
        '/api/agents/aaa/browser/live',
        '/api/agents/a/browser/action',
        '/api/agents/aaa/browser/action',
        '/api/agents/a/memory/context',
        '/api/agents/aaa/memory/context',
        '/api/agents/main/memory/media',
        '/api/agents/a/memory/archive/restore',
        '/api/agents/a/memory/archive',
        '/api/agents/a/memory/files/batch-delete',
        '/api/agents/a/context-health',
        '/api/agents/a/context-hygiene/run',
        '/api/agents/a/context-hygiene/history',
        '/api/skills/archive',
        '/api/skills/archive/restore',
        '/api/skills/demo-skill/archive',
      ],
    }
  })(),
  WORKSPACE_API_ROUTES: (() => {
    const group = LEGACY_HTTP_DISPATCH.WORKSPACE_API_ROUTES
    const afterCronItem = group.routes.findIndex((r) => r.id === '/api/cron/:1') + 1
    const cronExtraRoutes = [
      {
        id: '/api/cron/:1/run',
        line: 0,
        calls: ['handleCronRun', 'sendInternalError'],
        match: (_req: { method?: string }, url: URL) =>
          /^\/api\/cron\/([a-zA-Z0-9_-]+)\/run$/.test(url.pathname),
      },
      {
        id: '/api/cron/:1/runs',
        line: 0,
        calls: ['handleCronRuns', 'sendInternalError'],
        match: (_req: { method?: string }, url: URL) =>
          /^\/api\/cron\/([a-zA-Z0-9_-]+)\/runs$/.test(url.pathname),
      },
    ]
    const withCronExtras = [
      ...group.routes.slice(0, afterCronItem),
      ...cronExtraRoutes,
      ...group.routes.slice(afterCronItem),
    ]
    const afterWebhooksGet = withCronExtras.findIndex((r) => r.id === 'GET /api/webhooks') + 1
    const webhookRoutes = [
      {
        id: 'POST /api/webhooks',
        line: 0,
        calls: ['_handleWebhooksApi', 'sendInternalError'],
        match: (req: { method?: string }, url: URL) =>
          url.pathname === '/api/webhooks' && req.method === 'POST',
      },
      {
        id: '/api/webhooks/:1/test',
        line: 0,
        calls: ['_handleWebhookTest', 'sendInternalError'],
        match: (_req: { method?: string }, url: URL) =>
          /^\/api\/webhooks\/([a-zA-Z0-9_-]+)\/test$/.test(url.pathname),
      },
      {
        id: 'GET /api/webhooks/:1/logs',
        line: 0,
        calls: ['webhookRouter', 'sendJson'],
        match: (req: { method?: string }, url: URL) =>
          req.method === 'GET' && /^\/api\/webhooks\/([a-zA-Z0-9_-]+)\/logs$/.test(url.pathname),
      },
    ]
    const withWebhooks = [
      ...withCronExtras.slice(0, afterWebhooksGet),
      ...webhookRoutes,
      ...withCronExtras.slice(afterWebhooksGet),
    ]
    const at = withWebhooks.findIndex((r) => r.id === 'POST /api/uploads')
    const hex = 'a'.repeat(32)
    const chunkRoutes = [
      { id: 'POST /api/uploads/init', line: 0, calls: ['handleChunkedUpload', 'sendInternalError'],
        match: (req: { method?: string }, url: URL) => url.pathname === '/api/uploads/init' && req.method === 'POST' },
      { id: 'PUT /api/uploads/:id/chunks/:index', line: 0, calls: ['handleChunkedUpload', 'sendInternalError'],
        match: (req: { method?: string }, url: URL) => req.method === 'PUT' && /^\/api\/uploads\/[a-f0-9]{32}\/chunks\/\d+$/.test(url.pathname) },
      { id: 'GET /api/uploads/:id', line: 0, calls: ['handleChunkedUpload', 'sendInternalError'],
        match: (req: { method?: string }, url: URL) => req.method === 'GET' && /^\/api\/uploads\/[a-f0-9]{32}$/.test(url.pathname) },
      { id: 'POST /api/uploads/:id/complete', line: 0, calls: ['handleChunkedUpload', 'sendInternalError'],
        match: (req: { method?: string }, url: URL) => req.method === 'POST' && /^\/api\/uploads\/[a-f0-9]{32}\/complete$/.test(url.pathname) },
    ]
    return {
      ...group,
      routes: [
        {
          id: '/api/codex-native',
          line: 0,
          calls: ['checkBridgeBypass', 'sendJson', 'handleCodexNative', 'sendInternalError'],
          match: (req: { method?: string }, url: URL) =>
            url.pathname === '/api/codex-native' && (req.method === 'GET' || req.method === 'POST'),
        },
        {
          id: '/api/skills/lifecycle/settings',
          line: 0,
          calls: ['checkBridgeBypass', 'sendJson', 'handleSkillLearning'],
          match: (req: { method?: string }, url: URL) =>
            url.pathname === '/api/skills/lifecycle/settings' && (req.method === 'GET' || req.method === 'POST'),
        },
        ...withWebhooks.slice(0, at), ...chunkRoutes, ...withWebhooks.slice(at),
      ],
      samples: [
        '/api/codex-native',
        '/api/skills/lifecycle/settings',
        '/api/cron/remind-1/run',
        '/api/cron/remind-1/runs',
        '/api/webhooks/gh-push/test',
        '/api/webhooks/gh-push/logs',
        '/api/uploads/init',
        `/api/uploads/${hex}/chunks/0`,
        `/api/uploads/${'b'.repeat(32)}`,
        `/api/uploads/${'c'.repeat(32)}/complete`,
        ...group.samples,
      ],
    }
  })(),
  ASSISTANT_ROUTES: (() => {
    const ids = [
      'GET /api/assistant/primary-session', 'POST /api/assistant/primary-session',
      'POST /api/assistant/inbox/mark-read',
      'GET /api/assistant/inflight', 'POST /api/assistant/dispatch',
      'POST /api/assistant/confirmations/:id/resolve',
      'POST /api/assistant/workers/:jobId/cancel',
      'POST /api/assistant/workers/:jobId/retry',
      'POST /api/assistant/workers/:jobId/steer',
      'GET /api/assistant/artifacts',
      'GET /api/assistant/artifacts/preview',
      'GET /api/assistant/office', 'PUT /api/assistant/office',
      'GET /api/assistant/cluster',
      'POST /api/assistant/cluster/seed',
      'POST /api/assistant/cluster/nodes',
      'PATCH /api/assistant/cluster/nodes/:id',
      'DELETE /api/assistant/cluster/nodes/:id',
      'POST /api/assistant/cluster/nodes/:id/wake',
      'POST /api/assistant/cluster/nodes/:id/steer',
      'POST /api/assistant/cluster/nodes/:id/webhook',
      'DELETE /api/assistant/cluster/nodes/:id/webhook',
      'POST /api/assistant/cluster/nodes/:id/webhook/test',
      'GET /api/assistant/cluster/nodes/:id/runs',
      'GET /api/assistant/cluster/nodes/:id/runs/:runId',
      'POST /api/assistant/cluster/edges',
      'PATCH /api/assistant/cluster/edges/:id',
      'DELETE /api/assistant/cluster/edges/:id',
      'POST /api/assistant/cluster/edges/:id/test',
      'POST /api/assistant/cluster/relayout',
      'POST /api/assistant/cluster/command',
      'GET /api/assistant/preferences', 'PUT /api/assistant/preferences',
      'POST /api/assistant/preferences/reset-learning',
      'GET /api/assistant/schedules',
      'PATCH /api/assistant/schedules/:id',
      'DELETE /api/assistant/schedules/:id',
      'GET /api/assistant/metrics',
      'GET /api/assistant/sessions',
      'GET /api/assistant/sessions/:id/peek', 'POST /api/assistant/sessions',
      'POST /api/assistant/sessions/:id/send-async', 'POST /api/assistant/sessions/:id/archive',
      'POST /api/assistant/sessions/:id/orchestrator-mode',
    ]
    return {
      lines: 'OCV5-1228',
      routes: ids.map(id => {
        const [method, path] = id.split(' ')
        const pattern = new RegExp(`^${path.replace(/:(id|jobId|runId)/g, '[a-zA-Z0-9_-]+')}$`)
        return { id, line: 0, calls: [], match: (req: { method?: string }, url: URL) =>
          req.method === method && pattern.test(url.pathname) }
      }),
      samples: ids.map(id =>
        id.split(' ')[1].replace(':id', 'web-test-1').replace(':jobId', 'dlgjob-abc').replace(':runId', 'latest'),
      ),
    }
  })(),
}
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

// Original chain order (the client-session block between SYSTEM and APP_CONFIG was already a module).
// biome-ignore lint/suspicious/noExplicitAny: tables have different io types; only match() is used here
const TABLES: [string, readonly HttpRoute<any>[]][] = [
  ['PRE_AUTH_ROUTES', PRE_AUTH_ROUTES],
  ['PLATFORM_ROUTES', PLATFORM_ROUTES],
  ['SYSTEM_ROUTES', SYSTEM_ROUTES],
  ['APP_CONFIG_ROUTES', APP_CONFIG_ROUTES],
  ['AGENT_ROUTES', AGENT_ROUTES],
  ['WORKSPACE_API_ROUTES', WORKSPACE_API_ROUTES],
  ['ASSISTANT_ROUTES', ASSISTANT_ROUTES],
]

const reqOf = (method: string) => ({ method, headers: {} }) as IncomingMessage

function corpus(): string[] {
  const out = new Set<string>([
    '/',
    '/api',
    '/api/',
    '/v1',
    '/internal',
    '/internal/v3/',
    '/healthz/',
    '/metricsx',
  ])
  for (const group of Object.values(CURRENT_HTTP_DISPATCH)) {
    for (const s of group.samples) {
      out.add(s)
      out.add(`${s}/`)
      out.add(`${s}/extra`)
      out.add(`${s}.json`)
      out.add(s.toUpperCase())
      out.add(s.replace(/\/[^/]*$/, '/'))
      out.add(s.replace(/\/[^/]*$/, '/bad%20value'))
      out.add(s.replace(/^\/api\//, '/api/v1/'))
    }
  }
  return [...out]
}

describe('route tables ≡ original if-chain', () => {
  it('Codex management requires both a verified bridge and a master-only owner projection', () => {
    const url = new URL('/api/codex-native', 'http://gateway.test')
    for (const [trusted, marker] of [[false, true], [true, false], [false, false]]) {
      for (const method of ['GET', 'POST']) {
        const req = reqOf(method)
        if (marker) req.headers['x-openclaude-codex-native'] = 'selfhost'
        const statuses: number[] = []
        const io = {
          checkBridgeBypass: () => trusted,
          sendJson: (_res: ServerResponse, code: number) => statuses.push(code),
        } as unknown as WorkspaceApiRoutesIo
        assert.equal(dispatchRoutes(WORKSPACE_API_ROUTES, io, req, {} as ServerResponse, url), true)
        assert.deepEqual(statuses, [403])
      }
    }
  })

  it('dispatches only verified native requests, once per request, and forwards async errors', async () => {
    const url = new URL('/api/codex-native', 'http://gateway.test')
    for (const method of ['GET', 'POST']) {
      const req = reqOf(method)
      const res = {} as ServerResponse
      const failure = new Error('native adapter unavailable')
      req.headers['x-openclaude-codex-native'] = 'selfhost'
      const seen: unknown[] = []
      const io = {
        checkBridgeBypass: () => true,
        handleCodexNative: async (request: IncomingMessage, response: ServerResponse) => {
          seen.push(request, response)
          if (method === 'POST') throw failure
        },
        sendInternalError: (response: ServerResponse, err: unknown) => seen.push(response, err),
      } as unknown as WorkspaceApiRoutesIo
      assert.equal(dispatchRoutes(WORKSPACE_API_ROUTES, io, req, res, url), true)
      await Promise.resolve()
      assert.deepEqual(seen, method === 'POST' ? [req, res, res, failure] : [req, res])
    }
  })

  it('fixture covers exactly these tables, in chain order', () => {
    assert.deepEqual(
      Object.keys(CURRENT_HTTP_DISPATCH),
      TABLES.map(([name]) => name),
    )
  })

  for (const [name, table] of TABLES) {
    it(`${name}: same routes, same order`, () => {
      assert.deepEqual(
        table.map((r) => r.id),
        CURRENT_HTTP_DISPATCH[name].routes.map((r) => r.id),
      )
    })
  }

  it('every path × method matches the same routes, in the same order, across the whole chain', () => {
    let compared = 0
    for (const path of corpus()) {
      const url = new URL(path, 'http://gateway.test')
      for (const method of METHODS) {
        const req = reqOf(method)
        const legacy = TABLES.flatMap(([name]) =>
          CURRENT_HTTP_DISPATCH[name].routes
            .filter((r) => r.match(req, url))
            .map((r) => `${name}:${r.id}`),
        )
        const next = TABLES.flatMap(([name, table]) =>
          matchingRouteIds(table, req, url).map((id) => `${name}:${id}`),
        )
        assert.deepEqual(next, legacy, `${method} ${path}`)
        compared++
      }
    }
    assert.ok(compared > 3000, `corpus too small: ${compared}`)
  })

  it('every route is reached by a sample', () => {
    const unreached: string[] = []
    for (const [name, table] of TABLES) {
      const hit = new Set<string>()
      for (const path of CURRENT_HTTP_DISPATCH[name].samples) {
        const url = new URL(path, 'http://gateway.test')
        for (const method of METHODS)
          for (const id of matchingRouteIds(table, reqOf(method), url)) hit.add(id)
      }
      for (const r of table) if (!hit.has(r.id)) unreached.push(`${name}:${r.id}`)
    }
    assert.deepEqual(unreached, [])
  })
})

/** io whose methods record calls and resolve; used for routes that only forward to one handler. */
function recordingIo() {
  const calls: string[] = []
  const io = new Proxy(
    {},
    {
      get:
        (_t, name: string) =>
        (..._args: unknown[]) => {
          calls.push(name)
          return name === 'sendInternalError' ? undefined : Promise.resolve()
        },
    },
  )
  return { io, calls }
}

describe('thin-dispatch routes call the original handler', () => {
  for (const [name, table] of TABLES) {
    const legacy = CURRENT_HTTP_DISPATCH[name]
    // routes whose original branch only did `this.handler(...).catch((err) => this.sendInternalError(res, err))`
    const thin = legacy.routes.filter(
      (r) =>
        r.calls.length === 2 &&
        r.calls[1] === 'sendInternalError' &&
        r.calls[0] !== 'sendInternalError',
    )
    if (!thin.length) continue
    it(`${name}: ${thin.length} routes`, () => {
      for (const r of thin) {
        const sample = legacy.samples.find((s) =>
          METHODS.some((m) => r.match(reqOf(m), new URL(s, 'http://gateway.test'))),
        )
        assert.ok(sample, `no sample for ${r.id}`)
        const url = new URL(sample, 'http://gateway.test')
        const method = METHODS.find((m) => r.match(reqOf(m), url)) as string
        // the first matching route for this request must be r itself (otherwise another route wins)
        const first = legacy.routes.find((x) => x.match(reqOf(method), url))
        if (first?.id !== r.id) continue
        const { io, calls } = recordingIo()
        assert.equal(
          dispatchRoutes(table, io, reqOf(method), {} as ServerResponse, url),
          true,
          r.id,
        )
        assert.deepEqual(calls, [r.calls[0]], `${r.id}: ${calls.join(',')}`)
      }
    })
  }
})

describe('server.ts wiring', () => {
  // The HTTP entry (handleHttp / _handleHttpAfterCommercial) moved to gatewayHttp.ts (OCV5-493).
  const src = readFileSync(join(here, '../gatewayHttp.ts'), 'utf8')
  const at = (s: string) => {
    const i = src.indexOf(s)
    assert.ok(i > 0, `missing: ${s}`)
    return i
  }
  it('tables are dispatched in the original chain order; pre-auth before the auth gate', () => {
    const order = [
      at('if (dispatchRoutes(PRE_AUTH_ROUTES, this.preAuthRoutesIo, req, res, url)) return'),
      at('const needsAuth ='),
      at('this.checkHttpAuth(req)'),
      at('if (dispatchRoutes(PLATFORM_ROUTES, this.platformRoutesIo, req, res, url)) return'),
      at('if (dispatchRoutes(SYSTEM_ROUTES, this.systemRoutesIo, req, res, url)) return'),
      at('if (handleClientSessionsHttp(this.clientSessionsIo, req, res, url)) return'),
      at('if (dispatchRoutes(APP_CONFIG_ROUTES, this.appConfigRoutesIo, req, res, url)) return'),
      at('if (dispatchRoutes(AGENT_ROUTES, this.agentRoutesIo, req, res, url)) return'),
      at(
        'if (dispatchRoutes(WORKSPACE_API_ROUTES, this.workspaceApiRoutesIo, req, res, url)) return',
      ),
      at('if (dispatchRoutes(ASSISTANT_ROUTES, this.assistantRoutesIo, req, res, url)) return'),
      at("if (this.deps.staticMode === 'spa'"),
    ]
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    )
  })
})
