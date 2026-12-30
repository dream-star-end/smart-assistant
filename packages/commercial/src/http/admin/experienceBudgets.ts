/**
 * A read model, not a second configuration store. Only this explicit set of
 * numeric settings is projected. Never serialize the registry, env or raw report.
 */
import {
  AUTOMATIC_TURN_RETRY_DELAY_MS,
  AUTOMATIC_TURN_RETRY_LIMIT,
  EXPERIENCE_DEFAULTS,
  EXPERIENCE_POLICY,
  EXPERIENCE_RUNTIME_KEYS,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_UPLOAD_CHUNK_BYTES,
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_SINGLE_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  MAX_USER_UPLOAD_QUOTA_BYTES,
  SETTLED_TOOLS_CHECKPOINT_RETRY_MAX,
  SENSITIVE_KEY_RE,
  UPLOAD_CHUNK_BYTES,
  type AdminConfigCatalogItem,
  type ExperienceBudgetRow,
  type ExperienceBudgetSnapshot,
} from '@openclaude/protocol'
import {
  CHAT_PROJECT_INSTRUCTIONS_MAX,
  PROJECT_ASSET_LIST_LIMIT_DEFAULT,
  PROJECT_ASSET_PER_PROJECT_LIMIT,
  SESSION_BATCH_IDS_MAX,
  SESSION_SEARCH_JSON_CANDIDATE_MAX,
  SESSION_SEARCH_LIMIT_DEFAULT,
  SESSION_SEARCH_LIMIT_MAX,
} from '@openclaude/storage'
import type { ConfigRegistry } from '../../configRegistry/index.js'
import type { readExperienceBudgetObservation } from '../../middleware/experienceBudgetObservation.js'
import { getTopLimitHits } from '../../observability/systemEvalRegistry.js'

type Sample = ReturnType<typeof readExperienceBudgetObservation>
type Label = Pick<ExperienceBudgetRow, 'id' | 'label' | 'group' | 'unit' | 'description'>
type Knob = Label & { wireKey?: string; recommended?: number }

// Do not turn the generic catalog into a list of editable controls. Only verified
// consumers of the hot container projection have a wireKey. Boot knobs are read-only.
const knobs: readonly Knob[] = [
  ...Object.values(EXPERIENCE_POLICY),
  ...Object.entries({
    delegate_max_concurrent: ['容器委派总并发', '个', '包括预留名额。只影响新的委派入场，不终止运行中的任务。'],
    delegate_review_reserved_slots: ['审查预留名额', '个', '最多预留到总并发减一。超过时，容器实际使用值会小于配置。'],
    delegate_max_per_parent: ['单父会话并发', '个', '普通委派还受总并发和审查预留名额共同约束。'],
    delegate_queue_wait_ms: ['委派排队等待', 'ms', '仅限制获取名额前的等待，不是子任务执行时限。'],
  } satisfies Record<keyof typeof EXPERIENCE_RUNTIME_KEYS, string[]>).map(([id, [label, unit, description]]) => ({
    id, label, group: '委派与并发', unit, description,
    wireKey: EXPERIENCE_RUNTIME_KEYS[id as keyof typeof EXPERIENCE_RUNTIME_KEYS],
  })),
  { id: 'ws_max_per_user', group: '连接与媒体', label: '每用户聊天连接', unit: '条',
    description: '同时打开的聊天连接，不等于模型任务并行数。' },
  { id: 'live_browser_max_sessions', group: '连接与媒体', label: '实时浏览器会话', unit: '个',
    description: '全局实时浏览器串流会话的注册配置。' },
  { id: 'container_preview_max_sessions', group: '连接与媒体', label: '容器预览会话', unit: '个',
    description: '全局网页预览会话的注册配置。' },
  { id: 'voice_max_seconds', group: '连接与媒体', label: '单段语音转写', unit: '秒',
    description: '单次语音转写的时长配置，不影响对话等待。' },
  { id: 'voice_max_per_user', group: '连接与媒体', label: '每用户语音转写并发', unit: '个',
    description: '同一用户同时进行的语音识别会话，还受全局资源约束。' },
  { id: 'voice_max_global', group: '连接与媒体', label: '语音转写全局并发', unit: '个',
    description: '所有用户共同占用的语音转写会话。' },
]

