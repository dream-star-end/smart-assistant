/**
 * Local, revocable learning. A single bounded row in the user's own sessions DB.
 * No transcripts, search text, skill names, file paths or raw session ids.
 * Every mutation reloads the consent generation inside the transaction.
 */
import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { createLimitRegistry } from '@openclaude/kernel'
import { unifiedSkillLearning } from './storageRuntimeSettings.js'
import { getSessionsDb } from './sessions/sqliteHandle.js'

const limits = createLimitRegistry()
function budget(key: string, value: number, rationale: string) {
  const id = 'storage.skill_learning.' + key
  limits.register({ id, domain: 'storage.skill_learning', tier: 'L2_budget',
    owner: 'storage', unit: 'records', tunable: true, value, onHit: 'backpressure', rationale })
  return limits.resolve(id)
}
const capacity = budget('entries', 128, 'Bound private workflow evidence; never evict a pause or user veto')
const perEntry = budget('sessions', 24, 'Count distinct recent conversations, not retries or calls')
export type LearningKind = 'suggestion' | 'review' | 'hint'
export type LearningStatus = 'observed' | 'candidate' | 'active' | 'paused'
type Result = 'observed' | 'issue' | 'recovered' | 'proposed'
export interface LearningItem {
  id: string
  subject: string
  version?: string
  kind: LearningKind
  status: LearningStatus | 'dismissed'
  locked?: boolean
  outcomes: { task: string; result: Result }[]
}
export interface LearningState {
  enabled: boolean
  /** Independent opt-in outside selfhost. In personal mode, follows enabled. */
  autoMaintain?: boolean
  /** Subject hashes -> managed revision. Empty digest means manually removed. */
  managed?: Record<string, string>
  revision: number
  since: number
  generation: string
  items: LearningItem[]
}

export function fingerprint(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

function initial(): LearningState {
  return { enabled: false, revision: 0, since: 0, generation: '', items: [] }
}
function ensureTable(db: Database.Database) {
  db.exec('CREATE TABLE IF NOT EXISTS skill_learning_local (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)')
}

export function currentLearningState(db: Database.Database): LearningState {
  const unified = unifiedSkillLearning()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='skill_learning_local'").get()) {
    if (!unified) return initial()
    ensureTable(db)
  }
  const select = db.prepare('SELECT state FROM skill_learning_local WHERE id = 1')
  let row = select.get() as { state: string } | undefined
  if (!row && unified) {
    // A real generation shared by the gateway and MCP is needed even before
    // the owner first opens settings. A racing initialization or veto wins.
    const first: LearningState = { ...initial(), enabled: true, autoMaintain: true,
      generation: randomUUID(), since: Date.now() }
    db.prepare('INSERT INTO skill_learning_local(id,state) VALUES(1,?) ON CONFLICT(id) DO NOTHING')
      .run(JSON.stringify(first))
    row = select.get() as { state: string } | undefined
  }
  if (!row) return initial()
  const parsed: LearningState = JSON.parse(row.state)
  if (typeof parsed.enabled !== 'boolean' || !Number.isSafeInteger(parsed.revision) ||
    !Array.isArray(parsed.items) || typeof parsed.generation !== 'string' ||
    (parsed.autoMaintain !== undefined && typeof parsed.autoMaintain !== 'boolean')) throw invalidLearning()
  if (unified) {
    // Missing means the old learning-only format. An explicit off on either
    // switch is a veto; never turn a paused hint back on during an upgrade.
    if (parsed.enabled && parsed.autoMaintain === false) {
      parsed.enabled = false
      for (const item of parsed.items) if (item.status === 'active') item.status = 'paused'
    }
    parsed.autoMaintain = parsed.enabled
  }
  return parsed
}

export async function learningSnapshot(): Promise<LearningState> {
  return currentLearningState(await getSessionsDb())
}

export function invalidLearning(conflict = false): Error {
  const code = conflict ? 'SKILL_LEARNING_CONFLICT' : 'SKILL_LEARNING_INVALID'
  return Object.assign(new Error(code), { code })
}

