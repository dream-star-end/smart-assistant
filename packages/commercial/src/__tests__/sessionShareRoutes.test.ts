import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'
import type { QueryRunner } from '../db/queries.js'
import { sanitizeCommercialLogPath } from '../http/router.js'
import type { CommercialHttpDeps, RequestContext } from '../http/routes/shared.js'
import {
  dispatchSessionShareDelete,
  dispatchSessionShareGet,
  dispatchSessionSharePost,
  handleCreateSessionShare,
  handleGetPublicSessionShare,
  handleListSessionShares,
  handleRevokeSessionShare,
  hashShareToken,
} from '../http/sessionShareRoutes.js'

interface StoredShare {
  id: string
  token_hash: string
  user_id: string
  session_id: string
  title: string
  snapshot_json: unknown
  expires_at: Date | null
  revoked_at: Date | null
  created_at: Date
}

function createFakeStore() {
  const sessions = new Map<string, { id: string; user_id: string; title: string; messages: string }>([
    [
      'sess-1',
      {
        id: 'sess-1',
        user_id: 'c:42',
        title: '季度复盘',
        messages: JSON.stringify([
          { role: 'user', text: '帮我总结季度重点', ts: 1000, sessionKey: 'secret-key' },
          { role: 'tool', text: 'Read /etc/passwd', kind: 'tool' },
          { role: 'assistant', text: '核心结论有三点。', ts: 2000, filePath: '/private/a.txt' },
        ]),
      },
    ],
  ])
  const shares: StoredShare[] = []

  const runner: QueryRunner = {
    query: (async (sql: string, params: unknown[] = []) => {
      const norm = sql.replace(/\s+/g, ' ').trim()
      if (norm.startsWith('SELECT id, title, messages FROM client_sessions')) {
        const [sid, owner] = params as [string, string]
        const s = sessions.get(sid)
        if (!s || s.user_id !== owner) return { rows: [], rowCount: 0 }
        return { rows: [{ id: s.id, title: s.title, messages: s.messages }], rowCount: 1 }
      }
      if (norm.startsWith('SELECT COUNT(*)::text AS n FROM session_shares')) {
        const [uid, sid] = params as [string, string]
        const n = shares.filter(
          (x) => x.user_id === uid && x.session_id === sid && x.revoked_at === null,
        ).length
        return { rows: [{ n: String(n) }], rowCount: 1 }
      }
      if (norm.startsWith('INSERT INTO session_shares')) {
        const [token_hash, user_id, session_id, title, snapshot_str, expires_at] = params as [
          string,
          string,
          string,
          string,
          string,
          Date | null,
        ]
        const row: StoredShare = {
          id: randomUUID(),
          token_hash,
          user_id,
          session_id,
          title,
          snapshot_json: JSON.parse(snapshot_str),
          expires_at,
          revoked_at: null,
          created_at: new Date('2026-12-11T10:00:00Z'),
        }
        shares.push(row)
        return {
          rows: [
            {
              id: row.id,
              title: row.title,
              expires_at: row.expires_at,
              created_at: row.created_at,
            },
          ],
          rowCount: 1,
        }
      }
      if (norm.startsWith('SELECT id::text AS id, title, expires_at, created_at FROM session_shares')) {
        const [uid, sid] = params as [string, string]
        const rows = shares
          .filter((x) => x.user_id === uid && x.session_id === sid && x.revoked_at === null)
          .map((x) => ({
            id: x.id,
            title: x.title,
            expires_at: x.expires_at,
            created_at: x.created_at,
          }))
        return { rows, rowCount: rows.length }
      }
      if (norm.startsWith('UPDATE session_shares SET revoked_at = NOW()')) {
        const [shareId, uid, sid] = params as [string, string, string]
        const found = shares.find(
          (x) => x.id === shareId && x.user_id === uid && x.session_id === sid && x.revoked_at === null,
        )
        if (!found) return { rows: [], rowCount: 0 }
        found.revoked_at = new Date('2026-12-11T11:00:00Z')
        return { rows: [{ id: found.id, revoked_at: found.revoked_at }], rowCount: 1 }
      }
      if (norm.startsWith('SELECT id::text AS id, title, snapshot_json, expires_at, revoked_at, created_at FROM session_shares')) {
        const [tokenHash] = params as [string]
        const found = shares.find((x) => x.token_hash === tokenHash)
        if (!found) return { rows: [], rowCount: 0 }
        return {
          rows: [
            {
              id: found.id,
              title: found.title,
              snapshot_json: found.snapshot_json,
              expires_at: found.expires_at,
              revoked_at: found.revoked_at,
              created_at: found.created_at,
            },
          ],
          rowCount: 1,
        }
      }
      throw new Error(`unexpected SQL: ${norm}`)
    }) as QueryRunner['query'],
  }

  return { runner, shares }
}

