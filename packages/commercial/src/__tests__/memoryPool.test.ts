import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { withMemoryGemini } from '../gemini/memoryPool.js'
import { publishApiKeySelection, type SelectedApiKey } from '../types/platformApiKeys.js'
import type { PoolOutcome } from '../types/poolOutcome.js'

const service = 'platform-gemini'
const first = { memberId: '1', apiKey: 'fixture-a', service }
const second = { memberId: '2', apiKey: 'fixture-b', service }
const selects: [string, string, string | undefined][] = []
const reports: [string, PoolOutcome][] = []
let pick: (excluded?: string) => SelectedApiKey | null
let onReport: () => void
publishApiKeySelection({
  shouldQuery: () => true,
  hasMembers: () => true,
  async selectKey(name, sticky, exclude) {
    selects.push([name, sticky, exclude])
    return pick(exclude)
  },
  async reportOutcome(id, outcome) {
    reports.push([id, outcome])
    onReport()
  },
})
beforeEach(() => {
  selects.length = reports.length = 0
  pick = excluded => excluded ? second : first
  onReport = () => {}
})

const run = (send: (key: string) => Promise<Response>, signal = new AbortController().signal) =>
  withMemoryGemini('3', signal, send)

test('only the dedicated pool is queried; unavailable, invalid or wrong-service selections fail closed', async () => {
  let calls = 0
  for (const row of [null, { ...first, service: 'gemini' }, { ...first, apiKey: 'bad\nheader' }]) {
    pick = () => row
    assert.equal((await run(async () => { calls++; return new Response() })).status, 503)
  }
  assert.equal(calls, 0)
  assert.ok(selects.every(([name]) => name === service))
  assert.deepEqual(reports, [])
})

test('401 cools A and refreshes membership excluding A in the same sticky bucket; success uses B only', async () => {
  const calls: string[] = []
  const response = await run(async key => {
    calls.push(key)
    return key === first.apiKey ? new Response('private upstream error', { status: 401 }) : new Response('ok')
  })
  assert.deepEqual(calls, [first.apiKey, second.apiKey])
  const sticky = selects[0]![1]
  assert.match(sticky, /^core-memory-embed:u:3:\d+$/)
  assert.deepEqual(selects, [[service, sticky, undefined], [service, sticky, first.memberId]])
  assert.deepEqual(reports, [['1', { kind: 'auth_invalid', detail: 'http_401' }], ['2', { kind: 'success' }]])
  assert.equal(await response.text(), 'ok')
})

test('429 preserves Retry-After on both reports and the final response; no third attempt', async () => {
  const result = await run(async key => new Response('limited', {
    status: 429, headers: { 'retry-after': key === first.apiKey ? '17' : '23' },
  }))
  assert.equal(result.status, 429)
  assert.equal(result.headers.get('retry-after'), '23')
  assert.equal(await result.text(), 'limited')
  assert.equal(selects.length, 2)
  assert.deepEqual(reports, [
    ['1', { kind: 'rate_limited', retryAfterMs: 17000 }],
    ['2', { kind: 'rate_limited', retryAfterMs: 23000 }],
  ])
})

test('absent, duplicate and stale backups or failed refresh preserve the exact original response', async () => {
  for (const backup of [null, first, { ...second, apiKey: first.apiKey }, { ...second, service: 'gemini' }, undefined]) {
    pick = excluded => {
      if (!excluded) return first
      if (backup === undefined) throw new Error('unavailable')
      return backup
    }
    const original = new Response('original', { status: 401 })
    let calls = 0
    assert.equal(await run(async () => { calls++; return original }), original)
    assert.equal(calls, 1)
    assert.equal(await original.text(), 'original')
  }
})

function rejected(status: number, reason: string, domain = 'googleapis.com') {
  return Response.json({ error: { message: 'private upstream error', details: [
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain },
  ] } }, { status })
}

test('only confirmed structured credential refusals qualify on 400/403; neither secrets nor messages enter outcomes', async () => {
  for (const reason of ['API_KEY_INVALID', 'API_KEY_EXPIRED', 'API_KEY_REVOKED']) {
    const res = await run(async key => key === first.apiKey ? rejected(reason === 'API_KEY_INVALID' ? 400 : 403, reason) : new Response())
    assert.equal(res.status, 200)
  }
  assert.equal(reports.filter(([, o]) => o.kind === 'auth_invalid').length, 3)
  assert.doesNotMatch(JSON.stringify(reports), /private|fixture-/)
})

test('a final expired-key 400 stops the batch instead of quarantining the document', async () => {
  const result = await run(async () => rejected(400, 'API_KEY_EXPIRED'))
  assert.equal(result.status, 401)
  assert.equal(await result.text(), '')
  assert.equal(reports.length, 2)
})

test('permission policy, request errors, upstream failures and untrusted error text stay local to that request', async () => {
  const cases = [rejected(403, 'API_KEY_SERVICE_BLOCKED'), rejected(403, 'API_KEY_INVALID', 'other'),
    new Response('API_KEY_REVOKED', { status: 403 }), new Response(null, { status: 500 }),
    new Response('invalid', { status: 400 }), new Response(null, { status: 402 })]
  for (const original of cases) {
    assert.equal(await run(async () => original), original)
    assert.equal(original.bodyUsed, false)
  }
  assert.equal(selects.length, cases.length)
  assert.deepEqual(reports, [])
})

test('aborting before send or while handing off prevents the next request', async () => {
  const before = new AbortController()
  before.abort()
  let calls = 0
  const send = async () => { calls++; return new Response(null, { status: 401 }) }
  await assert.rejects(run(send, before.signal), { name: 'AbortError' })
  assert.equal(selects.length, 0)
  const mid = new AbortController()
  onReport = () => mid.abort()
  assert.equal((await run(send, mid.signal)).status, 401)
  assert.equal(calls, 1)
  assert.equal(selects.length, 1)
})

test('parallel denials give one strike without mixing caller payloads', async () => {
  let unlock!: () => void
  const gate = new Promise<void>(resolve => { unlock = resolve })
  let arrived = 0
  const calls = ['one', 'two'].map(id => run(async key => {
    if (key === second.apiKey) return new Response(id)
    if (++arrived === 2) unlock()
    await gate
    return new Response(null, { status: 401 })
  }))
  assert.deepEqual(await Promise.all(calls.map(async request => (await request).text())), ['one', 'two'])
  assert.equal(reports.filter(([id]) => id === first.memberId).length, 1)
})

test('a transport exception cannot leak a key or initiate replay', async () => {
  const result = await run(async key => { throw new Error(key) })
  assert.equal(result.status, 502)
  assert.equal(await result.text(), '')
  assert.equal(selects.length, 1)
  assert.deepEqual(reports, [])
})
