import assert from 'node:assert/strict'
import { it } from 'node:test'
import { Readable } from 'node:stream'
import { createAntigravityDirectorAdapter } from '../http/proxy/antigravityDirectorAdapter.js'
import type { CanonicalRequest } from '../http/proxy/canonicalIr/index.js'
import { createStudioDirector } from '../http/proxy/studioDirectorAdapter.js'
import { directorModelOf } from '../media-studio/orchestrator/directorModel.js'
import { PNG_BASE64 } from './helpers/grokVisionFixtures.js'

it('studio routes real Codex wire format, xhigh and vision; no API key or duplicated reasoning', async () => {
  const model = directorModelOf({})
  assert.equal(model, 'gpt-6.3-astra')
  assert.equal(directorModelOf({directorModel:'kimi-k3'}), 'kimi-k3')
  let body: Record<string, unknown> = {}
  let calls = 0
  let api = false
  const director = createStudioDirector({
    pickAccount: async () => 7n,
    getTokenSnapshot: async () => ({token: Buffer.from('fixture'), refresh: null, expires_at: null}) as never,
    resolveEgress: async () => ({dispatcher: undefined}) as never,
    selectOpenAiApiKey: async () => { api = true; return null },
    requestFn: (async (_url: unknown, options: {body: string}) => {
      calls++
      body = JSON.parse(options.body)
      const events = [
        {type:'response.created', response:{id:'answer',model}},
        {type:'response.output_text.delta',delta:'镜头'},
        {type:'response.completed', response:{status:'completed',usage:{
          input_tokens:70,output_tokens:12,output_tokens_details:{reasoning_tokens:5},
        }}},
      ]
      return {statusCode:200,body:Readable.from(events.map(ev=>Buffer.from('data: '+JSON.stringify(ev)+'\n\n')))}
    }) as never,
  })
  const deltas: string[] = []
  const result = await director.runCodexDirector({
    canonicalModel:model,upstreamModel:model,userId:1n,requestId:'test',
    media: { audio: { mediaType: 'audio/wav', data: 'UklGRg==' } },
    prompt:'检查画面', image:{mediaType:'image/png', data:PNG_BASE64},
    onDelta: async (t) => { deltas.push(t) },
  })
  assert.equal(api,false)
  assert.equal(calls,1)
  assert.equal(body.model,model)
  assert.deepEqual(body.reasoning,{ effort:'xhigh' })
  assert.match(JSON.stringify(body.input),/input_image/)
  assert.match(JSON.stringify(body.input),/"type":"input_audio","audio_url":"data:audio\/wav;base64,UklGRg=="/)
  assert.match(String(body.instructions),/导演专家/)
  assert.deepEqual(deltas,['镜头'])
  assert.equal(result.usage.output_tokens,7)
  assert.equal(result.usage.reasoning_output_tokens,5)
})

it('no account means unavailable, not a switch to official OpenAI or another model', async () => {
  const adapter = createStudioDirector({pickAccount: async () => null})
  assert.equal(await adapter.hasCodexDirectorAccount(1n),false)
  await assert.rejects(adapter.runCodexDirector({
    canonicalModel:'gpt-6.3-astra',upstreamModel:'gpt-6.3-astra',userId:1n,requestId:'test',prompt:'hello',
  }), { code: 'GROK_VISION_MODEL_UNAVAILABLE' })
})

it('OCV5-1559: forwards system prompt into Codex instructions and Antigravity canonicalRequest.system', async () => {
  const model = directorModelOf({})
  let codexBody: Record<string, unknown> = {}
  const director = createStudioDirector({
    pickAccount: async () => 7n,
    getTokenSnapshot: async () => ({token: Buffer.from('fixture'), refresh: null, expires_at: null}) as never,
    resolveEgress: async () => ({dispatcher: undefined}) as never,
    selectOpenAiApiKey: async () => null,
    requestFn: (async (_url: unknown, options: {body: string}) => {
      codexBody = JSON.parse(options.body)
      const events = [
        {type:'response.created', response:{id:'sys-test',model}},
        {type:'response.output_text.delta',delta:'OK'},
        {type:'response.completed', response:{status:'completed',usage:{
          input_tokens:20,output_tokens:5,output_tokens_details:{reasoning_tokens:0},
        }}},
      ]
      return {statusCode:200,body:Readable.from(events.map(ev=>Buffer.from(`data: ${JSON.stringify(ev)}\n\n`)))}
    }) as never,
  })
  await director.runCodexDirector({
    canonicalModel:model,upstreamModel:model,userId:1n,requestId:'sys-codex',
    system:'  自定义导演协议  ',prompt:'检查分镜',
  })
  assert.match(String(codexBody.instructions),/导演专家/)
  assert.match(String(codexBody.instructions),/自定义导演协议/)

  const capturedAgRequests: CanonicalRequest[] = []
  const agAdapter = createAntigravityDirectorAdapter({
    clientSecret: () => 'secret',
    driver: (async (req: { canonicalRequest: CanonicalRequest }) => {
      capturedAgRequests.push(req.canonicalRequest)
      return {
        ok: true,
        mode: 'canonical_response',
        response: {
          content: [{ type: 'text', text: 'AG_OK' }],
          usage: { inputTokens: 10, outputTokens: 5, thoughtsTokens: 0 },
        },
      }
    }) as never,
  })
  await agAdapter.runAntigravityDirector({
    userId: 1n,
    requestId: 'sys-ag-1',
    canonicalModel: 'antigravity-gemini-4-neon',
    upstreamModel: 'gemini-4-neon-high',
    system: '  AG导演系统提示  ',
    prompt: '写分镜',
  })
  await agAdapter.runAntigravityDirector({
    userId: 1n,
    requestId: 'sys-ag-2',
    canonicalModel: 'antigravity-gemini-4-neon',
    upstreamModel: 'gemini-4-neon-high',
    system: '   ',
    prompt: '无系统提示',
  })
  assert.deepEqual(capturedAgRequests[0]?.system, ['AG导演系统提示'])
  assert.deepEqual(capturedAgRequests[1]?.system, [])
})
