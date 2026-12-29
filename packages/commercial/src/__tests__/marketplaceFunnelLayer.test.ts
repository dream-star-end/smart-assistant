import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleAdminMarketplaceFunnel } from '../marketplace/marketplaceRoutes.js'

function makeRes() {
  let raw = ''
  const res = {
    statusCode: 0,
    setHeader() {},
    writeHead(code: number) {
      res.statusCode = code
    },
    end(chunk?: string | Buffer) {
      if (chunk) raw += String(chunk)
    },
  } as unknown as ServerResponse
  return {
    res,
    get status() {
      return res.statusCode
    },
    get body() {
      return raw ? JSON.parse(raw) : undefined
    },
  }
}

test('handleAdminMarketplaceFunnel supports layer filter and includes platform_usage breakdown', async () => {
  const seenParams: unknown[][] = []
  let sawWindowSum = false
  const queryFn = async (sql: string, params?: unknown[]) => {
    seenParams.push(params ?? [])
    if (sql.includes("e.layer='platform'")) {
      sawWindowSum = sql.includes('SUM(COUNT(*)) OVER ()')
      return {
        rows: [
          { slug: 'intelligent-ui', uses: '14', users: '3', down_linked: '1', total_uses: '57' },
          { slug: 'openui', uses: '6', users: '2', down_linked: '0', total_uses: '57' },
        ],
        rowCount: 2,
      }
    }
    if (sql.includes('first_use_users')) {
      return { rows: [{ first_use_users: '3', used_pairs: '5', repeat_pairs: '2' }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }
  const admitFn = async () => ({}) as any

  const r1 = makeRes()
  await handleAdminMarketplaceFunnel(
    { url: '/api/admin/marketplace/funnel?layer=platform', headers: { host: 'x.invalid' } } as IncomingMessage,
    r1.res,
    { jwtSecret: 'test', queryFn: queryFn as any, admitFn },
  )
  assert.equal(r1.status, 200)
  assert.equal(sawWindowSum, true)
  assert.equal(r1.body.layer, 'platform')
  assert.equal(r1.body.funnel.first_use_users, 3)
  assert.deepEqual(r1.body.platform_usage, {
    total_uses: 57,
    skills: [
      { slug: 'intelligent-ui', uses: 14, users: 3, down_linked: 1 },
      { slug: 'openui', uses: 6, users: 2, down_linked: 0 },
    ],
  })
  assert.ok(seenParams.some((p) => p.length === 2 && p[1] === 'platform'))

  const rAll = makeRes()
  seenParams.length = 0
  await handleAdminMarketplaceFunnel(
    { url: '/api/admin/marketplace/funnel?layer=all', headers: { host: 'x.invalid' } } as IncomingMessage,
    rAll.res,
    { jwtSecret: 'test', queryFn: queryFn as any, admitFn },
  )
  assert.equal(rAll.status, 200)
  assert.equal(rAll.body.layer, 'all')
  assert.ok(seenParams.some((p) => p.length === 2 && p[1] === null))

  const rBad = makeRes()
  await assert.rejects(
    handleAdminMarketplaceFunnel(
      { url: '/api/admin/marketplace/funnel?layer=bogus', headers: { host: 'x.invalid' } } as IncomingMessage,
      rBad.res,
      { jwtSecret: 'test', queryFn: queryFn as any, admitFn },
    ),
    { status: 400 },
  )
})
