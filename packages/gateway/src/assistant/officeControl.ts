import { writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { AssistantDuty } from '@openclaude/protocol'
import type { CronJob } from '../cronTypes.js'

export const ROUTINE_MODEL = 'antigravity-gemini-4-neon'
const DAY = 86_400_000
const WINDOW = 10 * 60_000
type Grant = { fingerprint: string; until: number; daily: number; paused: number }
type Scan = { lastSweep: number; recoveredAt: number | null; gapMs: number; digest: string; sentAt: number }

export type OfficeBinding = {
  uid: string
  control: OfficeControl
  watching: () => boolean
  react: () => void
  notifyDecisionChange?: () => void
}
const bindings = new WeakMap<object, OfficeBinding>()
export function attachOffice(host: object, binding: OfficeBinding) { bindings.set(host, binding) }
export function officeFor(host: object) { return bindings.get(host) }

export function markOfficeHeartbeat(home: string, enabled: boolean) {
  const path = join(home,'.assistant-watch')
  if (!enabled) { rmSync(path, { force: true }); return }
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp,'',{ flag:'wx', mode:0o600 })
  try { renameSync(tmp,path) } finally { rmSync(tmp,{force:true}) }
}

export function limitedDuty(id: string) {
  return /^oc-assistant-duty-(?:(?:changes|report)-)?limited-/.test(id)
}
function fingerprint(j: CronJob) {
  return createHash('sha256').update(JSON.stringify([
    j.id, j.sourceUserId, j.createdAt, j.agent, j.model, j.effort, j.schedule, j.prompt, j.resume,
    j.deliver, j.deliverTarget, j.projectMode, j.boardProjectId, j.officeBaseline, j.sourceSessionKey,
    j.oneshot, j.heartbeat,
  ])).digest('hex')
}

// This is not a second executor. Cron owns execution and the taskboard owns
// transitions. This journal holds only user policy, reservations and checkpoints.
export class OfficeControl {
  constructor(private db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_grants (
      uid TEXT NOT NULL, job TEXT NOT NULL, fingerprint TEXT NOT NULL, until INTEGER NOT NULL,
      daily INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(uid,job));
      CREATE TABLE IF NOT EXISTS assistant_attempts (
      uid TEXT NOT NULL,job TEXT NOT NULL, delivery TEXT NOT NULL, reserved INTEGER NOT NULL,
      PRIMARY KEY(uid,job,delivery));
      CREATE TABLE IF NOT EXISTS assistant_sweeps (
      uid TEXT PRIMARY KEY, lastSweep INTEGER NOT NULL, recoveredAt INTEGER, gapMs INTEGER NOT NULL,
      digest TEXT NOT NULL DEFAULT '',sentAt INTEGER NOT NULL DEFAULT 0);`)
  }
  grant(uid: string, job: CronJob, until: number, daily: number) {
    if (!limitedDuty(job.id) || uid !== job.sourceUserId || job.deliver !== 'local' ||
        job.agent !== 'main' || job.resume !== 'isolated' || !job.createdAt || !job.model ||
        !Number.isSafeInteger(until) || until <= job.createdAt || until > job.createdAt + 30 * DAY ||
        !Number.isInteger(daily) || daily < 1 || daily > 4) throw Error('INVALID_OFFICE_SCOPE')
    this.db.prepare('INSERT INTO assistant_grants(uid,job,fingerprint,until,daily) VALUES(?,?,?,?,?)')
      .run(uid, job.id, fingerprint(job), until, daily)
  }
  private get(uid: string, job: CronJob) {
    return this.db.prepare<[string,string],Grant>('SELECT * FROM assistant_grants WHERE uid=? AND job=?').get(uid, job.id)
  }
  status(uid: string, job: CronJob, now: number): NonNullable<AssistantDuty['allowance']> {
    const row = this.get(uid, job)
    if (!row || row.fingerprint !== fingerprint(job)) return { daily: 0, until: 0, used: 0, state: 'mismatch' }
    const used = this.db.prepare<[string,string,number],{n:number}>(`SELECT count(*) n FROM assistant_attempts
      WHERE uid=? AND job=? AND reserved>?`).get(uid,job.id,now-DAY)!.n
    return { until: row.until, daily: row.daily, used,
      state: now >= row.until ? 'expired' : row.paused ? 'paused' : 'active' }
  }
  setPaused(uid: string, job: CronJob, pause: boolean, now: number) {
    if (!pause && !['active','paused'].includes(this.status(uid, job, now).state)) return false
    return this.db.prepare('UPDATE assistant_grants SET paused=? WHERE uid=? AND job=?')
      .run(Number(pause),uid,job.id).changes === 1
  }
  permits(uid: string, job: CronJob, now: number) {
    return job.enabled !== false && this.status(uid, job, now).state === 'active'
  }
  canSpend(uid: string, job: CronJob, now: number) {
    const s = this.status(uid,job,now)
    return job.enabled !== false && s.state === 'active' && s.used < s.daily
  }
  reserve(uid: string, job: CronJob, delivery: string, now: number) {
    return this.db.transaction(() => {
      if (!delivery || !this.canSpend(uid,job,now)) return false
      return this.db.prepare('INSERT OR IGNORE INTO assistant_attempts VALUES(?,?,?,?)')
        .run(uid,job.id,delivery,now).changes === 1
    }).immediate()
  }

  scan(uid: string) {
    const row = this.db.prepare<[string],Scan>('SELECT * FROM assistant_sweeps WHERE uid=?').get(uid)
    return row ?? { lastSweep: null, gapMs: 0, recoveredAt: null, digest: '', sentAt: 0 }
  }
  wakeAt(uid: string) {
    const last = this.scan(uid).lastSweep
    return last ? last + WINDOW : null
  }
  reset(uid: string) {
    this.db.prepare('DELETE FROM assistant_sweeps WHERE uid=?').run(uid)
  }
  // Only background passes can advance the heartbeat; opening the UI is not a successful sweep.
  commit(uid: string, now: number, digest: string, notify: (key: string) => void) {
    const prior = this.scan(uid)
    const gap = prior.lastSweep && now - prior.lastSweep > WINDOW ? now - prior.lastSweep : 0
    const changed = digest !== prior.digest && !!digest
    const send = changed && (!prior.sentAt || now - prior.sentAt >= DAY)
    if (send) notify(String(prior.lastSweep ?? 0) + ':' + digest)
    this.db.prepare(`INSERT OR REPLACE INTO assistant_sweeps(uid,lastSweep,recoveredAt,gapMs,digest,sentAt)
      VALUES(?,?,?,?,?,?)`).run(uid,now,gap ? now : prior.recoveredAt,gap || prior.gapMs,
        send || !digest ? digest : prior.digest,send ? now : prior.sentAt)
    this.db.prepare('DELETE FROM assistant_attempts WHERE uid=? AND reserved<?').run(uid, now - 35 * DAY)
    this.db.prepare('DELETE FROM assistant_grants WHERE uid=? AND until<?').run(uid, now - 35 * DAY)
  }
}
