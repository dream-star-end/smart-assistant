// Learning can maintain a reusable method, never grant permission to execute it.
import { unifiedSkillLearning } from './storageRuntimeSettings.js'
import { buildAgentSkillStore, searchSkillMetadata, validateSkillName } from './skillStore.js'
import type { SkillContent, SkillMetadata, SkillStore } from './skillStore.js'
import {
  changeLearning, fingerprint, invalidLearning, learningSnapshot, noteOutcome,
  type LearningItem, type LearningKind, type LearningState, type LearningStatus,
} from './skillLearningLedger.js'

export interface SkillLearningAction {
  action: 'enable' | 'disable' | 'enable-auto' | 'disable-auto' | 'clear' | 'pause' | 'resume' | 'revert'
  revision: number
  id?: string
}
export interface SkillLearningSummary {
  enabled: boolean
  autoMaintain?: boolean
  unified?: boolean
  revision: number
  items: {
    id: string; name: string; kind: LearningKind; status: LearningStatus; reason: string
    locked?: boolean; views: number; issues: number; verified: number; unknown: number
  }[]
}

interface Scope {
  agentId: string
  sessionKey?: string
  projectId?: string | null
}

function personal(scope: Scope): boolean {
  return scope.agentId === 'main' && !scope.projectId &&
    /^agent:main:webchat:dm:[a-z0-9_-]+$/i.test(scope.sessionKey ?? '')
}

function owned(row: SkillMetadata): boolean {
  return row.layer === 'shared' && row.source === 'user' && row.writable &&
    row.agentIds.length === 1 && row.agentIds[0] === 'main'
}

function version(row: SkillContent) {
  return fingerprint(row.rawContent, row.layer, ...row.agentIds)
}
function subject(name: string) { return fingerprint('private', name) }

function explain(item: LearningItem): string {
  if (item.locked) return '目标发生变化或出现异常，已停止提示，请撤销后核对原流程。'
  if (item.kind === 'suggestion') return '自动提议仅作观察，没有保存正文，也未更改或删除技能。'
  if (item.kind === 'review') return item.status === 'candidate'
    ? '查读后出现工具或任务异常，原因尚未确定，未改原文。'
    : '查读记录不代表业务成功。'
  if (item.status === 'paused') return '已暂停。重新启用前仍会核对当前版本和可见范围。'
  if (item.status !== 'active') return '未命中后找回同一流程，尚未改变检索。'
  return '独立会话找回同一流程且通过检索复核，仅在正常检索无结果时提供线索。'
}

async function validGuide(store: Pick<SkillStore, 'view'>, name: string, item: LearningItem, auto?: boolean) {
  const row = await store.view(name).catch(() => null)
  return !!row && typeof row !== 'string' && row.name === name && eligibleGuide(row, auto) && version(row) === item.version
}

async function summary(state: LearningState): Promise<SkillLearningSummary> {
  const result: SkillLearningSummary = { enabled: state.enabled, revision: state.revision, items: [] }
  if (unifiedSkillLearning()) {
    result.unified = true
    result.autoMaintain = state.enabled
  } else if (state.enabled) result.autoMaintain = state.autoMaintain === true
  if (!state.items.length) return result
  const store = buildAgentSkillStore('main')
  const names = new Map((await store.list()).filter(owned).map(row => [subject(row.name), row.name]))
  for (const item of state.items) {
    if (item.status === 'dismissed') continue
    const name = names.get(item.subject)
    if (!name && item.kind !== 'suggestion') continue
    const locked = item.locked || (item.kind === 'hint' && name && !await validGuide(store, name, item, state.autoMaintain))
    const issues = item.outcomes.filter(row => row.result === 'issue').length
    const verified = item.outcomes.filter(row => row.result === 'recovered').length
    const views = item.kind === 'suggestion' ? 0 : item.outcomes.length
    result.items.push({ id: item.id, name: name ?? '未保存的流程',
      status: locked ? 'paused' : item.status, ...(locked ? { locked: true } : {}),
      kind: item.kind, reason: explain(locked ? { ...item, locked: true } : item), views, issues, verified, unknown: views - issues })
  }
  return result
}

