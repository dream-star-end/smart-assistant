import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { hashSecret } from '../auth/containerIdentity.js'
import {
  CODEX_RELAY_PREFIX, CODEX_UPSTREAM_AUTH_HEADER, makeCodexRelayHandler,
  type CodexRelayBindingRow,
} from '../http/internalCodexRelay.js'

const quota = '{"error":{"type":"usage_limit_reached","message":"limit"}}'
const path = CODEX_RELAY_PREFIX + '/backend-api/codex/responses'
const secret = 'd'.repeat(64)
function jwt(id: number) {
  return 'test.' + Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'ws-' + id },
  })).toString('base64url') + '.fixture'
}
const wire = JSON.stringify({model: 'test', stream: true, input: [
  {role: 'user', content: '中文'}, {type:'function_call', name:'write', arguments:'{}', call_id:'ok'},
  {type:'function_call_output', call_id:'ok', output:'done'},
]})
async function start(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

async function setup(t: TestContext, opts: {
  status?: number; error?: string; extra?: Record<string,string>; replacement?: Partial<CodexRelayBindingRow>
  onFanout?: () => void; secondFails?: boolean; broken?: 'token'|'proxy'|'race'|'identity'|'transport'; slow?: boolean
} = {}) {
  const calls: { body: string; headers: IncomingHttpHeaders }[] = []
  const events: string[] = []
  const proxies: bigint[] = []
  const tokens: Buffer[] = []
  const current: CodexRelayBindingRow = {
    codexAccountId: 1n, accountGroupId: 7n, userId: 42n, state: 'active', provider: 'codex', accountStatus: 'active',
  }
  const upstream = await start(t, createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    calls.push({body: Buffer.concat(chunks).toString(), headers: req.headers})
    if (calls.length === 1 || opts.secondFails) {
      res.writeHead(opts.status ?? 429, {
        'content-type':'application/json', 'x-first-attempt': 'only', 'x-openclaude-codex-replayed':'spoof', ...opts.extra,
      })
      res.end(calls.length === 1 ? (opts.error ?? quota) : '{"error":{"code":"usage_limit_reached","message":"second"}}')
    } else {
      res.writeHead(200, {'content-type':'text/event-stream'})
      res.write('data: ok\n\n')
      res.end('data: [DONE]\n\n')
    }
  }))
  const handler = makeCodexRelayHandler({
    identityRepo: { async findActiveByHostAndBoundIp(host_uuid, bound_ip) {
      if (opts.broken === 'identity' && calls.length) return null
      return {id:11,user_id:42,host_uuid,bound_ip,secret_hash: hashSecret(secret)}
    }},
    db: { async readContainerBinding() { return {...current} } },
    async resolveDispatcher(accountId) {
      if (accountId === 2n && opts.broken === 'proxy') throw new Error('offline')
      return { accountId, proxyId: accountId + 10n, dispatcher: {accountId} as never, acceptLanguage: 'lang-' + accountId }
    },
    async readBoundAccountAccessToken(id) {
      if (id === 2n && opts.broken === 'token') return null
      if (id === 2n && opts.broken === 'race') current.codexAccountId = 3n
      const token = Buffer.from(jwt(Number(id)))
      tokens.push(token)
      return token
    },
    healthTracker: {
      onSuccess: async id => { events.push('ok:' + id); return null },
      applyOutcome: async (id, outcome) => {
        events.push(outcome.kind + ':' + id)
        return { id:BigInt(id), status:'cooldown',health_score:90,cooldown_until:new Date(Date.now()+10000) }
      },
    },
    triggerCodexDisableFanout(id) {
      events.push('fanout:' + id)
      opts.onFanout?.()
      const commit = () => Object.assign(current, {codexAccountId: id+1n}, opts.replacement)
      if (opts.slow) setTimeout(commit, 50)
      else commit()
    },
    async fetchImpl(url, options) {
      assert.equal(String(url), 'https://chatgpt.com/backend-api/codex/responses')
      const { dispatcher, ...init } = options as RequestInit & {dispatcher:{accountId:bigint}}
      proxies.push(dispatcher.accountId)
      if (proxies.length === 2 && opts.broken === 'transport') throw new Error('lost')
      return fetch(upstream, init)
    },
  })
  const base = await start(t,createServer((req,res) => {
    void handler(req,res,{hostUuid:'self',boundIp:'172.30.0.1'})
  }))
  function send(body = wire, token = jwt(1), signal?: AbortSignal, metadata='{"turn_id":"turn-1"}') {
    return fetch(base+path,{method:'POST',headers:{
      authorization:'Bearer oc-v3.11.'+secret, 'content-type':'application/json',
      ...(token ? {[CODEX_UPSTREAM_AUTH_HEADER]:'Bearer '+token} : {}),
      'chatgpt-account-id':'ws-1', 'x-codex-turn-state':'state-A', 'x-codex-routing-hint':'hint-A',
      'openai-organization':'org-A', 'openai-project':'project-A',
      'x-codex-turn-metadata':metadata,'session-id':'thread-1',
    },body,signal})
  }
  return {send,calls,events,proxies,tokens}
}

