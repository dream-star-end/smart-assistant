import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { hashSecret } from '../auth/containerIdentity.js'
import { encrypt } from '../crypto/aead.js'
import { rebindCodexApiRoute } from '../account-pool/codexApiHandoff.js'
import { hashRouteToken, type ResolvedCodexRouteContext } from '../account-pool/groups.js'
import { CODEX_RELAY_PREFIX, makeCodexRelayHandler } from '../http/internalCodexRelay.js'

const token = 'e'.repeat(64)
const secret = 'b'.repeat(64)
const quota = '{"error":{"code":"insufficient_quota"}}'
const model = 'qwen3.8-max'
const input = [
  {type:'message', role:'user', content:'test'},
  {type:'function_call', name:'view', call_id:'call', arguments:'{}'},
  {type:'function_call_output', call_id:'call', output:[{type:'input_image',image_url:'data:image/png;base64,AAA='}]},
]

async function setup(t: TestContext, options: {
  alt?: Record<string,unknown>
  status?: number
  body?: string
  secondQuota?: boolean
  stale?: boolean
  duplicate?: boolean
  wrongOwner?: boolean
  longModel?: boolean
} = {}) {
  const { longModel } = options
  const groupModel = longModel ? 'gpt-6.3-astra' : model
  const routeModel = longModel ? groupModel + '-1m' : groupModel
  const age = {created_at:new Date(), updated_at:new Date()}
  const group: ResolvedCodexRouteContext['group'] = { ...age, id:3n, label:'test', provider:'codex', kind:'api_relay', priority:1,
    enabled:true, models:[groupModel] }
  const first: ResolvedCodexRouteContext['credential'] = {
    ...age, id:1n, group_id:group.id, label:'a', base_url:'https://relay.invalid/v1',
    model_provider:longModel ? 'custom' : 'bailian', provider_name:null, wire_api:'responses',
    preferred_auth_method:'apikey', disable_response_storage:true, status:'active', health_score:100,
    cooldown_until:null, last_used_at:null, last_error:null, success_count:0n, fail_count:0n,
  }
  const second = {...first, id:2n, label:'b', ...options.alt}
  const encryptionKey = Buffer.alloc(32, 9)
  const encrypted = encrypt(options.duplicate ? 'test-a' : 'test-b', encryptionKey)
  let bound = first
  const writes: unknown[][] = []
  const events: string[] = []
  const secrets: Buffer[] = []
  const calls: {auth:string|null; body:string; sticky:string|null}[] = []
  const runner = { async query(sql: string, params: unknown[]) {
    if (sql.includes('FROM api_relay_credentials') && sql.includes('WHERE group_id')) {
      return { rows:[first, second] }
    }
    if (sql.includes('SELECT api_key_enc')) return { rows:[{api_key_enc:encrypted.ciphertext,api_key_nonce:encrypted.nonce}] }
    if (sql.includes('UPDATE codex_route_contexts')) {
      writes.push(params.slice(0,11))
      if (options.stale) return {rowCount:0}
      bound = second
      return {rowCount:1}
    }
    throw new Error('unexpected statement')
  }}
  const handler = makeCodexRelayHandler({
    identityRepo: {async findActiveByHostAndBoundIp(host_uuid,bound_ip) {
      if (calls.length && options.wrongOwner) return null
      return {id:12,user_id:17,host_uuid,bound_ip,secret_hash:hashSecret(secret)}
    }},
    db:{async readContainerBinding() {
      return {userId:17n,codexAccountId:null,state:'active',provider:null,accountStatus:null}
    }},
    async resolveRouteContext() {
      const apiKey = Buffer.from('test-'+bound.label)
      secrets.push(apiKey)
      return {modelId:routeModel,credential:bound,group:{...group},apiKey}
    },
    async rebindApiRoute(args) {
      const result = await rebindCodexApiRoute({...args,runner:runner as never,keyFn:()=>Buffer.from(encryptionKey)})
      if (result) secrets.push(result.apiKey)
      return result
    },
    async markCredentialFailure(id, _, outcome) { events.push('failed:'+String(id)+':'+outcome?.kind) },
    async markCredentialSuccess(id) { events.push('ok:'+String(id)) },
    async fetchImpl(url, init) {
      assert.equal(String(url),'https://relay.invalid/v1/responses')
      const body = await new Response(init?.body).text()
      const headers = new Headers(init?.headers)
      calls.push({auth:headers.get('authorization'),body,sticky:headers.get('x-codex-turn-state')})
      if (calls.length===1 || options.secondQuota) return new Response(options.body ?? quota,{
        status:options.status ?? 429, headers:{'content-type':'application/json','x-failed':String(calls.length),'x-openclaude-codex-replayed':'spoof'},
      })
      return new Response('data: success\n\n',{headers:{'content-type':'text/event-stream'}})
    },
  })
  const server = createServer((req,res)=>{void handler(req,res,{hostUuid:'local',boundIp:'172.30.0.1'})})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}${CODEX_RELAY_PREFIX}/route/${token}/responses`
  const send = (fields:Record<string,unknown>={}) => fetch(endpoint,{
    method:'POST',body:JSON.stringify({
      model:groupModel,input,stream:true,client_metadata:{session_id:'cli-correlation'},...fields,
    }),
    headers:{authorization:'Bearer oc-v3.12.'+secret,'content-type':'application/json','x-codex-turn-state':'old','x-codex-turn-metadata':'{"turn_id":"turn-a"}'},
  })
  return {send,calls,events,secrets,writes}
}

test('Bailian uses the identical promoted tool history on a spare key and keeps the route token bound',async t=>{
  const {send,calls,events,secrets,writes}=await setup(t)
  for(let i=0;i<2;i++) {
    const result=await send()
    assert.equal(result.status,200)
    assert.equal(result.headers.get('x-failed'),null)
    assert.equal(result.headers.get('x-openclaude-codex-replayed'),i===0?'1':null)
    assert.equal(await result.text(),'data: success\n\n')
  }
  assert.deepEqual(calls.map(c=>c.auth),['Bearer test-a','Bearer test-b','Bearer test-b'])
  assert.equal(calls[1].sticky,null)
  assert.equal(calls[0].body,calls[1].body)
  assert.equal(JSON.parse(calls[0].body).input.length,input.length+1)
  assert.deepEqual(events,['failed:1:quota_exhausted','ok:2','ok:2'])
  assert.deepEqual(writes,[[hashRouteToken(token),'17','12',model,'3','1',model,'2','bailian','https://relay.invalid/v1',true]])
  assert.ok(secrets.every(buf=>buf.every(b=>b===0)))
})

test('1M tier keeps its canonical model while the backup sees the same wire model; second refusal is final',async t=>{
  const {send,calls,events,writes}=await setup(t,{longModel:true,status:402,secondQuota:true})
  const result=await send()
  assert.equal(result.status,402)
  assert.equal(await result.text(),quota)
  assert.equal(result.headers.get('x-failed'),'2')
  assert.equal(result.headers.get('x-openclaude-codex-replayed'),'1')
  assert.equal(calls.length,2)
  assert.equal(calls[0].body,calls[1].body)
  assert.equal(writes[0][3],'gpt-6.3-astra-1m')
  assert.equal(writes[0][6],'gpt-6.3-astra')
  assert.deepEqual(events,['failed:1:quota_exhausted','failed:2:quota_exhausted'])
})

test('no transfer on rate limits, references, lost owner/lease, duplicate key, foreign endpoint or changed capabilities',async t=>{
  for (const [opts,fields] of [
    [{body:'{"error":{"code":"rate_limit_exceeded"}}'}],[{status:503}],[{status:401}],
    [{},{previous_response_id:'resp_A'}],[{},{session_id:'other-session'}],[{},{model:'different'}],[{},{input:[input[2]]}],
    [{wrongOwner:true}],[{duplicate:true}],[{stale:true}],
    [{alt:{base_url:'https://other.invalid'}}],[{alt:{group_id:4n}}],[{alt:{preferred_auth_method:'chatgpt'}}],
    [{alt:{model_provider:'other'}}],[{alt:{wire_api:'chat'}}],[{alt:{disable_response_storage:false}}],
  ] as [NonNullable<Parameters<typeof setup>[1]>,Record<string,unknown>?][]) {
    const {send,calls,events,secrets,writes}=await setup(t,opts)
    const result=await send(fields)
    assert.equal(result.status,opts.status??429)
    assert.equal(await result.text(),opts.body??quota)
    assert.equal(calls.length,1)
    assert.equal(result.headers.get('x-openclaude-codex-replayed'),null)
    assert.equal(writes.length,opts.stale?1:0)
    assert.equal(events.length,1)
    assert.ok(secrets.every(buf=>buf.every(b=>b===0)))
  }
})
