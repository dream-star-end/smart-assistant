import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getReleaseStatus, registerReleaseRide } from '../ocReleaseBridgeClient.js'

const env: NodeJS.ProcessEnv = {
  OPENCLAUDE_V3_MASTER_BASE_URL: 'http://172.30.0.1:18791',
  OPENCLAUDE_V3_CONTAINER_TOKEN: `oc-v3.9.${'b'.repeat(64)}`,
}

test('registerReleaseRide sends the narrow authenticated ride contract', async () => {
  let url = ''
  let auth = ''
  let body: unknown
  const result = await registerReleaseRide(
    {
      resource: 'deploy:selfhost',
      mode: 'ride',
      pr: 2005,
      lane: 'fast',
      autoMerge: true,
      mergeMethod: 'squash',
      callback: 'auto',
      callbackSession: 'agent:main:webchat:dm:session123',
      onSuccess: 'notice',
    },
    {
      env,
      fetchImpl: async (input, init) => {
        url = String(input)
        auth = String((init?.headers as Record<string, string>)?.Authorization ?? '')
        body = JSON.parse(String(init?.body ?? '{}'))
        return new Response(
          JSON.stringify({ ok: true, leaseId: 'ls-123', inserted: true, lane: 'fast' }),
          { status: 200 },
        )
      },
    },
  )
  assert.equal(url, 'http://172.30.0.1:18791/v3/release/ride')
  assert.equal(auth, `Bearer ${env.OPENCLAUDE_V3_CONTAINER_TOKEN}`)
  assert.deepEqual(body, {
    resource: 'deploy:selfhost',
    mode: 'ride',
    pr: 2005,
    lane: 'fast',
    autoMerge: true,
    mergeMethod: 'squash',
    callback: 'auto',
    callbackSession: 'agent:main:webchat:dm:session123',
    onSuccess: 'notice',
  })
  assert.equal(result.leaseId, 'ls-123')
})

test('getReleaseStatus reads the host-owned status projection without DB access', async () => {
  let url = ''
  const result = await getReleaseStatus(
    { resource: 'deploy:selfhost', id: 'ls-123' },
    {
      env,
      fetchImpl: async (input) => {
        url = String(input)
        return new Response(
          JSON.stringify({
            ok: true,
            leases: [{ id: 'ls-123' }],
            prLeases: [],
            trains: [],
            outboxPending: [],
          }),
          { status: 200 },
        )
      },
    },
  )
  assert.equal(
    url,
    'http://172.30.0.1:18791/v3/release/status?resource=deploy%3Aselfhost&id=ls-123',
  )
  assert.deepEqual(result.leases, [{ id: 'ls-123' }])
})

test('getReleaseStatus rejects enumeration without a lease id', async () => {
  await assert.rejects(
    () =>
      getReleaseStatus(
        { resource: 'deploy:selfhost', id: '' },
        { env, fetchImpl: async () => new Response('{}') },
      ),
    /租约 id 无效/,
  )
})