// Do not hold a SQLite lock during filesystem reads, rendering, or tool work.
// Only the last filesystem publication runs inside the synchronous commit.
// Neither proposals nor their verification text are retained in the ledger.
export async function managedPublisher(generation: string, name: string, base: string | null, current: () => boolean = () => true) {
  const db = await getSessionsDb()
  const subject = fingerprint('private', name)
  return (raw: string, publish: () => void): boolean => db.transaction(() => {
    const state = currentLearningState(db)
    if (!current() || !state.enabled || state.autoMaintain !== true || state.generation !== generation ||
      (state.managed?.[subject] ?? null) !== base) return false
    state.managed ??= {}
    state.managed[subject] = fingerprint(raw)
    const written = db.prepare('UPDATE skill_learning_local SET state=? WHERE id=1').run(JSON.stringify(state))
    if (!written.changes) throw invalidLearning(true)
    publish()
    return true
  }).immediate()
}

export async function changeLearning(
  edit: (state: LearningState) => boolean,
  management = false,
  clearMethods = false,
): Promise<LearningState | undefined> {
  const db = await getSessionsDb()
  if (management) ensureTable(db)
  return db.transaction(() => {
    const state = currentLearningState(db)
    if (!edit(state)) return undefined
    if (clearMethods && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='skill_project_methods'").get()) {
      db.prepare('DELETE FROM skill_project_methods').run()
    }
    state.revision++
    if (management) {
      state.since = Date.now()
      state.generation = randomUUID()
    }
    db.prepare('INSERT INTO skill_learning_local(id,state) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state')
      .run(JSON.stringify(state))
    return state
  }).immediate()
}

/** A deleted method must not regain its previous hint if recreated under
 * the same name. Drop its evidence, retaining only the minimal veto. */
export async function forgetDeletedSkill(name: string) {
  const subject = fingerprint('private', name)
  await changeLearning(state => {
    let changed = false
    if (state.managed?.[subject]) {
      state.managed[subject] = ''
      changed = true
    }
    for (const row of state.items) {
      if (row.subject !== subject || row.status === 'dismissed') continue
      row.status = 'dismissed'
      row.outcomes = []
      delete row.version
      changed = true
    }
    return changed
  })
}

export function noteOutcome(
  state: LearningState, input: Pick<LearningItem, 'id' | 'subject' | 'kind' | 'version'>,
  task: string, result: Result,
): boolean {
  let item = state.items.find(row => row.id === input.id)
  if (!item) {
    if (state.items.length >= capacity) {
      const evict = state.items.findIndex(row => row.status === 'observed')
      if (evict < 0) return false
      state.items.splice(evict, 1)
    }
    item = { ...input, status: 'observed', outcomes: [] }
    state.items.push(item)
  }
  if (item.status === 'dismissed') return false
  if (item.subject !== input.subject || item.version !== input.version) {
    // A second plausible answer, a new edition or changed scope voids the evidence.
    if (item.locked) return false
    item.locked = true
    item.status = 'paused'
    return true
  }
  if (item.status === 'paused') return false
  const existing = item.outcomes.find(row => row.task === task)
  if (existing) {
    if (result !== 'issue' || existing.result === 'issue') return false
    existing.result = 'issue'
  } else {
    item.outcomes.push({ task, result })
    if (item.outcomes.length > perEntry) item.outcomes.shift()
  }
  advance(item, result)
  return true
}

function advance(item: LearningItem, result: Result) {
  if (item.kind === 'hint') {
    if (result === 'issue') {
      item.status = 'paused'
      item.locked = true
    } else {
      // One discovery, independent corroboration, then a held-out recovery.
      // Never promote on frequency alone: each must pass the caller's replay.
      if (item.outcomes.length > 1) item.status = 'candidate'
      if (item.outcomes.length >= 3 && item.outcomes.every(row => row.result === 'recovered')) item.status = 'active'
    }
  } else if (result === 'issue' || (item.kind === 'suggestion' && item.outcomes.length > 1)) {
    item.status = 'candidate'
  }
}
