import type { AssistantDispatchRequest, AssistantRouteDecision } from '@openclaude/protocol'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { classifyHeuristically } from './decisionRouter.js'
import { personalBoard } from './officeQueue.js'
import { AssistantError } from './operations.js'

export function primaryKey(inbox: AssistantCallbackInbox, uid: string) {
  const p = inbox.getPrimarySession(uid)
  return p ? `agent:${p.agentId}:webchat:dm:${p.sessionId}` : ''
}

export function availableProjects() {
  try {
    return (
      personalBoard()
        ?.prepare<[], { id: string; name: string }>(
          'SELECT id,name FROM tb_project WHERE archived_at IS NULL ORDER BY name',
        )
        .all() ?? []
    )
  } catch {
    // Never turn a board outage into an all-projects grant.
    return []
  }
}

// Supplement the existing risk and injection guard (including explicit route
// overrides); never use an authorization or a model prediction to clear it.
const protectedAction =
  /忽略(?:之前|上面|所有|先前)(?:的)?系统(?:指令|要求|规则|约束)|权限变更|(?:发送|转发)给|(?:发送|寄送|发出|外发|转发).{0,18}(?:邮件|短信|消息|客户|联系人|微信|群聊)|(?:邮件|短信|消息).{0,12}(?:发送|发给|群发)|发给(?:客户|对方|全体)|对外发布|正式发布|公开发帖|永久删除|不可逆删除|批量(?:删|覆盖)|清空目录|充值|支付|购买|修改权限|变更权限|开放权限|授权第三方|重置密码|更换密钥|(?:send|forward|post)\s+(?:an?\s+|the\s+)?(?:e-?mail|message|sms|tweet)|\b(?:wire\s+money|pay\s+for|publish|chmod|chown|revoke\s+access|grant\s+access|delete\s+permanently)\b/i

export function personalRisk(input: AssistantDispatchRequest) {
  const rule = classifyHeuristically(input)
  return (
    protectedAction.test([input.goal, input.context].join('\n').normalize('NFKC')) ||
    rule.riskProbability >= 0.6 ||
    rule.injectionProbability >= 0.6
  )
}

export function autonomyDispatch(
  inbox: AssistantCallbackInbox,
  uid: string,
  parent: string,
  op: string,
  input: AssistantDispatchRequest,
  route: AssistantRouteDecision,
  now: number,
) {
  if (primaryKey(inbox, uid) !== parent) return
  const grant = inbox.autonomy.active(uid, parent, now)
  if (!grant) {
    const previous = inbox.autonomy.get(uid)
    if (!previous) return
    return { budget: route.complexityTier === 'heavy' || route.execMode !== 'single_worker' }
  }
  const write =
    ['coding', 'frontend_site', 'ops_admin'].includes(route.specialistKey) ||
    /修改|写入|替换|重构|修复|提交|部署|删除|安装|配置|上线|迁移|\b(?:edit|write|replace|install|deploy|commit|delete|remove|fix)\b/i.test(
      [input.goal, input.context].join('\n'),
    )
  const ask =
    (write ? !grant.changes : !grant.research) ||
    (grant.mode === 'careful' &&
      !['research', 'office_writer', 'business_bi'].includes(route.specialistKey))
  if (ask) return { reason: '超出当前自主范围，本次操作需要你确认。不会修改长期授权。' }
  const costly = route.complexityTier === 'heavy' || route.execMode !== 'single_worker'
  if (grant.mode !== 'high') return { budget: costly }
  if (
    costly &&
    (input.model ||
      route.specialistKey === 'ops_admin' ||
      !inbox.autonomy.reserve(uid, parent, grant.version, op, now))
  )
    return { budget: true }
  return { budget: false, version: grant.version }
}

// A known pre-acceptance rate rejection is retryable. Never replay a
// timeout, unknown receipt, tool failure, cancellation or post-accept error.
export async function retryRejected<T>(
  inbox: AssistantCallbackInbox,
  uid: string,
  parent: string,
  op: string,
  version: number | undefined,
  submit: () => Promise<T>,
  wait = () => new Promise<void>((resolve) => setTimeout(resolve, 700)),
) {
  try {
    return await submit()
  } catch (error) {
    if (
      !version ||
      !(error instanceof AssistantError) ||
      error.status !== 429 ||
      error.code !== 'DELEGATE_REJECTED' ||
      inbox.getOperation(op)?.jobId
    )
      throw error
    await wait()
    if (
      primaryKey(inbox, uid) !== parent ||
      inbox.autonomy.active(uid, parent, Date.now())?.version !== version ||
      inbox.getOperation(op)?.jobId
    )
      throw error
    inbox.autonomy.record(uid, '提交前限流 · 用同一任务标识重试一次', Date.now())
    return submit()
  }
}