describe('sessionShareRoutes', () => {
  const store = createFakeStore()
  let now = new Date('2026-12-11T10:00:00Z')
  let activeUserId: string | null = '42'
  let server: Server
  let base = ''

  const deps = {
    jwtSecret: 'test-jwt-secret-long-enough-for-hs256-0001',
  } as CommercialHttpDeps

  const ctx = {
    requestId: 'req-1',
    clientIp: '127.0.0.1',
    authBoundIp: '127.0.0.1',
    userAgent: 'test',
    log: { info() {}, warn() {}, error() {}, debug() {}, child() { return this } },
  } as unknown as RequestContext

  const overrides = {
    runner: store.runner,
    now: () => now,
    authenticate: async () => {
      if (!activeUserId) {
        const err = new Error('unauthenticated') as Error & { status: number; code: string }
        err.status = 401
        err.code = 'UNAUTHORIZED'
        throw err
      }
      return { id: activeUserId, role: 'user' as const }
    },
  }

  before(async () => {
    server = createServer((req, res) => {
      const method = req.method ?? 'GET'
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
      const run = async () => {
        if (method === 'POST' && pathname.startsWith('/api/me/sessions/')) {
          return handleCreateSessionShare(req, res, ctx, deps, overrides)
        }
        if (method === 'GET' && pathname.startsWith('/api/me/sessions/')) {
          return handleListSessionShares(req, res, ctx, deps, overrides)
        }
        if (method === 'DELETE' && pathname.startsWith('/api/me/sessions/')) {
          return handleRevokeSessionShare(req, res, ctx, deps, overrides)
        }
        if (method === 'GET' && pathname.startsWith('/api/public/shares/')) {
          return handleGetPublicSessionShare(req, res, ctx, deps, overrides)
        }
        res.statusCode = 404
        res.end()
      }
      void run().catch((err: unknown) => {
        const e = err as { status?: number; code?: string; message?: string }
        if (res.headersSent) return
        res.statusCode = typeof e?.status === 'number' ? e.status : 500
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: { code: e?.code ?? 'INTERNAL', message: e?.message ?? 'err' } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    base = `http://127.0.0.1:${addr.port}`
  })

  after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  it('creates share with hashed token, sanitizes snapshot, lists without hash, reads publicly, and revokes', async () => {
    activeUserId = '42'
    now = new Date('2026-12-11T10:00:00Z')

    const createdRes = await fetch(`${base}/api/me/sessions/sess-1/shares`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '季度复盘分享',
        agentName: '全能助手',
        expiresInDays: 7,
        messages: [
          { role: 'user', text: '总结一下', sessionKey: 'leak-me', filePath: '/root/.ssh/id_rsa' },
          { role: 'tool', text: 'tool output must be stripped' },
          { role: 'assistant', text: '这是脱敏后的回复', token: 'secret-token' },
        ],
      }),
    })
    assert.equal(createdRes.status, 201)
    assert.equal(createdRes.headers.get('cache-control'), 'no-store')
    const createdBody = (await createdRes.json()) as {
      share: { id: string; token: string; url: string; expiresAt: string }
    }
    assert.ok(createdBody.share.token.length >= 40)
    assert.equal(createdBody.share.url, `/share/${createdBody.share.token}`)

    // DB stores only sha256 hash, never plaintext token
    const saved = store.shares.find((s) => s.id === createdBody.share.id)
    assert.ok(saved)
    assert.equal(saved.token_hash, hashShareToken(createdBody.share.token))
    assert.notEqual(saved.token_hash, createdBody.share.token)

    // List active shares never exposes token_hash or token
    const listRes = await fetch(`${base}/api/me/sessions/sess-1/shares`)
    assert.equal(listRes.status, 200)
    const listBody = (await listRes.json()) as { shares: Array<Record<string, unknown>> }
    assert.equal(listBody.shares.length, 1)
    assert.equal('token_hash' in listBody.shares[0]!, false)
    assert.equal('token' in listBody.shares[0]!, false)

    // Public read succeeds without auth, sets no-store & noindex, strips sensitive metadata
    activeUserId = null
    const pubRes = await fetch(`${base}/api/public/shares/${createdBody.share.token}`)
    assert.equal(pubRes.status, 200)
    assert.equal(pubRes.headers.get('cache-control'), 'no-store')
    assert.equal(pubRes.headers.get('x-robots-tag'), 'noindex, nofollow')
    const pubBody = (await pubRes.json()) as { share: Record<string, unknown> & { messages: Array<Record<string, unknown>> } }
    assert.equal(pubBody.share.title, '季度复盘分享')
    assert.equal('userId' in pubBody.share, false)
    assert.equal('sessionId' in pubBody.share, false)
    assert.equal('token_hash' in pubBody.share, false)
    assert.deepEqual(pubBody.share.messages, [
      { role: 'user', text: '总结一下' },
      { role: 'assistant', text: '这是脱敏后的回复' },
    ])

    // Foreign user cannot revoke
    activeUserId = '99'
    const foreignDel = await fetch(`${base}/api/me/sessions/sess-1/shares/${createdBody.share.id}`, {
      method: 'DELETE',
    })
    assert.equal(foreignDel.status, 404)

    // Owner revokes -> public read returns 410 SHARE_REVOKED
    activeUserId = '42'
    const delRes = await fetch(`${base}/api/me/sessions/sess-1/shares/${createdBody.share.id}`, {
      method: 'DELETE',
    })
    assert.equal(delRes.status, 200)

    const revokedPub = await fetch(`${base}/api/public/shares/${createdBody.share.token}`)
    assert.equal(revokedPub.status, 410)
    assert.equal(revokedPub.headers.get('x-robots-tag'), 'noindex, nofollow')
    const revokedJson = (await revokedPub.json()) as { error: { code: string } }
    assert.equal(revokedJson.error.code, 'SHARE_REVOKED')
  })

  it('enforces ownership, falls back to server messages, and returns 410 on expired shares', async () => {
    // Another user cannot create share for sess-1
    activeUserId = '999'
    const foreign = await fetch(`${base}/api/me/sessions/sess-1/shares`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ range: 'all' }),
    })
    assert.equal(foreign.status, 404)

    // Owner creates from server-side messages (no body.messages) with 1-day expiry
    activeUserId = '42'
    now = new Date('2026-12-11T10:00:00Z')
    const created = await fetch(`${base}/api/me/sessions/sess-1/shares`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expiresInDays: 1 }),
    })
    assert.equal(created.status, 201)
    const { share } = (await created.json()) as { share: { token: string } }

    // Advance clock past expiry
    now = new Date('2026-12-13T10:00:00Z')
    const expiredRes = await fetch(`${base}/api/public/shares/${share.token}`)
    assert.equal(expiredRes.status, 410)
    const expiredJson = (await expiredRes.json()) as { error: { code: string } }
    assert.equal(expiredJson.error.code, 'SHARE_EXPIRED')

    // Unknown token -> 404
    const missingRes = await fetch(`${base}/api/public/shares/${'a'.repeat(43)}`)
    assert.equal(missingRes.status, 404)
  })

  it('selects tail turns before applying the 200-message cap when messages are omitted on long sessions', async () => {
    const longMessages: Array<{ role: 'user' | 'assistant'; text: string; ts: number }> = []
    for (let turn = 1; turn <= 105; turn += 1) {
      longMessages.push({ role: 'user', text: `第${turn}轮提问`, ts: turn * 10 })
      longMessages.push({ role: 'assistant', text: `第${turn}轮回答`, ts: turn * 10 + 1 })
    }
    const longStore = createFakeStore()
    const baseRunner = longStore.runner
    const longRunner: QueryRunner = {
      query: (async (sql: string, params: unknown[] = []) => {
        if (sql.replace(/\s+/g, ' ').trim().startsWith('SELECT id, title, messages FROM client_sessions')) {
          return {
            rows: [{ id: 'sess-long', title: '超长对话', messages: JSON.stringify(longMessages) }],
            rowCount: 1,
          }
        }
        return baseRunner.query(sql, params)
      }) as QueryRunner['query'],
    }

    const req = {
      method: 'POST',
      url: '/api/me/sessions/sess-long/shares',
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ range: 'last' }))
      },
    }
    let statusCode = 0
    let rawResp = ''
    const res = {
      statusCode: 200,
      setHeader() {},
      end(chunk?: string) {
        statusCode = this.statusCode
        rawResp = String(chunk ?? '')
      },
    }

    await handleCreateSessionShare(req as never, res as never, ctx, deps, {
      ...overrides,
      runner: longRunner,
    })
    assert.equal(statusCode, 201)
    const created = JSON.parse(rawResp) as { share: { id: string } }
    const saved = longStore.shares.find((s) => s.id === created.share.id)
    assert.ok(saved)
    const snap = saved.snapshot_json as { messages: Array<{ role: string; text: string }> }
    assert.deepEqual(snap.messages, [
      { role: 'user', text: '第105轮提问', ts: 1050 },
      { role: 'assistant', text: '第105轮回答', ts: 1051 },
    ])
  })

  it('dispatchers preserve existing /api/me/sessions/* fallback routes and redact public share log paths', async () => {
    let fallbackCalls = 0
    const fallback = async () => {
      fallbackCalls += 1
    }
    await dispatchSessionSharePost(
      { url: '/api/me/sessions/s1/model-switch-estimate', headers: {} } as never,
      {} as never,
      ctx,
      deps,
      fallback,
    )
    await dispatchSessionShareGet(
      { url: '/api/me/sessions/s1/metadata', headers: {} } as never,
      {} as never,
      ctx,
      deps,
      fallback,
    )
    await dispatchSessionShareDelete(
      { url: '/api/me/sessions/s1/github-selection', headers: {} } as never,
      {} as never,
      ctx,
      deps,
      fallback,
    )
    assert.equal(fallbackCalls, 3)
    assert.equal(
      sanitizeCommercialLogPath('/api/public/shares/super-secret-token-value'),
      '/api/public/shares/:token',
    )
  })
})
