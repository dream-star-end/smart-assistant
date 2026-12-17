import type Database from 'better-sqlite3'
import type {
  AssistantAutonomyGrant,
  AssistantAutonomyState,
  AssistantAutonomyChange,
} from '@openclaude/protocol'
import { AssistantError } from './operations.js'

const day = 86_400_000
const defaults: AssistantAutonomyGrant = {
  mode: 'balanced',
  days: 7,
  projectId: null,
  daily: 0,
  verify: false,
  research: true,
  changes: true,
}
type Grant = AssistantAutonomyGrant &
  Pick<AssistantAutonomyState, 'version' | 'paused' | 'startsAt' | 'expiresAt'> & {
    parent: string
  }
type Row = {
  version: number
  parent: string
  paused: number
  startsAt: number
  expiresAt: number
  policy: string
}
function invalid(): never {
  throw new AssistantError(400, 'INVALID_AUTONOMY')
}

function parseGrant(input: unknown): AssistantAutonomyGrant {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  const value = input as AssistantAutonomyGrant
  const { mode, days, daily, projectId, verify, research, changes } = value
  if (
    !['careful', 'balanced', 'high'].includes(mode) ||
    ![7, 30].includes(days) ||
    ![0, 1, 3, 5].includes(daily) ||
    (projectId !== null &&
      (typeof projectId !== 'string' || !projectId || projectId.length > 128)) ||
    [verify, research, changes].some((x) => typeof x !== 'boolean') ||
    (mode !== 'high' && (verify || daily)) ||
    (mode === 'careful' && changes) ||
    (verify && (!projectId || !research))
  )
    invalid()
  return { mode, days, daily, projectId, verify, research, changes }
}

// Only the authenticated owner's preferences endpoint writes grants. A prompt,
// worker receipt or learning reset cannot mint, renew or widen one.
export class AutonomyStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_autonomy (
      uid TEXT PRIMARY KEY, version INTEGER NOT NULL, parent TEXT NOT NULL,
      paused INTEGER NOT NULL, starts INTEGER NOT NULL, expires INTEGER NOT NULL, policy TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS assistant_autonomy_log (
      uid TEXT NOT NULL, stamp INTEGER NOT NULL, event TEXT NOT NULL, slot TEXT,
      UNIQUE(uid,slot));
      CREATE INDEX IF NOT EXISTS assistant_autonomy_recent ON assistant_autonomy_log(uid,stamp)`)
  }
  get(uid: string): Grant | undefined {
    const row = this.db
      .prepare<[string], Row>(`SELECT version, parent, paused, starts startsAt,
      expires expiresAt, policy FROM assistant_autonomy WHERE uid=?`)
      .get(uid)
    if (!row) return
    const { policy, paused, ...fields } = row
    return { ...parseGrant(JSON.parse(policy)), ...fields, paused: !!paused }
  }
  active(uid: string, parent: string, now: number) {
    const grant = this.get(uid)
    if (
      grant &&
      grant.parent === parent &&
      !grant.paused &&
      grant.startsAt <= now &&
      now < grant.expiresAt
    )
      return grant
  }
  record(uid: string, event: string, now: number, slot: string | null = null) {
    this.db
      .prepare('INSERT INTO assistant_autonomy_log(uid,stamp,event,slot) VALUES(?,?,?,?)')
      .run(uid, now, event, slot)
    this.db
      .prepare('DELETE FROM assistant_autonomy_log WHERE uid=? AND stamp<?')
      .run(uid, now - 35 * day)
  }
  private used(uid: string, now: number) {
    return this.db
      .prepare<[string, number], { n: number }>(
        'SELECT count(*) n FROM assistant_autonomy_log WHERE uid=? AND stamp>? AND slot IS NOT NULL',
      )
      .get(uid, now - day)!.n
  }
  view(
    uid: string,
    parent: string,
    projects: AssistantAutonomyState['projects'],
    now: number,
  ): AssistantAutonomyState {
    const current = this.get(uid)
    const { parent: bound, ...grant } = current ?? {
      ...defaults,
      version: 0,
      paused: false,
      startsAt: 0,
      expiresAt: 0,
      parent,
    }
    return {
      ...grant,
      paused: grant.paused || bound !== parent,
      projects,
      used: this.used(uid, now),
      history: this.db
        .prepare<[string], { id:number; at: number; event: string }>(
          'SELECT rowid id,stamp at,event FROM assistant_autonomy_log WHERE uid=? ORDER BY stamp DESC,rowid DESC LIMIT 20',
        )
        .all(uid),
    }
  }
  change(
    uid: string,
    parent: string,
    input: unknown,
    projects: AssistantAutonomyState['projects'],
    now: number,
  ) {
    if (!parent) throw new AssistantError(409, 'PRIMARY_REQUIRED')
    if (!input || typeof input !== 'object') invalid()
    const { version, action } = input as AssistantAutonomyChange
    if (!Number.isSafeInteger(version) || version < 0) invalid()
    this.db
      .transaction(() => {
        const current = this.get(uid)
        if (version !== (current?.version ?? 0)) throw new AssistantError(409, 'AUTONOMY_CHANGED')
        if (action === 'save') {
          const grant = parseGrant((input as { grant: unknown }).grant)
          if (grant.projectId && !projects.some((p) => p.id === grant.projectId)) invalid()
          this.db
            .prepare(`INSERT INTO assistant_autonomy(uid,version,parent,paused,starts,expires,policy)
          VALUES (?,?,?,0,?,?,?) ON CONFLICT(uid) DO UPDATE SET version=excluded.version,
          parent=excluded.parent,paused=0,starts=excluded.starts,expires=excluded.expires,policy=excluded.policy`)
            .run(uid, version + 1, parent, now, now + grant.days * day, JSON.stringify(grant))
          const name = { careful: '谨慎', balanced: '均衡', high: '高度自主' }[grant.mode]
          this.record(
            uid,
            `设置${name} · ${grant.days} 天 · 高耗 ${grant.daily} 次/24h · 自动验收${grant.verify ? '开' : '关'}`,
            now,
          )
        } else {
          if (
            !current ||
            !['pause', 'resume'].includes(action) ||
            current.parent !== parent ||
            current.expiresAt <= now ||
            current.paused === (action === 'pause')
          )
            invalid()
          this.db
            .prepare('UPDATE assistant_autonomy SET paused=?,version=version+1 WHERE uid=?')
            .run(Number(action === 'pause'), uid)
          this.record(
            uid,
            action === 'pause' ? '暂停自主授权' : '恢复自主授权（原到期时间不变）',
            now,
          )
        }
      })
      .immediate()
  }
  // Count reservations, not completions. Do not refund uncertain submissions,
  // reset on settings churn or reuse an operation ID for a different request.
  reserve(uid: string, parent: string, version: number, operation: string, now: number) {
    return this.db
      .transaction(() => {
        const grant = this.active(uid, parent, now)
        if (
          !grant ||
          version !== grant.version ||
          grant.mode !== 'high' ||
          this.used(uid, now) >= grant.daily ||
          this.db
            .prepare('SELECT 1 FROM assistant_autonomy_log WHERE uid=? AND slot=?')
            .get(uid, operation)
        )
          return false
        this.record(uid, '高耗任务预留 1 次 · 沿用原有平台限额', now, operation)
        return true
      })
      .immediate()
  }
}
