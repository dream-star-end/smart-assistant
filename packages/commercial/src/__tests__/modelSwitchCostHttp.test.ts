import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { signAccess } from '../auth/jwt.js'
import { ModelSwitchCostError } from '../billing/modelSwitchCost.js'
import { handleModelSwitchCost } from '../http/modelSwitchCost.js'
import type { CommercialHttpDeps } from '../http/handlers.js'
import { HttpError } from '../http/util.js'
import { masterCodexFailover, masterFailoverKey } from '../ws/bridge/masterCodexFailover.js'

test('cost API returns 503 for unavailable pricing and preserves user-action statuses', async () => {
  const jwtSecret = 'model-switch-http-test-secret-only-32-bytes'
  const { token } = await signAccess({ sub: '765', role: 'user' }, jwtSecret)
  for (const stage of ['validateTarget', 'quote', 'confirm', 'missing']) {
    for (const [code, status] of [
      ['MODEL_SWITCH_UNAVAILABLE', 503],
      ['MODEL_SWITCH_QUOTE_CHANGED', 409],
      ['MODEL_SWITCH_INSUFFICIENT_BALANCE', 409],
      ['MODEL_SWITCH_CONFIRMATION_REQUIRED', 409],
      ['UNAUTHORIZED_MODEL', 403],
      ['MODEL_NOT_AVAILABLE', 404],
    ] as const) {
      if (stage === 'missing' && status !== 503) continue
      const req = Readable.from([
        Buffer.from(
          JSON.stringify({
            requestId: 'm-http-cost',
            targetModel: 'gpt-6-astra',
            agentId: 'main',
            ...(stage === 'confirm' ? { quoteToken: 'fixture-quote' } : {}),
          }),
        ),
      ]) as IncomingMessage
      req.headers = { authorization: `Bearer ${token}` }
      req.url = '/api/me/sessions/own/model-switch-estimate'
      const service = {
        validateTarget: async () => {},
        quote: async () => {},
        confirm: async () => {},
        [stage]: async () => {
          throw new ModelSwitchCostError(code, 'fixture refusal')
        },
      }
      await assert.rejects(
        handleModelSwitchCost(
          req,
          {} as ServerResponse,
          {
            jwtSecret,
            modelSwitchCost: stage === 'missing' ? undefined : service,
          } as unknown as CommercialHttpDeps,
        ),
        (e) => e instanceof HttpError && e.status === status && e.code === code,
      )
    }
  }
})

test('cost preview follows an existing scoped automatic failover without mutating its pin', async t => {
  const jwtSecret = 'model-switch-http-sticky-test-secret'
  const { token } = await signAccess({ sub: '765', role: 'user' }, jwtSecret)
  const sessionId = 'model-switch-sticky-http'
  const key = masterFailoverKey('765', 'main', sessionId, 'webchat', 'dm')
  const priorFlag = process.env.OC_ANTIGRAVITY_FAILOVER
  process.env.OC_ANTIGRAVITY_FAILOVER = '1'
  t.after(() => {
    masterCodexFailover.clearSessionFailoverPin(key)
    if (priorFlag === undefined) delete process.env.OC_ANTIGRAVITY_FAILOVER
    else process.env.OC_ANTIGRAVITY_FAILOVER = priorFlag
  })
  const pin = masterCodexFailover.selectRuntimeFailover({
    sessionKey: key,
    failedModel: 'gpt-6.3-astra-400k',
    reason: 'no_available_account',
    immediateTrip: true,
    isRoutable: (model) => model === 'antigravity-gemini-4-neon',
  })
  assert.equal(pin?.toModel, 'antigravity-gemini-4-neon')
  let previewModel: unknown
  const request = Readable.from([
    Buffer.from(JSON.stringify({
      requestId: 'm-http-sticky',
      targetModel: 'gpt-6.3-astra-400k',
      agentId: 'main',
      text: '继续',
    })),
  ]) as IncomingMessage
  request.headers = { authorization: `Bearer ${token}` }
  request.url = '/api/me/sessions/' + sessionId + '/model-switch-estimate'
  const service = {
    validateTarget: async () => {},
    quote: async (...args: unknown[]) => {
      previewModel = args[3]
      return {}
    },
  }
  await handleModelSwitchCost(
    request,
    { setHeader() {}, end() {} } as unknown as ServerResponse,
    { jwtSecret, modelSwitchCost: service } as unknown as CommercialHttpDeps,
  )
  assert.equal(previewModel, 'antigravity-gemini-4-neon')
  assert.equal(masterCodexFailover.peekSessionFailoverPin(key, 'gpt-6.3-astra-400k')?.failoverModel,
    'antigravity-gemini-4-neon')
})
