import type { SkillMetadata } from './types.js'

/**
 * Read-side presentation only. Look up an already visible, resolved row; never
 * enumerate this map for discovery. Neither matching nor prompt/tool schemas
 * depend on its contents. No session data, live prices or permission decisions.
 */
export interface SkillDeliveryHint {
  mode: 'quick' | 'guard' | 'guide' | 'check'
  text: string
}

const platform = new Map<string, SkillDeliveryHint>([
  ['blog-writer', { mode: 'quick', text: 'blog_draft 正文用 body；改稿沿用 draft_id、递增 version，预览不等于投稿' }],
  ['flow-media', { mode: 'quick', text: '平台 oc-flow status --json 查 pricing/models；核倍率、图片单价、基础及超额费率，报价优先，缺价不猜' }],
  ['oc-lit', { mode: 'quick', text: 'job-status 用 requestId；断点沿用原项目、清单与请求键；核入库 docId' }],
  ['cursor-cli', { mode: 'guard', text: '点名才调用，核只读参数、额度、退出码与最终 result，不把片段当结论' }],
  ['intelligent-ui', { mode: 'quick', text: '文案卡 variants 包含 label、subject、text；按原生卡片解析，不是 OpenUI 程序' }],
  ['market', { mode: 'guard', text: 'installed 不代表 ready，核授权、共享范围和缺项，不盲目重装' }],
  ['oc-cite', { mode: 'quick', text: '标证据位置、撤稿状态与论断支持范围，不以题名代替原文' }],
  ['oc-ingest', { mode: 'guard', text: '核页码、OCR 缺口、项目和 docId，入库后检索读回' }],
  ['oc-litrag', { mode: 'quick', text: '核 missing、truncated、文档与段落定位，只按覆盖范围下结论' }],
  ['platform-capabilities', { mode: 'quick', text: '区分预览、文件交付与公网发布，核实际路径，不擅自公开' }],
  ['web-context', { mode: 'quick', text: '取最新版本，核页码和表行，排除无关材料' }],
  ['wechat-notify', { mode: 'guard', text: '核实际投递、过期和网页回退状态；任务完成不代表微信送达，不重复创建' }],
  ['office-pdf', { mode: 'check', text: '渲染核分页、裁切、中文提取、字体、页脚和元数据' }],
  ['office-spreadsheet', { mode: 'check', text: '在副本清缓存、改输入重算，核零分母、边界、数据验证和外链' }],
  ['research-experiment-loop', { mode: 'check', text: '先锁方案再开留出集；核读取记录，已看原始行不称全程盲测' }],
  ['research-slides', { mode: 'check', text: '核原生对象、页数、比例和可编辑性，说明改数据后图形能否更新' }],
  ['research-writing-style', { mode: 'check', text: '不增加因果或显著性；不保存临时范文，长期偏好另需授权' }],
  ['scientific-deep-audit', { mode: 'check', text: '用可重算代码核分母、标准差，另审方法、因果与局限' }],
  ['scientific-figures', { mode: 'check', text: '核坐标、共用刻度、重复点、误差棒、标签与可编辑文字' }],
  ['openui', { mode: 'quick', text: 'Slider($n,"标签",下限,上限,步长)；编译后核数值、边界和重置' }],
  ['platform-guide', { mode: 'quick', text: '快捷键先核当前客户端和个人绑定，未覆盖才用该版本默认值' }],
  ['research-report', { mode: 'quick', text: '正文用 [[claim:ID]] 绑定已核论断并列入 claimRefs，核渲染引文与来源' }],
  ['browser', { mode: 'guard', text: '保存响应丢失先查原单，重开核回执；遇本人验证请接管' }],
  ['coding-suite', { mode: 'guard', text: '写入按业务键防重；双击跨回执仍只记一次，独立同价单和键盘须可用' }],
  ['site-publishing', { mode: 'guard', text: '仅明确要求才发布；核原站点、可见性与基线，冲突合并再验，回执不明先查实际版本' }],
])

const shared = new Map<string, SkillDeliveryHint>([
  ['google-flow-studio', { mode: 'guide', text: '确认本地个人版渠道，仅查点名账户，不混用平台余额' }],
  ['google-gemini-cli', { mode: 'guide', text: '给说话人、音色、输出路径与真实命令；未核成品不称已生成' }],
  ['v5-commercial-conversion-funnel-audit', { mode: 'check', text: '逐级用户交集，排除历史、内部和退款，列并列流失，不臆测原因' }],
  ['v5-model-latency-context-audit', { mode: 'check', text: '统一成功分母、可见首字与工作量分桶，不因小样本整体切换' }],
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
  if (hint.mode === 'check') return `验收：${hint.text}（专项细节用 skill_view）`
  const route = hint.mode === 'quick' ? '复杂或执行前' : hint.mode === 'guard' ? '涉及变更前' : '先'
  return `${hint.mode === 'quick' ? '快查：' : ''}${hint.text}（${route}用 skill_view）`
}
