/**
 * Pure unit tests for PR-2a:
 * - ProposalKeyring: JSON/0600 file/env loading, AES-256-GCM seal/unseal round-trip,
 *   multi-key_id rotation, AAD anti-transplant & tamper detection, fail-closed without
 *   silent key generation, and zero key-material leakage in errors.
 * - pgReceipts compat layer: MAX_PG_RECEIPT_RESULT_BYTES=8192, encodeBoundedPgReceiptResult,
 *   parseCompatPgActionResult forward-compat & historical oversized projection.
 * - assertProposalHasAdmissionProof: 10-field snapshot validation & legacy ticket rejection.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { SystemActionResult } from '@openclaude/protocol'
import { SystemOperationRejected } from '../system-assistant/operations.js'
import {
  MAX_PG_RECEIPT_RESULT_BYTES,
  encodeBoundedPgReceiptResult,
  parseCompatPgActionResult,
} from '../system-assistant/pgReceipts.js'
import {
  type AdmissionAuthzSnapshot,
  assertProposalHasAdmissionProof,
} from '../system-assistant/proposalCompatReader.js'
import {
  PROPOSAL_KEYRING_FILE_ENV,
  PROPOSAL_KEYRING_JSON_ENV,
  type ProposalSealAad,
  ProposalKeyring,
  ProposalKeyringError,
  loadProposalKeyringFromEnv,
  loadProposalKeyringFromFile,
  parseProposalKeyringJson,
} from '../system-assistant/proposalKeyring.js'

function makeAad(overrides: Partial<ProposalSealAad> = {}): ProposalSealAad {
  return {
    proposalId: randomUUID(),
    userId: '1001',
    operationId: 'preferences.update',
    frozenInputHash: createHash('sha256').update('frozen-input-v1').digest('hex'),
    ...overrides,
  }
}

function assertNoSecretLeak(error: unknown, secrets: readonly string[]): void {
  const errObj = error instanceof Error ? error : new Error(String(error))
  const text = `${errObj.name}\n${errObj.message}\n${errObj.stack ?? ''}`
  for (const secret of secrets) {
    if (secret.length < 8) continue
    assert.equal(text.includes(secret), false, 'error text must not contain full secret')
    // Also verify no 12-char substring slice leaked
    for (let i = 0; i <= secret.length - 12; i += 6) {
      const slice = secret.slice(i, i + 12)
      assert.equal(
        text.includes(slice),
        false,
        `error text must not leak secret fragment "${slice}"`,
      )
    }
  }
}

test('ProposalKeyring loads valid JSON (hex & base64) and 0600 file, and seals/unseals with AES-256-GCM', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-pr2a-keyring-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const keyHex = randomBytes(32).toString('hex')
  const keyB64 = randomBytes(32).toString('base64')
  const rawJson = JSON.stringify({
    version: 1,
    activeKeyId: 'k-hex.1',
    keys: {
      'k-hex.1': keyHex,
      'k-b64_2': keyB64,
    },
  })

  const ringFromJson = parseProposalKeyringJson(rawJson)
  assert.equal(ringFromJson instanceof ProposalKeyring, true)

  const keyFile = join(dir, 'keyring.json')
  writeFileSync(keyFile, rawJson, { mode: 0o600 })
  chmodSync(keyFile, 0o600)

  const ringFromFile = loadProposalKeyringFromFile(keyFile)
  const ringFromEnvFile = loadProposalKeyringFromEnv({ [PROPOSAL_KEYRING_FILE_ENV]: keyFile })
  const ringFromEnvJson = loadProposalKeyringFromEnv({ [PROPOSAL_KEYRING_JSON_ENV]: rawJson })
  const aad = makeAad()
  const plaintext = Buffer.from(JSON.stringify({ notify_email: true, locale: 'zh-CN' }), 'utf8')

  const sealed1 = ringFromJson.seal(plaintext, aad)
  const sealed2 = ringFromFile.seal(plaintext, aad)
  assert.equal(sealed1.keyId, 'k-hex.1')
  assert.equal(sealed1.iv.length, 12)
  assert.equal(sealed1.tag.length, 16)
  assert.equal(sealed1.iv.equals(sealed2.iv), false, 'each seal must use a fresh random 12B IV')

  const opened1 = ringFromFile.unseal(sealed1, aad)
  const opened2 = ringFromJson.unseal(sealed2, aad)
  assert.deepEqual(opened1, plaintext)
  assert.deepEqual(opened2, plaintext)
  assert.deepEqual(ringFromEnvFile.unseal(sealed1, aad), plaintext)
  assert.deepEqual(ringFromEnvJson.unseal(sealed2, aad), plaintext)

  ringFromJson.dispose()
  ringFromFile.dispose()
  ringFromEnvFile.dispose()
  ringFromEnvJson.dispose()

  assert.throws(
    () => ringFromJson.seal(plaintext, aad),
    (err: unknown) => err instanceof ProposalKeyringError && err.code === 'KEY_NOT_FOUND',
  )
  assert.throws(
    () => ringFromJson.unseal(sealed1, aad),
    (err: unknown) => err instanceof ProposalKeyringError && err.code === 'KEY_NOT_FOUND',
  )
})

test('ProposalKeyring supports multi-key_id rotation (old k1 decryptable after switching activeKeyId to k2)', () => {
  const k1 = randomBytes(32).toString('hex')
  const k2 = randomBytes(32).toString('base64')

  const ringV1 = parseProposalKeyringJson(
    JSON.stringify({ version: 1, activeKeyId: 'k1', keys: { k1 } }),
  )
  const ringV2 = parseProposalKeyringJson(
    JSON.stringify({ version: 1, activeKeyId: 'k2', keys: { k1, k2 } }),
  )

  const aad = makeAad()
  const payloadOld = Buffer.from('{"step":"v1"}', 'utf8')
  const payloadNew = Buffer.from('{"step":"v2"}', 'utf8')

  const sealedOld = ringV1.seal(payloadOld, aad)
  assert.equal(sealedOld.keyId, 'k1')

  // v2 ring decrypts old k1 ciphertext cleanly
  assert.deepEqual(ringV2.unseal(sealedOld, aad), payloadOld)

  // v2 ring seals new payloads with activeKeyId = 'k2'
  const sealedNew = ringV2.seal(payloadNew, aad)
  assert.equal(sealedNew.keyId, 'k2')
  assert.deepEqual(ringV2.unseal(sealedNew, aad), payloadNew)

  // v1 ring lacks k2 -> fails closed with KEY_NOT_FOUND
  assert.throws(
    () => ringV1.unseal(sealedNew, aad),
    (err: unknown) => err instanceof ProposalKeyringError && err.code === 'KEY_NOT_FOUND',
  )

  ringV1.dispose()
  ringV2.dispose()
})

test('ProposalKeyring rejects AAD transplant and ciphertext/iv/tag tampering with DECRYPT_FAILED', () => {
  const k1 = randomBytes(32).toString('hex')
  const ring = parseProposalKeyringJson(
    JSON.stringify({ version: 1, activeKeyId: 'k1', keys: { k1 } }),
  )
  const aad = makeAad()
  const plaintext = Buffer.from('{"secret":"frozen-args"}', 'utf8')
  const sealed = ring.seal(plaintext, aad)

  const tamperedAads: ProposalSealAad[] = [
    { ...aad, proposalId: randomUUID() },
    { ...aad, userId: '9999' },
    { ...aad, operationId: 'notifications.read-all' },
    { ...aad, frozenInputHash: createHash('sha256').update('other').digest('hex') },
  ]
  for (const badAad of tamperedAads) {
    assert.throws(
      () => ring.unseal(sealed, badAad),
      (err: unknown) => {
        assert.ok(err instanceof ProposalKeyringError)
        assert.equal(err.code, 'DECRYPT_FAILED')
        assertNoSecretLeak(err, [k1])
        return true
      },
    )
  }

  // Flip 1 bit in ciphertext
  const badCiphertext = Buffer.from(sealed.ciphertext)
  badCiphertext[0] = (badCiphertext[0] ?? 0) ^ 0x01
  assert.throws(
    () => ring.unseal({ ...sealed, ciphertext: badCiphertext }, aad),
    (err: unknown) => err instanceof ProposalKeyringError && err.code === 'DECRYPT_FAILED',
  )

  // Flip 1 bit in tag
  const badTag = Buffer.from(sealed.tag)
  badTag[0] = (badTag[0] ?? 0) ^ 0x80
  assert.throws(
    () => ring.unseal({ ...sealed, tag: badTag }, aad),
    (err: unknown) => err instanceof ProposalKeyringError && err.code === 'DECRYPT_FAILED',
  )

  // Flip 1 bit in iv
  const badIv = Buffer.from(sealed.iv)
  badIv[0] = (badIv[0] ?? 0) ^ 0x04
  assert.throws(
    () => ring.unseal({ ...sealed, iv: badIv }, aad),
    (err: unknown) => err instanceof ProposalKeyringError && err.code === 'DECRYPT_FAILED',
  )

  ring.dispose()
})

test('ProposalKeyring fails closed on missing env/file, bad perms, symlink, invalid JSON/keys without generating keys or leaking key material', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-pr2a-keyring-fail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1. Missing env
  assert.throws(
    () => loadProposalKeyringFromEnv({}),
    (err: unknown) => err instanceof ProposalKeyringError && err.code === 'KEYRING_MISSING',
  )

  // 2. Missing file (must NOT silently create a new key file!)
  const nonexistent = join(dir, 'does-not-exist.json')
  assert.throws(
    () => loadProposalKeyringFromFile(nonexistent),
    (err: unknown) => err instanceof ProposalKeyringError && err.code === 'KEYRING_MISSING',
  )
  assert.equal(existsSync(nonexistent), false, 'missing keyring file must never be auto-generated')

  // 3. Wrong file permissions (0644 instead of 0600)
  const canaryHex = 'deadbeefcafebabe11223344556677889900aabbccddeeff0011223344556677'
  const validPayload = JSON.stringify({
    version: 1,
    activeKeyId: 'k1',
    keys: { k1: canaryHex },
  })
  const looseFile = join(dir, 'loose.json')
  writeFileSync(looseFile, validPayload, { mode: 0o644 })
  chmodSync(looseFile, 0o644)
  assert.throws(
    () => loadProposalKeyringFromFile(looseFile),
    (err: unknown) => {
      assert.ok(err instanceof ProposalKeyringError)
      assert.equal(err.code, 'KEYRING_INVALID')
      assertNoSecretLeak(err, [canaryHex])
      return true
    },
  )

  // 4. Symlink to a 0600 file must be rejected
  const realFile = join(dir, 'real.json')
  writeFileSync(realFile, validPayload, { mode: 0o600 })
  chmodSync(realFile, 0o600)
  const symFile = join(dir, 'link.json')
  symlinkSync(realFile, symFile)
  assert.throws(
    () => loadProposalKeyringFromFile(symFile),
    (err: unknown) => {
      assert.ok(err instanceof ProposalKeyringError)
      assert.equal(err.code, 'KEYRING_INVALID')
      assertNoSecretLeak(err, [canaryHex])
      return true
    },
  )

  // 5. Corrupt JSON, wrong version, missing activeKeyId, non-32B key, bad keyId
  const shortCanary = 'aa11bb22cc33dd44ee55ff6677889900' // 16 bytes, invalid
  const badJsonInputs: string[] = [
    `{"not-valid-json": "${canaryHex}"`,
    JSON.stringify({ version: 2, activeKeyId: 'k1', keys: { k1: canaryHex } }),
    JSON.stringify({ version: 1, activeKeyId: 'missing', keys: { k1: canaryHex } }),
    JSON.stringify({ version: 1, activeKeyId: 'k1', keys: { k1: shortCanary } }),
    JSON.stringify({ version: 1, activeKeyId: 'bad key/id', keys: { 'bad key/id': canaryHex } }),
    JSON.stringify({ version: 1, keys: { k1: canaryHex } }),
  ]
  for (const raw of badJsonInputs) {
    assert.throws(
      () => parseProposalKeyringJson(raw),
      (err: unknown) => {
        assert.ok(err instanceof ProposalKeyringError)
        assert.equal(err.code, 'KEYRING_INVALID')
        assertNoSecretLeak(err, [canaryHex, shortCanary])
        return true
      },
    )
  }
})

test('encodeBoundedPgReceiptResult & parseCompatPgActionResult enforce 8192B UTF-8 budget, drop changes intact, and stay forward/backward compatible', () => {
  assert.equal(MAX_PG_RECEIPT_RESULT_BYTES, 8192)

  // 1. Normal payload <= 8192B
  const normal: SystemActionResult = {
    summary: '已更新通知偏好',
    completion: 'done',
    effectReference: 'pref:1001:v2',
    code: 'PREF_UPDATED',
    changes: [{ label: 'notify_email', before: 'false', after: 'true' }],
  }
  const encodedNormal = encodeBoundedPgReceiptResult(normal)
  assert.equal(encodedNormal.droppedChanges, false)
  assert.equal(encodedNormal.bytes, Buffer.byteLength(encodedNormal.json, 'utf8'))
  assert.equal(encodedNormal.bytes <= MAX_PG_RECEIPT_RESULT_BYTES, true)
  assert.deepEqual(encodedNormal.result, normal)

  // 2. Forward compatibility: unknown future fields + empty changes: [] normalized without error
  const futureRaw = {
    summary: 'future ok',
    completion: 'done',
    effectReference: 'ref-v2-123',
    changes: [],
    futureSchemaVersion: 2,
    futureNested: { trace: 'xyz' },
  }
  const parsedFuture = parseCompatPgActionResult(futureRaw)
  assert.deepEqual(parsedFuture, {
    summary: 'future ok',
    completion: 'done',
    effectReference: 'ref-v2-123',
  })

  // 3. Over 8192B due to large changes array -> drops entire changes array without truncating IDs or UTF-8
  const fullId = 'mcp_remote_01J9Z8Y7X6W5V4U3T2S1R0Q9P8N7M6'
  const utf8Summary = `已完成配置更新 🚀 ${'中文字符验证'.repeat(120)}`
  const bigChanges = Array.from({ length: 16 }, (_, idx) => ({
    label: `变更项-${idx}`,
    before: '旧值'.repeat(120),
    after: '新值'.repeat(120),
  }))
  const overWithChanges: SystemActionResult = {
    summary: utf8Summary,
    completion: 'done',
    effectReference: fullId,
    code: 'REMOTE_MCP_CREATED',
    changes: bigChanges,
  }
  assert.equal(
    Buffer.byteLength(JSON.stringify(overWithChanges), 'utf8') > MAX_PG_RECEIPT_RESULT_BYTES,
    true,
  )
  const bounded = encodeBoundedPgReceiptResult(overWithChanges)
  assert.equal(bounded.droppedChanges, true)
  assert.equal(bounded.bytes <= MAX_PG_RECEIPT_RESULT_BYTES, true)
  assert.equal(bounded.result.changes, undefined)
  assert.equal(bounded.result.effectReference, fullId, 'must never truncate IDs')
  assert.equal(bounded.result.summary, utf8Summary, 'must never truncate multi-byte UTF-8 summary')
  assert.equal(bounded.result.code, 'REMOTE_MCP_CREATED')

  // 4. Still > 8192B even without changes -> SystemOperationRejected('INVALID_INPUT')
  const tooLargeRequired: SystemActionResult = {
    summary: '汉'.repeat(3000), // 3000 chars (< 4000 char cap) * 3 bytes = 9000 UTF-8 bytes > 8192
    completion: 'done',
  }
  assert.throws(
    () => encodeBoundedPgReceiptResult(tooLargeRequired),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'INVALID_INPUT',
  )

  // 5. Historical oversized receipt (> 8192B, > 4000 chars, > 16 changes, multi-byte emoji) -> compat projection reads safely
  const legacyOversized = {
    summary: `${'🚀中文'.repeat(1500)}`, // 4500 code units / 15000+ UTF-8 bytes with surrogate pairs
    completion: 'done',
    effectReference: fullId,
    changes: Array.from({ length: 24 }, (_, idx) => ({
      label: `legacy-${idx}`,
      after: '值'.repeat(400),
    })),
  }
  const projected = parseCompatPgActionResult(legacyOversized)
  assert.ok(projected, 'historical oversized receipt must project safely instead of returning null')
  assert.equal(projected.completion, 'done')
  assert.equal(projected.effectReference, fullId)
  assert.equal(projected.summary.length > 0 && projected.summary.length <= 4000, true)
  // Ensure no broken UTF-16 lone surrogate at end of projected summary
  assert.equal(
    Buffer.from(projected.summary, 'utf8').toString('utf8'),
    projected.summary,
    'projected summary must remain valid UTF-8 with no split surrogate pairs',
  )

  // 6. Corrupted required fields still return null
  assert.equal(parseCompatPgActionResult(null), null)
  assert.equal(parseCompatPgActionResult({ summary: '', completion: 'done' }), null)
  assert.equal(parseCompatPgActionResult({ summary: 'ok', completion: 'bogus' }), null)
})

test('assertProposalHasAdmissionProof validates complete 10-field snapshot and blocks unbound / uncapped legacy tickets', () => {
  const validSnapshot: AdmissionAuthzSnapshot = {
    source: 'interactive_main',
    execMode: 'interactive',
    userId: '1001',
    role: 'user',
    orgId: 'org-42',
    orgRole: 'admin',
    sessionId: 'sess-1',
    agentId: 'main',
    userAuthzEpoch: '3',
    orgMembershipEpoch: '2',
    orgGlobalEpoch: '5',
    sessionAgentEpoch: '1',
    maxRiskTier: 'medium',
  }
  const ok = assertProposalHasAdmissionProof(validSnapshot)
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.deepEqual(ok.snapshot, validSnapshot)
  }

  // Personal (non-org) valid snapshot
  const personalSnapshot: AdmissionAuthzSnapshot = {
    ...validSnapshot,
    orgId: null,
    orgRole: null,
    orgMembershipEpoch: null,
    orgGlobalEpoch: null,
    maxRiskTier: 'low',
  }
  assert.equal(assertProposalHasAdmissionProof(personalSnapshot).ok, true)

  // Missing / empty snapshot -> LEGACY_TICKET_UNBOUND
  for (const unbound of [null, undefined, {}, 'invalid']) {
    assert.deepEqual(assertProposalHasAdmissionProof(unbound), {
      ok: false,
      code: 'LEGACY_TICKET_UNBOUND',
    })
  }

  // Missing or invalid maxRiskTier or illegal epoch -> LEGACY_TICKET_MISSING_CAPS
  const missingMaxRisk = { ...personalSnapshot, maxRiskTier: undefined }
  assert.deepEqual(assertProposalHasAdmissionProof(missingMaxRisk), {
    ok: false,
    code: 'LEGACY_TICKET_MISSING_CAPS',
  })

  const badMaxRisk = { ...personalSnapshot, maxRiskTier: 'critical' }
  assert.deepEqual(assertProposalHasAdmissionProof(badMaxRisk), {
    ok: false,
    code: 'LEGACY_TICKET_MISSING_CAPS',
  })

  const zeroEpoch = { ...personalSnapshot, userAuthzEpoch: '0' }
  assert.deepEqual(assertProposalHasAdmissionProof(zeroEpoch), {
    ok: false,
    code: 'LEGACY_TICKET_MISSING_CAPS',
  })

  const badSessionEpoch = { ...personalSnapshot, sessionAgentEpoch: 'abc' }
  assert.deepEqual(assertProposalHasAdmissionProof(badSessionEpoch), {
    ok: false,
    code: 'LEGACY_TICKET_MISSING_CAPS',
  })

  const orgMissingEpoch = { ...validSnapshot, orgMembershipEpoch: null }
  assert.deepEqual(assertProposalHasAdmissionProof(orgMissingEpoch), {
    ok: false,
    code: 'LEGACY_TICKET_MISSING_CAPS',
  })
})
