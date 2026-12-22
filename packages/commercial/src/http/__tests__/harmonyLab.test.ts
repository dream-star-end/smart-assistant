import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { buildCommercialRoutes, COMMERCIAL_ROUTE_PREFIXES } from '../router.js'
import { signAccess } from '../../auth/jwt.js'
import { handleHarmonyLab } from '../appDeviceLab.js'
import { HarmonyLab, type LabLifecycleEvent } from '../harmonyLab.js'
import type { CommercialHttpDeps, RequestContext } from '../handlers.js'

const id = randomBytes(24).toString('hex')
const other = randomBytes(24).toString('hex')
const png = Buffer.alloc(70)
png.writeBigUInt64BE(0x89504e470d0a1a0an)
png.writeUInt32BE(720, 16)
png.writeUInt32BE(1560, 20)
const packet = createHash('sha256').update(png).digest('hex') + ' ' + png.toString('base64')
const poll = { op: 'poll', id, seq: 0 }
const tap = { op: 'tap', id, seq: 1, points: [150, 380] }

test('single owner pipe: ordered frames, explicit consent, no input replay, stop and expiry', async t => {
  let now = 20_000
  const proc = spawn(process.execPath, ['-e', [
    'const io=require("node:readline").createInterface({input:process.stdin});',
    'console.log("STAGE boot"); console.log("PNG 1 ' + packet + '");',
    'io.on("line", l=>{const m=JSON.parse(l); if(m.op==="stop")process.exit(0);',
    'if(m.op==="tap"&&m.points.join()==="150,380"){console.log("ACK");console.log("PNG 2 ' + packet + '")}})',
  ].join('')])
  t.after(() => { proc.kill() })
  const events: LabLifecycleEvent[] = []
  const lab = new HarmonyLab(() => proc, () => now, undefined, (ev) => events.push(ev))
  lab.request({ op: 'start', id })
  assert.throws(() => lab.request({ op: 'start', id: other }))
  assert.throws(() => lab.request({ ...poll, id: other }))
  assert.throws(() => lab.request({ op: 'stop', id: other }))
  async function frame(seq: number) {
    for (let i = 0; i < 120; i++) {
      const data = lab.request(poll)
      if ('seq' in data && data.seq === seq && data.png) return data
      await delay(15)
    }
    assert.fail('frame timeout')
  }
  assert.equal((await frame(1)).enabled, false)
  assert.throws(() => lab.request(tap))
  lab.request({ op: 'enable', seq: 1, id })
  for (const cmd of [{ ...tap, seq: 0 }, { ...tap, points: [720, 1] }, { ...tap, cmd: 'command' },
    { ...tap, op: 'type' }, { ...tap, points: ['1', 5] }, { ...tap, points: [0, -1] }])
    assert.throws(() => lab.request(cmd))
  lab.request(tap)
  assert.throws(() => lab.request(tap))
  assert.equal((await frame(2)).fresh, true)
  now += 500
  assert.throws(() => lab.request(tap), { code: 'FRAME_CHANGED' })
  now += 8000
  lab.sweep()
  assert.throws(() => lab.request({ ...tap, seq: 2 }))
  const expired = lab.request(poll)
  assert.ok(!('png' in expired) && 'enabled' in expired && !expired.enabled)
  // Slow software capture (e.g. 25s without a frame) must NOT kill a healthy VM.
  now += 20_000
  lab.sweep()
  assert.equal(lab.hasActiveJob(), true)
  // Refresh heartbeat and verify sustained frame stall (>45s) cleanly terminates with frame-stale.
  lab.request(poll)
  now += 20_000
  lab.sweep()
  assert.throws(() => lab.request(poll), { code: 'LAB_ENDED' })
  assert.equal(events.find((e) => e.event === 'stop')?.reason, 'frame-stale')
})

test('background-tab throttling survives >35s and idle timeout terminates at 120s with structured stopReason', async t => {
  let now = 50_000
  const proc = spawn(process.execPath, ['-e', 'process.stdin.resume(); console.log("STAGE boot");'])
  t.after(() => { proc.kill() })
  const events: LabLifecycleEvent[] = []
  const lab = new HarmonyLab(() => proc, () => now, undefined, (ev) => events.push(ev))
  lab.request({ op: 'start', id })
  // Even 45s without a client poll during boot must survive tab timer throttling.
  now += 45_000
  lab.sweep()
  assert.equal(lab.hasActiveJob(), true)
  // Sustained silence past bootIdleTimeoutMs (180s) stops with idle-timeout.
  now += 140_000
  lab.sweep()
  assert.throws(() => lab.request(poll), { code: 'LAB_ENDED' })
  assert.equal(events.find((e) => e.event === 'stop')?.reason, 'idle-timeout')
})

