/**
 * OCV5-1151 / P1-3: boundary REST contract validator (`TypeCompiler` over the protocol SSOT).
 * Run: npx tsx --test packages/commercial/src/http/__tests__/contractValidator.test.ts
 */
import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, it } from 'node:test'
import {
  AuthLoginResponseSchema,
  AuthRefreshResponseSchema,
  HTTP_REST_CONTRACTS,
  type HttpRouteContractDef,
} from '@openclaude/protocol'
import {
  CONTRACT_STRICT_REQ_ENV,
  collectContractIssues,
  compileContract,
  contractPayload,
  enforceRequestContract,
  observeHttpRestPreRoute,
  precompileContractValidators,
  resolveContractStrictMode,
  validateRequestContract,
} from '../contractValidator.js'
import { tryHandleExternalAnthropicRoute } from '../routes/preRouteDispatch.js'
import type { CommercialHttpDeps } from '../routes/shared.js'
import { HttpError } from '../util.js'

type Logged = { msg: string; fields?: Record<string, unknown> }
const makeLog = () => {
  const lines: Logged[] = []
  return { lines, log: { warn: (msg: string, fields?: Record<string, unknown>) => lines.push({ msg, fields }) } }
}

const LOGIN = 'POST /api/auth/login'
const goodLogin = { email: 'a@b.co', password: 'hunter2', turnstile_token: 't' }

describe('contractValidator: strict mode resolution', () => {
  it('defaults to observe; 1/enforce → enforce; 0/off → off; junk → observe', () => {
    assert.equal(resolveContractStrictMode({}), 'observe')
    assert.equal(resolveContractStrictMode({ [CONTRACT_STRICT_REQ_ENV]: '' }), 'observe')
    assert.equal(resolveContractStrictMode({ [CONTRACT_STRICT_REQ_ENV]: 'wat' }), 'observe')
    assert.equal(resolveContractStrictMode({ [CONTRACT_STRICT_REQ_ENV]: '1' }), 'enforce')
    assert.equal(resolveContractStrictMode({ [CONTRACT_STRICT_REQ_ENV]: 'Enforce' }), 'enforce')
    assert.equal(resolveContractStrictMode({ [CONTRACT_STRICT_REQ_ENV]: '0' }), 'off')
    assert.equal(resolveContractStrictMode({ [CONTRACT_STRICT_REQ_ENV]: 'off' }), 'off')
  })
})

