import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, test } from 'node:test'
import type { Pool, QueryResultRow } from 'pg'

import { signAccess } from '../../auth/jwt.js'
import { resetPool, setPoolOverride } from '../../db/index.js'
import { HttpError } from '../../http/util.js'
import { handleMarketplaceDetail } from '../marketplaceRoutes.js'
import { handleMarketplaceSearch } from '../marketplaceSearch.js'

const JWT_SECRET = 'a'.repeat(32)

function mockReq(url: string, token: string): IncomingMessage {
  return {
    method: 'GET',
    url,
    headers: { authorization: `Bearer ${token}` },
  } as unknown as IncomingMessage
}

function mockRes() {
  const headers: Record<string, string> = {}
  let statusCode = 0
  let rawBody = ''
  const res = {
    get statusCode() {
      return statusCode
    },
    set statusCode(code: number) {
      statusCode = code
    },
    setHeader(key: string, value: string) {
      headers[key.toLowerCase()] = String(value)
    },
    writeHead(status: number, extra?: Record<string, string>) {
      statusCode = status
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          headers[k.toLowerCase()] = String(v)
        }
      }
      return res
    },
    end(chunk?: string) {
      if (chunk) rawBody += String(chunk)
      return res
    },
  } as unknown as ServerResponse
  return {
    res,
    get status() {
      return statusCode
    },
    get headers() {
      return headers
    },
    json() {
      return JSON.parse(rawBody) as Record<string, unknown>
    },
  }
}

function installFakePool(
  handler: (sql: string, params?: unknown[]) => QueryResultRow[],
): void {
  const pool = {
    async query<Row extends QueryResultRow>(sql: string, params?: unknown[]) {
      const rows = handler(sql, params)
      return {
        rows: rows as Row[],
        rowCount: rows.length,
        command: 'SELECT',
        oid: 0,
        fields: [],
      }
    },
    async end() {},
  }
  setPoolOverride(pool as unknown as Pool)
}

function sampleDraftRow(over: Partial<Record<string, unknown>> = {}): QueryResultRow {
  return {
    id: '42',
    slug: 'legal-advisor',
    kind: 'agent',
    plugin_type: null,
    version: '1.0.0',
    name: '合同法务专家',
    description: '专注合同条款审阅与合规检查',
    tags: ['法务', '合同'],
    status: 'rejected',
    review_note: '请补充风险提示',
    review_source: 'ai',
    created_at: '2026-12-01T00:00:00.000Z',
    reviewed_at: '2026-12-01T00:05:00.000Z',
    is_current: false,
    state: 'pending',
    submitted_by: '101',
    owner_user_id: '101',
    raw_artifact: '{"name":"合同法务专家"}',
    raw_skill_md: null,
    manifest: {
      model: 'auto',
      toolsets: ['core', 'web_context'],
      capabilities: [{ kind: 'skill', slug: 'contract-check', optional: false }],
      persona: '你是资深企业法务专家，逐条核验合同风险。',
      avatarEmoji: '⚖️',
    },
    raw_bundle: null,
    benchmark: null,
    category: 'office-docs',
    use_cases: ['审阅商务合同并输出风险清单'],
    outcome_examples: ['给一份 NDA → 标出违约陷阱'],
    human_md: '## 使用建议\n适合中小团队日常合规核查。',
    ...over,
  }
}

afterEach(async () => {
  await resetPool()
})

