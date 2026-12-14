import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ResumeStore } from '../resumeStore.js'
import { collectResumeSyncSnapshots } from '../sessionAuthorityHook.js'
import { listPendingAuthorityOps } from '../sessionCheckpointStore.js'
import { RemoteSessionAuthorityStore } from '../storageSeam/remoteSessionAuthorityClient.js'
import { AuthorityStateRuntime } from '../turnAuthorityRuntime.js'

function barrier() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, wait }
}

test('a cold map and repeated saves cannot swamp an active turn or lose the tail', async () => {
  const resumeStore = new ResumeStore('unused')
  for (let i = 0; i < 1365; i++) resumeStore.ids.set(`key-${i}`, `id-${i}`)
  const gate = barrier()
  let busy = 0
  let peak = 0
  const sent: string[] = []
  const saved = new Map<string, string>()
  const authorityStore = new RemoteSessionAuthorityStore({
    masterBaseUrl: 'http://unused.invalid',
    containerToken: 'test',
    fetchImpl: async (_, init) => {
      const patch = JSON.parse(String(init?.body))
      sent.push(patch.sessionKey)
      peak = Math.max(peak, ++busy)
      if (patch.sessionKey !== 'key-1364') await gate.wait
      saved.set(patch.sessionKey, patch.nativeSessionId)
      busy--
      return Response.json({ pointer: { ...patch, placementEpoch: 1 } })
    },
  })
  const rt = new AuthorityStateRuntime({
    resumeStore,
    authorityStore,
    isActiveSession: (k) => k === 'key-1364',
  })
  const save = () => rt.syncResumeSnapshots(collectResumeSyncSnapshots(resumeStore))
  save()
  save()
  save()
  await new Promise<void>((resolve) => setImmediate(resolve))
  const hotCompleted = saved.get('key-1364')
  resumeStore.ids.set('key-0', 'latest')
  save()
  const draining = rt.flush()
  gate.open()
  await draining
  assert.equal(hotCompleted, 'id-1364')
  assert.ok(peak <= 8, `peak RPCs: ${peak}`)
  assert.equal(saved.size, 1365)
  assert.equal(saved.get('key-0'), 'latest')
  assert.equal(sent.length, 1366)
  save()
  await rt.flush()
  assert.equal(sent.length, 1366)
})

test('live checkpoint and durable replay share one write, and a failed send stays durable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'authority-writes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const gate = barrier()
  let sends = 0
  let fail = true
  const authorityStore = new RemoteSessionAuthorityStore({
    masterBaseUrl: 'http://unused.invalid',
    containerToken: 'test',
    fetchImpl: async () => {
      sends++
      await gate.wait
      return fail
        ? Response.json({ code: 'TEST_FAILURE' }, { status: 500 })
        : Response.json({ checkpointGeneration: 'g', createdAtMs: 1 })
    },
  })
  const rt = new AuthorityStateRuntime({
    resumeStore: new ResumeStore(join(dir, 'resume-map.json')),
    authorityStore,
    checkpointBaseDir: dir,
  })
  const write = rt.syncLocalCheckpointWriteThrough({
    sessionKey: 'k',
    summary: 'one',
    generation: 'g',
    createdAt: 1,
  })
  const replay = rt.replayPendingOps('k')
  gate.open()
  await write
  assert.equal(await replay, false)
  assert.equal(sends, 1)
  assert.equal(listPendingAuthorityOps(dir).length, 1)
  fail = false
  assert.equal(await rt.replayPendingOps('k'), true)
  assert.equal(sends, 2)
  assert.deepEqual(listPendingAuthorityOps(dir), [])
})

test('a queued key can become active and an authorized migration cancels an old queued head', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'authority-promote-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const resumeStore = new ResumeStore(join(dir, 'resume-map.json'))
  const gate = barrier()
  const sent: string[] = []
  const authorityStore = new RemoteSessionAuthorityStore({
    masterBaseUrl: 'http://unused.invalid',
    containerToken: 'test',
    fetchImpl: async (_, init) => {
      const patch = JSON.parse(String(init?.body))
      sent.push(patch.sessionKey)
      if (patch.sessionKey !== 'k7') await gate.wait
      return Response.json({ pointer: { ...patch, placementEpoch: 1 } })
    },
  })
  const active = new Set<string>()
  const rt = new AuthorityStateRuntime({
    resumeStore,
    authorityStore,
    checkpointBaseDir: dir,
    isActiveSession: (k) => active.has(k),
  })
  for (let i = 0; i < 8; i++) resumeStore.ids.set(`k${i}`, `id${i}`)
  const snapshots = collectResumeSyncSnapshots(resumeStore)
  rt.syncResumeSnapshots(snapshots)
  active.add('k7')
  rt.syncResumeSnapshots(snapshots)
  rt.adoptAuthorizedMigrationEpoch('k6', 2)
  await new Promise<void>((resolve) => setImmediate(resolve))
  const admitted = sent.slice()
  gate.open()
  await rt.flush()
  assert.deepEqual(admitted, ['k0', 'k1', 'k2', 'k3', 'k7'])
  assert.equal(sent.length, 7)
  assert.ok(!sent.includes('k6'))
})

