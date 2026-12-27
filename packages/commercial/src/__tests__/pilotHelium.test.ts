import { makeGrokRunner } from '../grok/application.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { Pool } from 'pg'
import { signAccess } from '../auth/jwt.js'
import { authenticateActiveCommercialUser } from '../http/activeUserAuth.js'
import { HttpError } from '../http/util.js'
import { PILOT_DECISION_MODEL as astra, PILOT_HELIUM_MODEL as helium } from '../platformDefaults.js'
import { CAPABILITY_SCHEMA_VERSION, ModelCatalogSnapshot } from '../billing/modelCatalog.js'
import { PricingCache } from '../billing/pricing.js'
import { InMemoryPreCheckRedis } from '../billing/preCheck.js'
import { PUBLIC_VISION_AUTHZ } from './helpers/grokVisionFixtures.js'
import { listAvailableDirectorModels } from '../grok/visionProxy.js'
import { createAntigravityDirectorAdapter } from '../http/proxy/antigravityDirectorAdapter.js'
import { encodeToGeminiRequest, type CanonicalStreamEvent } from '../http/proxy/canonicalIr/index.js'
import { decision, parseProposal, buildPilotPrompt, pilotBounds, type Decision } from '../http/routes/pilotProtocol.js'
import { decide, pilotRequestId, pilotRoute } from '../http/routes/pilotDecision.js'
import type { CommercialHttpDeps, RequestContext } from '../http/routes/shared.js'

const frame:Decision={
  v:1, task:randomUUID(),rev:1,seq:1,frame:'e'.repeat(24),goal:'确认节省流量已开启，已开启就不要操作，其他选项不要动。',
  scene:{app:'Settings',controls:[
    {ref:'c1',role:'checkbox',name:'节省流量',checked:true},
    {ref:'c2',role:'button',name:'编辑'},
    {ref:'c3',role:'checkbox',name:'其他',checked:true,enabled:false},
  ],windows:[],partial:false},
  mode:'guide',history:[],initial:'',model:helium,
}
const done={message:'核验状态',steps:[{op:'done',evidence:['c1']}]}
const text=JSON.stringify(done)
const usage={input_tokens:17,output_tokens:4,cache_read_input_tokens:5,cache_creation_input_tokens:0,reasoning_output_tokens:9}

test('read-only verification never grants input; guide needs live state-bearing references',()=>{
  assert.ok(decision.safeParse(frame).success)
  assert.deepEqual(parseProposal(text,frame),done)
  assert.deepEqual(parseProposal(text,{...frame,model:astra}),done)
  assert.match(buildPilotPrompt(frame),/guide严格只读/)
  assert.ok(!buildPilotPrompt(frame).includes(helium))
  for(const step of [
    {op:'done',evidence:['c2']},{op:'done',evidence:['c3']},{op:'done',evidence:['c1','c1']},
    {op:'done',evidence:['c4']},{op:'click',ref:'c1'},{op:'key',key:'enter'},
    {op:'point',x:10,y:12,mark:false},{op:'focus',ref:'c1'},
  ])assert.throws(()=>parseProposal(JSON.stringify({...done,steps:[step]}),{...frame,image:'AAAA'}))
  assert.throws(()=>parseProposal(JSON.stringify({...done,steps:[...done.steps,{op:'mark',ref:'c1'}]}),frame))
})

test('only Helium tolerates one fenced object, still requiring the exact typed schema',()=>{
  const ticks=String.fromCharCode(96).repeat(3)
  const fenced=ticks+'json\n'+text+'\n'+ticks
  assert.deepEqual(parseProposal(fenced,frame),done)
  assert.deepEqual(parseProposal(fenced.replaceAll('\n','\r\n'),frame),done)
  assert.throws(()=>parseProposal(fenced,{...frame,model:astra}))
  for (const bad of ['before '+fenced,fenced+' after',fenced+'\n'+fenced,
    fenced.replace('json','js'),fenced.replace('c1','c3'),fenced.replace('done','key'),
    fenced.replace(text,JSON.stringify({...done,script:'do not execute'}))]){
    assert.throws(()=>parseProposal(bad,frame),{code:'PILOT_BAD_PROPOSAL'})
  }
})

