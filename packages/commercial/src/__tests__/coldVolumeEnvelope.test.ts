import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import {
  COLD_SEAL_OVERHEAD,
  type ColdContext,
  openColdObject,
  sealColdObject,
} from '../agent-sandbox/coldVolumeEnvelope.js'

function context(bytes: Buffer): ColdContext {
  return {
    uid: '42',
    relPath: 'uploads/测试,"a|b".bin',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

test('cold envelope: round trips empty and multi-chunk binary files with fixed overhead', () => {
  const key = randomBytes(32)
  assert.equal(COLD_SEAL_OVERHEAD, 32)
  for (const bytes of [Buffer.alloc(0), randomBytes(8 * 1024 * 1024 + 37)]) {
    const ctx = context(bytes)
    const sealed = sealColdObject(bytes, ctx, key)
    assert.equal(sealed.length, bytes.length + COLD_SEAL_OVERHEAD)
    assert.ok(openColdObject(sealed, ctx, key).equals(bytes))
  }
})

test('cold envelope: fresh nonce per write; no plaintext or path in the object', () => {
  const bytes = Buffer.from('synthetic volume file with a repeated body'.repeat(16))
  const ctx = context(bytes)
  const key = randomBytes(32)
  const first = sealColdObject(bytes, ctx, key)
  const second = sealColdObject(bytes, ctx, key)
  assert.ok(!first.subarray(4, 16).equals(second.subarray(4, 16)))
  assert.ok(!first.includes(bytes))
  assert.ok(!first.includes(ctx.relPath))
  assert.ok(openColdObject(second, ctx, key).equals(bytes))
})

test('cold envelope: rejects a substituted instance key, owner, path or content revision', () => {
  const bytes = randomBytes(47)
  const ctx = context(bytes)
  const key = randomBytes(32)
  const sealed = sealColdObject(bytes, ctx, key)
  const wrongRevision = context(randomBytes(47))
  assert.throws(() => sealColdObject(bytes, wrongRevision, key), /digest mismatch/)
  for (const other of [{ ...ctx, uid: '43' }, { ...ctx, relPath: 'generated/x' }, wrongRevision]) {
    assert.throws(() => openColdObject(sealed, other, key), /authentication failed/)
  }
  assert.throws(() => openColdObject(sealed, ctx, randomBytes(32)), /authentication failed/)
  for (const invalid of [randomBytes(31), randomBytes(33)]) {
    assert.throws(() => sealColdObject(bytes, ctx, invalid), /Invalid cold object key/)
    assert.throws(() => openColdObject(sealed, ctx, invalid), /Invalid cold object key/)
  }
})

test('cold envelope: rejects tampered version, nonce, ciphertext, tag and malformed lengths', () => {
  const bytes = randomBytes(55)
  const ctx = context(bytes)
  const key = randomBytes(32)
  const sealed = sealColdObject(bytes, ctx, key)
  for (const offset of [0, 3, 4, 16, sealed.length - 1]) {
    const changed = Buffer.from(sealed)
    changed[offset] ^= 1
    assert.throws(() => openColdObject(changed, ctx, key))
  }
  for (const cut of [0, COLD_SEAL_OVERHEAD - 1, COLD_SEAL_OVERHEAD, sealed.length - 1]) {
    assert.throws(() => openColdObject(sealed.subarray(0, cut), ctx, key))
  }
  assert.throws(() => openColdObject(Buffer.concat([sealed, Buffer.alloc(1)]), ctx, key))
  assert.ok(openColdObject(sealed, ctx, key).equals(bytes))
})
