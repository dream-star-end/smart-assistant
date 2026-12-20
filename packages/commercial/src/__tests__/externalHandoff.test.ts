import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import type { request } from 'undici'
import { directEgressDispatcher } from '../account-pool/egressDispatcher.js'
import { makeCodexDriver } from '../http/proxy/externalGateway/drivers/codexDriver.js'
import { makeAntigravityDriver } from '../http/proxy/externalGateway/drivers/antigravityDriver.js'
import { makeStaticAndAnthropicDriver } from '../http/proxy/externalGateway/drivers/staticAndAnthropicDriver.js'
import type { DriverExecutionContext } from '../http/proxy/externalGateway/drivers/types.js'
import { apiKeyServices } from '../http/admin/pools.js'

const input = (model:string): DriverExecutionContext => ({
  requestId:'pool-test', userId:33n, apiKeyId:50n, publicModel:model, canonicalModel:model, upstreamModel:model,
  engine:'codex', providerId:null, inboundProtocol:'openai_responses',
  rawBody:{input:'test'}, stream:true,
  canonicalRequest:{model, system:[], tools:[], messages:[{role:'user',content:[{type:'text',text:'test'}]}],stream:true},
})
const quota = JSON.stringify({error:{code:'insufficient_quota'}})
function httpFixture(first=quota) {
  const requests:{ key:string; body:string; workspace?:string }[]=[]
  const requestFn = (async (url:string, init:{headers: Record<string,string>;body:string}) => {
    const h=init.headers
    if (String(url).includes('loadCodeAssist')) return {
      statusCode:200, body:{text:async()=>JSON.stringify({cloudaicompanionProject:'project-'+h.authorization})},
    }
    requests.push({key:h['x-api-key'] ?? h['x-goog-api-key'] ?? h.authorization,body:init.body,workspace:h['chatgpt-account-id']})
    return {statusCode:429,headers:{},body:Readable.from([requests.length===1?first:quota])}
  }) as unknown as typeof request
  return {requestFn,requests}
}
const egress = async (id:bigint|string) => ({
  accountId:BigInt(id),proxyId:BigInt(id),dispatcher:directEgressDispatcher(),proxyRegion:'US',personaTimezone:'America/New_York',
  acceptLanguage:'en-US',personaDrifted:false,isDirect:false,
})

test('stateless API keys: first → distinct key at most once for each service, same model and payload',async()=>{
  for (const service of ['openai','gemini','anthropic','minimax']) {
    const {requestFn,requests}=httpFixture()
    const selection:string[]=[]
    const pick=async (_sticky:string, user:bigint, excluded?:string) => {
      assert.equal(user,33n)
      selection.push(excluded??'first')
      const id = excluded ? 'fixtureB':'fixtureA'
      return {apiKey:id,memberId:id}
    }
    const run = service==='openai' ? makeCodexDriver({requestFn,selectOpenAiApiKey:pick})
      : service==='gemini' ? makeAntigravityDriver({requestFn,selectGeminiApiKey:pick,clientSecret:()=>''})
      : makeStaticAndAnthropicDriver({requestFn,staticProviderKeys:{},
          selectPoolApiKey:async (provider,...args) => {assert.equal(provider,service);return pick(...args)}})
    const r = await run({...input(service==='minimax'?'MiniMax-M4':'fixture-model'),providerId:service})
    assert.equal(r.ok,false)
    assert.deepEqual(selection,['first','fixtureA'])
    assert.deepEqual(requests.map(x=>x.key?.replace(/^Bearer /,'')),['fixtureA','fixtureB'])
    assert.equal(requests[0].body,requests[1].body)
    assert.ok(apiKeyServices().includes(service))
  }
  assert.ok(apiKeyServices().includes('zcode'))
})

test('stateless Codex OAuth: B has fresh account headers; no new tier, pinned contexts, previous responses or burst retries',async()=>{
  for(const scenario of ['quota','burst','ref','internal','same','abort']) {
    const {requests,requestFn}=httpFixture(scenario==='burst'?'{"error":{"code":"rate_limited"}}':quota)
    const ac=new AbortController()
    const run=makeCodexDriver({
      requestFn, selectOpenAiApiKey:async()=>null, pickAccount:async()=>1n,
      pickAlternative:async()=>{if(scenario==='abort')ac.abort();return scenario==='same'?1n:2n},
      resolveEgress:egress,
      getTokenSnapshot:async id=>({
        id:BigInt(id),refresh:null,expires_at:null,
        token:Buffer.from('fixture.'+Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:'acct-'+id}})).toString('base64url')+'.test'),
      }),
    })
    const r=await run({...input('gpt-6.3-astra'),signal:ac.signal,
      apiKeyId:scenario==='internal'?null:77n,rawBody:scenario==='ref'?{previous_response_id:'r'}:{input:'query'}})
    assert.equal(r.ok,false)
    assert.deepEqual(requests.map(x=>x.workspace),scenario==='quota'?['acct-1','acct-2']:['acct-1'],scenario)
  }
})
test('stateless Google OAuth: failed account is excluded, project rebuilt and both reservations returned',async()=>{
  const {requests,requestFn}=httpFixture()
  let released=0, picks=0
  const run=makeAntigravityDriver({
    requestFn, clientSecret:()=> 'fixture',selectGeminiApiKey:async()=>null,
    pickAccount:async opts=>{
      if(++picks===2){assert.equal(opts?.handoff,true);assert.equal(await opts?.skip?.(1n),true)}
      return {accountId:BigInt(picks),email:'fixture@example.test'}
    },
    releaseInflightFn:()=>{released++},modelCoolingUntil:async()=>null,
    resolveEgress:egress, freshToken:async id=>Buffer.from('go-'+id),
    reportOutcome:async()=>{},reportModelOutcome:async()=>{},
  })
  const r=await run(input('antigravity-gemini-4-neon'))
  assert.equal(r.ok,false)
  assert.equal(released,2)
  assert.deepEqual(requests.map(x=>JSON.parse(x.body).project),['project-Bearer go-1','project-Bearer go-2'])
})