test('the route requires a signed active personal owner and the selfhost capability', async () => {
  const jwtSecret = randomBytes(45).toString('hex')
  for (const [sub, personal, enabled] of [['7', true, true], ['3', false, true], ['3', true, false]] as const) {
    const { token } = await signAccess({ sub, role: 'admin' }, jwtSecret)
    const req = Object.assign(Readable.from([]), { headers: { authorization: 'Bearer ' + token } })
    const deps = { jwtSecret, v3Supervisor: { imageHandoff: personal ? {} : null,
      pool: { query: async () => ({ rowCount: enabled ? 1 : 0, rows: [] }) } } }
    await assert.rejects(handleHarmonyLab(req as unknown as IncomingMessage, {} as ServerResponse,
      {} as RequestContext, deps as unknown as CommercialHttpDeps), { code: 'LAB_FORBIDDEN' })
  }
})

test('animated PNG frames stay clickable within window, 120ms rapid input works, and STALE preserves enabled', async t => {
  let now = 80_000
  const otherImage = Buffer.from(png)
  otherImage.writeUInt8(7, 39)
  const different = createHash('sha256').update(otherImage).digest('hex') + ' ' + otherImage.toString('base64')
  const proc = spawn(process.execPath, ['-e', [
    'const io=require("node:readline").createInterface({input:process.stdin});',
    'console.log("PNG 1 ' + packet + '");',
    'console.log("PNG 2 ' + different + '");',
    'console.log("PNG 3 ' + packet + '");',
    'console.log("PNG 4 ' + different + '");',
    'let n=4;',
    'io.on("line", l=>{const m=JSON.parse(l); if(m.op==="stop")process.exit(0);',
    'if(m.op==="tap"&&m.seq===2){console.log("STALE");console.log("PNG "+(++n)+" ' + packet + '");return}',
    'console.log("ACK");console.log("PNG "+(++n)+" ' + different + '")})',
  ].join('')])
  t.after(() => { proc.kill() })
  const lab = new HarmonyLab(() => proc, () => now)
  lab.request({ op: 'start', id })
  async function waitSeq(target: number) {
    for (let i = 0; i < 120; i++) {
      const data = lab.request(poll)
      if ('seq' in data && data.seq === target) return data
      await delay(15)
    }
    assert.fail('frame timeout ' + target)
  }
  await waitSeq(4)
  lab.request({ op: 'enable', seq: 4, id })
  // Changing pixels no longer wipe recent seqs: seq 2 is still accepted and returns STALE without disabling input.
  assert.deepEqual(lab.request({ ...tap, seq: 2 }), { pending: true })
  assert.throws(() => lab.request({ ...tap, seq: 4 }), { code: 'FRAME_CHANGED' })
  const afterStale = await waitSeq(5)
  assert.equal('enabled' in afterStale && afterStale.enabled, true)
  // Rapid tap after 120ms succeeds without re-enabling.
  now += 100
  assert.throws(() => lab.request({ ...tap, seq: 5 }), { code: 'LAB_LOCKED' })
  now += 25
  assert.deepEqual(lab.request({ ...tap, seq: 5 }), { pending: true })
  await waitSeq(6)
  lab.request({ op: 'stop', id })
})

