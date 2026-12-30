import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Value } from '@sinclair/typebox/value'

import {
  AuthLoginRequestSchema,
  AuthLoginResponseSchema,
  AuthLogoutResponseSchema,
  AuthMeResponseSchema,
  AuthRefreshResponseSchema,
  BillingSubscriptionMeResponseSchema,
  BillingSubscriptionPlansResponseSchema,
  BillingUsageResponseSchema,
  ChatProjectResponseSchema,
  CreateChatProjectRequestSchema,
  DeleteChatProjectResponseSchema,
  DeleteSessionResponseSchema,
  ListChatProjectsResponseSchema,
  PatchChatProjectRequestSchema,
  PatchSessionRequestSchema,
  PatchSessionResponseSchema,
  PatchSiteRequestSchema,
  PatchSiteResponseSchema,
  RestoreChatProjectResponseSchema,
  SessionDetailResponseSchema,
  HTTP_REST_CONTRACTS,
  HTTP_REST_CONTRACT_DOMAINS,
  ListPendingDecisionsResponseSchema,
  PublicModelsResponseSchema,
  PutSessionRequestSchema,
  PutSessionResponseSchema,
  ResolvePendingDecisionRequestSchema,
  ResolvePendingDecisionResponseSchema,
  SessionListResponseSchema,
  SiteDetailResponseSchema,
  SitesSummaryResponseSchema,
  serializeRestContractSnapshot,
} from '../httpContracts.js'

