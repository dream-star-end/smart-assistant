/**
 * Cron onDeliver 瀑布。从 Gateway.start 抽出以便单测,行为与 server.ts 接线必须一致。
 *
 * 投递规则(OCV5-1728 修订):
 *   - 显式非 webchat 通道(如 telegram 等已注册 adapter)置顶且独占;未注册才回落自动瀑布。
 *   - 默认/网页通道 deliver='webchat'(非 heartbeat)下,QQ 定时提醒由 Master 按用户显式开关
 *     (个人版 qqReminders / 共享版 qq_proactive_push)门控,不再被在线网页连接短路:
 *     先尝试 QQ 主动推送(retryable 失败上抛留 outbox 重试,未开启/离线返回 fallback 零外发),
 *     再向真正在线的浏览器 webchat 投递(通过 isSocketBrowserActive 过滤 container-link 已断开 peer,
 *     且广播按物理 socket 去重);任一送达即结束,不再落微信或站内信。
 *   - heartbeat 语义凌驾(2026-08-28):job.heartbeat === true 时跳过一切 webchat 注入,且
 *     isUserInitiatedCronJob=false 不触 QQ/微信,落到 lastActive 非 webchat adapter 或站内信。
 *
 * 不变式:
 *   - QQ/微信/已注册 adapter 的 retryable 失败仍上抛,保留 cron outbox(同 deliveryId 重试);
 *   - 微信会话过期 fallback 标注文本;
 *   - QQ 或在线 webchat 任一送达后不再兜底站内信(don't double-notify inbox);
 *   - buildOut 带 cronJob 元数据;广播路径内联 ts,不走 deliver()(其只作用单 peerKey);
 *   - deliver='local' 的任务不进本函数(cron.ts 短路);状态变更通知会以 deliver:'webchat' 借道。
 */

import { isSocketBrowserActive } from './askUserDisconnectedDetach.js'
import {
  cronDeliveryId,
  deliverCronViaAdapter,
  isUserInitiatedCronJob,
  type CronDeliveryContext,
  type CronJob,
} from './cron.js'
import type { ProactiveDeliveryResult } from './v3WechatProactive.js'
import type { V3WechatOutboundConfig } from './v3WechatOutbound.js'
import type { InboxMessageArgs, PostInboxOpts } from './v3InboxPost.js'

export interface CronLastActive {
  channel: string
  peerId: string
  sessionKey: string
  userId: string
  at: number
}

export interface CronOutboundMessage {
  type: 'outbound.message'
  sessionKey: string
  channel: 'webchat'
  peer: { id: string; kind: 'dm' }
  blocks: Array<{ kind: 'text'; text: string; messageId?: string }>
  isFinal: true
  cronJob: { id: string; heartbeat: boolean; label: string }
  _userId?: string
}

export interface CronDeliverDeps {
  lastActiveChannel: Map<string, CronLastActive>
  clientsByPeer: Map<string, Set<{ send(data: string): void }>>
  channels: Map<string, { send(value: unknown): Promise<void> }>
  deliver: (msg: CronOutboundMessage) => void
  makePeerKey: (userId: string, channel: string, peerId: string) => string
  now?: () => number
  qqProactiveCfg: V3WechatOutboundConfig | null
  wechatProactiveCfg: V3WechatOutboundConfig | null
  sendQqProactive: (args: {
    config: V3WechatOutboundConfig
    text: string
    outboundId: string
  }) => Promise<ProactiveDeliveryResult>
  sendWechatProactive: (args: {
    config: V3WechatOutboundConfig
    text: string
    outboundId: string
  }) => Promise<ProactiveDeliveryResult>
  postInboxDurable: (
    args: InboxMessageArgs & { deliveryKey: string },
    opts?: PostInboxOpts,
  ) => Promise<boolean>
}

const LAST_ACTIVE_TTL_MS = 24 * 3600_000

function jobIcon(job: CronJob): string {
  if (job.id === 'heartbeat') return '💓'
  if (job.id.includes('skill')) return '🛠'
  if (job.id.startsWith('remind')) return '⏰'
  return '🪞'
}

function throwRetryable(code: string): never {
  throw Object.assign(new Error(code), { code, retryable: true })
}

function hasActiveSocketForPeer(
  clientsByPeer: Map<string, Set<{ send(data: string): void }>>,
  peerKey: string,
): boolean {
  const set = clientsByPeer.get(peerKey)
  if (!set || set.size === 0) return false
  for (const ws of set) {
    if (isSocketBrowserActive(ws, peerKey)) return true
  }
  return false
}

function broadcastWebchat(
  clientsByPeer: Map<string, Set<{ send(data: string): void }>>,
  payload: CronOutboundMessage,
): number {
  // 广播不能走 deliver()——它按单 peerKey 路由。内联 ts 以保住客户端 stale-final 守卫。
  // V5 container-link 复用单条物理 WS：仅对真正在线的浏览器 peer 广播，并按 socket 去重。
  const data = JSON.stringify({ ...payload, ts: Date.now() })
  const seen = new Set<object>()
  let sent = 0
  for (const [peerKey, set] of clientsByPeer.entries()) {
    for (const ws of set) {
      if (seen.has(ws) || !isSocketBrowserActive(ws, peerKey)) continue
      seen.add(ws)
      try {
        ws.send(data)
        sent++
      } catch {}
    }
  }
  return sent
}

function tryLastActiveWebchat(
  deps: CronDeliverDeps,
  lastActive: CronLastActive,
  buildOut: (peerId: string, sessionKey?: string) => CronOutboundMessage,
): boolean {
  const peerKey = deps.makePeerKey(lastActive.userId, 'webchat', lastActive.peerId)
  if (!hasActiveSocketForPeer(deps.clientsByPeer, peerKey)) return false
  deps.deliver({
    ...buildOut(lastActive.peerId, lastActive.sessionKey),
    _userId: lastActive.userId,
  })
  return true
}

