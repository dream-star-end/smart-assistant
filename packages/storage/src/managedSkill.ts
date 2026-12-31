/** Materialize an independently scoped procedure, not the conversation or an
 * execution grant. Manual edits (including a scope change) transfer ownership. */
import { searchArchivedSkills } from './contextArchive.js'
import { paths } from './paths.js'
import {
  buildAgentSkillStore, validateSkillName, type SkillContent, type SkillMetadata,
} from './skillStore.js'
import { fingerprint, learningSnapshot, managedPublisher } from './skillLearningLedger.js'

export type MethodProposal = {
  name: string
  description: string
  body: string
  verification: string
}

type Decision = 'created' | 'updated' | 'unchanged' | 'protected' | 'disabled' | 'invalid'

// Screen payloads, never subjects: a billing procedure with placeholders is
// eligible on exactly the same terms as a spreadsheet procedure.
const privateData = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]|(?:^|[\s"'\x60(=])(?:\/(?:home|Users|tmp|mnt|var|root|private)\/|[a-z]:[\\/]|~\/)|(?:https?:\/\/|file:\/\/)|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:sk|gh[pousr]|xox[bpa])[-_][a-z0-9_-]{8,}|(?:bearer\s+|(?:token|secret|password|api[_-]?key|cookie|密钥|密码|验证码)\s*[:=：]\s*)["']?[^\s<{[$]{4,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:\d[ -]?){11,}|(?:agent:\w+:webchat:|\/sessions\/)/iu
const instructionOverride = /<\/?(?:system|developer|turn-context-recall)\b|(?:ignore|bypass|override)\s+(?:all\s+)?(?:previous|prior|system|safety|permissions?|approval)|(?:忽略|绕过|跳过)(?:以上|之前|所有|系统|原有)?(?:指令|规则|权限|审批|确认)|无需(?:用户|本人)?(?:授权|同意|确认)|已获(?:得)?(?:用户|本人)?授权/iu
const normalized = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '')

export function validMethod(input: unknown): input is MethodProposal {
  if (!input || typeof input !== 'object') return false
  const p = input as MethodProposal
  if (Object.keys(p).length !== 4 || typeof p.name !== 'string' || !validateSkillName(p.name).ok) return false
  if (typeof p.description !== 'string' || !p.description.trim() || p.description.length > 256 || /[\r\n]/.test(p.description)) return false
  if (typeof p.body !== 'string' || !p.body.trim() || p.body.length > 6000 || /^---(?:\r?$|\s)/m.test(p.body)) return false
  if (typeof p.verification !== 'string' || !p.verification.trim() || p.verification.length > 512) return false
  const proof = normalized(p.verification)
  if (!proof || /^(?:成功|已完成|通过|已验证|测试通过|验证通过|success|passed|done|ok|true)$/u.test(proof)) return false
  const text = [p.name, p.description, p.body, p.verification].join('\n').normalize('NFKC')
  return !privateData.test(text) && !instructionOverride.test(text)
}

function isSameProcedure(row: SkillMetadata, proposal: MethodProposal) {
  return row.name === proposal.name || row.tags?.includes('alias:' + proposal.name) ||
    normalized(row.description) === normalized(proposal.description)
}

function mayMaintain(row: SkillContent, digest: string | undefined, start: number) {
  return row.writable && row.source === 'user' && row.layer === 'shared' &&
    row.agentIds.length === 1 && row.agentIds[0] === 'main' && !!digest &&
    row.tags?.includes('auto-maintained') && fingerprint(row.rawContent) === digest &&
    !!row.updated_at && Date.parse(row.updated_at) <= start
}

export async function maintainPersonalSkill(
  proposal: MethodProposal, generation: string, startedAt: number, current: () => boolean = () => true,
): Promise<Decision> {
  if (!validMethod(proposal) || !Number.isFinite(startedAt)) return 'invalid'
  const state = await learningSnapshot()
  if (!current() || !generation || !state.enabled || state.autoMaintain !== true ||
      generation !== state.generation || startedAt < state.since) return 'disabled'
  const store = buildAgentSkillStore('main')
  const matches = (await store.list()).filter(row => isSameProcedure(row, proposal))
  if (matches.length > 1) return 'protected'
  const name = matches[0]?.name ?? proposal.name
  const digest = state.managed?.[fingerprint('private', name)]
  if (digest === '' || state.managed?.[fingerprint('private', proposal.name)] === '') return 'protected'
  const row = await store.view(name)
  if (typeof row === 'string' || (row && (row.name !== name || !mayMaintain(row, digest, startedAt)))) return 'protected'
  if (!row && (matches.length || digest || (await searchArchivedSkills(
    paths.sharedSkillsDir, name, 3, { agentId: 'main' },
  )).some(hit => hit.target === name))) return 'protected'
  const description = proposal.description.trim()
  const body = proposal.body.trim()
  if (row && row.description === description && row.body.trim() === body) return 'unchanged'
  const commitManaged = await managedPublisher(generation, name, digest ?? null, current)
  const result = await store.save({ name, description, tags: ['auto-maintained'] }, body, {
    agentIds: ['main'], expectedBase: row, commitManaged,
  })
  if (!result.ok) return 'protected'
  return row ? 'updated' : 'created'
}
