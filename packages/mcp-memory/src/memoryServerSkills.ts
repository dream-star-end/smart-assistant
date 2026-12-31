/**
 * Skill tool handlers (skill_list/search/view/save/delete/propose) (OCV5-1153 P1-5b split of memoryServer.ts for the file-size ratchet).
 * Handlers take the per-connection `McpMemorySession`; they never read `process.env`.
 */
import { isPlatformReservedSkillName, parseSkillEvalsJson, serializeSkillEvals, validateSkillName } from '@openclaude/storage'
import { normalizeSkillSaveArgs, type SkillSaveArgs } from './skillSaveArgs.js'
import { canOfferSkillLearn, prepareSkillWrite, submitSkillLearning, captureProjectMethodLookup } from './skillWritePolicy.js'
import { handleSkillListRead, handleSkillSearchRead, handleSkillViewRead } from './skillReadTools.js'
import { postJsonToGateway } from './gatewayClient.js'
import type { McpMemorySession } from './memoryServerSession.js'
import { toolError, toolOk } from './memoryServerSession.js'

export async function handleSkillList(s: McpMemorySession) {
  return handleSkillListRead(s.skills, { agentId: s.ctx.agentId, env: s.ctx.env, allowSideEffects: true })
}

export async function handleSkillSearch(s: McpMemorySession, args: { query: string; limit?: number } | undefined) {
  const query = typeof args?.query === 'string' ? args.query.trim() : ''
  const [result, methods] = await Promise.all([
    handleSkillSearchRead(s.skills, args, { agentId: s.ctx.agentId, env: s.ctx.env, allowSideEffects: true }),
    captureProjectMethodLookup(s, 'search', query)?.().catch(() => undefined),
  ])
  if (!methods || result.isError) return result
  const normal = result.content[0]?.text ?? ''
  const other = normal.startsWith('No matching skills found') && !normal.includes('Archived skills') ? '' : normal
  return toolOk((`本项目只读方法（用 skill_view 查读）：\n${methods}\n\n${other}`).trim())
}

export async function handleSkillView(s: McpMemorySession, args: { name: string; subfile?: string }) {
  const method = !args?.subfile && typeof args?.name === 'string'
    ? captureProjectMethodLookup(s, 'view', args.name.trim()) : undefined
  const result = await handleSkillViewRead(s.skills, args, { agentId: s.ctx.agentId, env: s.ctx.env, allowSideEffects: true })
  if (result.isError && result.content[0]?.text === 'skill not found') {
    const text = await method?.().catch(() => undefined)
    if (text) return toolOk(text)
  }
  return result
}

export async function handleSkillLearn(s: McpMemorySession, rawArgs: unknown, signal?: AbortSignal) {
  const declined = '本轮学习提议未采纳，不重试、不转手工保存。'
  if (!canOfferSkillLearn(s)) return toolError(declined)
  // A declined proposal isn't a failed user task. Don't surface private inputs
  // or gateway error bodies, or retry after an ambiguous transport result.
  const accepted = await submitSkillLearning(s, rawArgs, signal).catch(() => false)
  return toolOk(accepted ? '提议已接收，待本轮成功后处理；不代表已保存或获准执行。' : declined)
}

// Cosine threshold above which a new skill is treated as a near-duplicate of an
// existing one. Conservative (force-overridable) to avoid blocking legit skills.
const SKILL_DUP_THRESHOLD = 0.82

/**
 * v3 near-duplicate detection for skill_save. Reuses the master embedding relay
 * (DashScope key stays on master): ranks existing skills against the new skill's
 * text and returns the closest one if above the similarity threshold. Excludes a
 * same-named skill (that is an update, not a duplicate). Fail-open — any miss
 * (no master configured / relay error / timeout) returns null and the save
 * proceeds, so this is a soft quality gate, never a hard dependency.
 */
