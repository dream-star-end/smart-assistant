import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable, Writable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { signAccess } from '../../auth/jwt.js'
import { handleAndroidLab, handleIosLab, nativeRoute } from '../appDeviceLab.js'
import { buildCommercialRoutes, COMMERCIAL_ROUTE_PREFIXES } from '../router.js'
import type { CommercialHttpDeps, RequestContext } from '../handlers.js'
import type { RouteHandler } from '../routes/shared.js'

const jwtSecret = randomBytes(40).toString('hex')
const id = randomBytes(24).toString('hex')
const digest = 'a'.repeat(64)
const target = { app: 'org.test.app', digest, video: true }
class Response extends Writable {
  statusCode = 0
  packets: Buffer[] = []
  setHeader() {}
  flushHeaders() {}
  _write(chunk: Buffer, _encoding: string, done: () => void) { this.packets.push(chunk); done() }
}

async function invoke(handler: RouteHandler, body: object, sub = '3', personal = true, active = true) {
  const token = sub ? (await signAccess({ sub, role: 'admin' }, jwtSecret)).token : ''
  const req = Object.assign(Readable.from([JSON.stringify(body)]), {
    headers: { authorization: 'Bearer ' + token },
  }) as unknown as IncomingMessage
  const res = new Response()
  const deps = { jwtSecret, v3Supervisor: { imageHandoff: personal ? {} : undefined,
    pool: { query: async () => ({ rowCount: active ? 1 : 0, rows: [{ id: sub, role: 'admin' }] }) } } }
  await handler(req, res as unknown as ServerResponse, {} as RequestContext, deps as unknown as CommercialHttpDeps)
  assert.equal(res.statusCode, 200)
  return 'op' in body && body.op === 'watch' ? res : JSON.parse(Buffer.concat(res.packets).toString())
}

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' is an exact, authenticated owner-only route, no phone or web fallback', async () => {
    const path = '/api/app-lab/' + platform
    const routes = buildCommercialRoutes({ jwtSecret } as CommercialHttpDeps).filter(r => r.path === path)
    assert.ok(COMMERCIAL_ROUTE_PREFIXES.some(p => path.startsWith(p)))
    assert.deepEqual(routes.map(r => r.method), ['POST'])
    assert.equal(routes[0]?.handler, platform === 'android' ? handleAndroidLab : handleIosLab)
    const handler = nativeRoute(platform, async () => undefined)
    const body = { op: 'availability' }
    await assert.rejects(invoke(routes[0]!.handler, body, ''), { code: 'UNAUTHORIZED' })
    for (const args of [['7', true, true], ['3', false, true], ['3', true, false]] as const)
      await assert.rejects(invoke(handler, body, args[0], args[1], args[2]), { code: 'LAB_FORBIDDEN' })
    const data = await invoke(handler, body)
    assert.equal(data.platform, platform)
    assert.equal(data.available, false)
    assert.equal(data.video, false)
    assert.equal(data.interactive, false)
    assert.match(data.setup, platform === 'ios' ? /Xcode/ : /KVM/)
    await assert.rejects(invoke(handler, { ...body, platform: 'windows' }), { code: 'INVALID_DEVICE_REQUEST' })
    await assert.rejects(invoke(handler, { op: 'start', id, approvedDigest: digest }), { code: 'LAB_UNAVAILABLE' })
  })

  test(platform + ' pinned package → watch → fresh input → ACK → release', { timeout: 12000 }, async t => {
    let ready = true
    const width = platform === 'ios' ? 390 : 540
    const frame = Buffer.from('1000009d012a0000000000', 'hex')
    frame.writeUInt16LE(width, 6)
    frame.writeUInt16LE(platform === 'ios' ? 844 : 1170, 8)
    const packet = ' K ' + digest + ' ' + frame.toString('base64')
    const peer = spawn(process.execPath, ['-e', [
      'const rl = require("node:readline").createInterface({input:process.stdin});',
      'rl.on("line",line=>{const m=JSON.parse(line);if(m.op==="stop")process.exit(0);',
      'if(m.op==="tap" && m.points.join()==="24,30")console.log("ACK");else process.exit(1)})',
    ].join('')])
    t.after(() => { peer.kill() })
    const exited = once(peer, 'close')
    let calls = 0
    const h = nativeRoute(platform, async () => ready ? target : undefined, (os, video, pin) => {
      assert.equal(os, platform)
      assert.equal(pin, digest)
      assert.equal(video, true)
      calls++
      return peer
    })
    const start = { op: 'video', id, approvedDigest: digest }
    await assert.rejects(invoke(h, { ...start, approvedDigest: 'b'.repeat(64) }), { code: 'LAB_ARTIFACT_CHANGED' })
    await assert.rejects(invoke(h, { ...start, cmd: 'external' }), { code: 'INVALID_DEVICE_REQUEST' })
    await assert.rejects(invoke(h, { op: 'start', id }), { code: 'INVALID_DEVICE_REQUEST' })
    assert.equal(calls, 0)
    assert.equal((await invoke(h, start)).stage, 'allocating')
    await assert.rejects(invoke(h, { ...start, id: 'c'.repeat(48) }), { code: 'LAB_BUSY' })
    assert.equal(calls, 1)
    ready = false
    const stream: Response = await invoke(h, { op: 'watch', id })
    await assert.rejects(invoke(h, { op: 'watch', id }), { code: 'LAB_BUSY' })
    peer.stdout.emit('data', 'VP8 1' + packet + '\n')
    assert.deepEqual(stream.packets.at(-1)?.subarray(20), frame)
    const tap = { id, seq: 1, op: 'tap', points: [24, 30] }
    await assert.rejects(invoke(h, tap), { code: 'LAB_LOCKED' })
    await invoke(h, { id, seq: 1, op: 'enable' })
    await assert.rejects(invoke(h, { ...tap, points: [platform === 'ios' ? 390 : 720, 0] }), { code: 'INVALID_LAB_REQUEST' })
    const ack = once(peer.stdout, 'data')
    assert.deepEqual(await invoke(h, tap), { pending: true })
    assert.equal(String((await ack)[0]).trim(), 'ACK')
    peer.stdout.emit('data', 'VP8 2' + packet + '\n')
    await assert.rejects(invoke(h, tap), { code: 'FRAME_CHANGED' })
    await invoke(h, { id, seq: 2, op: 'renew' })
    await invoke(h, { id, op: 'stop' })
    assert.equal((await exited)[0], 0)
    await assert.rejects(invoke(h, { id, seq: 2, op: 'renew' }), { code: 'LAB_ENDED' })
  })
}

