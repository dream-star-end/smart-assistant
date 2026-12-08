/**
 * Skill tool handlers (skill_list/search/view/save/delete/propose) (OCV5-1153 P1-5b split of memoryServer.ts for the file-size ratchet).
 * Handlers take the per-connection `McpMemorySession`; they never read `process.env`.
 */
import { isPlatformReservedSkillName, parseSkillEvalsJson, serializeSkillEvals, validateSkillName } from '@openclaude/storage'
import { normalizeSkillSaveArgs } from './skillSaveArgs.js'
import { handleSkillListRead, handleSkillSearchRead, handleSkillViewRead } from './skillReadTools.js'
import { postJsonToGateway } from './gatewayClient.js'
import type { McpMemorySession } from './memoryServerSession.js'
import { toolError, toolOk } from './memoryServerSession.js'

export async function handleSkillList(s: McpMemorySession) {
  return handleSkillListRead(s.skills, { agentId: s.ctx.agentId, env: s.ctx.env, allowSideEffects: true })
}

export async function handleSkillSearch(s: McpMemorySession, args: { query: string; limit?: number } | undefined) {
  return handleSkillSearchRead(s.skills, args, { agentId: s.ctx.agentId, env: s.ctx.env, allowSideEffects: true })
}

export async function handleSkillView(s: McpMemorySession, args: { name: string; subfile?: string }) {
  return handleSkillViewRead(s.skills, args, { agentId: s.ctx.agentId, env: s.ctx.env, allowSideEffects: true })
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
  // Near-duplicate soft gate: steer toward updating an existing similar skill
  // rather than growing the library uncontrolled. force:true bypasses. Only the
  // v3 path (master configured) runs it — personal version skips entirely (no
  // extra skills.list() cost).
  if (
    !args.force &&
    s.ctx.env.OPENCLAUDE_V3_MASTER_BASE_URL &&
    s.ctx.env.OPENCLAUDE_V3_CONTAINER_TOKEN
  ) {
    const dup = await findNearDuplicateSkill(s, 
      { name: args.name, description: args.description, tags: args.tags },
      await s.skills.list(),
    )
    if (dup) {
      return toolError(
        [
          `A semantically similar skill already exists: "${dup.name}" (similarity ${dup.score.toFixed(2)}).`,
          `Prefer updating it — call skill_save with name="${dup.name}".`,
          'To create this as a separate new skill anyway, call skill_save again with force:true.',
        ].join(' '),
      )
    }
  }
  if (s.ctx.skillEvalMode) return toolError('skill writes are disabled in eval sessions')
  const r = await s.skills.save(
    {
      name: args.name,
      description: args.description,
      ...(args.version ? { version: args.version } : {}),
      tags: args.tags,
      ...(args.related_skills ? { related_skills: args.related_skills } : {}),
    },
    args.body,
  )
  if (!r.ok) return toolError(r.error ?? 'save failed')
  const notices: string[] = []
  const bodyBytes = Buffer.byteLength(args.body, 'utf8')
  if (bodyBytes > 16 * 1024) {
    notices.push(
      `Notice: SKILL.md body is ${(bodyBytes / 1024).toFixed(1)} KB (>16 KB). Split detailed reference tables, examples, or long scripts into \`references/\` files so tier-2 loading stays compact.`,
    )
  }
  try {
    const activeUserSkills = (await s.skills.list({ includePlatform: false })).length
    if (activeUserSkills > 60) {
      notices.push(
        `Notice: You now have ${activeUserSkills} active user skills (>60). Consider merging overlapping skills or archiving unused cold skills via Manage Center -> Skills Archive to keep context clean.`,
      )
    }
  } catch {
    // fail-open guardrail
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
  const r = await s.skills.delete(args.name)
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
  if (currentMeta && currentMeta.source === 'platform') {
    return toolError(
      `"${args.name}" is a platform skill (read-only) — cannot propose changes to it`,
    )
  }
  if (op === 'create' && currentMeta) {
    return toolError(`"${args.name}" already exists — use op="update" instead`)
  }
  if ((op === 'update' || op === 'delete') && !currentMeta) {
    return toolError(`"${args.name}" not found among your skills — use op="create" to add it`)
  }
  if (op !== 'delete') {
    const description = typeof args.description === 'string' ? args.description.trim() : ''
    const body = typeof args.body === 'string' ? args.body : ''
    if (!description) return toolError('description required for create/update')
    if (!body.trim()) return toolError('body required for create/update')
    // 随草稿提议的评测用例:先过 schema 校验再落盘(坏用例直接拒,防污染评测门)。
    let evalsJson: string | undefined
    if (args.evals !== undefined) {
      const parsedEvals = parseSkillEvalsJson(JSON.stringify(args.evals))
      if (!parsedEvals.ok) {
        return toolError(`evals 不合法: ${parsedEvals.errors.join('; ')}`)
      }
      evalsJson = serializeSkillEvals(parsedEvals.file)
    }
    const res = await s.drafts.writeDraft({
      runId: s.ctx.skillTrainRunId,
      op,
      evalsJson,
      meta: { name: args.name, description, tags: args.tags },
      body,
      rationale,
      authoredBy: 'ai',
      baseVersion: currentMeta?.version ?? null,
    })
    if (!res.ok) return toolError(res.error ?? 'propose failed')
  } else {
    const res = await s.drafts.writeDraft({
      runId: s.ctx.skillTrainRunId,
      op: 'delete',
      meta: { name: args.name, description: currentMeta?.description ?? '' },
      body: '',
      rationale,
      authoredBy: 'ai',
      baseVersion: currentMeta?.version ?? null,
    })
    if (!res.ok) return toolError(res.error ?? 'propose failed')
  }
  return toolOk(
    `Staged ${op} draft for "${args.name}" (run ${s.ctx.skillTrainRunId}). Awaiting user review in the diff panel.`,
  )
}