test('HTTP v1 negotiates the selected model; old clients keep Astra and mismatches never reroute',async t=>{
  const secret=randomUUID()+randomUUID()
  const deps={jwtSecret:secret,isSelfhostV5:true,redis:{incr:async()=>1,expire:async()=>1}} as unknown as CommercialHttpDeps
  const bindings:string[]=[]
  let executed=0
  const route=pilotRoute((req,k)=>authenticateActiveCommercialUser(req,k,{verifyActiveAccount:async()=>true}),
    async(_deps,id,selected)=>{
      assert.equal(id,7n)
      bindings.push(selected)
      return async input=>{
        assert.equal(input.model,selected)
        assert.equal(input.billTo,'user')
        executed++
        return {model:selected,requestId:input.requestId,text,usage}
      }
    })
  const server=createServer((req,res)=>{void route(req,res,{} as RequestContext,deps).catch(e=>{
    res.statusCode=e instanceof HttpError?e.status:500;res.end()
  })})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const address=server.address()
  assert.ok(address&&typeof address!=='string')
  const url='http://127.0.0.1:'+address.port+'/api/desktop/pilot/decision'
  const {token}=await signAccess({sub:'7',role:'user'},secret)
  const headers={authorization:'Bearer '+token,'content-type':'application/json'}
  const get=(q:string)=>fetch(url+q,{headers})
  const post=(patch:object,q='')=>fetch(url+q,{headers,method:'POST',body:JSON.stringify({...frame,...patch})})
  for(const q of ['?model=','?model=other','?model='+helium+'-remote','?model='+helium+'&model='+astra]){
    assert.equal((await get(q)).status,400)
  }
  for(const p of [{model:null},{model:'any'},{model:helium+'-remote'},{effort:'high'},{upstreamModel:'x'}]){
    assert.equal((await post(p)).status,400)
  }
  assert.equal((await post({},'?model='+astra)).status,400)
  assert.deepEqual(bindings,[])
  for(const model of [undefined,helium]){
    const caps=await (await get(model?'?model='+model:'')).json() as {model:string;effort:string}
    assert.equal(caps.model,model??astra)
    assert.equal(caps.effort,'low')
    const result=await (await post({model,task:randomUUID()})).json() as {model:string;effort:string;usage:unknown;proposal:unknown}
    assert.equal(result.model,model??astra)
    assert.equal(result.effort,'low')
    assert.deepEqual(result.usage,{input:22,output:13,cached:5,reasoning:9})
    assert.deepEqual(result.proposal,done)
  }
  assert.deepEqual(bindings,[astra,astra,helium,helium])
  assert.equal(executed,2)
  assert.equal(pilotRequestId(7n,frame),pilotRequestId(7n,{...frame,model:astra}))
  await assert.rejects(decide(7n,frame,async()=>({model:astra,text,usage,requestId:'x'}),new AbortController().signal),
    {code:'PILOT_UNAVAILABLE'})
  deps.isSelfhostV5=false
  assert.equal((await get(`?model=${helium}`)).status,200)
  assert.equal((await post({task:randomUUID()})).status,200)
  deps.pilotEnabled=false
  assert.equal((await get(`?model=${helium}`)).status,404)
  assert.equal((await post({})).status,404)
})

function snapshot(visibility:'public'|'admin'='public',low=true) {
  return new ModelCatalogSnapshot({
    entries:[{
      entryId:370,modelId:helium,engine:'antigravity',providerId:'antigravity',upstreamModelId:'gemini-helium-high',
      contextWindow:1_048_576,state:'active',lockVersion:1,placement:'local',
      capabilityProfile:{supportsVision:true,reasoning:{supported:low?['low','high']:['high'],codexModelDefault:null},
        ccb:{capabilityZero:false,supportsThinking:false}},
      capabilitySchemaVersion:CAPABILITY_SCHEMA_VERSION,
    }],aliases:new Map(),securityEpoch:7n,
    pricing:new Map([[helium,{modelId:helium,displayName:'Gemini Helium',inputPerMtok:200n,outputPerMtok:400n,
      cacheReadPerMtok:20n,cacheWritePerMtok:0n,multiplier:'1.000',visibility,sortOrder:0,defaultEffort:'high'}]]),
  })
}