for (const platform of ['android', 'harmony'] as const) {
  test(platform + ' project discovery and approval reject demo substitution or arbitrary input',
    t => checkProject(t, platform))
}

async function checkProject(t: TestContext, platform: 'android' | 'harmony') {
  const another = 'f'.repeat(64)
  let calls = 0
  const h = nativeRoute(platform, async (os, receipt) => {
    assert.equal(os, platform)
    calls++
    return receipt === digest ? target : { ...target, digest: another }
  }, (os, video, pin, project) => {
    assert.equal(os, platform)
    assert.equal(project, true)
    assert.equal(video, false)
    assert.equal(pin, digest)
    const child = spawn(process.execPath, ['-e', 'process.stdin.on("data",()=>process.exit(0))'])
    t.after(() => { child.kill() })
    return child
  })
  const req = { op: 'availability', projectDigest: digest }
  const start = { op: 'start', id, approvedDigest: digest, projectDigest: digest }
  await assert.rejects(invoke(h, req, '7'), { code: 'LAB_FORBIDDEN' })
  for (const projectDigest of [null, false, {}, '', 'a'.repeat(63), '../a', digest.toUpperCase()])
    await assert.rejects(invoke(h, { ...req, projectDigest }), { code: 'INVALID_DEVICE_REQUEST' })
  await assert.rejects(invoke(h, { ...start, approvedDigest: another }), { code: 'INVALID_DEVICE_REQUEST' })
  await assert.rejects(invoke(h, { ...start, approvedDigest: undefined }), { code: 'INVALID_DEVICE_REQUEST' })
  await assert.rejects(invoke(h, { ...start, op: 'watch' }), { code: 'INVALID_DEVICE_REQUEST' })
  await assert.rejects(invoke(h, { ...req, path: '/test' }), { code: 'INVALID_DEVICE_REQUEST' })
  await assert.rejects(invoke(nativeRoute('ios', async () => target), req), { code: 'INVALID_DEVICE_REQUEST' })
  assert.equal(calls, 0)
  const info = await invoke(h, req)
  assert.equal(info.platform, platform)
  assert.equal(info.digest, digest)
  assert.equal(info.app, target.app)
  const mismatch = nativeRoute(platform, async () => ({ ...target, digest: another }))
  await assert.rejects(invoke(mismatch, req), { code: 'LAB_ARTIFACT_CHANGED' })
  await assert.rejects(invoke(mismatch, start), { code: 'LAB_ARTIFACT_CHANGED' })
  assert.equal((await invoke(h, start)).stage, 'allocating')
  assert.equal(calls, 2)
  await assert.rejects(invoke(h, { ...start, approvedDigest: another, projectDigest: another }), { code: 'LAB_BUSY' })
  if (platform === 'harmony') {
    await assert.rejects(invoke(h, { op: 'start', id, approvedDigest: digest }), { code: 'INVALID_DEVICE_REQUEST' })
    await assert.rejects(invoke(h, { op: 'start', id }), { code: 'LAB_BUSY' })
  } else {
    await assert.rejects(invoke(h, { op: 'start', id, approvedDigest: another }), { code: 'LAB_BUSY' })
  }
  await invoke(h, { id, op: 'stop' })
}

