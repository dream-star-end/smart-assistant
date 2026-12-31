import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { chooseNext, parseTierPolicy, tierFailure } from '../../scripts/generated-cold-tier.js'
import { putSealedGenerated, readSealedGenerated } from '../agent-sandbox/coldGeneratedStore.js'
import {
  PERSONAL_GENERATED_ROOT,
  personalGeneratedDrive,
} from '../agent-sandbox/selfhostGeneratedDrive.js'

const example = {
  profile: 'selfhost' as const,
  hostname: 'v3-dev-sg',
  database: 'openclaude_v5_selfhost',
  hostUuid: '00000000-0000-4000-8000-000000000001',
  endpoint: 'drive:personal',
  bucket: 'gdrive',
  prefix: PERSONAL_GENERATED_ROOT,
  users: [7, 9],
  mode: 'copy' as const,
  expiresMs: 101,
  restoreDrill: false,
}
test('policy binds site, host, private sink, DB, users, mode and expiry', () => {
  const check = (p: Parameters<typeof parseTierPolicy>[0]) =>
    parseTierPolicy(p, p.hostname, p.database, 100)
  assert.equal(check(example).profile, 'selfhost')
  for (const invalid of [
    { database: 'elsewhere' },
    { prefix: 'elsewhere' },
    { hostname: 'other' },
    { expiresMs: 100 },
    { users: [] },
    { users: [1, 1] },
    { users: [0] },
    { users: [1.2] },
    { mode: 'release' as const },
  ])
    assert.throws(() => check({ ...example, ...invalid }))
  const prod = {
    ...example,
    profile: 'commercial' as const,
    database: 'prod',
    hostname: 'other',
    endpoint: 'https://example.invalid',
  }
  assert.equal(check(prod).profile, 'commercial')
  assert.throws(() => check({ ...prod, endpoint: 'http://example.invalid' }))
  assert.throws(() => check({ ...prod, hostname: 'v3-dev-sg' }))
  assert.throws(() => parseTierPolicy(prod, 'other', 'another-db', 100))
  const release = { ...prod, mode: 'release' as const, restoreDrill: true }
  assert.equal(check(release).mode, 'release')
  assert.throws(() => check({ ...prod, mode: 'release' as const, restoreDrill: false }))
  assert.equal(
    check({ ...example, mode: 'release', restoreDrill: true }).profile,
    'selfhost',
  )
})
test('per-user rotation includes idle-skipped turns and deleted cursor owners', () => {
  assert.deepEqual(chooseNext(example.users, 7), { uid: 7, next: 9 })
  assert.deepEqual(chooseNext(example.users, 9), { uid: 9, next: 7 })
  assert.deepEqual(chooseNext(example.users, 42), { uid: 7, next: 9 })
})
test('personal Drive receives only the sealed stream, keyed by ciphertext digest', async () => {
  const objects = new Map<string, Buffer>()
  const store = personalGeneratedDrive(async (verb, target, bytes) => {
    assert.match(
      target,
      /^gdrive:OpenClaude-Selfhost-Cold\/v1\/generated-ocv1\/[a-f0-9]{2}\/[a-f0-9]{64}$/,
    )
    if (verb === 'rcat') {
      objects.set(target, Buffer.from(bytes!))
      return Buffer.alloc(0)
    }
    return objects.get(target)!
  })!
  const plain = Buffer.alloc(65536, 41)
  const ctx = {
    uid: '13',
    relPath: 'generated/result.pdf',
    sha256: createHash('sha256').update(plain).digest('hex'),
  }
  const key = randomBytes(32)
  await assert.rejects(store.storePhysicalObject(plain))
  const ref = await putSealedGenerated(store, plain, ctx, key)
  assert.notEqual(ref, 'ocv1:' + ctx.sha256)
  assert.deepEqual(await readSealedGenerated(store, ref, ctx, plain.length, key), plain)
  assert.equal(await store.readPhysicalObject(ctx.sha256), null)
  await assert.rejects(store.verifyTargetPhysicalObject!('../other'))
  for (const data of objects.values()) data.fill(0)
  await assert.rejects(readSealedGenerated(store, ref, ctx, plain.length, key))
})

test('worker reports the policy reason or rclone exit without logging stderr', async () => {
  assert.match(tierFailure(new Error('Recovery required')), /Recovery required/)
  const store = personalGeneratedDrive(async () => {
    throw Object.assign(new Error('token=private'), { code: 5, stderr: 'secret' })
  })!
  await assert.rejects(store.verifyTargetPhysicalObject!('a'.repeat(64)), err => {
    const summary = tierFailure(err, { uid: 7, relPath: 'generated/x' })
    assert.match(summary, /RCLONE_EXIT_5/)
    assert.doesNotMatch(summary, /secret|token|private/)
    assert.equal(JSON.parse(summary).uid, 7)
    return true
  })
  assert.doesNotMatch(tierFailure(new Error('token=private')), /token|private/)
})

test('unused enrollment is opt-in and cannot accidentally disable the age guard', () => {
  const check = (entry: object) =>
    parseTierPolicy({ ...example, ...entry }, example.hostname, example.database, 100)
  assert.equal(check({ requireUnused: true, minAgeDays: 30 }).requireUnused, true)
  for (const minAgeDays of [undefined, 0, -1, '30', null, NaN, 0.2]) {
    assert.throws(() => check({ requireUnused: true, minAgeDays }))
  }
  assert.throws(() => check({ requireUnused: 'false', minAgeDays: 30 }))
})
