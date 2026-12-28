import { outboundChannelSettings } from './containerRuntime.js'

/** agentId 字符集,与 master AGENT_ID_RE 一致。 */
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export interface V3WechatOutboundConfig {
  /** Master 基地址,不带尾斜杠。e.g. `http://172.30.0.1:18791`。 */
  baseUrl: string
  /** 容器身份 bearer:`oc-v3.<containerId>.<secret>`。 */
  bearer: string
  /** 当前容器 agent id,会 stamp 到每条 outbound。可选;不传则 agentId 字段 omit。 */
  agentId?: string
}

/** Read env-driven config。两个 env 都缺 → null(personal / dev 不挂 adapter)。 */
export function readV3WechatOutboundConfig(
  env: NodeJS.ProcessEnv = outboundChannelSettings(),
): V3WechatOutboundConfig | null {
  const baseUrl = env.OPENCLAUDE_V3_MASTER_BASE_URL
  const bearer = env.OPENCLAUDE_V3_CONTAINER_TOKEN
  if (!baseUrl || !bearer) return null
  // 同 v3MasterSink:strip trailing slash so URL composition unambiguous
  const cfg: V3WechatOutboundConfig = {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    bearer,
  }
  const agentId = env.OPENCLAUDE_AGENT_ID
  if (agentId !== undefined && AGENT_ID_RE.test(agentId)) {
    cfg.agentId = agentId
  }
  return cfg
}
