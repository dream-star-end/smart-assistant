/**
 * `oc-memory delegate` / `request-review` — start an async gateway job then
 * use the same bounded foreground wait loop as `delegate-wait`. Identity/depth come from the
 * signed context file (gateway-issued), never from Shell env or CLI flags.
 */
import { delegateContextFile } from './memoryRuntimeSettings.js'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  type DelegateWorkspaceMode,
  normalizeDelegateAgentId,
  normalizeDelegateMemberName,
  normalizeDelegateModel,
  normalizeDelegateWorkspace,
  parseDelegateAllowSelf,
  rejectSelfDelegate,
} from './delegateArgs.js'
import {
  interpretDelegateStartBody,
  parseJsonObject,
  type DelegateMeta,
  type FormattedDelegateResult,
} from './delegateCursorFastPath.js'
import {
  runDelegateWaitLoop,
  type DelegateWaitLoopResult,
  type DelegateWaitOnce,
} from './delegateWaitCli.js'

export const DELEGATE_CONTEXT_HEADER = 'x-openclaude-delegate-context'
export const DELEGATE_CONTEXT_FILE_ENV = 'OPENCLAUDE_DELEGATE_CONTEXT_FILE'

export type DelegateCliArgs = {
  agentId: string
  goal: string
  context?: string
  effort?: string
  model?: string
  toolsets?: string[]
  resumeSessionKey?: string
  /** Opaque per-request id. Sequential same-content resumes must mint a new one. */
  idempotencyKey?: string
  allowSelf?: boolean
  /** request-review 专用:审查任务书模板(execution / deliberation)。 */
  reviewMode?: string
  memberName?: string
  workspace?: DelegateWorkspaceMode
}

export function readDelegateContextToken(
  env?: NodeJS.ProcessEnv,
): { ok: true; token: string } | { ok: false; error: string } {
  const file = delegateContextFile(env)?.trim()
  if (!file) {
    return {
      ok: false,
      error: `${DELEGATE_CONTEXT_FILE_ENV} missing:异步委派必须带网关签发的上下文文件，禁止用环境变量伪造 agent/session/depth`,
    }
  }
  try {
    const token = readFileSync(file, 'utf8').trim()
    if (!token) return { ok: false, error: `delegate context file is empty: ${file}` }
    return { ok: true, token }
  } catch (err: any) {
    return {
      ok: false,
      error: `delegate context file unreadable (${file}): ${err?.message ?? err}`,
    }
  }
}

export function resolveDelegateCliArgs(input: {
  flags: Record<string, string | undefined>
  goal?: string
  callerAgentId: string
}): { ok: true; args: DelegateCliArgs } | { ok: false; error: string } {
  const goal = input.goal || ''
  if (!goal) {
    return { ok: false, error: 'delegate requires --goal "<text>" (or a positional goal)' }
  }
  const agentNorm = normalizeDelegateAgentId(input.flags['agent-id'] || input.flags.agentId)
  if (!agentNorm.ok) return { ok: false, error: agentNorm.error }
  const modelNorm = normalizeDelegateModel(input.flags.model)
  if (!modelNorm.ok) return { ok: false, error: modelNorm.error }
  const memberNorm = normalizeDelegateMemberName(input.flags['member-name'] ?? input.flags.memberName)
  if (!memberNorm.ok) return { ok: false, error: memberNorm.error }
  const workspaceNorm = normalizeDelegateWorkspace(input.flags.workspace)
  if (!workspaceNorm.ok) return { ok: false, error: workspaceNorm.error }
  const effortRaw = input.flags.effort
  const effort =
    effortRaw === 'low' || effortRaw === 'medium' || effortRaw === 'high' || effortRaw === 'xhigh'
      ? effortRaw
      : undefined
  const toolsets = input.flags.toolsets
    ? input.flags.toolsets
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined
  const targetAgentId = agentNorm.agentId || 'main'
  const allowSelf = parseDelegateAllowSelf(input.flags['allow-self'])
  const selfCheck = rejectSelfDelegate({
    callerAgentId: input.callerAgentId,
    targetAgentId,
    allowSelf,
  })
  if (!selfCheck.ok) return { ok: false, error: selfCheck.error }
  return {
    ok: true,
    args: {
      agentId: targetAgentId,
      goal,
      context: input.flags.context,
      effort,
      model: modelNorm.model,
      toolsets,
      resumeSessionKey: input.flags['resume-session-key'],
      allowSelf: allowSelf || undefined,
      memberName: memberNorm.memberName,
      workspace: workspaceNorm.workspace,
    },
  }
}