test('Harmony rechecks the HAP on video launch; a missed probe never selects the legacy demo', async t => {
  let available: typeof target | undefined = target
  let starts = 0
  const h = nativeRoute('harmony', async (_, receipt) => {
    assert.equal(receipt, digest)
    return available
  }, (os, video, pin, project) => {
    starts++
    assert.equal(os, 'harmony')
    assert.equal(video, true)
    assert.equal(project, true)
    assert.equal(pin, digest)
    const peer = spawn(process.execPath, ['-e', 'process.stdin.on("data",()=>process.exit(0))'])
    t.after(() => { peer.kill() })
    return peer
  })
  const probe = { op: 'availability', projectDigest: digest }
  const start = { op: 'video', id, approvedDigest: digest, projectDigest: digest }
  assert.equal((await invoke(h, probe)).video, true)
  available = undefined
  await assert.rejects(invoke(h, start), { code: 'LAB_UNAVAILABLE' })
  assert.equal((await invoke(h, probe)).available, false)
  available = { ...target, video: false }
  await assert.rejects(invoke(h, start), { code: 'LAB_UNAVAILABLE' })
  available = { ...target, digest: 'f'.repeat(64) }
  await assert.rejects(invoke(h, start), { code: 'LAB_ARTIFACT_CHANGED' })
  assert.equal(starts, 0)
  available = target
  assert.equal((await invoke(h, start)).stage, 'allocating')
  assert.equal(starts, 1)
  available = undefined
  await invoke(h, { op: 'watch', id })
  await invoke(h, { op: 'stop', id })
})

