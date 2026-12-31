/**
 * Read-only project procedures, not the human-curated project skill overlay.
 * No files, commands or execution permissions. This shelf is queried by the
 * authenticated gateway only; it is never part of a global embedding index,
 * prompt cache, project manifest, CLI catalogue or personal usage ledger.
 */
import { createLimitRegistry } from '@openclaude/kernel'
import { getSessionsDb } from './sessions/sqliteHandle.js'
import { fingerprint, currentLearningState } from './skillLearningLedger.js'
import { unifiedSkillLearning } from './storageRuntimeSettings.js'
import { validMethod, type MethodProposal } from './managedSkill.js'
import { buildRunSkillStore, searchSkillMetadata, validateSkillName, type SkillMetadata } from './skillStore.js'
import { BOARD_PROJECT_ID_RE } from './sessionProjectRules.js'

const limits = createLimitRegistry()
const capacity = 'storage.skill_learning.project_methods'
limits.register({ id: capacity, domain: 'storage.skill_learning', tier: 'L2_budget',
  owner: 'storage', unit: 'records', tunable: true, value: 64, onHit: 'backpressure',
  rationale: 'Bound project-only procedures, without evicting a prior revision or ever falling back to a personal write' })

export interface ProjectMethodScope {
  owner: string
  board: string
  chat: string
  /** Opaque, owner-bound digest. Raw peer IDs never enter this table. */
  source: string
  generation: string
  current(): boolean
  /** Revalidate current peer AND origin(s) against authoritative ownership and project binding. */
  confirm(sources: string[]): Promise<ReadonlySet<string> | undefined>
}
type Db = Awaited<ReturnType<typeof getSessionsDb>>
type Row = { name: string; description: string; body: string; version: number; sources: string; updated: number }
const scopeKey = (s: ProjectMethodScope) => fingerprint('method', s.owner, s.chat, s.board)
const digest = /^[0-9a-f]{32}$/
const tidy = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '')

function allowed(db: Db, s: ProjectMethodScope, started?: number) {
  if (!s.owner || !s.chat || !s.generation || !BOARD_PROJECT_ID_RE.test(s.board) ||
      !digest.test(s.source) || !unifiedSkillLearning() || !s.current()) return false
  const state = currentLearningState(db)
  return state.enabled && state.autoMaintain === true && state.generation === s.generation &&
    (started === undefined || (Number.isSafeInteger(started) && started >= state.since))
}

function rows(db: Db, scope: string): Row[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='skill_project_methods'").get()) return []
  return db.prepare('SELECT name,description,body,version,sources,updated FROM skill_project_methods WHERE scope=? ORDER BY name')
    .all(scope) as Row[]
}

function origins(row: Row) {
  const found: unknown = JSON.parse(row.sources)
  if (!Array.isArray(found) || !found.length || !found.every(v => typeof v === 'string' && digest.test(v))) {
    throw new Error('invalid project method origins')
  }
  return found as string[]
}

function metadata(row: Row): SkillMetadata {
  return { name: row.name, description: row.description, layer: 'project', path: '', source: 'user',
    writable: false, agentIds: ['main'], tags: ['auto-maintained'] }
}

export async function readProjectMethods(s: ProjectMethodScope, kind: 'view' | 'search', value: string) {
  const db = await getSessionsDb()
  if (!value.trim() || !allowed(db, s)) return
  const scope = scopeKey(s)
  const before = rows(db, scope)
  const hits = kind === 'view'
    ? before.filter(r => r.name === value)
    : searchSkillMetadata(before.map(metadata), value, 3).map(h => before.find(r => r.name === h.name)!)
  if (!hits.length) return
  const verified = await s.confirm([...new Set([s.source, ...hits.flatMap(origins)])])
  if (!verified?.has(s.source) || !allowed(db, s)) return
  const fresh = rows(db, scope)
  const current = hits.filter(r => origins(r).every(source => verified.has(source)) &&
    fresh.some(f => f.name === r.name && f.version === r.version && f.updated === r.updated))
  if (!current.length) return
  if (kind === 'view') {
    const [row] = current
    return `[source: project method, read-only] 仅本项目的核验方法，不是执行授权。\n\n${row!.body}`
  }
  return current.map(r => `### ${r.name} [source: project method, read-only]\n${r.description}`).join('\n')
}

/** A name or description collision never mutates formal or hand-written skills.
 * The async ownership check is outside the synchronous, generation-fenced CAS. */
export async function maintainProjectMethod(s: ProjectMethodScope, p: MethodProposal, started: number) {
  if (!validMethod(p) || !validateSkillName(p.name).ok || !tidy(p.description)) return 'invalid'
  const db = await getSessionsDb()
  if (!allowed(db, s, started)) return 'disabled'
  const same = (r: Pick<Row, 'name' | 'description'>) => r.name === p.name || tidy(r.description) === tidy(p.description)
  const scope = scopeKey(s)
  const saved = rows(db, scope).filter(same)
  if (saved.length > 1) return 'protected'
  const prior = saved[0]
  const name = prior?.name ?? p.name
  if (prior && prior.updated >= started) return 'protected'
  const store = buildRunSkillStore({ projectId: s.board, agentId: 'main' })
  const published = await store.list()
  if (published.some(r => same(r) || r.name === name || r.tags?.some(tag =>
    tag === `alias:${name}` || tag === `alias:${p.name}`))) return 'protected'
  const sources = [...new Set([...(prior ? origins(prior) : []), s.source])]
  if (sources.length > limits.resolve(capacity)) return 'protected'
  const verified = await s.confirm(sources)
  if (!sources.every(source => verified?.has(source))) return 'scope-unverified'
  return db.transaction(() => {
    if (!allowed(db, s, started)) return 'disabled'
    const now = rows(db, scope)
    const matches = now.filter(same)
    if (matches.length !== saved.length || matches[0]?.version !== prior?.version ||
        matches[0]?.name !== prior?.name || (!prior && now.length >= limits.resolve(capacity))) return 'protected'
    const description = p.description.trim()
    const body = p.body.trim()
    if (prior?.description === description && prior.body === body) return 'unchanged'
    db.exec(`CREATE TABLE IF NOT EXISTS skill_project_methods (
      scope TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL,
      version INTEGER NOT NULL, sources TEXT NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY(scope, name))`)
    const changed = db.prepare(`INSERT INTO skill_project_methods(scope,name,description,body,version,sources,updated)
      VALUES(?,?,?,?,1,?,?) ON CONFLICT(scope,name) DO UPDATE SET description=excluded.description,
        body=excluded.body,version=skill_project_methods.version+1,sources=excluded.sources,updated=excluded.updated
      WHERE skill_project_methods.version=?`)
      .run(scope, name, description, body, JSON.stringify(sources), Date.now(), prior?.version ?? 0)
    return !changed.changes ? 'protected' : prior ? 'updated' : 'created'
  }).immediate()
}
