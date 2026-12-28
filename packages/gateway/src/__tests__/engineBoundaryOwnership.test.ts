import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { BOX_NATIVE_CONTEXT_MODEL, BOX_NATIVE_CONTEXT_OWNER, TURN_LEASE_RENEW_PATH } from '@openclaude/protocol'
import { MEMORY_FILE_RE as memoryName } from '@openclaude/storage'
import { MEMORY_FILE_RE as launchName } from '@openclaude/storage/launch'
import { allowsCatalogContextOwner, isCodexCatalogEngine, getCatalogEngineCapabilities } from '../contracts/engineProfiles.js'
import { getEngineCapabilities } from '../engine/engineAdapter.js'
import { refreshCcbTurnLease } from '../engine/ccbLeaseRenewal.js'
import { RenewTurnLeaseError } from '../masterTurnLease.js'
import { masterChannelEndpoint } from '../settings/containerRuntime.js'
import { PLATFORM_MCP_TOOL_NAMES as toolNames } from '../contracts/platformToolNames.js'
import { PLATFORM_MCP_TOOL_NAMES as promptTools } from '../promptSlots.js'
import * as session from '../session/dispatchAdmission.js'
import * as inbox from '../turnDispatchInbox.js'

test('catalog identity requires an exact canonical engine, not a provider alias', () => {
  assert.equal(getEngineCapabilities('codex-native'), getCatalogEngineCapabilities('codex'))
  assert.ok(isCodexCatalogEngine('codex'))
  for (const value of ['codex-native', 'codex ', 'unknown', 'constructor', undefined]) {
    assert.equal(isCodexCatalogEngine(value), false)
  }
  const row = {
    engine: 'ccb', provider_id: 'box_cli', model_id: BOX_NATIVE_CONTEXT_MODEL,
    context_owner: BOX_NATIVE_CONTEXT_OWNER,
  }
  assert.ok(allowsCatalogContextOwner(row))
  assert.equal(allowsCatalogContextOwner({ ...row, engine: 'claude-subscription' }), false)
  assert.equal(allowsCatalogContextOwner({ ...row, provider_id: null }), false)
  assert.equal(allowsCatalogContextOwner({ ...row, context_owner: null }), false)
})

test('MCP, memory and rejection contracts retain identity across the public and narrow paths', () => {
  assert.equal(memoryName, launchName)
  assert.equal(toolNames, promptTools)
  assert.equal(session.TurnDispatchNotAcceptedError, inbox.TurnDispatchNotAcceptedError)
  assert.equal(session.inboxReject, inbox.inboxReject)
  assert.equal(session.failClosedOnRunningCasMiss, inbox.failClosedOnRunningCasMiss)
})

test('local rolling renewal reads each current channel and never requests a remote proof', async () => {
  const baseKey = 'OPENCLAUDE_V3_MASTER_BASE_URL'
  const bearerKey = 'OPENCLAUDE_V3_CONTAINER_TOKEN'
  const previous = [baseKey, bearerKey].map(key => [key, process.env[key]] as const)
  assert.equal(masterChannelEndpoint({ [baseKey]: 'http://example.invalid' }), null)
  const seen: unknown[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push([req.url, req.headers.authorization, JSON.parse(body)])
    if (seen.length === 1) {
      res.end(JSON.stringify({ lease: 'renewed', expiresAt: 123, securityEpoch: 2 }))
    } else {
      res.writeHead(409)
      res.end(JSON.stringify({ error: { code: 'TURN_FINALIZED', message: 'private detail' } }))
    }
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    process.env[baseKey] = `http://127.0.0.1:${addr.port}///`
    process.env[bearerKey] = 'fixture-first'
    const authority = {
      authorityEnvelope: 'envelope', leaseEnvelope: 'original', securityEpoch: 1,
      executionDescriptor: {
        canonicalModel: 'model', contextWindow: null, capabilityZero: false,
        supportsThinking: false, supportsVision: false, supportedEfforts: [],
      },
    }
    const options = { signal: AbortSignal.timeout(5_000) }
    await refreshCcbTurnLease('turn', authority, options)
    assert.equal(authority.leaseEnvelope, 'renewed')
    assert.equal(authority.securityEpoch, 2)
    process.env[bearerKey] = 'fixture-next'
    await assert.rejects(refreshCcbTurnLease('turn', authority, options), error =>
      error instanceof RenewTurnLeaseError && !error.retryable &&
      error.code === 'TURN_FINALIZED' && !error.message.includes('private detail'),
    )
    assert.deepEqual(seen, [
      [TURN_LEASE_RENEW_PATH, 'Bearer fixture-first', { turnKey: 'turn', lease: 'original' }],
      [TURN_LEASE_RENEW_PATH, 'Bearer fixture-next', { turnKey: 'turn', lease: 'renewed' }],
    ])
    assert.equal(authority.leaseEnvelope, 'renewed')
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
    server.closeAllConnections()
    server.close()
  }
})
