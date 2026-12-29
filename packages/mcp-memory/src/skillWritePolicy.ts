import { observeSkillSuggestion, validateSkillName, type SkillContent } from '@openclaude/storage'
import { DELEGATE_CONTEXT_HEADER, gatewayBaseUrl, gatewayDelegateHeaders, postJsonToGateway } from './gatewayClient.js'
import { currentProjectId, delegateContextFile, policySessionKey, taskAgentId } from './memoryRuntimeSettings.js'
import type { McpMemorySession } from './memoryServerSession.js'

type WriteDecision =
  | { ok: false; error: string }
  | { ok: true; expectedBase?: SkillContent | null }

function denied(error: string): WriteDecision {
  return { ok: false, error }
}

function contextAllows(s: McpMemorySession, operation: 'save' | 'delete') {
  const { ctx } = s
  return !ctx.advisorReadOnly && !ctx.skillTrainRunId && !ctx.skillEvalMode && !ctx.delegationDepth &&
    ctx.env.OPENCLAUDE_ASSISTANT_ORCHESTRATOR !== '1' && !s.disabledTools.has('skill_' + operation)
}

/** Pin the exact attempt credentials BEFORE any asynchronous reads. Never
 * reread a refreshed caller file, send task text, or retry a consumed grant. */
function captureCheck(env: NodeJS.ProcessEnv, name: string) {
  const headers = gatewayDelegateHeaders(env)
  const port = env.OPENCLAUDE_GATEWAY_PORT || '18789'
  const scope = {
    agentId: taskAgentId(env) || 'main', sessionKey: policySessionKey(env),
    projectId: currentProjectId(env)?.trim() || null,
  }
  const check = async (operation: string, consume: boolean) => {
    if (!scope.sessionKey || !headers[DELEGATE_CONTEXT_HEADER] ||
        !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return false
    try {
      const result = await postJsonToGateway(`${gatewayBaseUrl(env)}/internal/v3/skill-local/skills/${name}/write-intent`, {
        headers, body: JSON.stringify({ ...scope, operation, consume }), timeoutMs: 3500,
      })
      return result.statusCode === 200 && JSON.parse(result.body)?.allowed === true
    } catch {
      return false
    }
  }
  return { scope, check }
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
  return denied(`未修改正式技能库。${noted ? '仅记录去重建议信号，未保存正文。' : ''}如需执行，请本人在网页对话单独发送「${verb}个人技能 ${name}」，或使用管理中心。不要自动重试。`)
}