// These are references to the enforcing protocol and storage exports. Do not
// replace references with copies of today's numbers, or infer a total from a page.
const shared: ReadonlyArray<readonly [string, string, string, string, number, string]> = [
  ['turn.retry_limit', '重试与恢复', '普通自动重试', '次', AUTOMATIC_TURN_RETRY_LIMIT, '仅可恢复错误，首次提交不计。不同恢复策略共享预算，不代表一定会重试。'],
  ['turn.retry_delay_ms', '重试与恢复', '标准重试间隔', 'ms', AUTOMATIC_TURN_RETRY_DELAY_MS, '遇上游退避提示等情况，实际等待可能不同。'],
  ['turn.checkpoint_retry_max', '重试与恢复', '工具检查点恢复', '次', SETTLED_TOOLS_CHECKPOINT_RETRY_MAX, '有已落定工具的检查点受更严格的恢复上限约束，不叠加普通重试。'],
  ['upload.files_per_message', '上传与传输', '每条消息附件', '件', MAX_ATTACHMENTS_PER_MESSAGE, '还需满足文件及整条消息的字节限制。'],
  ['upload.total_bytes', '上传与传输', '单条消息附件合计', 'B', MAX_UPLOAD_TOTAL_BYTES, '上传成功不代表所选模型能直接接收同体积的图片。'],
  ['upload.file_bytes', '上传与传输', '可分片单文件', 'B', MAX_UPLOAD_FILE_BYTES, '组装完成的原件上限，区别于单个请求。'],
  ['upload.single_request_bytes', '上传与传输', '单次直传', 'B', MAX_UPLOAD_SINGLE_BYTES, '超过直传上限的文件需要走分片。'],
  ['upload.chunk_bytes', '上传与传输', '标准分片大小', 'B', UPLOAD_CHUNK_BYTES, '最后一片可以更小。'],
  ['upload.max_chunk_bytes', '上传与传输', '服务端单分片上限', 'B', MAX_UPLOAD_CHUNK_BYTES, '协议保护，不是客户端默认分片大小。'],
  ['upload.per_user_quota', '上传与传输', '每用户上传空间', 'B', MAX_USER_UPLOAD_QUOTA_BYTES, '用户上传区的空间上限，不是单次上传大小。'],
  ['storage.session_sidebar.page_default', '会话与搜索', '会话搜索默认结果', '条', SESSION_SEARCH_LIMIT_DEFAULT, '一次查询的默认返回量，不是可存会话总数。'],
  ['storage.session_sidebar.session_search_limit_max', '会话与搜索', '会话搜索单次上限', '条', SESSION_SEARCH_LIMIT_MAX, '合并标题与消息后一次最多返回的会话数。'],
  ['storage.session_sidebar.session_search_json_candidate_max', '会话与搜索', '消息检索候选', '条', SESSION_SEARCH_JSON_CANDIDATE_MAX, '对消息内容进行结构化检索时，先缩小候选范围。'],
  ['storage.session_sidebar.session_batch_ids_max', '会话与搜索', '单次批量操作', '个', SESSION_BATCH_IDS_MAX, '按提交的会话 ID 数量计算，超出会被拒绝。'],
  ['sessions_db_projects.chat_project.instructions_max_chars', '上下文', '项目自定义指令', '字符', CHAT_PROJECT_INSTRUCTIONS_MAX, '项目指令保存上限，与记忆索引预算独立。'],
  ['sessions_db_projects.asset.list_default', '项目资产', '项目资产默认列表', '条', PROJECT_ASSET_LIST_LIMIT_DEFAULT, '单次列表读取的默认条数。'],
  ['sessions_db_projects.asset.per_project_limit', '项目资产', '单项目资产记录', '条', PROJECT_ASSET_PER_PROJECT_LIMIT, '按资产记录计数，不是文件字节数。'],
]

function observedFields(
  id: string, target: number, gateway: boolean, sample: Sample,
): Pick<ExperienceBudgetRow, 'status' | 'observed'> {
  if (!gateway) return { status: 'declared', observed: null }
  const observed = sample?.values[id]
  if (typeof observed !== 'number' || !Number.isSafeInteger(observed) || observed < 0) {
    return { status: 'unknown', observed: null }
  }
  return { status: observed === target ? 'match' : 'drift', observed }
}

function configRow(
  spec: Knob, config: AdminConfigCatalogItem | undefined, registry: ConfigRegistry, sample: Sample,
): ExperienceBudgetRow | null {
  const { id, label, group, unit, description, wireKey, recommended } = spec
  const definition = registry.getSpec(id)
  if (!definition || !config || config.tier === 'L0' || config.redacted || config.sensitivity === 'secret' ||
    [id, config.settingKey, config.envKey].some(k => k && SENSITIVE_KEY_RE.test(k))) return null
  const target = config.effectiveValue
  const defaultValue = definition.defaultValue
  const meta = definition.uiMeta
  if (meta?.kind !== 'number' || typeof target !== 'number' || !Number.isSafeInteger(target) ||
    typeof defaultValue !== 'number' || !Number.isSafeInteger(defaultValue)) return null
  const projected = !!wireKey && config.tier === 'L2' && definition.containerProjection?.surface === 'runtime' &&
    definition.containerProjection.wireKey === wireKey
  const editable = projected && config.settingKey === id && config.riskTier !== 'T2' &&
    config.provenance !== 'l0_gate_blocked' && meta.min !== undefined && meta.max !== undefined
  return {
    id, label, group, description, unit, target, defaultValue, config, editable,
    scope: projected ? 'gateway' : 'master', min: meta.min, max: meta.max, recommended,
    activation: projected ? '保存后下发至容器，后续读取采用新值；已开始的操作不重放。' :
      '只展示注册配置；启动参数或独立进程可能另有约束，未核实运行值。',
    ...observedFields(id, target, projected, sample),
  }
}

export function buildExperienceBudgetSnapshot(registry: ConfigRegistry, sample: Sample): ExperienceBudgetSnapshot {
  const catalog = new Map(registry.listCatalog().map(item => [item.id, item]))
  const rows: ExperienceBudgetRow[] = []
  for (const spec of knobs) {
    const row = configRow(spec, catalog.get(spec.id), registry, sample)
    if (row) rows.push(row)
  }
  for (const { id, scope, value, ...info } of Object.values(EXPERIENCE_DEFAULTS)) {
    rows.push({
      id, scope, ...info, target: value, defaultValue: value, config: null, editable: false,
      activation: scope === 'gateway' ? '随容器版本更新，旧容器与目标可以不同。' : '随对应组件版本更新，未采集客户端实际版本。',
      ...observedFields(id, value, scope === 'gateway', sample),
    })
  }
  for (const [id, group, label, unit, value, description] of shared) {
    rows.push({
      id, group, label, unit, description, scope: 'shared', target: value, defaultValue: value,
      activation: '协议或存储层定义，随版本更新。', config: null, editable: false, observed: null, status: 'declared',
    })
  }
  return {
    epoch: registry.getEpoch().toString(), generatedAt: new Date().toISOString(), rows,
    observation: sample && { observedAt: sample.observedAt, epoch: sample.epoch, revision: sample.revision },
    limitHitsTop: getTopLimitHits(),
  }
}