test('Harmony demo retains the fixed worker ABI, and pins the same single instance as projects', async t => {
  const h = nativeRoute('harmony', async () => target, (_, video, pin, project) => {
    assert.equal(video, false)
    assert.equal(project, false)
    assert.equal(pin, undefined)
    const peer = spawn(process.execPath, ['-e', 'process.stdin.on("data",()=>process.exit(0))'])
    t.after(() => { peer.kill() })
    return peer
  }, async () => ({ video: true }))
  const info = await invoke(h, { op: 'availability' })
  assert.deepEqual(Object.keys(info).sort(), ['available', 'capabilities', 'video'])
  assert.deepEqual(info.capabilities, { text: true, keys: true, longpress: true, diagnostics: true, replace: true })
  assert.equal((await invoke(h, { op: 'start', id })).stage, 'allocating')
  await assert.rejects(invoke(h, { op: 'start', id, approvedDigest: digest, projectDigest: digest }), { code: 'LAB_BUSY' })
  await invoke(h, { op: 'stop', id })
})

test('replace:true gracefully replaces an active instance on hot-update and supports capabilities + diagnostics + UTF-8 text', async t => {
  const digestB = 'b'.repeat(64)
  const id2 = randomBytes(24).toString('hex')
  const launched: Array<{ digest?: string; project: boolean }> = []
  const procs: ReturnType<typeof spawn>[] = []
  const h = nativeRoute('harmony', async (_, receipt) => {
    if (receipt === digest) return target
    if (receipt === digestB) return { ...target, digest: digestB }
    return undefined
  }, (_, _video, pin, project) => {
    launched.push({ digest: pin, project: !!project })
    const peer = spawn(process.execPath, ['-e', [
      'const rl = require("node:readline").createInterface({input:process.stdin});',
      'rl.on("line", l => { const m = JSON.parse(l); if (m.op === "stop") { console.error("graceful stop"); process.exit(0); }',
      'if (m.op === "text") console.log("ACK"); })',
    ].join('')])
    procs.push(peer)
    t.after(() => { peer.kill() })
    return peer
  })

  const avail = await invoke(h, { op: 'availability', projectDigest: digest })
  assert.deepEqual(avail.capabilities, { text: true, keys: true, longpress: true, diagnostics: true, replace: true })

  // Start project A with id1
  assert.equal((await invoke(h, { op: 'video', id, approvedDigest: digest, projectDigest: digest })).stage, 'allocating')
  assert.equal(launched.length, 1)
  // Without replace, new id2 gets LAB_BUSY
  await assert.rejects(invoke(h, { op: 'video', id: id2, approvedDigest: digestB, projectDigest: digestB }), { code: 'LAB_BUSY' })
  // Invalid replace type throws INVALID_DEVICE_REQUEST
  await assert.rejects(invoke(h, { op: 'video', id: id2, approvedDigest: digestB, projectDigest: digestB, replace: 'yes' }), { code: 'INVALID_DEVICE_REQUEST' })
  // Failed probe with replace:true must NOT kill active instance
  await assert.rejects(invoke(h, { op: 'video', id: id2, approvedDigest: 'c'.repeat(64), projectDigest: 'c'.repeat(64), replace: true }), { code: 'LAB_UNAVAILABLE' })
  assert.equal(procs[0]!.exitCode, null)

  // Valid replace:true gracefully stops id1 and launches id2 with digestB
  const firstClosed = once(procs[0]!, 'close')
  assert.equal((await invoke(h, { op: 'video', id: id2, approvedDigest: digestB, projectDigest: digestB, replace: true })).stage, 'allocating')
  assert.equal((await firstClosed)[0], 0)
  assert.equal(launched.length, 2)
  assert.equal(launched[1]!.digest, digestB)

  // Long Chinese text (>1024 UTF-8 bytes) passes HTTP body limit cleanly
  const stream: Response = await invoke(h, { op: 'watch', id: id2 })
  const frame = Buffer.from('1000009d012a1c02920400', 'hex')
  procs[1]!.stdout!.emit('data', 'VP8 1 K ' + digestB + ' ' + frame.toString('base64') + '\n')
  assert.ok(stream.packets.length >= 2)
  await invoke(h, { op: 'enable', id: id2, seq: 1 })
  const longChinese = '鸿'.repeat(400)
  assert.deepEqual(await invoke(h, { op: 'text', id: id2, seq: 1, text: longChinese }), { pending: true })

  // Stop id2 and fetch post-stop diagnostics via HTTP route
  await invoke(h, { op: 'stop', id: id2 })
  await once(procs[1]!, 'close')
  const diag = await invoke(h, { op: 'diagnostics', id: id2 })
  assert.equal(diag.stage, 'ended')
  assert.equal(diag.active, false)
  assert.equal(diag.stopReason, 'client-stop')
})