function manage(state: LearningState, input: SkillLearningAction) {
  if (state.revision !== input.revision) throw invalidLearning(true)
  const unified = unifiedSkillLearning()
  const legacy = input.action === 'enable-auto' || input.action === 'disable-auto'
  if (legacy && !state.enabled) throw invalidLearning()
  if (legacy && !unified) {
    state.autoMaintain = input.action === 'enable-auto'
  } else if (input.action === 'clear') state.items = []
  else if (input.action === 'enable' || input.action === 'disable' || legacy) {
    // A still-open older settings page can turn off auto maintenance. Apply
    // the same veto as the single control and rotate the in-flight generation.
    state.enabled = input.action === 'enable' || input.action === 'enable-auto'
    if (unified || !state.enabled) state.autoMaintain = state.enabled
    if (!state.enabled) {
      for (const item of state.items) if (item.status === 'active') item.status = 'paused'
    }
  } else {
    const item = state.items.find(row => row.id === input.id && row.status !== 'dismissed')
    if (!item) throw invalidLearning(true)
    if (input.action === 'revert') {
      item.status = 'dismissed'
      item.outcomes = []
    } else if (input.action === 'pause' && item.status === 'active') item.status = 'paused'
    else if (input.action === 'resume' && item.status === 'paused' && !item.locked && state.enabled) {
      item.status = 'active'
    } else throw invalidLearning()
  }
  return true
}

type ConsentListener = (enabled: boolean, maintenanceGeneration?: string) => void
const consentListeners = new Set<ConsentListener>()
function maintenanceGrant(state: LearningState) {
  return state.enabled && state.autoMaintain === true ? state.generation : undefined
}

/** This is only a fast switch for in-process observers. The ledger verifies
 * consent again before every read/write, including in other MCP processes. */
export function watchSkillLearning(update: ConsentListener) {
  let fresh = false
  const refresh: ConsentListener = (enabled, generation) => { fresh = true; update(enabled, generation) }
  consentListeners.add(refresh)
  void learningSnapshot().then(state => {
    if (!fresh && consentListeners.has(refresh)) update(state.enabled, maintenanceGrant(state))
  }).catch(() => {})
  return () => { consentListeners.delete(refresh) }
}

export async function skillLearningSettings(action?: SkillLearningAction): Promise<SkillLearningSummary> {
  if (!action) return summary(await learningSnapshot())
  if (action.action === 'resume') {
    const before = await learningSnapshot()
    if (before.revision !== action.revision) throw invalidLearning(true)
    const item = (await summary(before)).items.find(row => row.id === action.id)
    if (!item || item.locked) throw invalidLearning()
  }
  const state = await changeLearning(current => manage(current, action), true, action.action === 'clear')
  if (!state) throw invalidLearning(true)
  for (const notify of consentListeners) {
    try { notify(state.enabled, maintenanceGrant(state)) } catch { /* observation is best effort */ }
  }
  return summary(state)
}

export async function observeSkillSuggestion(input: Scope & {
  name: string; operation: 'save' | 'delete'
}): Promise<boolean> {
  if (!personal(input) || !validateSkillName(input.name).ok) return false
  const current = await learningSnapshot()
  if (!current.enabled) return false
  const key = subject(input.name)
  const id = fingerprint('suggestion', key, input.operation)
  const task = fingerprint('task', input.sessionKey!)
  const changed = await changeLearning(state => state.enabled && state.generation === current.generation &&
    noteOutcome(state, { id, subject: key, kind: 'suggestion' }, task, 'proposed'))
  return !!changed || current.items.some(row => row.id === id && row.status !== 'dismissed')
}

export interface SkillOutcome extends Scope {
  name: string
  startedAt: number
  outcome: 'unknown' | 'issue'
  /** Only an exact failed lookup or our own hint, never a chat message. */
  query?: string
  hinted?: boolean
}

// Not free-form chat. No paths, numbers, contact details or arbitrary prose.
// Only the digest of a short topic is persisted.
function topic(raw?: string) {
  const term = raw?.trim().toLowerCase()
  return term && /^[\p{Script=Han}a-z]{4,32}$/u.test(term) ? term : undefined
}

