import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { assertBoundedTruncationReceipt } from '@openclaude/protocol/ocp'
import { createArtifactStore } from '@openclaude/storage'
import { formatBoundedOutputWithArtifact } from '../../artifactSpillAdapter.js'
import { createCapabilityTokenAuthority, createToolBrokerOcpBridge } from '../index.js'

const TEST_SECRET = 'ocp-bridge-test-hmac-secret-32bytes!'
const BASE_CLAIM = {
  process_id: 'proc-bridge:1',
  lease_epoch: '5',
  capability_ref: 'fs.read@1.0.0',
  sub: 'agent/coding-assistant',
  aud: 'exec-env/tool-broker',
} as const

async function createFixture(
  t: TestContext,
  opts: {
    nowMs?: () => number
    maxInlineBytes?: number
    useAdapter?: boolean
  } = {},
) {
  const rootDir = await mkdtemp(join(tmpdir(), 'ocp-bridge-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const artifactStore = createArtifactStore({ rootDir })
  const tokenAuthority = createCapabilityTokenAuthority({
    secret: TEST_SECRET,
    now: opts.nowMs ?? (() => 1_700_000_000_000),
  })
  const bridge = createToolBrokerOcpBridge({
    tokenAuthority,
    artifactStore,
    maxInlineBytes: opts.maxInlineBytes ?? 16,
    ...(opts.useAdapter ? { formatOutput: formatBoundedOutputWithArtifact } : {}),
  })
  return { rootDir, artifactStore, tokenAuthority, bridge }
}

test('authorized token executes inline when output fits budget without writing artifact', async (t) => {
  const { rootDir, tokenAuthority, bridge } = await createFixture(t, { maxInlineBytes: 32 })
  const { token } = tokenAuthority.mint({ ...BASE_CLAIM, ttlSec: 60 })
  let executedWithProcess: string | null = null

  const result = await bridge.authorizeAndExecute({
    token,
    expectedAud: BASE_CLAIM.aud,
    currentLeaseEpoch: '5',
    execute: (claim) => {
      executedWithProcess = claim.process_id
      return 'small-ok'
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.executed, true)
  assert.equal(executedWithProcess, BASE_CLAIM.process_id)
  assert.equal(result.text, 'small-ok')
  assert.deepEqual(result.receipt, { truncated: false, shown: 8, total: 8 })
  assertBoundedTruncationReceipt(result.receipt)
  assert.deepEqual(await readdir(rootDir), [])
})

test('oversized UTF-8 output spills losslessly to ArtifactStore and reads back via artifactRef', async (t) => {
  for (const useAdapter of [false, true]) {
    const { artifactStore, tokenAuthority, bridge } = await createFixture(t, {
      maxInlineBytes: 10,
      useAdapter,
    })
    const { token } = tokenAuthority.mint({ ...BASE_CLAIM, ttlSec: 60 })
    const fullOutput = 'A中🙂-full-untruncated-payload-全文输出'

    const result = await bridge.authorizeAndExecute({
      token,
      expectedAud: BASE_CLAIM.aud,
      currentLeaseEpoch: '5',
      artifactMeta: { tool: 'fs.read' },
      execute: async () => fullOutput,
    })

    assert.equal(result.ok, true)
    assert.equal(result.executed, true)
    assert.equal(result.receipt.truncated, true)
    assertBoundedTruncationReceipt(result.receipt)
    // 10-byte UTF-8 boundary cuts cleanly after "A中🙂" (1+3+4 = 8 bytes) + "-" (1 byte) + "f" (1 byte) = 10 bytes
    assert.equal(result.text, 'A中🙂-f')
    assert.equal(result.receipt.shown, Buffer.byteLength(result.text, 'utf8'))
    assert.equal(result.receipt.total, Buffer.byteLength(fullOutput, 'utf8'))

    const restored = (await artifactStore.get(result.receipt.artifactRef)).toString('utf8')
    assert.equal(restored, fullOutput)
  }
})

test('expired, stale lease_epoch, revoked, audience-mismatched and tampered tokens block with 0 execution', async (t) => {
  let nowMs = 1_700_000_000_000
  const { tokenAuthority, bridge } = await createFixture(t, { nowMs: () => nowMs })
  let executeCalls = 0
  const execute = () => {
    executeCalls += 1
    return 'must-not-run'
  }

  // 1. Expired token
  const expiredMint = tokenAuthority.mint({ ...BASE_CLAIM, ttlSec: 10 })
  nowMs += 11_000
  const expiredRes = await bridge.authorizeAndExecute({
    token: expiredMint.token,
    expectedAud: BASE_CLAIM.aud,
    currentLeaseEpoch: '5',
    execute,
  })
  assert.equal(expiredRes.ok, false)
  assert.equal(expiredRes.executed, false)
  assert.equal(expiredRes.code, 'EXPIRED')

  // 2. Stale lease_epoch (token minted at epoch 5, current epoch advanced to 6)
  const staleEpochMint = tokenAuthority.mint({ ...BASE_CLAIM, lease_epoch: '5', ttlSec: 60 })
  const staleRes = await bridge.authorizeAndExecute({
    token: staleEpochMint.token,
    expectedAud: BASE_CLAIM.aud,
    currentLeaseEpoch: '6',
    execute,
  })
  assert.equal(staleRes.ok, false)
  assert.equal(staleRes.executed, false)
  assert.equal(staleRes.code, 'EPOCH_FENCED')

  // 3. Revoked token
  const revocableMint = tokenAuthority.mint({ ...BASE_CLAIM, lease_epoch: '6', ttlSec: 60 })
  tokenAuthority.revoke(BASE_CLAIM.process_id, '6')
  const revokedRes = await bridge.authorizeAndExecute({
    token: revocableMint.token,
    expectedAud: BASE_CLAIM.aud,
    currentLeaseEpoch: '6',
    execute,
  })
  assert.equal(revokedRes.ok, false)
  assert.equal(revokedRes.executed, false)
  assert.equal(revokedRes.code, 'REVOKED')

  // 4. Audience mismatch (fresh process_id not revoked)
  const freshMint = tokenAuthority.mint({
    ...BASE_CLAIM,
    process_id: 'proc-bridge:2',
    lease_epoch: '7',
    ttlSec: 60,
  })
  const audRes = await bridge.authorizeAndExecute({
    token: freshMint.token,
    expectedAud: 'exec-env/other-broker',
    currentLeaseEpoch: '7',
    execute,
  })
  assert.equal(audRes.ok, false)
  assert.equal(audRes.executed, false)
  assert.equal(audRes.code, 'AUDIENCE_MISMATCH')

  // 5. Tampered signature
  const tamperedToken = `${freshMint.token.slice(0, -2)}AA`
  const sigRes = await bridge.authorizeAndExecute({
    token: tamperedToken,
    expectedAud: BASE_CLAIM.aud,
    currentLeaseEpoch: '7',
    execute,
  })
  assert.equal(sigRes.ok, false)
  assert.equal(sigRes.executed, false)
  assert.equal(sigRes.code, 'INVALID_SIGNATURE')

  assert.equal(executeCalls, 0)
})
