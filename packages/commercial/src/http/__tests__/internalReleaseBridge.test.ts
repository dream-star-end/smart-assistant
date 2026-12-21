import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { hashSecret } from '../../auth/containerIdentity.js'
import { makeInternalReleaseBridgeHandler } from '../internalReleaseBridge.js'

function request(body: unknown, method = 'POST', url = '/v3/release/ride') {
  const req = Readable.from([JSON.stringify(body)]) as Readable & {
    method: string
    url: string
    headers: Record<string, string>
  }
  req.method = method
  req.url = url
  req.headers = { authorization: `Bearer oc-v3.9.${'b'.repeat(64)}` }
  return req
}

function response() {
  const headers = new Map<string, string>()
  let status = 0
  let text = ''
  const out = {
    get statusCode() {
      return status
    },
    set statusCode(value: number) {
      status = value
    },
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value)
    },
    writeHead(code: number) {
      status = code
    },
    end(value?: string) {
      text = value ?? ''
    },
    result() {
      return { status, headers, body: JSON.parse(text) as Record<string, unknown> }
    },
  }
  return out
}

function deps(
  runCli: (
    args: string[],
    timeoutMs: number,
  ) => Promise<{ code: number; stdout: string; stderr: string }>,
) {
  const secret = 'b'.repeat(64)
  return {
    env: { OC_V5_RELEASE_BRIDGE_ENABLED: '1', OC_V5_RELEASE_BRIDGE_ALLOWED_UIDS: '3' },
    identityRepo: {
      async findActiveByHostAndBoundIp() {
        return {
          id: 9,
          user_id: 3,
          bound_ip: '10.0.0.2',
          host_uuid: 'host-1',
          secret_hash: hashSecret(secret),
        }
      },
    },
    runCli,
  }
}

test('release bridge authenticates container and forwards only validated argv', async () => {
  let args: string[] = []
  const handler = makeInternalReleaseBridgeHandler(
    deps(async (next) => {
      args = next
      return {
        code: 0,
        stdout: '✓ lease ls-123 已登记:deploy:selfhost/ride lane=fast\n',
        stderr: '',
      }
    }),
  )
  const res = response()
  await handler(
    request({
      resource: 'deploy:selfhost',
      mode: 'ride',
      pr: 2005,
      lane: 'fast',
      autoMerge: true,
      mergeMethod: 'squash',
      callback: 'auto',
      callbackSession: 'agent:main:webchat:dm:session123',
      onSuccess: 'notice',
    }) as never,
    res as never,
    { hostUuid: 'host-1', boundIp: '10.0.0.2' },
  )
  assert.deepEqual(args, [
    'register',
    '--resource',
    'deploy:selfhost',
    '--mode',
    'ride',
    '--uid',
    '3',
    '--pr',
    '2005',
    '--lane',
    'fast',
    '--auto-merge',
    '--merge-method',
    'squash',
    '--callback',
    'auto',
    '--callback-session',
    'agent:main:webchat:dm:session123',
    '--on-success',
    'notice',
  ])
  assert.deepEqual(res.result().body, {
    ok: true,
    leaseId: 'ls-123',
    lane: 'fast',
    output: '✓ lease ls-123 已登记:deploy:selfhost/ride lane=fast',
  })
})

test('release bridge fails closed when host feature flag is absent', async () => {
  const handler = makeInternalReleaseBridgeHandler({
    ...deps(async () => ({ code: 0, stdout: '', stderr: '' })),
    env: {},
  })
  const res = response()
  await handler(
    request({ resource: 'deploy:selfhost', mode: 'ride', sha: 'a'.repeat(40) }) as never,
    res as never,
    { hostUuid: 'host-1', boundIp: '10.0.0.2' },
  )
  assert.equal(res.result().status, 404)
})

test('release bridge rejects auto-merge for a SHA and implicit callback destinations', async () => {
  const handler = makeInternalReleaseBridgeHandler(
    deps(async () => ({ code: 0, stdout: '', stderr: '' })),
  )
  const shaRes = response()
  await handler(
    request({
      resource: 'deploy:selfhost',
      mode: 'ride',
      sha: 'a'.repeat(40),
      autoMerge: true,
    }) as never,
    shaRes as never,
    { hostUuid: 'host-1', boundIp: '10.0.0.2' },
  )
  assert.equal(shaRes.result().status, 400)
  const callbackRes = response()
  await handler(
    request({ resource: 'deploy:selfhost', mode: 'ride', sha: 'a'.repeat(40) }) as never,
    callbackRes as never,
    { hostUuid: 'host-1', boundIp: '10.0.0.2' },
  )
  assert.equal(callbackRes.result().status, 400)
})

test('release bridge status requires an id and scopes the host query to the container uid', async () => {
  let args: string[] = []
  const handler = makeInternalReleaseBridgeHandler(
    deps(async (next) => {
      args = next
      return {
        code: 0,
        stdout: JSON.stringify({
          leases: [{ id: 'ls-123' }],
          pr_leases: [],
          trains: [{ id: 'host-global-train' }],
          outbox_pending: [{ id: 'host-global-outbox' }],
        }),
        stderr: '',
      }
    }),
  )
  const missing = response()
  await handler(request({}, 'GET', '/v3/release/status') as never, missing as never, {
    hostUuid: 'host-1',
    boundIp: '10.0.0.2',
  })
  assert.equal(missing.result().status, 400)
  const found = response()
  await handler(
    request({}, 'GET', '/v3/release/status?id=ls-123&resource=deploy%3Aselfhost') as never,
    found as never,
    { hostUuid: 'host-1', boundIp: '10.0.0.2' },
  )
  assert.deepEqual(args, [
    'status',
    '--json',
    '--resource',
    'deploy:selfhost',
    '--id',
    'ls-123',
    '--uid',
    '3',
  ])
  assert.deepEqual(found.result().body.leases, [{ id: 'ls-123' }])
  assert.deepEqual(found.result().body.trains, [])
  assert.deepEqual(found.result().body.outboxPending, [])
})