function deliverOnlineWebchat(
  deps: CronDeliverDeps,
  job: CronJob,
  now: number,
  buildOut: (peerId: string, sessionKey?: string) => CronOutboundMessage,
): boolean {
  const lastActive = deps.lastActiveChannel.get(job.agent)
  if (
    lastActive &&
    now - lastActive.at < LAST_ACTIVE_TTL_MS &&
    lastActive.channel === 'webchat' &&
    tryLastActiveWebchat(deps, lastActive, buildOut)
  ) {
    return true
  }
  return broadcastWebchat(deps.clientsByPeer, buildOut('__reflection__')) > 0
}

async function tryQqProactive(
  deps: CronDeliverDeps,
  job: CronJob,
  text: string,
  stableDeliveryId: string,
): Promise<boolean> {
  if (!deps.qqProactiveCfg || !isUserInitiatedCronJob(job)) return false
  const result = await deps.sendQqProactive({
    config: deps.qqProactiveCfg,
    text,
    outboundId: stableDeliveryId,
  })
  if (result.kind === 'delivered') return true
  if (result.kind === 'failure' && result.retryable) throwRetryable(result.code)
  return false
}

export async function deliverCronOutput(
  text: string,
  job: CronJob,
  delivery: CronDeliveryContext | undefined,
  deps: CronDeliverDeps,
): Promise<void> {
  const now = deps.now?.() ?? Date.now()
  const stableDeliveryId =
    delivery?.deliveryId ?? cronDeliveryId(`${job.id}:${text}`, Math.floor(now / 60_000))
  const stableMessageId = `cron:${stableDeliveryId}`

  let deliverText = text
  const icon = jobIcon(job)
  const buildOut = (peerId: string, sessionKey?: string): CronOutboundMessage => ({
    type: 'outbound.message',
    sessionKey: sessionKey || `agent:${job.agent}:cron:dm:${job.id}`,
    channel: 'webchat',
    peer: { id: peerId, kind: 'dm' },
    blocks: [
      {
        kind: 'text',
        text: `${icon} ${job.label || job.id}\n\n${deliverText}`,
        messageId: stableMessageId,
      },
    ],
    isFinal: true,
    cronJob: { id: job.id, heartbeat: !!job.heartbeat, label: job.label || job.id },
  })

  const explicit = job.deliver && job.deliver !== 'local'
  // heartbeat 永不注入 webchat,显式 deliver='webchat' 也不例外。
  const skipWebchat = job.heartbeat === true

  // 显式非 webchat 通道(如 telegram 等已注册 adapter)置顶且独占;未注册才回落自动瀑布。
  if (explicit && job.deliver !== 'webchat') {
    const adapter = deps.channels.get(job.deliver as string)
    if (adapter) {
      // 已注册:发送失败必须上抛,scheduler 才能把同 deliveryId 留在 outbox 重试。
      await deliverCronViaAdapter(adapter, buildOut(job.deliverTarget?.peerId || '__cron__'))
      return
    }
  }

  // QQ 定时提醒开关由 Master 按用户显式 opt-in 门控(未开启/离线返回 fallback 零外发)。
  // 对 deliver='webchat' 不再被在线网页短路:先发 QQ(retryable 上抛不重复写网页),再向真正在线网页同步一份。
  const qqDelivered = await tryQqProactive(deps, job, text, stableDeliveryId)
  if (job.deliver === 'webchat' && !skipWebchat) {
    const webchatDelivered = deliverOnlineWebchat(deps, job, now, buildOut)
    if (qqDelivered || webchatDelivered) return
  } else if (qqDelivered) {
    return
  }

  if (deps.wechatProactiveCfg && isUserInitiatedCronJob(job)) {
    const result = await deps.sendWechatProactive({
      config: deps.wechatProactiveCfg,
      text,
      outboundId: stableDeliveryId,
    })
    if (result.kind === 'delivered') return
    if (result.kind === 'failure' && result.retryable) throwRetryable(result.code)
    if (result.kind === 'fallback' && result.marked) {
      deliverText = `⚠️ 微信因会话过期/未激活未送达(发条微信即可恢复推送)\n\n${text}`
    }
  }

  let delivered = false
  const lastActive = deps.lastActiveChannel.get(job.agent)
  if (lastActive && now - lastActive.at < LAST_ACTIVE_TTL_MS) {
    if (lastActive.channel === 'webchat' && !skipWebchat) {
      delivered = tryLastActiveWebchat(deps, lastActive, buildOut)
    }
    if (!delivered && !(skipWebchat && lastActive.channel === 'webchat')) {
      const adapter = deps.channels.get(lastActive.channel)
      if (adapter) {
        await deliverCronViaAdapter(adapter, buildOut(lastActive.peerId, lastActive.sessionKey))
        delivered = true
      }
    }
  }

  let broadcastSent = 0
  if (!delivered && !skipWebchat) {
    broadcastSent = broadcastWebchat(deps.clientsByPeer, buildOut('__reflection__'))
  }

  // 离线站内信兜底。bodyMd 用原始 text,不用微信标注前缀。
  // uid 由 master 凭容器 bearer 解析(verifyContainerIdentity);selfhost 单主用户
  // 下容器 token 只绑这一个 uid。禁止把同一 bearer 注入中央网关——多用户会全部记到同一 uid。
  if (!delivered && broadcastSent === 0) {
    await deps.postInboxDurable({
      title: job.label || 'AI定时任务结果',
      bodyMd: text,
      deliveryKey: stableDeliveryId,
    })
  }
}
