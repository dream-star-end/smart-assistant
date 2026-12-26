/** 管理员查账：来源只解释流水，不参与结算。筛选选项与导出同源。 */
import { LEDGER_REASONS, type LedgerReason } from '../types/ledgerReasons.js'

// 新增写侧原因时必须明确它是不是消费。退款冲销、旧周期结清、人工扣减不等于使用服务。
const REASONS = {
  chat: ['模型调用', true],
  agent_chat: ['专家对话', true],
  agent_subscription: ['专家订阅', true],
  image_generation: ['图片生成与编辑', true],
  flow_media: ['Google Flow', true],
  muse_media: ['Muse', true],
  minimax_media: ['MiniMax 媒体', true],
  media_studio: ['媒体工坊', true],
  topup: ['充值', false],
  refund: ['退款', false],
  admin_adjust: ['管理员调整', false],
  promotion: ['活动赠送', false],
  subscription: ['套餐额度到账', false],
  subscription_expire: ['周期额度结清', false],
  pack: ['加量包到账', false],
  site_earnings_transfer: ['站点收益转入', false],
} satisfies Record<LedgerReason, [string, boolean]>

export const SPEND_REASONS = LEDGER_REASONS.filter((r) => REASONS[r][1])
const CHAT = {
  conversation: '对话',
  agent: '专家调用',
  delegate: '助手委派',
  auto_dream: '记忆整理',
  optimizer: '记忆优化',
  api: '外接 API',
  cron: '定时任务',
  delegate_resume: '委派完成后续跑',
  lease_resume: '发布结果回调',
  system_resume: '后台续跑',
  site: '站点访客 AI',
  automation: '知识星球自动回复',
  desktop: '桌面领航',
  director: '工坊导演',
  vision: '视觉分析',
  compaction: '切换模型压缩',
  unattributed: '模型调用 · 入口未记录',
}

export const LEDGER_FILTERS = {
  reasons: Object.entries(REASONS).map(([value, [label, spend]]) => ({ value, label, spend })),
  sources: Object.entries(CHAT).map(([value, label]) => ({ value, label })),
}

// 先认真实业务标记，再认渠道。桥和引擎名不是「网页」的证据，过期的日志不能推测还原。
export const CHAT_SOURCE_SQL = `CASE
  WHEN cl.reason <> 'chat' THEN cl.reason
  WHEN rfj.ctx->>'source' = 'auto_dream_optimizer' THEN 'optimizer'
  WHEN COALESCE(cl.workload, ur.workload) = 'auto_dream' THEN 'auto_dream'
  WHEN ur.mode = 'delegate' THEN 'delegate'
  WHEN rfj.ctx->>'workload' = 'auto-dream' THEN 'auto_dream'
  WHEN rfj.ctx->>'workload' = 'cron' THEN 'cron'
  WHEN td.owner_id = 'cron-origin:' || td.client_message_id THEN CASE
    WHEN td.client_message_id LIKE 'cron-origin-%' THEN 'cron'
    WHEN td.client_message_id LIKE 'dlgcb-%' THEN 'delegate_resume'
    WHEN td.client_message_id LIKE 'lsc-%' THEN 'lease_resume'
    ELSE 'system_resume' END
  WHEN NULLIF(rfj.ctx->>'boxSwitchCompactionFor', '') IS NOT NULL THEN 'compaction'
  WHEN rfj.ctx->>'source' = 'vision_grok' THEN CASE rfj.ctx->>'agentId'
    WHEN 'desktop-pilot' THEN 'desktop' WHEN 'studio-director' THEN 'director' ELSE 'vision' END
  WHEN pa.id IS NOT NULL THEN 'automation'
  WHEN ur.session_id LIKE 'site:%' AND ur.request_id ~ '^siteai_[0-9a-f]+$' THEN 'site'
  WHEN ur.api_key_id IS NOT NULL THEN 'api'
  WHEN ur.mode = 'agent' THEN 'agent'
  WHEN td.dispatch_id IS NOT NULL OR ur.session_id ~ '^web'
    OR ur.session_id ~ '^wsess-[0-9a-f]{16}$' OR rfj.ctx->>'source' LIKE 'wechat%' THEN 'conversation'
  ELSE 'unattributed' END`

const OPERATIONS: Record<string, string> = {
  image: '图片',
  video: '视频',
  generation: '图片生成',
  edit: '图片编辑',
  annotated_edit: '标注改图',
  native_image: '原生图片生成',
  speech: '语音合成',
  voice_design: '音色设计',
  voice_clone: '声音克隆',
  music: '音乐',
  lyrics: '歌词',
  compose: '合成',
  voice: '配音',
  edge: '语音朗读',
  dialogue: '对白',
  ambient: '环境音',
  sfx: '音效',
  captions: '字幕',
  upscale: '高清放大',
  flow: 'Flow 创作',
  'music.generate': '音乐生成',
}

export function ledgerSourceLabel(row: {
  source: string
  reason: string
  operation: string | null
  ref_type: string | null
  ref_id: string | null
  delta: string
}): string {
  if (row.reason === 'chat' && Object.hasOwn(CHAT, row.source))
    return CHAT[row.source as keyof typeof CHAT]
  if (!Object.hasOwn(REASONS, row.reason)) return `未识别来源 · ${row.reason}`
  if (row.reason === 'refund') return row.delta.startsWith('-') ? '退款冲销' : '退回积分'
  if (row.reason === 'subscription_expire' && row.ref_type === 'subscription' && row.ref_id) {
    return '订单生效，旧额度结清'
  }
  const [label, spend] = REASONS[row.reason as LedgerReason]
  if (!spend || !row.operation) return label
  const op = row.operation.replace(/^creative\./, '')
  const action = Object.hasOwn(OPERATIONS, op) ? OPERATIONS[op] : op
  return row.reason === 'image_generation' ? action : `${label} · ${action}`
}