export function buildDelegateStartBody(args: DelegateCliArgs): Record<string, unknown> {
  const resumeSessionKey = args.resumeSessionKey?.trim()
  const memberName = args.memberName?.trim()
  const workspace = args.workspace?.trim()
  return {
    goal: args.goal,
    ...(args.context ? { context: args.context } : {}),
    ...(args.effort ? { effort: args.effort } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(args.toolsets && args.toolsets.length > 0 ? { toolsets: args.toolsets } : {}),
    ...(resumeSessionKey ? { resumeSessionKey } : {}),
    ...(resumeSessionKey
      ? {
          idempotencyKey:
            args.idempotencyKey?.trim() ||
            delegateResumeIdempotencyKey({ resumeSessionKey }),
        }
      : {}),
    ...(args.allowSelf ? { allowSelf: true } : {}),
    ...(args.reviewMode ? { reviewMode: args.reviewMode } : {}),
    ...(memberName ? { memberName } : {}),
    ...(workspace ? { workspace } : {}),
    async: true,
    streamProgress: true,
  }
}

export function delegateResumeIdempotencyKey(args: {
  resumeSessionKey: string
  nonce?: string
}): string {
  const nonce = args.nonce ?? randomBytes(8).toString('hex')
  return `resume:${args.resumeSessionKey}:${nonce}`
}

export function requestReviewArgs(
  draft: string,
  revisionNote?: string,
  resumeSessionKey?: string,
  mode?: string,
): DelegateCliArgs {
  const note =
    revisionNote && revisionNote.trim()
      ? `\n\n【队长修订说明】\n${revisionNote.trim().slice(0, 4000)}`
      : ''
  // 2026-09-04:mode 选审查任务书模板(gateway teamMode.ts);草稿不再静默截断
  // (gateway 侧超长显式标注)。
  const reviewMode = mode === 'deliberation' ? 'deliberation' : 'execution'
  return {
    agentId: 'hidden-reviewer',
    goal:
      reviewMode === 'deliberation'
        ? '作为 analyst 对比 panel 各成员回答(共识/矛盾/部分覆盖/独有洞见/盲点),并核对队长草稿,给出结构化裁决。'
        : '对队长准备提交给用户的最终答复草稿做独立质量验收(对照成员证据),给出结构化裁决。',
    context: draft + note,
    resumeSessionKey,
    reviewMode,
  }
}

export type DelegateStartOnce = (
  agentId: string,
  body: string,
  contextToken: string,
) => Promise<{
  statusCode: number
  body: string
}>

function mergeDelegateMetaIntoWaitResponse(
  res: { statusCode: number; body: string },
  startMeta: DelegateMeta,
): { statusCode: number; body: string } {
  const parsed = parseJsonObject(res.body)
  if (!parsed) return res
  const next: Record<string, unknown> = { ...parsed }
  let changed = false
  if (startMeta.memberName && !(typeof parsed.memberName === 'string' && parsed.memberName.trim())) {
    next.memberName = startMeta.memberName
    changed = true
  }
  if (startMeta.workspacePath && !(typeof parsed.workspacePath === 'string' && parsed.workspacePath.trim())) {
    next.workspacePath = startMeta.workspacePath
    changed = true
  }
  if (startMeta.workspaceBranch && !(typeof parsed.workspaceBranch === 'string' && parsed.workspaceBranch.trim())) {
    next.workspaceBranch = startMeta.workspaceBranch
    changed = true
  }
  return changed ? { ...res, body: JSON.stringify(next) } : res
}

export async function runDelegateStartAndWait(opts: {
  args: DelegateCliArgs
  contextToken: string
  start: DelegateStartOnce
  waitOnce: DelegateWaitOnce
  pollWaitMs: number
  foregroundBudgetMs?: number
}): Promise<DelegateWaitLoopResult> {
  const started = await opts.start(
    opts.args.agentId,
    JSON.stringify(buildDelegateStartBody(opts.args)),
    opts.contextToken,
  )
  const start = interpretDelegateStartBody(started.statusCode, started.body)
  if ('error' in start) {
    return { exitCode: 1, stdout: '', stderr: `${start.error}\n` }
  }
  const startMeta: DelegateMeta = {
    memberName: start.memberName,
    workspacePath: start.workspacePath,
    workspaceBranch: start.workspaceBranch,
  }
  const hasStartMeta = Boolean(startMeta.memberName || startMeta.workspacePath || startMeta.workspaceBranch)
  const waitOnce: DelegateWaitOnce = hasStartMeta
    ? async (jobId, waitMs) => mergeDelegateMetaIntoWaitResponse(await opts.waitOnce(jobId, waitMs), startMeta)
    : opts.waitOnce
  return runDelegateWaitLoop({
    jobIds: [start.jobId],
    waitOnce,
    pollWaitMs: opts.pollWaitMs,
    foregroundBudgetMs: opts.foregroundBudgetMs,
  })
}

export function formatCliDelegateResult(result: DelegateWaitLoopResult): DelegateWaitLoopResult {
  return result
}

export function looksLikeFormattedDelegate(result: FormattedDelegateResult): boolean {
  return result.kind === 'ok' || result.kind === 'error' || result.kind === 'running'
}