describe('contractValidator: request side', () => {
  it('valid + legacy-extra-field bodies produce no issues and no log', () => {
    const { lines, log } = makeLog()
    enforceRequestContract(LOGIN, goodLogin, log, { [CONTRACT_STRICT_REQ_ENV]: '1' })
    enforceRequestContract(LOGIN, { ...goodLogin, legacyOnly: [1, 2, 3] }, log, {
      [CONTRACT_STRICT_REQ_ENV]: '1',
    })
    assert.equal(lines.length, 0)
    assert.deepEqual(validateRequestContract(LOGIN, goodLogin), [])
  })

  it('observe (default) logs violations but NEVER rejects the legacy client', () => {
    const { lines, log } = makeLog()
    assert.doesNotThrow(() => enforceRequestContract(LOGIN, { email: 'a@b.co' }, log, {}))
    assert.equal(lines.length, 1)
    assert.equal(lines[0]!.msg, 'contract_request_violation')
    assert.equal(lines[0]!.fields!.mode, 'observe')
    assert.equal(lines[0]!.fields!.route, LOGIN)
  })

  it('enforce throws the standard HttpError(400, VALIDATION) with issue paths', () => {
    const { log } = makeLog()
    assert.throws(
      () => enforceRequestContract(LOGIN, { email: 'a@b.co' }, log, { [CONTRACT_STRICT_REQ_ENV]: '1' }),
      (err: unknown) => {
        assert.ok(err instanceof HttpError)
        assert.equal(err.status, 400)
        assert.equal(err.code, 'VALIDATION')
        assert.ok(err.issues && err.issues.length > 0)
        assert.ok(err.issues.some((i) => i.path === '/password' || i.path === '/turnstile_token'))
        return true
      },
    )
  })

  it('off disables the check entirely', () => {
    const { lines, log } = makeLog()
    assert.doesNotThrow(() => enforceRequestContract(LOGIN, 42, log, { [CONTRACT_STRICT_REQ_ENV]: '0' }))
    assert.equal(lines.length, 0)
  })

  it('never leaks request values (passwords/tokens) into logs or issues', () => {
    const { lines, log } = makeLog()
    enforceRequestContract(LOGIN, { email: 7, password: 'S3cr3t-Value', turnstile_token: 'TOK-XYZ' }, log, {})
    const dump = JSON.stringify(lines)
    assert.ok(!dump.includes('S3cr3t-Value'))
    assert.ok(!dump.includes('TOK-XYZ'))
  })

  it('routes without a request contract / unknown routes are a no-op', () => {
    const { lines, log } = makeLog()
    enforceRequestContract('GET /api/me', undefined, log, { [CONTRACT_STRICT_REQ_ENV]: '1' })
    enforceRequestContract('GET /api/not-registered', { a: 1 }, log, { [CONTRACT_STRICT_REQ_ENV]: '1' })
    assert.equal(lines.length, 0)
    assert.equal(validateRequestContract('GET /api/me', {}), null)
  })

  it('PATCH /api/sites/:slug: open schema accepts extras, rejects bad enum', () => {
    const route = 'PATCH /api/sites/:slug'
    assert.deepEqual(validateRequestContract(route, { title: 't', futureKnob: true }), [])
    assert.ok((validateRequestContract(route, { visibility: 'secret' }) ?? []).length > 0)
  })
})