test('a transport timeout pauses cold work, never ACKs unsent heads and leaves the live lane open', async () => {
  let now = 10_000
  let outage = true
  const resumeStore = new ResumeStore('unused')
  const seen = new Map<string, string>()
  let calls = 0
  const authorityStore = new RemoteSessionAuthorityStore({
    masterBaseUrl: 'http://unused.invalid',
    containerToken: 'test',
    fetchImpl: async (_, init) => {
      const patch = JSON.parse(String(init?.body))
      calls++
      if (outage) throw new DOMException('timeout', 'AbortError')
      seen.set(patch.sessionKey, patch.nativeSessionId)
      return Response.json({ pointer: { ...patch, placementEpoch: 1 } })
    },
  })
  const rt = new AuthorityStateRuntime({
    resumeStore,
    authorityStore,
    now: () => now,
    isActiveSession: (k) => !outage && k === 'key-31',
  })
  for (let i = 0; i < 32; i++) resumeStore.ids.set(`key-${i}`, `id-${i}`)
  const snapshots = collectResumeSyncSnapshots(resumeStore)
  rt.syncResumeSnapshots(snapshots)
  await rt.flush()
  assert.equal(calls, 4)
  outage = false
  rt.syncResumeSnapshots(snapshots)
  await rt.flush()
  assert.equal(seen.size, 1)
  assert.equal(seen.get('key-31'), 'id-31')
  now += 5_000
  rt.syncResumeSnapshots(snapshots)
  await rt.flush()
  assert.equal(seen.size, 32)
  assert.equal(calls, 36)
})

test('live retries only a current timeout, never a permanent rejection or an outdated rev', async () => {
  const resumeStore = new ResumeStore('unused')
  const sent: string[] = []
  const firstTimeout = barrier()
  const authorityStore = new RemoteSessionAuthorityStore({
    masterBaseUrl: 'http://unused.invalid',
    containerToken: 'test',
    fetchImpl: async (_, init) => {
      const patch = JSON.parse(String(init?.body))
      const id = patch.nativeSessionId
      sent.push(id)
      if (id === 'invalid') return Response.json({ code: 'BAD_DATA' }, { status: 400 })
      if (id === 'stale') firstTimeout.open()
      if (id === 'stale' || (id === 'retry' && sent.length === 1))
        throw new DOMException('timeout', 'AbortError')
      return Response.json({ pointer: { ...patch, placementEpoch: 1 } })
    },
  })
  const rt = new AuthorityStateRuntime({ resumeStore, authorityStore })
  const save = (nativeSessionId: string) =>
    rt.syncResumeSnapshots([{ sessionKey: 'session', nativeSessionId }])
  save('retry')
  await rt.flush()
  save('retry')
  save('invalid')
  await rt.flush()
  save('stale')
  await firstTimeout.wait
  await new Promise<void>((resolve) => setImmediate(resolve))
  save('new')
  await rt.flush()
  assert.deepEqual(sent, ['retry', 'retry', 'invalid', 'stale', 'new'])
})

test('a late checkpoint receipt cannot clear different pending bytes of the same generation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'authority-identity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const gate = barrier()
  const authorityStore = new RemoteSessionAuthorityStore({
    masterBaseUrl: 'http://unused.invalid',
    containerToken: 'test',
    fetchImpl: async (_, init) => {
      if (JSON.parse(String(init?.body)).summary === 'different') {
        return Response.json({ code: 'CHECKPOINT_GENERATION_PAYLOAD_MISMATCH' }, { status: 400 })
      }
      await gate.wait
      return Response.json({ checkpointGeneration: 'g', createdAtMs: 1 })
    },
  })
  const rt = new AuthorityStateRuntime({
    resumeStore: new ResumeStore(join(dir, 'resume-map.json')),
    authorityStore,
    checkpointBaseDir: dir,
  })
  const record = { sessionKey: 'k', summary: 'one', generation: 'g', createdAt: 1 }
  const original = rt.syncLocalCheckpointWriteThrough(record)
  const other = rt.syncLocalCheckpointWriteThrough({ ...record, summary: 'different' })
  gate.open()
  await Promise.all([original, other])
  const pending = listPendingAuthorityOps(dir)
  assert.equal(pending.length, 1)
  assert.equal(pending[0]?.kind === 'checkpoint' && pending[0].summary, 'different')
})