test('resource pressure blocks Android, Harmony fixed and project previews before launching a worker', async () => {
  for (const platform of ['android', 'harmony'] as const) {
    for (const project of [false, true]) {
      const h = nativeRoute(platform, async () => 'pressure' as const, () => assert.fail('must not launch'),
        async () => 'pressure' as const)
      const request = project ? { projectDigest: digest } : {}
      const approval = platform === 'android' || project ? { approvedDigest: digest } : {}
      const availability = await invoke(h, { op: 'availability', ...request })
      assert.equal(availability.available, false)
      assert.equal(availability.video, false)
      assert.equal(availability.reason, 'LAB_RESOURCE_PRESSURE')
      assert.match(availability.setup, /资源不足/)
      assert.equal(availability.digest, undefined)
      for (const op of ['start', 'video'])
        await assert.rejects(invoke(h, { op, id, ...request, ...approval }), { code: 'LAB_RESOURCE_PRESSURE' })
    }
  }
})

test('Harmony demo refuses a failed probe, supports screenshot-only capacity, and does not evict on pressure', async t => {
  let ready: { video: boolean } | 'pressure' | undefined
  const peer = spawn(process.execPath, ['-e', 'process.stdin.on("data",()=>process.exit(0))'])
  t.after(() => { peer.kill() })
  const h = nativeRoute('harmony', async () => target, () => peer, async () => ready)
  assert.equal((await invoke(h, { op: 'availability' })).available, false)
  await assert.rejects(invoke(h, { op: 'start', id }), { code: 'LAB_UNAVAILABLE' })
  ready = { video: false }
  const info = await invoke(h, { op: 'availability' })
  assert.equal(info.available, true)
  assert.equal(info.video, false)
  await assert.rejects(invoke(h, { op: 'video', id }), { code: 'LAB_UNAVAILABLE' })
  assert.equal((await invoke(h, { op: 'start', id })).stage, 'allocating')
  ready = 'pressure'
  await assert.rejects(invoke(h, { op: 'start', id: 'e'.repeat(48), replace: true }), { code: 'LAB_RESOURCE_PRESSURE' })
  const current = await invoke(h, { op: 'diagnostics', id })
  assert.equal(current.active, true)
  await invoke(h, { op: 'stop', id })
})

test('a late Harmony replace probe cannot stop a newer lease', async t => {
  let resolve!: (value: { video: boolean }) => void
  const waiting = new Promise<{ video: boolean }>(done => { resolve = done })
  let started!: () => void
  const probing = new Promise<void>(done => { started = done })
  let probes = 0
  const h = nativeRoute('harmony', async () => target, () => {
    const peer = spawn(process.execPath, ['-e', 'process.stdin.on("data",()=>process.exit(0))'])
    t.after(() => { peer.kill() })
    return peer
  }, async () => {
    if (++probes === 2) {
      started()
      return waiting
    }
    return { video: true }
  })
  const next = 'b'.repeat(48)
  await invoke(h, { op: 'video', id })
  const delayed = invoke(h, { op: 'video', id: 'd'.repeat(48), replace: true })
  await probing
  await invoke(h, { op: 'video', id: next, replace: true })
  resolve({ video: true })
  await assert.rejects(delayed, { code: 'LAB_BUSY' })
  assert.equal((await invoke(h, { op: 'diagnostics', id: next })).active, true)
  await invoke(h, { op: 'stop', id: next })
})