test('new input protocols (text, key, longpress) validate strictly and forward exact worker stdin JSON', async t => {
  let now = 90_000
  const proc = spawn(process.execPath, ['-e', [
    'const io=require("node:readline").createInterface({input:process.stdin});',
    'console.log("PNG 1 ' + packet + '");',
    'let seq=1;',
    'io.on("line", l=>{const m=JSON.parse(l); if(m.op==="stop")process.exit(0);',
    'console.log("DIAG "+Buffer.from(JSON.stringify({lines:["CMD:"+JSON.stringify(m)]})).toString("base64"));',
    'console.log("ACK");console.log("PNG "+(++seq)+" ' + packet + '")})',
  ].join('')])
  t.after(() => { proc.kill() })
  const lab = new HarmonyLab(() => proc, () => now)
  lab.request({ op: 'start', id })
  async function waitSeq(target: number) {
    for (let i = 0; i < 120; i++) {
      const data = lab.request(poll)
      if ('seq' in data && data.seq === target) return data
      await delay(15)
    }
    assert.fail('frame timeout ' + target)
  }
  await waitSeq(1)
  lab.request({ op: 'enable', seq: 1, id })
  // Invalid payloads are rejected with INVALID_LAB_REQUEST.
  for (const invalid of [
    { id, op: 'text', seq: 1, text: '' },
    { id, op: 'text', seq: 1, text: 'a'.repeat(501) },
    { id, op: 'text', seq: 1, text: 'bad\x00char' },
    { id, op: 'text', seq: 1, text: 'bad\x1bchar' },
    { id, op: 'text', seq: 1, text: 'ok', extra: 1 },
    { id, op: 'key', seq: 1, key: 'power' },
    { id, op: 'longpress', seq: 1, points: [10, 20, 30, 40] },
    { id, op: 'longpress', seq: 1, points: [720, 20] },
  ]) {
    assert.throws(() => lab.request(invalid), { code: 'INVALID_LAB_REQUEST' })
  }
  // Valid text (UTF-8 Chinese + newline + tab), key, and longpress succeed.
  assert.deepEqual(lab.request({ id, op: 'text', seq: 1, text: '你好\t世界\n第二行' }), { pending: true })
  await waitSeq(2)
  now += 130
  assert.deepEqual(lab.request({ id, op: 'key', seq: 2, key: 'relaunch' }), { pending: true })
  await waitSeq(3)
  now += 130
  assert.deepEqual(lab.request({ id, op: 'longpress', seq: 3, points: [120, 340] }), { pending: true })
  await waitSeq(4)
  const diag = lab.request({ id, op: 'diagnostics' }) as { logs: string[]; active: boolean; stage: string }
  assert.equal(diag.active, true)
  assert.equal(diag.stage, 'ready')
  assert.ok(diag.logs.includes('CMD:{"op":"text","seq":1,"text":"你好\\t世界\\n第二行"}'))
  assert.ok(diag.logs.includes('CMD:{"op":"key","seq":2,"key":"relaunch"}'))
  assert.ok(diag.logs.includes('CMD:{"op":"longpress","seq":3,"points":[120,340]}'))
  lab.request({ op: 'stop', id })
})

test('diagnostics parses DIAG + sanitized stderr and retains crash snapshot for 60s after close', async t => {
  let now = 100_000
  const diagPayload = Buffer.from(JSON.stringify({
    lines: ['App crashed: TypeError undefined', 'token=super-secret-value', 'data:image/png;base64,AAAA'],
    lastError: 'TypeError: cannot read property foo',
  })).toString('base64')
  const proc = spawn(process.execPath, ['-e', [
    'console.log("STAGE launch");',
    'console.log("DIAG ' + diagPayload + '");',
    'console.error("stderr line 1");',
    'console.error("Authorization: Bearer secret123");',
    'console.error("' + 'A'.repeat(100) + '");',
    'console.error("stderr fatal exit");',
    'setTimeout(() => process.exit(1), 40);',
  ].join('')])
  t.after(() => { proc.kill() })
  const lab = new HarmonyLab(() => proc, () => now)
  lab.request({ op: 'start', id })
  for (let i = 0; i < 80; i++) {
    if (!lab.hasActiveJob()) break
    await delay(15)
  }
  assert.equal(lab.hasActiveJob(), false)
  const postCrash = lab.request({ id, op: 'diagnostics' }) as {
    stage: string; active: boolean; stopReason?: string; logs: string[]; lastError?: string
  }
  assert.equal(postCrash.stage, 'ended')
  assert.equal(postCrash.active, false)
  assert.equal(postCrash.stopReason, 'child-exit')
  assert.equal(postCrash.lastError, 'TypeError: cannot read property foo')
  assert.ok(postCrash.logs.includes('App crashed: TypeError undefined'))
  assert.ok(postCrash.logs.includes('stderr line 1'))
  assert.ok(postCrash.logs.includes('stderr fatal exit'))
  assert.ok(!postCrash.logs.some((l) => l.includes('super-secret') || l.includes('Bearer') || l.includes('data:image') || l.includes('AAAA')))
  // After 60s snapshot expires.
  now += 61_000
  assert.throws(() => lab.request({ id, op: 'diagnostics' }), { code: 'LAB_ENDED' })
})

test('the owner-only simulator route is claimed by the master and dispatches to its authenticated handler', async () => {
  const deps = { jwtSecret: randomBytes(45).toString('hex') } as CommercialHttpDeps
  const path = '/api/app-lab/harmony'
  assert.ok(COMMERCIAL_ROUTE_PREFIXES.some(prefix => path.startsWith(prefix)))
  const routes = buildCommercialRoutes(deps).filter(route => route.path === path)
  assert.deepEqual(routes.map(route => route.method), ['POST'])
  assert.equal(routes[0]!.handler, handleHarmonyLab)
  const req = Object.assign(Readable.from([]), { headers: {}, method: 'POST', url: path })
  await assert.rejects(routes[0]!.handler(req as unknown as IncomingMessage, {} as ServerResponse,
    {} as RequestContext, deps), { code: 'UNAUTHORIZED' })
})