describe('contractValidator: response side + compile cache', () => {
  const goodLoginResponse = {
    user: {
      id: '1',
      email: 'a@b.co',
      email_verified: true,
      role: 'user' as const,
      display_name: null,
      avatar_url: null,
      credits: '0',
    },
    access_token: 'jwt',
    access_exp: 1,
    refresh_exp: 2,
    remember: true,
  }

  it('contractPayload is an identity helper that warns on drift (non-production)', () => {
    const { lines, log } = makeLog()
    const ok = contractPayload(AuthLoginResponseSchema, goodLoginResponse, log, LOGIN, {})
    assert.equal(ok, goodLoginResponse)
    assert.equal(lines.length, 0)
    const bad = { access_token: 'x' } as unknown as typeof goodLoginResponse
    const out = contractPayload(AuthLoginResponseSchema, bad, log, LOGIN, {})
    assert.equal(out, bad, 'payload is never mutated or replaced')
    assert.equal(lines.length, 1)
    assert.equal(lines[0]!.msg, 'contract_response_violation')
  })

  it('response observation is silent in production unless enforce, and off when disabled', () => {
    const { lines, log } = makeLog()
    const bad = { access_token: 'x' } as never
    contractPayload(AuthRefreshResponseSchema, bad, log, 'r', { NODE_ENV: 'production' })
    contractPayload(AuthRefreshResponseSchema, bad, log, 'r', {
      NODE_ENV: 'production',
      [CONTRACT_STRICT_REQ_ENV]: '0',
    })
    assert.equal(lines.length, 0)
    contractPayload(AuthRefreshResponseSchema, bad, log, 'r', {
      NODE_ENV: 'production',
      [CONTRACT_STRICT_REQ_ENV]: '1',
    })
    assert.equal(lines.length, 1)
  })

  it('compileContract caches one TypeCompiler checker per schema; precompile covers the registry', () => {
    assert.equal(compileContract(AuthLoginResponseSchema), compileContract(AuthLoginResponseSchema))
    const n = precompileContractValidators()
    const expected = Object.values(HTTP_REST_CONTRACTS).reduce((a, d) => a + (d.request ? 2 : 1), 0)
    assert.equal(n, expected)
    assert.ok(collectContractIssues(AuthLoginResponseSchema, {}).length > 0)
  })

  it('every registered contract response/request schema compiles under TypeCompiler', () => {
    for (const [key, def] of Object.entries(HTTP_REST_CONTRACTS)) {
      assert.doesNotThrow(() => compileContract(def.response), key)
      const reqSchema = def.request
      if (reqSchema) assert.doesNotThrow(() => compileContract(reqSchema), key)
    }
  })

  it('observe mode fails open on injected internal validator errors without turning traffic into HTTP 500', async () => {
    const brokenContracts = {
      'GET /api/me': {
        method: 'GET',
        path: '/api/me',
        get query(): never {
          throw new Error('injected-schema-getter-explosion')
        },
        response: AuthLoginResponseSchema,
      } as unknown as HttpRouteContractDef,
    }
    const { lines, log } = makeLog()
    const fakeReq = { headers: {} } as unknown as IncomingMessage
    const fakeRes = {} as unknown as ServerResponse

    // 1. In default observe mode, internal exception is caught, logged, and returns null (fail-open)
    const observed = observeHttpRestPreRoute({
      req: fakeReq,
      res: fakeRes,
      method: 'GET',
      url: '/api/me?foo=1',
      log,
      env: {},
      contracts: brokenContracts,
    })
    assert.equal(observed, null)
    assert.equal(lines.length, 1)
    assert.equal(lines[0]!.msg, 'contract_observer_internal_error')
    assert.match(String(lines[0]!.fields?.err), /injected-schema-getter-explosion/)

    // 2. In enforce mode, internal validator errors still throw fail-closed
    assert.throws(
      () =>
        observeHttpRestPreRoute({
          req: { headers: {} } as unknown as IncomingMessage,
          res: fakeRes,
          method: 'GET',
          url: '/api/me?foo=1',
          log,
          env: { [CONTRACT_STRICT_REQ_ENV]: 'enforce' },
          contracts: brokenContracts,
        }),
      /injected-schema-getter-explosion/,
    )

    // 3. Through preRouteDispatch tryHandleExternalAnthropicRoute: a poisonous req.url getter or
    //    internal observer throw in observe mode logs warning and lets normal route dispatch continue
    const warnEvents: Logged[] = []
    const fullLogger = {
      warn: (msg: string, fields?: Record<string, unknown>) => warnEvents.push({ msg, fields }),
      info: () => {},
      error: () => {},
      debug: () => {},
      child: () => fullLogger,
    }
    let statusWritten = 0
    const dispatchReq = {
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
      get url(): string {
        throw new Error('injected-url-getter-boom')
      },
    } as unknown as IncomingMessage
    const dispatchRes = {
      headersSent: false,
      statusCode: 200,
      setHeader() {},
      end(this: { statusCode: number }) {
        statusWritten = this.statusCode
      },
    } as unknown as ServerResponse

    const prevStrict = process.env[CONTRACT_STRICT_REQ_ENV]
    delete process.env[CONTRACT_STRICT_REQ_ENV]
    try {
      const intercepted = await tryHandleExternalAnthropicRoute({
        req: dispatchReq,
        res: dispatchRes,
        path: '/api/me',
        safeLogPath: '/api/me',
        method: 'GET',
        deps: {} as CommercialHttpDeps,
        httpLogger: fullLogger as never,
      })
      assert.equal(intercepted, false, 'observe mode must fail-open and fall through to router')
      assert.equal(statusWritten, 0)
      assert.equal(warnEvents.length, 1)
      assert.equal(warnEvents[0]!.msg, 'contract_observer_internal_error')
    } finally {
      if (prevStrict === undefined) delete process.env[CONTRACT_STRICT_REQ_ENV]
      else process.env[CONTRACT_STRICT_REQ_ENV] = prevStrict
    }
  })
})