test('Helium is a private, metered Pilot lane; authorization & low support are checked before charging',async()=>{
  let current=snapshot(),available=true
  const events:string[]=[]
  const deps:Parameters<typeof makeGrokRunner>[0]={
    catalog:{assertFresh:async()=>current},loadUserModelAuthz:async()=>PUBLIC_VISION_AUTHZ,
    getPool:()=>({}) as Pool,preCheckRedis:new InMemoryPreCheckRedis(),pricing:new PricingCache(),
    hasAntigravityDirectorAccount:async id=>available&&id===helium,
    runAntigravityDirector:async input=>{
      assert.equal(input.canonicalModel,helium)
      assert.equal(input.upstreamModel,'gemini-helium-low')
      events.push('run')
      return {text,usage}
    },
    pickAccountId:async()=>assert.fail('unexpected fallback'),
    preCheckWithCostFn:async(_r,input)=>{
      events.push('reserve')
      return {maxCost:input.maxCost,capped:false,originalMaxCost:input.maxCost,balance:1000n,
        reservation:{requestId:input.requestId,userId:String(input.userId)}}
    },
    startInflightJournalFn:async(_p,input)=>{
      assert.equal(input.model,helium)
      assert.equal(input.ctxJson?.upstreamModelId,'gemini-helium-low')
      assert.equal(input.ctxJson?.agentId,'desktop-pilot')
      events.push('journal')
      return true
    },
    settleDurableCodexBillingFn:async()=>{events.push('settle');return 'committed'},
    releasePreCheckFn:async()=>true,
  }
  const request={userId:7n,containerId:null,requestId:'unit:helium',model:helium,prompt:'test',billTo:'user' as const}
  const run=makeGrokRunner({...deps,desktopPilot:true})
  assert.deepEqual(await listAvailableDirectorModels(deps,7n),[])
  await assert.rejects(makeGrokRunner(deps)(request))
  await assert.rejects(run({...request,billTo:'platform'}))
  await assert.rejects(run({...request,model:helium+'-remote'}))
  current=snapshot('admin')
  await assert.rejects(run(request),{code:'PILOT_FORBIDDEN'})
  current=snapshot('public',false)
  await assert.rejects(run(request),{code:'PILOT_UNAVAILABLE'})
  current=snapshot()
  available=false
  await assert.rejects(run(request))
  assert.deepEqual(events,[])
  available=true
  assert.equal((await run(request)).model,helium)
  assert.deepEqual(events,['reserve','journal','run','settle'])
})

test('native Gemini JSON, low effort, inline screenshot and short output cap; no Studio model/key fallback',async()=>{
  let calls=0
  const adapter=createAntigravityDirectorAdapter({
    clientSecret:()=>'',desktopPilot:{userId:7n,maxTokens:pilotBounds.output},
    apiKeyPoolShouldQueryFn:()=>assert.fail('Helium must not negotiate the Google AI Studio key route'),
    driver:async ctx=>{
      calls++
      assert.equal(ctx.canonicalModel,helium)
      assert.equal(ctx.upstreamModel,'gemini-helium-low')
      assert.deepEqual(ctx.canonicalRequest.thinking,{enabled:true,effort:'low'})
      assert.equal(pilotBounds.output,3072)
      assert.equal(ctx.canonicalRequest.maxTokens,pilotBounds.output)
      assert.equal(ctx.canonicalRequest.messages[0]?.content[0]?.type,'image')
      const wire=encodeToGeminiRequest(ctx.canonicalRequest,{includeThinkingConfig:true})
      assert.equal((wire.generationConfig as Record<string,unknown>).responseMimeType,'application/json')
      async function* events():AsyncGenerator<CanonicalStreamEvent>{
        yield {type:'text_delta',text}
        yield {type:'message_end',stopReason:'stop',usage:{inputTokens:17,outputTokens:13,thoughtsTokens:9,cacheReadTokens:5,cacheWriteTokens:0}}
      }
      return {ok:true,mode:'canonical_stream',events:events(),accountId:8n,upstreamProtocol:'gemini'}
    },
  })
  const input={userId:7n,requestId:'p',canonicalModel:helium,upstreamModel:'gemini-helium-low',
    prompt:'JSON',image:{mediaType:'image/jpeg' as const,data:'AA=='}}
  assert.equal(await adapter.hasAntigravityDirectorAccount(helium),false)
  await assert.rejects(adapter.runAntigravityDirector({...input,userId:8n}))
  await assert.rejects(adapter.runAntigravityDirector({...input,upstreamModel:'gemini-helium-high'}))
  assert.deepEqual(await adapter.runAntigravityDirector(input),{text,usage})
  assert.equal(calls,1)
})
