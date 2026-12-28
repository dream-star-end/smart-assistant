import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'pg'
import { createPgIdentityRepo } from '../../auth/containerIdentity.js'
import { findActiveByHostAndBoundIp } from '../../compute-pool/queries.js'
import { resetPool, setPoolOverride } from '../../db/index.js'
import { getRuntimeChannel } from '../../runtimeChannel.js'
import { exchangeAccountOAuth, startAccountOAuth } from '../oauth.js'

test('identity and compute read the same active Docker row, scoped by host, address and runtime', async () => {
  const hash = Buffer.alloc(32)
  let calls = 0
  const pool = {
    async query(text: string, values: string[]) {
      calls++
      assert.match(text, /state='active'/)
      assert.match(text, /runtime_kind = 'docker'/)
      assert.match(text, /host_uuid = \$1\s+AND bound_ip = \$2\s+AND runtime_channel = \$3/)
      assert.deepEqual(values, ['host-a', '192.0.2.1', getRuntimeChannel()])
      if (calls === 2) return { rowCount: 0, rows: [] }
      return { rowCount: 1, rows: [{
        id: '42', user_id: '7', bound_ip: '192.0.2.1', host_uuid: 'host-a', secret_hash: hash, unused: true,
      }] }
    },
    async end() {},
  } as unknown as Pool
  setPoolOverride(pool)
  try {
    const repo = createPgIdentityRepo()
    assert.equal(repo.findActiveByHostAndBoundIp, findActiveByHostAndBoundIp)
    assert.deepEqual(await repo.findActiveByHostAndBoundIp('host-a', '192.0.2.1'), {
      id: 42, user_id: 7, bound_ip: '192.0.2.1', host_uuid: 'host-a', secret_hash: hash,
    })
    assert.equal(await repo.findActiveByHostAndBoundIp('host-a', '192.0.2.1'), null)
  } finally {
    await resetPool()
  }
})

test('both OAuth providers consume state once; only Claude includes it on the mock exchange', async () => {
  const orig = globalThis.fetch
  const requests: Array<Record<string, string>> = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return Response.json({ access_token: 'synthetic' })
  }
  try {
    for (const provider of ['claude', 'codex'] as const) {
      const { state } = startAccountOAuth(provider)
      const result = await exchangeAccountOAuth('fixture', state)
      assert.equal(result.provider, provider)
      assert.equal(requests.at(-1)?.state, provider === 'claude' ? state : undefined)
      await assert.rejects(exchangeAccountOAuth('fixture', state), /invalid or expired state/)
    }
    assert.equal(requests.length, 2)
  } finally {
    globalThis.fetch = orig
  }
})