test('official POST: A quota → committed B via own proxy, same bytes, streaming once; warm CLI still sending A stays on B', async t => {
  const {send,calls,events,proxies,tokens}=await setup(t,{slow:true})
  for (let i=0;i<2;i++) {
    const res=await send()
    assert.equal(res.status,200)
    assert.equal(res.headers.get('x-openclaude-codex-replayed'),'1')
    assert.equal(res.headers.get('x-first-attempt'),null)
    assert.equal(res.headers.get('x-openclaude-codex-cooldown'),null)
    assert.equal(await res.text(),'data: ok\n\ndata: [DONE]\n\n')
  }
  assert.deepEqual(proxies,[1n,2n,2n])
  assert.deepEqual(events,['quota_exhausted:1','fanout:1','ok:2','ok:2'])
  assert.equal(calls[0].headers['x-codex-turn-state'],'state-A')
  for (const {headers:h, body} of calls.slice(1)) {
    assert.equal(body,wire)
    assert.equal(h.authorization,'Bearer '+jwt(2))
    assert.equal(h['chatgpt-account-id'],'ws-2')
    assert.equal(h['accept-language'],'lang-2')
    assert.equal(h['session-id'],'thread-1')
    for (const name of ['openai-organization','openai-project','x-codex-turn-state','x-codex-routing-hint']) assert.equal(h[name],undefined)
  }
  assert.ok(tokens.every(buf => buf.every(byte => !byte)))
})
test('authoritative full window on fallback auth also switches; second quota belongs to B, never C',async t=>{
  const {send,proxies,events}=await setup(t,{error:'busy',extra:{'x-codex-primary-used-percent':'100'},secondFails:true})
  const res=await send(wire,'')
  assert.equal(res.status,429)
  assert.match(await res.text(),/second/)
  assert.equal(res.headers.get('x-openclaude-codex-replayed'),'1')
  assert.deepEqual(proxies,[1n,2n])
  assert.deepEqual(events,['quota_exhausted:1','fanout:1','quota_exhausted:2','fanout:2'])
})
test('never replay transient/ambiguous errors, stale identity, stateful or uncorrelated input, or invalid new binding',async t=>{
  for (const [opts,body,auth,metadata] of [
    [{error:'busy',extra:{'retry-after':'30'}}], [{error:'busy',extra:{'retry-after':'3600'}}],
    [{error:'{"error":{"message":"see usage limit policy"}}'}],
    [{status:401}], [{status:503}], [{},wire,jwt(9)], [{},wire,jwt(1),'{}'],
    [{},'{"input":"delta","previous_response_id":"resp-A"}'],
    [{replacement:{userId:43n}}], [{replacement:{accountGroupId:8n}}], [{replacement:{state:'stopped'}}],
    [{replacement:{provider:'other'}}], [{replacement:{accountStatus:'disabled'}}],
    [{broken:'token'}], [{broken:'proxy'}], [{broken:'race'}], [{broken:'identity'}],
  ] as [NonNullable<Parameters<typeof setup>[1]>, string?, string?, string?][]) {
    const {send,proxies,tokens}=await setup(t,opts)
    const res=await send(body,auth,undefined,metadata)
    assert.equal(res.status,opts.status??429,JSON.stringify(opts,(_,v)=>typeof v==='bigint'?String(v):v))
    assert.equal(await res.text(),opts.error??quota)
    assert.equal(res.headers.get('x-openclaude-codex-replayed'),null)
    assert.deepEqual(proxies,[1n])
    assert.ok(tokens.every(buf => buf.every(byte => !byte)))
  }
})
test('transport failure after B dispatch does not start another attempt or return stale 429',async t=>{
  const {send,proxies}=await setup(t,{broken:'transport'})
  const res=await send()
  assert.equal(res.status,502)
  assert.equal(res.headers.get('x-openclaude-codex-replayed'),'1')
  assert.deepEqual(proxies,[1n,2n])
})

test('pool empty: pass the original quota body and headers through, never resend on A', async t => {
  const { send, proxies } = await setup(t, { replacement: { codexAccountId: 1n, accountStatus: 'cooldown' } })
  const res = await send()
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('x-openclaude-codex-cooldown'), '1')
  assert.equal(res.headers.get('x-openclaude-codex-replayed'), null)
  assert.equal(await res.text(), quota)
  assert.deepEqual(proxies, [1n])
})

test('downstream abort during delayed rebind cancels the wait before B can receive the body', async t => {
  const controller = new AbortController()
  const { send, proxies } = await setup(t, { slow: true, onFanout: () => controller.abort() })
  await assert.rejects(send(wire, jwt(1), controller.signal), { name: 'AbortError' })
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.deepEqual(proxies, [1n])
})
