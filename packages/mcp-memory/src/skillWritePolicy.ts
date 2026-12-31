import { BOARD_PROJECT_ID_RE, observeSkillSuggestion, validateSkillName, type SkillContent } from '@openclaude/storage'
import { DELEGATE_CONTEXT_HEADER, gatewayBaseUrl, gatewayDelegateHeaders, postJsonToGateway } from './gatewayClient.js'
import { currentProjectId, delegateContextFile, policySessionKey, taskAgentId } from './memoryRuntimeSettings.js'
import type { McpMemorySession } from './memoryServerSession.js'
import { isSkillLearnArgs, type SkillLearnArgs } from './skillLearnArgs.js'

type WriteDecision =
  | { ok: false; error: string }
  | { ok: true; expectedBase?: SkillContent | null }

function denied(error: string): WriteDecision {
  return { ok: false, error }
}

function contextAllows(s: McpMemorySession, operation: 'save' | 'delete') {
  const { ctx } = s
  return !ctx.advisorReadOnly && !ctx.skillTrainRunId && !ctx.skillEvalMode && !ctx.delegationDepth &&
    ctx.env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR !== '1' && !s.disabledTools.has(`skill_${operation}`)
}

function callerScope(env: NodeJS.ProcessEnv) {
  return {
    agentId: taskAgentId(env) || 'main', sessionKey: policySessionKey(env),
    projectId: currentProjectId(env)?.trim() || null,
  }
}

/** Pin the exact attempt credentials BEFORE any asynchronous reads. Never
 * reread a refreshed caller file, send task text, or retry a consumed grant. */
function captureCheck(env: NodeJS.ProcessEnv, name: string) {
  const headers = gatewayDelegateHeaders(env)
  const port = env.OPENCLAUDE_GATEWAY_PORT || '18789'
  const scope = callerScope(env)
  const check = async (
    operation: string, consume: boolean, proposal?: Omit<SkillLearnArgs, 'name'>, signal?: AbortSignal,
  ) => {
    if (!scope.sessionKey || !headers[DELEGATE_CONTEXT_HEADER] ||
        !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return false
    try {
      const body = JSON.stringify({ ...scope, operation, consume, proposal })
      if (proposal && Buffer.byteLength(body) > 32 * 1024) return false
      const result = await postJsonToGateway(`${gatewayBaseUrl(env)}/internal/v3/skill-local/skills/${name}/write-intent`, {
        headers, body, timeoutMs: 3500, signal,
      })
      return result.statusCode === 200 && JSON.parse(result.body)?.allowed === true
    } catch {
      return false
    }
  }
  return { scope, check }
}

/** Only stable connection scope affects the catalog. The live gateway, not
 * MCP metadata or a tool argument, checks opt-in and the current attempt. */
export function canOfferSkillLearn(s: McpMemorySession) {
  const { env } = s.ctx
  const scope = callerScope(env)
  return contextAllows(s, 'save') && !s.disabledTools.has('skill_learn') &&
    !env.OPENCLAUDE_SKILL_EVAL_DRAFT_NAME && !env.OPENCLAUDE_SKILL_EVAL_EXCLUDE &&
    scope.agentId === 'main' && (!scope.projectId || (env.OC_SELFHOST_ENGINE_LOCAL_TURNS === '1' &&
      BOARD_PROJECT_ID_RE.test(scope.projectId))) && /^agent:main:webchat:dm:[a-z0-9_-]+$/i.test(scope.sessionKey ?? '')
}

// Retrieval never passes through a global catalogue, semantic relay, CLI,
// or its usage ledger. Only a signed, active project attempt can read it.
export function captureProjectMethodLookup(s: McpMemorySession, kind: 'view' | 'search', value: string) {
  const env = s.ctx.env
  const scope = callerScope(env)
  if (!scope.projectId || !canOfferSkillLearn(s) || !value || value.length > 512 ||
      s.disabledTools.has(`skill_${kind}`) || (kind === 'view' && !validateSkillName(value).ok)) return
  const port = env.OPENCLAUDE_GATEWAY_PORT || '18789'
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return
  const headers = gatewayDelegateHeaders(env)
  if (!headers[DELEGATE_CONTEXT_HEADER]) return
  const name = kind === 'view' ? value : 'project-methods'
  const url = `${gatewayBaseUrl(env)}/internal/v3/skill-local/skills/${name}/write-intent`
  return async () => {
    const response = await postJsonToGateway(url, {
      headers, body: JSON.stringify({ ...scope, operation: `method-${kind}`, consume: false, value }), timeoutMs: 3500,
    })
    if (response.statusCode !== 200) return
    const reply = JSON.parse(response.body)
    if (reply?.allowed === true && typeof reply.text === 'string') return reply.text as string
  }
}

/** Local relay only. This is never a direct skill_save, even in CLI mode. */
export async function submitSkillLearning(
  s: McpMemorySession, raw: unknown, signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || !canOfferSkillLearn(s) || !isSkillLearnArgs(raw) || !validateSkillName(raw.name).ok) return false
  const { name, description, body, verification } = raw
  return captureCheck(s.ctx.env, name).check('learn', true, { description, body, verification }, signal)
}

function standalone({ env, engineId }: McpMemorySession['ctx']) {
  return !policySessionKey(env) && !engineId && !delegateContextFile(env) && !env.OPENCLAUDE_DELEGATION_DEPTH
}

async function commitDecision(
  check: ReturnType<typeof captureCheck>['check'], action: string, row: SkillContent | null,
  checkDuplicate?: () => Promise<string | null>,
): Promise<WriteDecision | undefined> {
  // Only relay metadata on a matching intent; preserve the grant on a soft duplicate.
  if (checkDuplicate) {
    if (!await check(action, false)) return
    const duplicate = await checkDuplicate()
    if (duplicate) return denied(duplicate)
  }
  if (await check(action, true)) return { ok: true, expectedBase: row }
}

export async function prepareSkillWrite(
  s: McpMemorySession, name: string, operation: 'save' | 'delete',
  checkDuplicate?: () => Promise<string | null>,
): Promise<WriteDecision> {
  if (!contextAllows(s, operation)) return denied('当前会话不允许直接修改技能库。')
  if (typeof name !== 'string' || !validateSkillName(name).ok) return denied('invalid skill name')
  // A separate, non-engine local management client retains its direct contract.
  if (standalone(s.ctx)) {
    const duplicate = await checkDuplicate?.()
    return duplicate ? denied(duplicate) : { ok: true }
  }
  const { scope, check } = captureCheck(s.ctx.env, name)
  const row = await s.skills.view(name)
  if (typeof row === 'string' || (row && (!row.writable || row.source !== 'user' || row.layer === 'project'))) {
    return denied('此技能为只读或项目技能，未修改个人技能库。')
  }
  if (!row && operation === 'delete') return denied('没有找到可删除的同名技能。')
  const action = operation === 'delete' ? 'delete' : row ? 'update' : 'create'
  const decision = await commitDecision(check, action, row, checkDuplicate)
  if (decision) return decision
  const noted = await observeSkillSuggestion({ ...scope, operation, name }).catch(() => false)
  const verb = action === 'delete' ? '删除' : action === 'update' ? '更新' : '保存'
  return denied(`未修改正式技能库。${noted ? '仅记录去重建议信号，未保存正文。' : ''}如需${verb}个人技能，请在对话中明确说明要${verb}的技能（或使用管理中心）。不要自动重试。`)
}
