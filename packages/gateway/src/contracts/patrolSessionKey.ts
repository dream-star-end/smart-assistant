/**
 * 巡检会话 sessionKey。**必须**是 `agent:<agentId>:taskboard:...` 形状:
 * 现网驱逐与 live 列表逻辑假定 `agent:<agentId>:<kind>:...`
 * (server.ts:3805、sessionManager.ts:6008)。用裸 `taskboard:...` 会让巡检会话被当成
 * 聊天会话长留内存(LRU 不驱逐)且 live list 滤不掉。
 */
export function buildPatrolSessionKey(
  agentId: string,
  ticketId: string,
  stageId: string,
  runId: string,
): string {
  return `agent:${agentId}:taskboard:${ticketId}:${stageId}:${runId}`
}

/** 判断一个 sessionKey 是否由 taskboard 巡检产生(用于从 live 列表里排除)。 */
export function isPatrolSessionKey(sessionKey: string): boolean {
  return /^agent:[^:]+:taskboard:/.test(sessionKey)
}
