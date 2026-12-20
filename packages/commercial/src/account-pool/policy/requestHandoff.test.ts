import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { canHandoffRequest, isSelfContainedRequest, readHandoffError, readHandoffPreview } from './requestHandoff.js'

const quota = { status: 429, headers: new Headers(), body: '{"error":{"code":"usage_limit_reached"}}', attempt: 0, committed: false }
test('one explicit refusal, never an ambiguous rejection, replay, abort or committed response', () => {
  assert.ok(canHandoffRequest(quota))
  for (const delta of [{attempt:1},{attempt:-1},{committed:true},{signal:AbortSignal.abort()},
    {status:200},{status:403},{status:401},{status:503},{status:402,body:'Payment required'},
    {body:'{"error":{"code":"rate_limited","message":"usage_limit_reached"}}'},
    {body:'{"error":{"status":"RESOURCE_EXHAUSTED"}}'}, {body:'quota_exhausted', headers:new Headers({'retry-after':'7200'})}]) {
    assert.equal(canHandoffRequest({...quota,...delta}),false)
  }
  for (const body of ['{"name":"GoUsageLimitError"}','{"error":{"details":[{"reason":"QUOTA_EXHAUSTED"}]}}',
    '{"error":{"code":"insufficient_quota"}}']) assert.ok(canHandoffRequest({...quota,body}))
  assert.ok(canHandoffRequest({...quota,status:403,explicitQuota:true}))
  assert.ok(canHandoffRequest({...quota,body:'full',explicitQuota:true}))
  for (const body of ['{"usage":{},"error":{"code":"quota_exhausted"}}', '{"response":{}}',
    '{"choices":[{}]}','{"output":[]}', 'event: error\ndata: {}', '{"error":{']) {
    assert.equal(canHandoffRequest({...quota,body,explicitQuota:true}),false)
  }
  assert.equal(canHandoffRequest({...quota,headers:new Headers({'content-type':'text/event-stream'}),explicitQuota:true}),false)
})
test('no remote resource dependencies, allow inline tools and schemas', () => {
  assert.ok(isSelfContainedRequest({messages:[{role:'user',content:[{type:'tool_result',content:'file_id'}]}],
    tools:[{name:'test',input_schema:{properties:{file_id:{type:'string'}}}}]}))
  for (const value of [{previous_response_id:'a'},{request:{cachedContent:'b'}},{tools:[{type:'mcp'}]},
    {messages:[{content:[{file_id:'abc'}]}]},{contents:[{parts:[{fileData:{fileUri:'a'}}]}]},
    {input:[{type:'thinking',signature:'abc'}]}, {container:'a'}]) assert.equal(isSelfContainedRequest(value),false)
})
test('bounded refusal previews preserve original response even over cap', async () => {
  for (const length of [0,100,65536,65537,150000]) {
    const data = 'x'.repeat(length)
    const res = new Response(data)
    assert.equal(await readHandoffPreview(res),length>65536?'':data)
    assert.equal(await res.text(),data)
    const probe = await readHandoffError(Readable.from([data.slice(0,2),data.slice(2,68000),data.slice(68000)]))
    assert.equal(probe.preview,length>65536?'':data)
    let seen=''
    for await(const chunk of probe.body) seen+=chunk.toString()
    assert.equal(seen,data)
  }
})
