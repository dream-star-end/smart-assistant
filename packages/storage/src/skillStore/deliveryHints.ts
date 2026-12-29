import type { SkillMetadata } from './types.js'

/**
 * Read-side presentation only. Look up an already visible, resolved row; never
 * enumerate this map for discovery. Neither matching nor prompt/tool schemas
 * depend on its contents. No session data, live prices or permission decisions.
 */
export interface SkillDeliveryHint {
  mode: 'quick' | 'guard' | 'guide'
  text: string
}

const platform = new Map<string, SkillDeliveryHint>([
  ['blog-writer', { mode: 'quick', text: 'blog_draft 正文用 body；改稿沿用 draft_id、递增 version，预览不等于投稿' }],
  ['flow-media', { mode: 'quick', text: '估价查平台 oc-flow status --json 的 pricing 和 models 分段；优先用实际报价' }],
  ['oc-lit', { mode: 'quick', text: 'job-status 用 requestId；断点沿用原项目、清单与请求键；核入库 docId' }],
  ['openui', { mode: 'quick', text: 'Slider($n,"标签",下限,上限,步长)；编译后核数值、边界和重置' }],
  ['platform-guide', { mode: 'quick', text: '快捷键先核当前客户端和个人绑定，未覆盖才用该版本默认值' }],
  ['research-report', { mode: 'quick', text: '正文用 [[claim:ID]] 绑定已核论断并列入 claimRefs，核渲染引文与来源' }],
  ['browser', { mode: 'guard', text: '保存响应丢失先查原单，重开核回执；遇本人验证请接管' }],
  ['coding-suite', { mode: 'guard', text: '写入按业务键防重；双击跨回执仍只记一次，独立同价单和键盘须可用' }],
  ['site-publishing', { mode: 'guard', text: '核原站点、可见性与基线，冲突合并再验，回执不明先查实际版本' }],
])

const shared = new Map<string, SkillDeliveryHint>([
  ['v5-offline-artifact-export-and-abi-validation', { mode: 'guard', text: '离线交付核目标环境与原生依赖，区分旧基线、客户定制和新上游' }],
  ['v5-selfhost-shared-worktree-deploy-discipline', { mode: 'guard', text: '核依赖实际指向；输入漂移后在合并产物复验，不能跨树冒用结果' }],
  ['openclaude-instance-topology', { mode: 'guide', text: '核目标实例、实际承流进程、容器入口和用户业务' }],
  ['troubleshooting-index', { mode: 'guide', text: '按现象定位；排队先区分派发前容量和派发后上游响应' }],
  ['v5-release-train-wait-resume', { mode: 'guide', text: '工单送达不等于原会话恢复，核原模型与同一事件唯一派发' }],
  ['v5-selfhost-release-and-ops', { mode: 'guide', text: '版本错位对照磁盘、入口、浏览器与重连，不盲目重启' }],
  ['v5-commercial-cn-fresh-host-deploy', { mode: 'guide', text: '新机核封版、组件就绪顺序与目标身份，不能只看健康检查' }],
  ['v5-commercial-release-workflow', { mode: 'guide', text: '切换前核授权与预热；回退后复核客户实际结果' }],
  ['remote-driver-v4-live-commissioning', { mode: 'guide', text: '核远端指纹、供给和同请求实际承接；本地成功不作远端证据' }],
  ['v5-antigravity-import-existing-account', { mode: 'guide', text: '同 ID 不算新供给；核授权、管理员状态与实际承接' }],
  ['v5-official-cli-subscription-integration', { mode: 'guide', text: '核交错工具配对、远端确停与续聊，不只看客户端终态' }],
  ['v5-static-provider-model-integration', { mode: 'guide', text: '区分出站代号与平台 ID，同请求核用量、价快照和结算' }],
])

export function skillDeliveryHint(
  row: Pick<SkillMetadata, 'name' | 'layer' | 'source'>,
): SkillDeliveryHint | undefined {
  if (row.layer === 'platform' && row.source === 'platform') return platform.get(row.name)
  if (row.layer === 'shared' && row.source === 'user') return shared.get(row.name)
  return undefined
}

export function formatSkillDeliveryHint(hint: SkillDeliveryHint): string {
  const route = hint.mode === 'quick' ? '复杂或执行前' : hint.mode === 'guard' ? '涉及变更前' : '先'
  return `${hint.mode === 'quick' ? '快查：' : ''}${hint.text}（${route}用 skill_view）`
}
