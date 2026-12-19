import test from 'node:test'
import assert from 'node:assert/strict'
import { createDecisionClient, pilotHelium, pilotModel } from '../src/pilot/decision-client.mjs'

const base = 'https://example.com/api/desktop/pilot/decision'
const getAuth = () => ({origin:'https://example.com', accessToken:'test'})
const signal = new AbortController().signal
const frame = {task:'task1',rev:1,seq:1,frame:'abc',goal:'示例',scene:{app:'普通窗口'}}
const caps = model => ({v:1,model,effort:'low',vision:true,maxDecisions:12})
const usage = {input:400,output:100,cached:30,reasoning:88}

test('bind model at construction; Astra keeps the v1 wire contract; explicitly negotiate Helium before any scene', async()=>{
  for (const model of [pilotModel,pilotHelium]) {
    const calls=[]
    const fetchImpl=async(url,init)=>{
      calls.push([url,init.method,init.body&&JSON.parse(init.body)])
      assert.equal(init.redirect,'error')
      assert.equal(init.cache,'no-store')
      return Response.json({...caps(model),...init.body&&JSON.parse(init.body),usage})
    }
    const client=createDecisionClient({getAuth,fetchImpl,...model===pilotModel?{}:{model}})
    const next={...frame,seq:2}
    const result=await client(frame,signal)
    assert.equal(result.model,model)
    assert.deepEqual(result.usage,usage)
    await client(next,signal)
    assert.deepEqual(calls,[
      [base+(model===pilotModel?'':'?model=antigravity-gemini-helium'),'GET',undefined],
      [base,'POST',model===pilotModel?frame:{...frame,model}],
      [base,'POST',model===pilotModel?next:{...next,model}],
    ])
    await client({...frame,task:'task2'},signal)
    assert.equal(calls[3][1],'GET')
    assert.equal(Object.hasOwn(frame,'model'),false)
  }
})

test('no fallback POST on old server, wrong effort, lack of permission or unavailable model', async()=>{
  for(const [response,why] of [
    [Response.json(caps(pilotModel)),/未发送窗口信息/],
    [Response.json({...caps(pilotHelium),effort:'high'}),/未发送窗口信息/],
    [new Response('',{status:403}),/Helium Low 使用权限/],
    [new Response('',{status:503}),/Helium Low 暂不可用/],
  ]) {
    const requests=[]
    const client=createDecisionClient({getAuth, model:pilotHelium, fetchImpl:async(url,init)=>{
      requests.push([init.method,init.body])
      return response
    }})
    await assert.rejects(client(frame,signal),e=>why.test(e.userMessage))
    assert.deepEqual(requests,[['GET',undefined]])
  }
})

test('reject injected selector, model or effort drift, and stale credential origins',async()=>{
  for(const model of ['foo','gemini-helium-low','antigravity-gemini-helium-remote',null,{}]) {
    assert.throws(()=>createDecisionClient({getAuth,model}))
  }
  const calls=[]
  let origin='https://example.com',drift={model:pilotModel}
  const client=createDecisionClient({
    getAuth:()=>({...getAuth(),origin}),model:pilotHelium,
    fetchImpl:async(url,init)=>{
      calls.push([url,init.method])
      return Response.json({...caps(pilotHelium),...init.body&&{...frame,...drift,usage}})
    },
  })
  await assert.rejects(client({...frame,model:pilotModel},signal))
  assert.equal(calls.length,0)
  await assert.rejects(client(frame,signal),e=>e.userMessage.includes('模型不匹配'))
  drift={effort:'medium'}
  origin='https://elsewhere.example'
  await assert.rejects(client(frame,signal),e=>e.userMessage.includes('模型不匹配'))
  assert.deepEqual(calls[2],['https://elsewhere.example/api/desktop/pilot/decision?model=antigravity-gemini-helium','GET'])
})