describe('httpContracts: 5 core REST domain schemas', () => {
  it('1. sessions: validates GET /api/sessions/list & PUT /api/sessions/:id payloads and rejects malformed payloads', () => {
    const validList = {
      sessions: [
        {
          id: 'sess-001',
          agentId: 'main',
          title: 'Governance Wave 2',
          pinned: true,
          createdAt: 1763800000000,
          lastAt: 1763800123000,
          messageCount: 12,
          updatedAt: 1763800123000,
          modelId: 'gpt-6.2-astra',
          projectId: null,
          runState: 'idle',
          lastOutcome: 'completed',
          lastErrorCode: null,
          archived: false,
          unread: false,
          lastMessagePreview: 'Done.',
        },
      ],
      nextCursor: 1763799000000,
    }
    assert.equal(Value.Check(SessionListResponseSchema, validList), true)

    // Bad payload: invalid runState enum & negative messageCount
    assert.equal(
      Value.Check(SessionListResponseSchema, {
        sessions: [{ ...validList.sessions[0], runState: 'paused' }],
      }),
      false,
    )
    assert.equal(
      Value.Check(SessionListResponseSchema, {
        sessions: [{ ...validList.sessions[0], messageCount: -1 }],
      }),
      false,
    )
    // Missing required `id`
    const { id: _omitted, ...missingId } = validList.sessions[0]!
    assert.equal(Value.Check(SessionListResponseSchema, { sessions: [missingId] }), false)
    // executionDeviceId：省略 = 云端（validList 已覆盖）；null / 桌面设备 id 都合法，非字符串拒绝
    const deviceId = '0b3f6a52-9d1e-4c7a-8f21-5e6d7c8b9a01'
    assert.equal(
      Value.Check(SessionListResponseSchema, { sessions: [{ ...validList.sessions[0], executionDeviceId: deviceId }] }),
      true,
    )
    assert.equal(
      Value.Check(SessionListResponseSchema, { sessions: [{ ...validList.sessions[0], executionDeviceId: null }] }),
      true,
    )
    assert.equal(
      Value.Check(SessionListResponseSchema, { sessions: [{ ...validList.sessions[0], executionDeviceId: 42 }] }),
      false,
    )

    // PUT /api/sessions/:id request & both real 200 response variants (clientSessions.ts:1085-1117)
    assert.equal(
      Value.Check(PutSessionRequestSchema, {
        title: 'Updated title',
        pinned: false,
        modelId: 'gpt-6.2-astra',
        _baseSyncedAt: 1763800123000,
      }),
      true,
    )
    assert.equal(Value.Check(PutSessionRequestSchema, { pinned: 'yes' }), false)
    assert.equal(
      Value.Check(PutSessionResponseSchema, { ok: true, applied: true, updatedAt: 1763800200000 }),
      true,
    )
    assert.equal(
      Value.Check(PutSessionResponseSchema, { ok: true, applied: false, existed: true }),
      true,
    )
    assert.equal(
      Value.Check(PutSessionResponseSchema, { ok: false, applied: true, updatedAt: 1763800200000 }),
      false,
    )
    assert.equal(
      Value.Check(PutSessionResponseSchema, { ok: true, applied: false }),
      false,
    )
    assert.equal(
      Value.Check(PutSessionResponseSchema, { ok: true, applied: true, existed: true }),
      false,
    )
  })

  it('2. billing: validates GET /api/subscription/me with string-bigint balances and rejects numeric balances', () => {
    const validBilling = {
      ok: true,
      data: {
        subscription: {
          plan_code: 'pro_monthly',
          plan_name: 'Pro',
          status: 'active',
          period_start: '2026-11-01T00:00:00.000Z',
          period_end: '2026-12-01T00:00:00.000Z',
          period_credits: '500000',
          monthly_credits: '1000000',
          price_cents: '9900',
          tier: 2,
          paid: true,
        },
        balance: {
          wallet: '125000',
          period: '500000',
          total: '625000',
        },
      },
    }
    assert.equal(Value.Check(BillingSubscriptionMeResponseSchema, validBilling), true)

    // Credits MUST stay string bigints (never JS numbers)
    assert.equal(
      Value.Check(BillingSubscriptionMeResponseSchema, {
        ...validBilling,
        data: {
          ...validBilling.data,
          balance: { wallet: 125000, period: '500000', total: '625000' },
        },
      }),
      false,
    )
    assert.equal(
      Value.Check(BillingSubscriptionMeResponseSchema, {
        ok: true,
        data: { subscription: validBilling.data.subscription },
      }),
      false,
    )
  })

  it('3. pendingDecisions: validates list & resolve payloads and rejects invalid sources/actions', () => {
    const validList = {
      items: [
        {
          id: 'turn_permission:req-42',
          source: 'turn_permission',
          sourceId: 'req-42',
          userId: '1001',
          sessionId: 'sess-001',
          title: 'Allow Bash execution',
          summary: 'Run database check script',
          riskLevel: 'high',
          status: 'pending',
          metadata: { toolName: 'Bash' },
          createdAt: '2026-11-22T10:00:00.000Z',
          expiresAt: '2026-11-22T10:15:00.000Z',
          allowedActions: ['approve', 'deny'],
        },
      ],
      counts: {
        total: 1,
        bySource: {
          turn_permission: 1,
          connector_write: 0,
          taskboard: 0,
          browser_handoff: 0,
        },
      },
      generatedAt: '2026-11-22T10:00:01.000Z',
    }
    assert.equal(Value.Check(ListPendingDecisionsResponseSchema, validList), true)

    assert.equal(
      Value.Check(ListPendingDecisionsResponseSchema, {
        ...validList,
        items: [{ ...validList.items[0], source: 'unknown_source' }],
      }),
      false,
    )

    assert.equal(
      Value.Check(ResolvePendingDecisionRequestSchema, {
        decision: 'approve',
        reason: 'looks safe',
        idempotencyKey: 'idem-001',
        originChannel: 'web',
      }),
      true,
    )
    assert.equal(
      Value.Check(ResolvePendingDecisionRequestSchema, { decision: 'maybe' }),
      false,
    )

    assert.equal(
      Value.Check(ResolvePendingDecisionResponseSchema, {
        id: 'turn_permission:req-42',
        source: 'turn_permission',
        sourceId: 'req-42',
        decision: 'approve',
        status: 'approved',
        idempotentReplay: false,
        resolvedAt: '2026-11-22T10:01:00.000Z',
      }),
      true,
    )
    assert.equal(
      Value.Check(ResolvePendingDecisionResponseSchema, {
        id: 'turn_permission:req-42',
        source: 'turn_permission',
        sourceId: 'req-42',
        decision: 'approve',
        status: 'pending', // resolved status must be 'approved' | 'denied'
        idempotentReplay: false,
        resolvedAt: '2026-11-22T10:01:00.000Z',
      }),
      false,
    )
  })

  it('4. sites: validates GET /api/sites summary & GET /api/sites/:slug detail and rejects bad payloads', () => {
    const sampleSite = {
      id: 'site-1',
      slug: 'my-demo-app',
      url: 'https://my-demo-app.sites.example.com',
      accessRole: 'owner',
      ownerEmail: 'dev@example.com',
      ownerDisplayName: 'Dev',
      collaboratorCount: 1,
      customDomain: null,
      customDomainStatus: 'none',
      originSessionId: 'sess-001',
      hasServerApi: false,
      title: 'My Demo App',
      visibility: 'public',
      spaMode: true,
      fileCount: 14,
      sizeBytes: 51200,
      contentSha256: 'abc123',
      edgeRevision: 3,
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
      lastPublishedAt: '2026-11-22T00:00:00.000Z',
    }
    assert.equal(
      Value.Check(SitesSummaryResponseSchema, {
        enabled: true,
        baseDomain: 'sites.example.com',
        maxPerUser: 10,
        maxSiteBytes: 104857600,
        sites: [sampleSite],
      }),
      true,
    )
    assert.equal(
      Value.Check(SiteDetailResponseSchema, {
        site: sampleSite,
        envVars: [
          {
            key: 'PUBLIC_API_BASE',
            value: 'https://api.example.com',
            isSecret: false,
            hasValue: true,
            updatedAt: '2026-11-22T00:00:00.000Z',
          },
        ],
      }),
      true,
    )

    // Invalid visibility enum
    assert.equal(
      Value.Check(SiteDetailResponseSchema, {
        site: { ...sampleSite, visibility: 'private' },
        envVars: [],
      }),
      false,
    )
  })

  it('5. models: validates GET /api/public/models and rejects bad model entries', () => {
    const validModels = {
      models: [
        {
          id: 'gpt-6.2-astra',
          display_name: 'GPT-6.2-Astra',
          input_per_ktok_credits: '1.500000',
          output_per_ktok_credits: '6.000000',
          cache_read_per_ktok_credits: '0.150000',
          cache_write_per_ktok_credits: '1.500000',
          multiplier: '1.000',
          supported_efforts: ['low', 'medium', 'high', 'xhigh'],
          engine: 'codex',
          placement: 'local',
          context_window: 272000,
          supports_vision: true,
          provider_id: null,
          cost_x: 3.2,
          degraded: false,
        },
      ],
      locked_models: [
        {
          id: 'box-api-claude-opus-5-5',
          display_name: 'Claude Opus 5.5',
          engine: 'ccb',
          min_plan_code: 'pro_monthly',
          min_plan_name: 'Pro',
          cost_x: 5.0,
        },
      ],
      team_leader_model: 'gpt-6.2-astra',
    }
    assert.equal(Value.Check(PublicModelsResponseSchema, validModels), true)

    assert.equal(
      Value.Check(PublicModelsResponseSchema, {
        models: [
          {
            id: 'pi-gemini-4-neon',
            display_name: 'Gemini 4 Neon (Pi)',
            supported_efforts: ['low', 'medium', 'high', 'xhigh'],
            engine: 'pi',
            placement: 'local',
            context_window: 500_000,
            supports_vision: true,
            provider_id: 'pi',
          },
        ],
      }),
      true,
    )

    // Invalid effort level (`ultra` is explicitly NOT exposed on platform)
    assert.equal(
      Value.Check(PublicModelsResponseSchema, {
        models: [{ id: 'gpt-6.2-astra', supported_efforts: ['ultra'] }],
      }),
      false,
    )
    // Empty model id
    assert.equal(
      Value.Check(PublicModelsResponseSchema, {
        models: [{ id: '' }],
      }),
      false,
    )
  })

  it('skill learning control is closed to content, owner fields, action/id confusion and unsafe revisions', () => {
    const post = HTTP_REST_CONTRACTS['POST /api/skills/lifecycle/settings']!
    const get = HTTP_REST_CONTRACTS['GET /api/skills/lifecycle/settings']!
    assert.equal(post.response, get.response)
    const id = 'a'.repeat(64)
    for (const action of ['enable', 'disable', 'clear', 'enable-auto', 'disable-auto']) {
      assert.ok(Value.Check(post.request!, { revision: 0, action }))
      assert.equal(Value.Check(post.request!, { revision: 0, action, id }), false)
    }
    for (const action of ['pause', 'resume', 'revert']) {
      assert.ok(Value.Check(post.request!, { revision: 1, action, id }))
      for (const bad of [undefined, 'A'.repeat(64), id.slice(1), id + '0']) {
        assert.equal(Value.Check(post.request!, { revision: 1, action, id: bad }), false)
      }
    }
    for (const bad of [{ uid: 3 }, { body: 'private' }, { action: 'apply' }, { revision: -1 },
      { revision: 1.5 }, { revision: Number.MAX_SAFE_INTEGER + 1 }]) {
      assert.equal(Value.Check(post.request!, { action: 'clear', revision: 0, ...bad }), false)
    }
    const entry = { id, name: 'private', reason: 'verified', kind: 'hint', status: 'active',
      views: 3, issues: 0, verified: 3, unknown: 0 }
    const view = { revision: 8, enabled: true, items: [entry] }
    assert.ok(Value.Check(get.response, view))
    assert.ok(Value.Check(get.response, { ...view, autoMaintain: true }))
    assert.ok(Value.Check(get.response, { ...view, unified: true, autoMaintain: true }))
    assert.equal(Value.Check(get.response, { ...view, unified: 'true' }), false)
    assert.equal(Value.Check(post.request!, { action: 'enable', revision: 1, unified: true }), false)
    assert.ok(Value.Check(get.response, { ...view, autoMaintain: false }))
    assert.equal(Value.Check(get.response, { ...view, autoMaintain: 'false' }), false)
    assert.equal(Value.Check(post.request!, { action: 'enable-auto', revision: 1, body: 'private' }), false)
    assert.equal(Value.Check(get.response, { ...view, items: [{ ...entry, sessionKey: 'private' }] }), false)
  })

  it('registry covers every registered domain and snapshot serialization is deterministic', () => {
    const domainsCovered = new Set(Object.values(HTTP_REST_CONTRACTS).map((c) => c.domain))
    assert.deepEqual([...domainsCovered].sort(), [...HTTP_REST_CONTRACT_DOMAINS].sort())

    const s1 = JSON.stringify(serializeRestContractSnapshot())
    const s2 = JSON.stringify(serializeRestContractSnapshot())
    assert.equal(s1, s2)
  })

  it('registry covers >=14 domains / >=90 high-frequency /api/* endpoints with unique method+path keys matching their defs', async () => {
    assert.ok(HTTP_REST_CONTRACT_DOMAINS.length >= 14)
    const entries = Object.entries(HTTP_REST_CONTRACTS)
    assert.ok(entries.length >= 90, `expected >=90 endpoints, got ${entries.length}`)
    for (const [key, def] of entries) {
      assert.equal(key, `${def.method} ${def.path}`)
    }
    for (const domain of [
      'auth',
      'projects',
      'sessions',
      'sites',
      'billing',
      'models',
      'pendingDecisions',
      'taskboard',
      'marketplace',
      'agents',
      'apiKeys',
      'usage',
      'org',
    ] as const) {
      assert.ok(
        entries.some(([, d]) => d.domain === domain),
        `domain ${domain} has no endpoint`,
      )
    }

    const modular = await import('../contracts/index.js')
    assert.equal(modular.HTTP_REST_CONTRACTS, HTTP_REST_CONTRACTS)
    assert.equal(
      Value.Check(modular.TaskboardCreateTicketRequestSchema, {
        projectId: 'OCV5',
        type: 'bug',
        title: 'Fix proxy hang',
      }),
      true,
    )
  })

  it('6. auth: login / me / refresh / logout payloads validate and legacy extra fields pass through', () => {
    const user = {
      id: '42',
      email: 'a@b.co',
      email_verified: true,
      role: 'user',
      display_name: null,
      avatar_url: null,
      credits: '1000000000000000000000',
    }
    assert.equal(
      Value.Check(AuthLoginRequestSchema, { email: 'a@b.co', password: 'x', turnstile_token: 't' }),
      true,
    )
    // legacy client sending an extra field is NOT rejected (open schema)
    assert.equal(
      Value.Check(AuthLoginRequestSchema, {
        email: 'a@b.co',
        password: 'x',
        turnstile_token: 't',
        remember: false,
        legacyField: 1,
      }),
      true,
    )
    assert.equal(Value.Check(AuthLoginRequestSchema, { email: 'a@b.co' }), false)
    assert.equal(
      Value.Check(AuthLoginResponseSchema, {
        user: { ...user, studio_available: false },
        access_token: 'jwt',
        access_exp: 1,
        refresh_exp: 2,
        remember: true,
        lane: 'active',
        futureField: true,
      }),
      true,
    )
    assert.equal(
      Value.Check(AuthLoginResponseSchema, {
        user: { ...user, role: 'root' },
        access_token: 'jwt',
        access_exp: 1,
        refresh_exp: 2,
        remember: true,
      }),
      false,
    )
    assert.equal(
      Value.Check(AuthMeResponseSchema, {
        lane: 'candidate',
        user: {
          ...user,
          wallet_credits: '1',
          period_credits: '2',
          created_at: '2026-01-01T00:00:00.000Z',
          org: { id: '7', name: 'Org', role: 'owner', status: 'active', billing_enabled: true },
        },
      }),
      true,
    )
    assert.equal(
      Value.Check(AuthRefreshResponseSchema, { access_token: 't', access_exp: 9, remember: true }),
      true,
    )
    assert.equal(Value.Check(AuthRefreshResponseSchema, { access_token: 't' }), false)
    assert.equal(Value.Check(AuthLogoutResponseSchema, { revoked: false }), true)
  })

  it('7. projects (/api/chat-projects): CRUD + restore payloads', () => {
    const project = {
      id: 'proj_12345678',
      name: 'P',
      instructions: null,
      sortOrder: 0,
      createdAt: 1,
      updatedAt: 2,
      sessionCount: 3,
      template: 'blank',
    }
    assert.equal(Value.Check(ListChatProjectsResponseSchema, { projects: [project] }), true)
    assert.equal(
      Value.Check(ListChatProjectsResponseSchema, {
        projects: [{ id: 'p1', name: 'old', deletedAt: 5, sessionCount: 0 }],
      }),
      true,
    )
    assert.equal(Value.Check(CreateChatProjectRequestSchema, { name: 'x', color: '#fff' }), true)
    assert.equal(Value.Check(CreateChatProjectRequestSchema, { name: '' }), false)
    assert.equal(Value.Check(PatchChatProjectRequestSchema, { pinned: true, archived: false }), true)
    assert.equal(Value.Check(PatchChatProjectRequestSchema, { sortOrder: 1.5 }), false)
    assert.equal(Value.Check(ChatProjectResponseSchema, { project }), true)
    assert.equal(Value.Check(DeleteChatProjectResponseSchema, { ok: true }), true)
    assert.equal(Value.Check(RestoreChatProjectResponseSchema, { project, relinkedSessionIds: [] }), true)
  })

  it('1b/2b/4b. sessions detail/patch/delete, billing plans/usage, site patch', () => {
    assert.equal(
      Value.Check(SessionDetailResponseSchema, {
        id: 'sess-0001',
        messages: [{ _seq: 1 }],
        isPartial: false,
        totalMessageCount: 1,
        maxSeq: 1,
        timelineCursor: null,
        storedExtra: 'ok',
      }),
      true,
    )
    assert.equal(Value.Check(SessionDetailResponseSchema, { messages: 'nope' }), false)
    assert.equal(Value.Check(PatchSessionRequestSchema, { projectId: null, archived: true }), true)
    assert.equal(
      Value.Check(PatchSessionRequestSchema, { executionDeviceId: '0b3f6a52-9d1e-4c7a-8f21-5e6d7c8b9a01' }),
      true,
    )
    assert.equal(Value.Check(PatchSessionRequestSchema, { executionDeviceId: null }), true)
    assert.equal(Value.Check(PatchSessionRequestSchema, { executionDeviceId: false }), false)
    assert.equal(Value.Check(PatchSessionResponseSchema, { ok: true, updatedAt: 1 }), true)
    assert.equal(Value.Check(DeleteSessionResponseSchema, { ok: true }), true)
    assert.equal(
      Value.Check(BillingSubscriptionPlansResponseSchema, {
        ok: true,
        data: {
          plans: [
            { code: 'pro', name: 'Pro', price_cents: '100', monthly_credits: '5', period_days: 30, tier: 2 },
            {
              code: 'team',
              name: 'Team',
              price_cents: '1',
              monthly_credits: '1',
              period_days: 30,
              tier: 3,
              min_seats: 3,
            },
          ],
        },
      }),
      true,
    )
    assert.equal(
      Value.Check(BillingUsageResponseSchema, {
        summary: { requests: '1' },
        sessions: { rows: [], limit: 20, offset: 0, has_more: false },
        cache: { hit_rate: null },
        cutoff_started_at: null,
      }),
      true,
    )
    assert.equal(Value.Check(PatchSiteRequestSchema, { visibility: 'password', sourceDir: null }), true)
    assert.equal(Value.Check(PatchSiteRequestSchema, { visibility: 'secret' }), false)
    assert.equal(Value.Check(PatchSiteResponseSchema, { site: {} }), false)
  })
})