describe('GET /api/marketplace/my-publishes/:versionId (P1-6)', () => {
  test('作者本人可读取审核退回版本的完整 manifest 与展示元数据', async () => {
    installFakePool((sql) => {
      assert.match(sql, /FROM marketplace_skill_versions v/)
      return [sampleDraftRow()]
    })
    const { token } = await signAccess({ sub: '101', role: 'user' }, JWT_SECRET)
    const out = mockRes()

    await handleMarketplaceDetail(mockReq('/api/marketplace/my-publishes/42', token), out.res, {
      jwtSecret: JWT_SECRET,
    })

    assert.equal(out.status, 200)
    assert.match(out.headers['cache-control'] ?? '', /no-store/)
    const body = out.json()
    const detail = body.detail as Record<string, unknown>
    assert.equal(detail.versionId, '42')
    assert.equal(detail.slug, 'legal-advisor')
    assert.equal(detail.status, 'rejected')
    assert.equal(detail.description, '专注合同条款审阅与合规检查')
    assert.deepEqual(detail.useCases, ['审阅商务合同并输出风险清单'])
    assert.deepEqual(detail.tags, ['法务', '合同'])
    assert.equal((detail.manifest as { model: string }).model, 'auto')
    assert.equal('submittedBy' in detail, false)
    assert.equal('ownerUserId' in detail, false)
  })

  test('也兼容 /api/marketplace/versions/:versionId/draft 路径并允许数据库验证通过的管理员读取', async () => {
    installFakePool((sql) => {
      if (sql.includes('FROM marketplace_skill_versions')) return [sampleDraftRow()]
      if (sql.includes('FROM users')) return [{ role: 'admin', status: 'active' }]
      return []
    })
    const { token } = await signAccess({ sub: '999', role: 'admin' }, JWT_SECRET)
    const out = mockRes()

    await handleMarketplaceDetail(
      mockReq('/api/marketplace/versions/42/draft', token),
      out.res,
      { jwtSecret: JWT_SECRET },
    )

    assert.equal(out.status, 200)
    const detail = out.json().detail as Record<string, unknown>
    assert.equal(detail.versionId, '42')
    assert.equal(detail.name, '合同法务专家')
  })

  test('非作者且非管理员读取他人版本草稿被 403 拒绝', async () => {
    installFakePool((sql) => {
      if (sql.includes('FROM marketplace_skill_versions')) return [sampleDraftRow()]
      if (sql.includes('FROM users')) return [{ role: 'user', status: 'active' }]
      return []
    })
    const { token } = await signAccess({ sub: '202', role: 'user' }, JWT_SECRET)
    const out = mockRes()

    await assert.rejects(
      () =>
        handleMarketplaceDetail(mockReq('/api/marketplace/my-publishes/42', token), out.res, {
          jwtSecret: JWT_SECRET,
        }),
      (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === 'FORBIDDEN',
    )
  })

  test('版本不存在返回 404，非法版本 ID 返回 400', async () => {
    installFakePool(() => [])
    const { token } = await signAccess({ sub: '101', role: 'user' }, JWT_SECRET)

    await assert.rejects(
      () =>
        handleMarketplaceDetail(mockReq('/api/marketplace/my-publishes/9999', token), mockRes().res, {
          jwtSecret: JWT_SECRET,
        }),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    )

    await assert.rejects(
      () =>
        handleMarketplaceDetail(mockReq('/api/marketplace/my-publishes/not-a-num', token), mockRes().res, {
          jwtSecret: JWT_SECRET,
        }),
      (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === 'BAD_ID',
    )
  })
})

describe('GET /api/marketplace/search pagination (P1-3)', () => {
  test('支持 offset / limit / total / hasMore 分页突破前 50 条截断', async () => {
    const oldChannel = process.env.OC_RUNTIME_CHANNEL
    process.env.OC_RUNTIME_CHANNEL = 'v5'
    try {
      const catalogRows: QueryResultRow[] = Array.from({ length: 5 }, (_, idx) => ({
        slug: `community-expert-${idx + 1}`,
        kind: 'agent',
        plugin_type: null,
        name: `社区专家 ${idx + 1}`,
        description: `领域专家 ${idx + 1}`,
        tags: ['效率'],
        artifact_hash: `hash-${idx + 1}`,
        embedding_hash: `emb-${idx + 1}`,
        install_count: String(100 - idx),
        benchmark: null,
        category: 'office-docs',
        use_cases: ['自动化整理'],
        featured_rank: null,
        usage30d: '10',
        users30d: '5',
        rating_up: '0',
        rating_down: '0',
        review_source: 'ai',
      }))

      installFakePool((sql) => {
        if (sql.includes('FROM org_memberships')) return []
        if (sql.includes('FROM research_config')) return []
        if (sql.includes('FROM marketplace_skill_listings')) return catalogRows
        return []
      })

      const { token } = await signAccess({ sub: '101', role: 'user' }, JWT_SECRET)

      const page1 = mockRes()
      await handleMarketplaceSearch(
        mockReq('/api/marketplace/search?q=&kind=agent&limit=2&offset=0', token),
        page1.res,
        { jwtSecret: JWT_SECRET, skipDbActiveCheck: true },
        async () => { throw new Error('embedding must not run before auth or for an empty query') },
      )
      assert.equal(page1.status, 200)
      const p1 = page1.json()
      assert.equal((p1.results as unknown[]).length, 2)
      assert.equal(p1.total, 5)
      assert.equal(p1.offset, 0)
      assert.equal(p1.limit, 2)
      assert.equal(p1.hasMore, true)

      const page3 = mockRes()
      await handleMarketplaceSearch(
        mockReq('/api/marketplace/search?q=&kind=agent&limit=2&offset=4', token),
        page3.res,
        { jwtSecret: JWT_SECRET, skipDbActiveCheck: true },
        async () => { throw new Error('embedding must not run before auth or for an empty query') },
      )
      assert.equal(page3.status, 200)
      const p3 = page3.json()
      assert.equal((p3.results as unknown[]).length, 1)
      assert.equal(p3.total, 5)
      assert.equal(p3.offset, 4)
      assert.equal(p3.hasMore, false)
    } finally {
      if (oldChannel === undefined) Reflect.deleteProperty(process.env, 'OC_RUNTIME_CHANNEL')
      else process.env.OC_RUNTIME_CHANNEL = oldChannel
    }
  })
})
