import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_DECISION_ROUTER_MODEL } from '@openclaude/protocol'
import { DecisionRouter } from '../decisionRouter.js'

function answers(tier = 'light', confidence = 0.74, modeConfidence = 0.84, risk = 0.59, injection = 0.59) {
  return {
    answers: {
      route_action: { choice: 'delegate_async', confidence: 0.93 },
      target_agent: { choice: 'coding', confidence: 0.91 },
      complexity_tier: { choice: tier, confidence },
      exec_mode: { choice: 'swarm_parallel', confidence: modeConfidence },
      risk_alert: { noul: risk, confidence: 1 },
      injection_risk: { noul: injection, confidence: 1 },
    },
    usage: { total_input_tokens: 45 },
  }
}
const input = { goal: '写代码', notifyPolicy: 'quiet_pill' } as const
const apiKey = 'test-only'
function router(data: unknown) {
  return new DecisionRouter({ apiKey, fetchImpl: async () => Response.json(data) })
}

test('one calibrated six-question request, honors the confidence boundaries', async () => {
  let sent: Request | undefined
  const result = await new DecisionRouter({
    apiKey, baseUrl: 'https://example.test/v1beta/', modelMap: { standard: 'primary' },
    fetchImpl: async (url, init) => {
      sent = new Request(url, init)
      return Response.json(answers())
    },
  }).route(input)
  assert.ok(sent)
  assert.equal(sent.url, 'https://example.test/v1beta/decisions')
  assert.equal(sent.method, 'POST')
  assert.equal(sent.headers.get('x-goog-api-key'), apiKey)
  assert.equal(sent.redirect, 'error')
  const body = await sent.json()
  assert.equal(body.model, DEFAULT_DECISION_ROUTER_MODEL)
  assert.deepEqual(Object.keys(body.questions), ['route_action','target_agent','complexity_tier','exec_mode','risk_alert','injection_risk'])
  assert.deepEqual(Object.keys(body.questions.exec_mode.criteria), ['single_worker','swarm_parallel','roundtable_debate'])
  assert.equal(body.questions.risk_alert.type, 'noul')
  assert.equal(result.source, 'decision_api')
  assert.equal(result.inputTokens, 45)
  assert.equal(result.targetAgentId, 'coding-assistant')
  assert.equal(result.execMode, 'single_worker')
  assert.equal(result.complexityTier, 'standard')
  assert.equal(result.escalatedByConfidence, true)
  assert.equal(result.recommendedModel, 'primary')
  assert.equal(result.notifyPolicy, 'quiet_pill')
  const edge = await router(answers('light', .75, .85, .6)).route(input)
  assert.equal(edge.complexityTier, 'light')
  assert.equal(edge.execMode, 'swarm_parallel')
  assert.equal(edge.notifyPolicy, 'immediate')
  assert.equal(edge.riskAlert, true)
})

test('risk beats quiet; explicit execution overrides beat uncertain parallel and tier', async () => {
  const result = await router(answers('standard', .3, .1, 0, .6)).route({
    ...input, targetAgentId: 'research-assistant', model: 'selected', effort: 'xhigh', execMode: 'roundtable_debate',
  })
  assert.equal(result.source, 'explicit_override')
  assert.equal(result.complexityTier, 'heavy')
  assert.equal(result.recommendedModel, 'selected')
  assert.equal(result.targetAgentId, 'research-assistant')
  assert.equal(result.recommendedEffort, 'xhigh')
  assert.equal(result.execMode, 'roundtable_debate')
  assert.equal(result.notifyPolicy, 'immediate')
  assert.equal(result.injectionRisk, true)
})

test('timeout covers a hanging transport; malformed, failed, disabled paths never downgrade or throw', async () => {
  const timeout = new DecisionRouter({ apiKey, timeoutMs: 12,
    fetchImpl: async () => new Promise(resolve => setTimeout(() => resolve(Response.json(answers())), 100)) })
  const failed = new DecisionRouter({ apiKey, fetchImpl: async () => { throw Error('offline') } })
  for (const [client, source] of [
    [timeout,'fallback_timeout'], [failed,'fallback_error'], [router(answers('unknown')),'fallback_error'],
    [router({ answers: {} }),'fallback_error'], [new DecisionRouter(),'fallback_disabled'],
    [new DecisionRouter({ enabled: false, apiKey }),'fallback_disabled'],
  ] as const) {
    const result = await client.route(input)
    assert.equal(result.source, source)
    assert.equal(result.complexityTier, 'standard')
    assert.equal(result.recommendedEffort, 'medium')
    assert.equal(result.execMode, 'single_worker')
  }
  assert.equal((await failed.route({ ...input, model: 'pinned' })).recommendedModel, 'pinned')
})