async function findNearDuplicateSkill(
  s: McpMemorySession,
  meta: { name: string; description: string; tags?: string[] },
  existing: Array<{
    name: string
    description: string
    tags?: string[]
    related_skills?: string[]
  }>,
): Promise<{ name: string; score: number } | null> {
  const base = s.ctx.env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  const token = s.ctx.env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  const others = existing.filter((sk) => sk.name !== meta.name)
  if (!base || !token || others.length === 0) return null
  try {
    const res = await postJsonToGateway(`${base.replace(/\/+$/, '')}/internal/v3/skill-embed`, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        // include tags so dedup doesn't rely on description text alone
        query: [meta.name, meta.description, ...(meta.tags ?? [])].join(' '),
        // ask for several: exact-name-guard may reorder, so scan for the true
        // highest-cosine candidate rather than trusting index 0
        limit: 5,
        skills: others.map((sk) => ({
          name: sk.name,
          description: sk.description,
          tags: sk.tags,
          related_skills: sk.related_skills,
        })),
      }),
      timeoutMs: 3500,
    })
    if (res.statusCode < 200 || res.statusCode >= 300) return null
    const data = JSON.parse(res.body) as { ok?: boolean; ranked?: unknown }
    if (!data.ok || !Array.isArray(data.ranked)) return null
    let best: { name: string; score: number } | null = null
    for (const r of data.ranked) {
      if (!r || typeof r.name !== 'string' || typeof r.score !== 'number') continue
      if (!best || r.score > best.score) best = { name: r.name, score: r.score }
    }
    return best && best.score >= SKILL_DUP_THRESHOLD ? best : null
  } catch {
    return null // fail-open → save proceeds
  }
}

async function checkNearDuplicate(s: McpMemorySession, args: SkillSaveArgs) {
  const dup = await findNearDuplicateSkill(s, args, await s.skills.list())
  if (!dup) return null
  return [
    `A semantically similar skill already exists: "${dup.name}" (similarity ${dup.score.toFixed(2)}).`,
    'Prefer updating it only if explicitly requested.',
    'To create this as a separate new skill anyway, call skill_save again with force:true.',
  ].join(' ')
}

export async function handleSkillSave(s: McpMemorySession, rawArgs: unknown) {
  // Defense in depth: training sessions must never write the authoritative library
  // (the tool is also removed from the training tool list above).
  if (s.ctx.skillTrainRunId) {
    return toolError(
      'skill_save is disabled during a training run — use skill_propose (draft only)',
    )
  }
  const normalized = normalizeSkillSaveArgs(rawArgs)
  if (!normalized.ok) return toolError(normalized.error)
  const args = normalized.args
  if (s.ctx.skillEvalMode) return toolError('skill writes are disabled in eval sessions')
  const checkDuplicate = !args.force && s.ctx.env.OPENCLAUDE_V3_MASTER_BASE_URL && s.ctx.env.OPENCLAUDE_V3_CONTAINER_TOKEN
    ? () => checkNearDuplicate(s, args) : undefined
  const policy = await prepareSkillWrite(s, args.name, 'save', checkDuplicate)
  if (!policy.ok) return toolError(policy.error)
  const r = await s.skills.save(
    {
      name: args.name,
      description: args.description,
      ...(args.version ? { version: args.version } : {}),
      tags: args.tags,
      ...(args.related_skills ? { related_skills: args.related_skills } : {}),
    },
    args.body,
    { expectedBase: policy.expectedBase },
  )
  if (!r.ok) return toolError(r.error ?? 'save failed')
  const notices: string[] = []
  const bodyBytes = Buffer.byteLength(args.body, 'utf8')
  if (bodyBytes > 16 * 1024) {
    notices.push(
      `Notice: SKILL.md body is ${(bodyBytes / 1024).toFixed(1)} KB (>16 KB). Split detailed reference tables, examples, or long scripts into \`references/\` files so tier-2 loading stays compact.`,
    )
  }
  return toolOk(
    notices.length > 0 ? `Saved skill "${args.name}".\n\n${notices.join('\n')}` : `Saved skill "${args.name}".`,
  )
}

export async function handleSkillDelete(s: McpMemorySession, args: { name: string }) {
  if (s.ctx.skillTrainRunId) {
    return toolError(
      'skill_delete is disabled during a training run — use skill_propose op="delete" (draft only)',
    )
  }
  if (s.ctx.skillEvalMode) return toolError('skill writes are disabled in eval sessions')
  const policy = await prepareSkillWrite(s, args?.name, 'delete')
  if (!policy.ok) return toolError(policy.error)
  const r = await s.skills.delete(args.name, policy.expectedBase ?? undefined)
  if (!r.ok) return toolError(r.error ?? 'delete failed')
  // PR4: when a user shadow was removed but the platform baseline remains,
  // propagate the note so the agent understands why list still shows the name.
  const msg = r.note ? `Deleted skill "${args.name}". ${r.note}` : `Deleted skill "${args.name}".`
  return toolOk(msg)
}

