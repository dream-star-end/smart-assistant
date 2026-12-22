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

test('only consecutive byte-identical frames may cross an input in transit', async t => {
  const otherImage = Buffer.from(png)
  otherImage.writeUInt8(7, 39)
  const different = createHash('sha256').update(otherImage).digest('hex') + ' ' + otherImage.toString('base64')
  const proc = spawn(process.execPath, ['-e', [
    'process.stdin.resume();',
    'console.log("PNG 1 ' + packet + '");',
    'console.log("PNG 2 ' + different + '");',
    'console.log("PNG 3 ' + packet + '");',
    'console.log("PNG 4 ' + packet + '");',
  ].join('')])
  t.after(() => { proc.kill() })
  const lab = new HarmonyLab(() => proc)
  lab.request({ op: 'start', id })
  for (let i = 0; i < 120; i++) {
    const data = lab.request(poll)
    if ('seq' in data && data.seq === 4) break
    await delay(15)
  }
  lab.request({ op: 'enable', seq: 4, id })
  assert.throws(() => lab.request(tap), { code: 'FRAME_CHANGED' })
  assert.throws(() => lab.request({ ...tap, seq: 2 }), { code: 'FRAME_CHANGED' })
  assert.deepEqual(lab.request({ ...tap, seq: 3 }), { pending: true })
  assert.throws(() => lab.request({ ...tap, seq: 4 }), { code: 'FRAME_CHANGED' })
  lab.request({ op: 'stop', id })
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