function eligibleGuide(row: SkillContent, auto?: boolean) {
  return owned(row) && !row.files?.some(file => file.startsWith('scripts/')) &&
    !row.tags?.some(tag => tag.startsWith('reference-for:')) &&
    // Preserve the original discovery-only contract. In owner-authorized
    // maintenance mode topics never confer permission or determine eligibility.
    (auto === true || !/(付费|扣款|外发|转账|发布|部署|回退|授权|删除|支付|运维|payment|deploy|billing)/i.test(row.name + ' ' + row.description + ' ' + row.body))
}

function hanChars(text: string): Set<string> {
  return new Set(text.match(/\p{Script=Han}/gu) ?? [])
}

/** An actual miss is not enough. Recheck a shorter subject from the original
 * query, independently against the current full authorized catalog. The
 * subject must uniquely identify this guide, not a single generic word. */
function corroborates(term: string, rows: SkillMetadata[], name: string) {
  if (searchSkillMetadata(rows, term, 1).length) return false
  const parts = term.match(/\p{Script=Han}+/gu) ?? []
  for (const part of parts) {
    for (let i = 0; i + 4 <= part.length; i++) {
      const fragment = part.slice(i, i + 4)
      const hits = searchSkillMetadata(rows, fragment, 2)
      if (hits.length === 1 && hits[0]!.name === name) return true
    }
  }
  const qChars = hanChars(term)
  if (qChars.size >= 2) {
    const matched = rows.filter(row => {
      const metaChars = hanChars(`${row.name} ${row.description} ${(row.tags ?? []).join(' ')}`)
      let overlap = 0
      for (const ch of qChars) if (metaChars.has(ch)) overlap++
      return overlap >= 2
    })
    if (matched.length === 1 && matched[0]!.name === name) return true
  }
  return false
}

export async function observeSkillOutcome(input: SkillOutcome): Promise<void> {
  if (!personal(input) || !validateSkillName(input.name).ok) return
  const before = await learningSnapshot()
  if (!before.enabled || !(input.startedAt >= before.since)) return
  const store = buildAgentSkillStore(input.agentId)
  const row = await store.view(input.name)
  if (!row || typeof row === 'string' || !owned(row) || row.name !== input.name) return
  const task = fingerprint('task', input.sessionKey!)
  const term = topic(input.query)
  const key = subject(row.name)
  const revision = version(row)
  const hint = term && eligibleGuide(row, before.autoMaintain) && corroborates(term, await store.list(), row.name)
  await changeLearning(state => {
    if (!state.enabled || state.generation !== before.generation) return false
    const id = term && fingerprint('lookup', term)
    const prior = state.items.find(item => item.id === id)
    // A displayed hint is not an independent vote for itself.
    if (id && prior && (prior.subject !== key || prior.version !== revision || input.outcome === 'issue')) {
      return noteOutcome(state, { id, subject: key, kind: 'hint', version: revision }, task, 'issue')
    }
    if (id && hint && !input.hinted && input.outcome !== 'issue') {
      return noteOutcome(state, { id, subject: key, kind: 'hint', version: revision }, task, 'recovered')
    }
    return noteOutcome(state, {
      id: fingerprint('review', key, revision), subject: key, kind: 'review', version: revision,
    }, task, input.outcome === 'issue' ? 'issue' : 'observed')
  })
}

export async function learnedSkillReference(
  scope: Scope, query: string, list: SkillMetadata[], store: Pick<SkillStore, 'view'>,
): Promise<string | undefined> {
  const term = topic(query)
  if (!term || !personal(scope)) return
  const state = await learningSnapshot()
  if (!state.enabled) return
  const id = fingerprint('lookup', term)
  const item = state.items.find(row => row.id === id && row.status === 'active' && row.kind === 'hint')
  if (!item) return
  const targets = list.filter(row => owned(row) && subject(row.name) === item.subject)
  const target = targets[0]
  if (!target || targets.length !== 1 || !corroborates(term, list, target.name)) return
  if (!await validGuide(store, target.name, item, state.autoMaintain)) return
  // A stop, revoke or clear during the async read takes precedence.
  const current = await learningSnapshot()
  if (current.enabled && current.revision === state.revision) return target.name
}