// Draft-only proposal handler (skill-training sessions only). Stages a candidate
// change into the run's draft area; never writes the authoritative library. Authority
// rules: (1) the run id comes from the spawn env, not tool args — the model cannot
// redirect drafts to another run; (2) only user-authored skills may be proposed
// against — platform baseline/agent-seed skills are read-only and rejected.
export async function handleSkillPropose(s: McpMemorySession, args: {
  name: string
  op: 'create' | 'update' | 'delete'
  description?: string
  body?: string
  tags?: string[]
  rationale?: string
  runId?: string
  evals?: unknown
}) {
  if (!s.ctx.skillTrainRunId) {
    return toolError('skill_propose is only available during a skill-training run')
  }
  if (args.runId && args.runId !== s.ctx.skillTrainRunId) {
    return toolError(`runId mismatch — this training run is "${s.ctx.skillTrainRunId}"`)
  }
  const op = args.op
  if (op !== 'create' && op !== 'update' && op !== 'delete') {
    return toolError('op must be "create", "update", or "delete"')
  }
  const nameCheck = validateSkillName(args.name)
  if (!nameCheck.ok) return toolError(nameCheck.error ?? 'invalid skill name')
  const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : ''
  if (!rationale) return toolError('rationale required — cite the evidence for this change')

  // Authoritative reserved-name guard: reject names reserved by the env baseline OR
  // ANY agent's seed up front (same invariant SkillStore.save enforces at merge), not
  // just the names visible in THIS training agent's overlay.
  if (await isPlatformReservedSkillName(args.name)) {
    return toolError(
      `"${args.name}" is reserved by a platform skill — cannot propose changes to it`,
    )
  }

  // Resolve the current authoritative skill (baseline-wins overlay) for authority
  // checks + base-version pinning.
  const current = await s.skills.view(args.name)
  const currentMeta = current && typeof current !== 'string' ? current : null
  if (currentMeta && (!currentMeta.writable || currentMeta.layer !== 'shared')) {
    return toolError(
      `"${args.name}" is read-only or outside the personal library — cannot propose changes to it`,
    )
  }
  if (op === 'create' && currentMeta) {
    return toolError(`"${args.name}" already exists — use op="update" instead`)
  }
  if ((op === 'update' || op === 'delete') && !currentMeta) {
    return toolError(`"${args.name}" not found among your skills — use op="create" to add it`)
  }
  const content = proposedContent(op, args.description, args.body, args.evals)
  if (!content.ok) return toolError(content.error)
  const res = await s.drafts.writeDraft({
    runId: s.ctx.skillTrainRunId,
    op,
    evalsJson: content.evalsJson,
    meta: { name: args.name, description: content.description, tags: args.tags ?? currentMeta?.tags },
    baseSkill: currentMeta,
    body: content.body,
    rationale,
    authoredBy: 'ai',
  })
  if (!res.ok) return toolError(res.error ?? 'propose failed')
  return toolOk(
    `Staged ${op} draft for "${args.name}" (run ${s.ctx.skillTrainRunId}). Awaiting user review in the diff panel.`,
  )
}

function proposedContent(op: string, description: unknown, body: unknown, evals: unknown) {
  if (op === 'delete') return { ok: true as const, description: '', body: '', evalsJson: undefined }
  if (typeof description !== 'string' || !description.trim()) {
    return { ok: false as const, error: 'description required for create/update' }
  }
  if (typeof body !== 'string' || !body.trim()) return { ok: false as const, error: 'body required for create/update' }
  const proposed = proposalEvals(evals)
  if (!proposed.ok) return proposed
  return { ok: true as const, description: description.trim(), body, evalsJson: proposed.evalsJson }
}

function proposalEvals(input: unknown): { ok: true; evalsJson?: string } | { ok: false; error: string } {
  if (input === undefined) return { ok: true }
  const parsed = parseSkillEvalsJson(JSON.stringify(input))
  if (!parsed.ok) return { ok: false, error: `evals 不合法: ${parsed.errors.join('; ')}` }
  if (parsed.file.autoRegression === true) {
    return { ok: false, error: '自动回归会消耗额度，须由用户单独开启，不能通过训练草稿启用。' }
  }
  return { ok: true, evalsJson: serializeSkillEvals(parsed.file) }
}
