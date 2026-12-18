import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { signAccess } from '../auth/jwt.js'
import { authenticateActiveCommercialUser } from '../http/activeUserAuth.js'
import { pilotRoute, decide, pilotRequestId, runPilotModel } from '../http/routes/pilotDecision.js'
import { buildPilotPrompt, decision, parseProposal, type Decision } from '../http/routes/pilotProtocol.js'
import { HttpError } from '../http/util.js'
import type { CommercialHttpDeps, RequestContext } from '../http/routes/shared.js'
import type { GrokRunner } from '../grok/visionProxy.js'
import { PILOT_DECISION_MODEL as model } from '../platformDefaults.js'

const sample:Decision={v:1,task:randomUUID(),rev:1,seq:1,frame:'c'.repeat(24),goal:'打开设置',mode:'act',
  history:[],initial:'',scene:{app:'Example',controls:[
    {ref:'c1',name:'设置',role:'button',enabled:true},
    {ref:'c2',name:'导出',role:'button',enabled:false},
  ],windows:[],partial:false}}
const proposal={message:'打开设置',steps:[{op:'click',ref:'c1'}]}
const result={model,requestId:'x',text:JSON.stringify(proposal),
  usage:{input_tokens:42,output_tokens:12,reasoning_output_tokens:7,cache_read_input_tokens:5,cache_creation_input_tokens:0}}

test('closed pilot protocol: malformed inputs, disabled or foreign references and unbound coordinates fail',()=>{
  for(const patch of [{v:2},{seq:13},{task:'bad'},{goal:''},{upstream:'foo'},{model:'x'},{image:'!!!'}]){
    assert.equal(decision.safeParse({...sample,...patch}).success,false)
  }
  for(const step of [{op:'click',ref:'c2'},{op:'click',ref:'c3'},{op:'click',ref:'c1',code:'x'},
    {op:'point',mark:false,x:34,y:93},{op:'focus',ref:'c1'},{op:'type'},{op:'key',key:'cmd+q'},
    {op:'done',evidence:[]},{op:'shell'},{op:'scroll',delta:0}]){
    assert.throws(()=>parseProposal(JSON.stringify({message:'x',steps:[step]}),sample),{code:'PILOT_BAD_PROPOSAL'})
  }
  assert.throws(()=>parseProposal(result.text,{...sample,mode:'guide'}))
  assert.throws(()=>parseProposal(result.text,{...sample,mode:'verify'}))
  assert.equal(parseProposal(JSON.stringify({message:'核验',steps:[{op:'done',evidence:['c1']}]}),
    {...sample,mode:'verify'}).steps[0]?.op,'done')
  assert.deepEqual(parseProposal(result.text,sample),proposal)
  assert.match(buildPilotPrompt(sample),/checked/)
  const drag=JSON.stringify({message:'移动',steps:[{op:'dragPoint',x:10,y:20,toX:30,toY:40}]})
  assert.throws(()=>parseProposal(drag,sample))
  assert.throws(()=>parseProposal(drag,{...sample,image:'AA==',mode:'guide'}))
  assert.equal(parseProposal(drag,{...sample,image:'AA=='}).steps[0]?.op,'dragPoint')
  const page=JSON.stringify({message:'继续观察',steps:[{op:'more'}]})
  assert.throws(()=>parseProposal(page,sample))
  assert.equal(parseProposal(page,{...sample,scene:{...sample.scene,partial:true}}).steps.length,1)
})

test('deterministic billing identity is user and revision scoped; decisions include real usage; no free lane',async()=>{
  const key=pilotRequestId(6n,sample)
  assert.equal(key,pilotRequestId(6n,{...sample,goal:'other'}))
  assert.notEqual(key,pilotRequestId(7n,sample))
  assert.notEqual(key,pilotRequestId(6n,{...sample,rev:2}))
  const controller=new AbortController()
  const reply=await decide(6n,sample,async x=>{
    assert.equal(x.billTo,'user')
    assert.equal(x.requestId,key)
    assert.equal(x.model,'gpt-6.3-astra')
    assert.equal(x.rateKey,'desktop-pilot:6')
    return result
  },controller.signal)
  assert.deepEqual(reply.usage,{input:47,output:19,cached:5,reasoning:7})
  assert.equal(reply.frame,sample.frame)
  await assert.rejects(decide(6n,sample,async()=>{controller.abort();return result},controller.signal),{name:'AbortError'})
})

test('Astra transport only goes to official Responses with low effort and refuses model drift, no-usage and tool events',async()=>{
  const input={canonicalModel:model,upstreamModel:model,requestId:'fixture',userId:6n,prompt:'JSON',
    image:{mediaType:'image/jpeg' as const,data:'AA=='},logger:undefined as never}
  const raw={model,status:'completed',output:[{type:'message',content:[{type:'output_text',text:result.text}]}],
    usage:{input_tokens:47,output_tokens:19,input_tokens_details:{cached_tokens:5},output_tokens_details:{reasoning_tokens:7}}}
  const response=await runPilotModel(input,'fake-test',async(url,cfg)=>{
    assert.equal(url,'https://api.openai.com/v1/responses')
    assert.equal(cfg?.redirect,'error')
    const body=JSON.parse(String(cfg?.body))
    assert.equal(body.reasoning.effort,'low');assert.equal(body.store,false)
    assert.equal(body.tools,undefined)
    assert.equal(body.input[0].content[1].image_url,'data:image/jpeg;base64,AA==')
    assert.ok(!JSON.stringify(body).includes('fake-test'))
    return Response.json(raw)
  })
  assert.deepEqual(response,{text:result.text,usage:result.usage})
  for(const x of [{model:'other'},{usage:null},{status:'incomplete'},{output:[{type:'function_call'}]}]){
    await assert.rejects(runPilotModel(input,'fake',async()=>Response.json({...raw,...x})),{code:'PILOT_UPSTREAM'})
  }
})

test('real HTTP bearer, active account, capability negotiation and POST; no producer in other editions',async t=>{
  const secret=randomUUID()+randomUUID()
  let calls=0,active=true
  const run:GrokRunner=async x=>{calls++; assert.equal(x.userId,6n);return result}
  const deps={jwtSecret:secret,isSelfhostV5:true,redis:{incr:async()=>1,expire:async()=>1}}as unknown as CommercialHttpDeps
  const route=pilotRoute((req,k)=>authenticateActiveCommercialUser(req,k,{verifyActiveAccount:async()=>active}),async()=>run)
  const server=createServer((req,res)=>{void route(req,res,{} as RequestContext,deps).catch(e=>{
    res.statusCode=e instanceof HttpError?e.status:500;res.end()
  })})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const addr=server.address();assert.ok(addr&&typeof addr!=='string')
  const url='http://127.0.0.1:'+addr.port+'/api/desktop/pilot/decision'
  const {token}=await signAccess({sub:'6',role:'user'},secret)
  const headers={authorization:'Bearer '+token,'content-type':'application/json'}
  assert.equal((await fetch(url)).status,401)
  active=false;assert.equal((await fetch(url,{headers})).status,403)
  active=true;assert.equal((await fetch(url,{headers})).status,200)
  const post=(body:object)=>fetch(url,{method:'POST',headers,body:JSON.stringify(body)})
  assert.equal((await post({...sample,system:'not allowed'})).status,400)
  const r=await post(sample);assert.equal(r.status,200)
  const data=await r.json() as {proposal:unknown};assert.deepEqual(data.proposal,proposal)
  deps.isSelfhostV5=false
  assert.equal((await post(sample)).status,404)
  assert.equal(calls,1)
})
