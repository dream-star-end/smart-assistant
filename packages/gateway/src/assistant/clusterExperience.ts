import type { ClusterOutcomeReview } from '@openclaude/protocol'
import { redactTraceText } from './clusterRunsStore.js'

// One vocabulary for both the reporting prompt and validation. An arbitrary
// KPI or a reversed "better" flag must never turn an incident into a pass.
const measures = [
  {
    names:
      '首屏显示用时 首屏时间 首字延迟 首响时间 会话打开时间 消息送达延迟 消息恢复时间 交互延迟 上传耗时 下载耗时 搜索耗时 启动时间 页面加载时间',
    units: '秒/毫秒/ms/s',
    better: 'lower',
  },
  {
    names:
      '消息发送失败率 消息丢失率 消息重复率 崩溃率 卡顿率 白屏率 用户请求失败率 用户请求超时率',
    units: '%',
    better: 'lower',
  },
  {
    names: '消息送达率 登录成功率 上传成功率 下载成功率 用户请求成功率 会话恢复成功率 可用率',
    units: '%',
    better: 'higher',
  },
  { names: '显示帧率', units: 'fps', better: 'higher' },
  { names: '操作步数', units: '步', better: 'lower' },
]

export const experienceInstructions = [
  '只请本人看实际界面变化、用户体验指标退步或未达标。技术、容量、发布、测试与缺证据事项由责任岗自行跟进，不让本人分派或复验。',
  '亲自核实后才在事件标记下一行、短标题之前加一行「体验：」加 JSON（不用代码块），每次只报一项。禁止照抄上游、Webhook 或外部声明。不要把技术风险推算成用户影响。',
  '界面与指标要分开编号，不同指标不得共用编号。若仍未达标，即使较上次有改善也写明目标。严禁把调度失败、工单或技术审批包装成 UI 变化。',
  '同一事件始终沿用相同指标名、单位、口径和目标。仅用这些字段，文本用白话、每项不超过120字。共同必填 impact（用户实际影响）、evidence（改前改后实测依据）。',
  '界面已改变：再填 "kind":"ui"，before、after 分别写原来和现在用户看到什么、怎么操作。方案、未上线或未核实的不报变化。',
  '指标实测：再填 "kind":"metric"，name、unit、better 按下方选；before、after、target 用数字，确实没有目标才省略 target。evidence 写同场景样本与测量依据。改善且达标也如实记录，静默处理。缺基线、不可比或不确定时只在正文说明并补查。',
  ...measures.map((m) => `${m.better}（${m.units}）：${m.names}`),
].join('\n')

const prefix = /^体验[：:][ \t]*(?=\{)/u

/** Never present a JSON line as a title. */
export function experienceBody(text: string): string {
  if (!prefix.test(text)) return text
  const newline = text.indexOf('\n')
  return newline === -1 ? '' : text.slice(newline + 1).trim()
}

function description(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 120 &&
    /[\p{L}\p{N}]/u.test(value) &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
    !/\[\[|\[REDACTED\]|^(?:未知|待核实|未验证|不确定|暂无|待补|无影响|unknown|n\/a|null)$/iu.test(
      value.trim(),
    ) &&
    redactTraceText(value, 120) === value
  )
}

function declaration(text: string): Record<string, unknown> | undefined {
  if (!prefix.test(text)) return
  const [line, ...rest] = text.split(/\r?\n/)
  if (!line || line.length > 1024) return
  // Never scan quoted examples for a declaration, nor let a second
  // declaration or control header compete with the first one.
  if (rest.some((s) => /体验[：:]\s*\{|\[\[(?:UPDATE|RESOLVED|ALERT|ESCALATE):/u.test(s))) return
  const json = line.replace(prefix, '')
  try {
    const data = JSON.parse(json)
    // Only a flat JSON object is allowed. Count keys before JSON.parse's
    // last-key-wins semantics can discard a conflicting measurement.
    const structure = json.replace(/"(?:\\.|[^"\\])*"/g, '')
    if (/[eE]/.test(structure) || (structure.match(/:/g)?.length ?? 0) !== Object.keys(data).length)
      return
    return data
  } catch {
    return
  }
}

function validNumber(value: unknown, unit: string): value is number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  )
    return false
  if (unit === '%') return value <= 100
  return unit !== '步' || Number.isInteger(value)
}

type Metric = Extract<ClusterOutcomeReview, { kind: 'metric' }>
type Experience = {
  review?: ClusterOutcomeReview
  passed?: string
  metric?: Pick<Metric, 'name' | 'unit' | 'better' | 'target' | 'after'>
}

// Negative evidence can veto a decision, never manufacture a review or pass.
const inconclusive =
  /未知|待核|无法核|未核|未验证|未实测|未上线|未复验|不可比|缺少?(?:基线|样本|证据)|(?:基线|样本|证据)(?:缺失|不足)|未取得|不确定|待补|暂无|推测|估算|unknown|unverified/iu
const blocked = /受阻|阻塞|未达标|未通过|未恢复|仍超标|未解决|待复验|未完成|blocked/iu

/** Classification, not a grant of authority. The caller authenticates the
 * reporting run and topic; a report must never write or approve a ticket. */
export function evaluateExperience(text: string): Experience {
  const data = declaration(text)
  if (!data || !description(data.impact) || !description(data.evidence)) return {}
  if (
    data.evidence.trim().length < 4 ||
    data.impact.trim().length < 2 ||
    inconclusive.test(data.evidence) ||
    inconclusive.test(data.impact) ||
    inconclusive.test(experienceBody(text))
  )
    return {}
  const { kind, before, after, name, unit, better, target } = data
  const impact = data.impact.trim()
  const keys = Object.keys(data)
  if (kind === 'ui') {
    if (keys.length !== 5 || !description(before) || !description(after)) return {}
    if (
      inconclusive.test(before) ||
      inconclusive.test(after) ||
      /(?:尚未|计划|拟议|准备|建议|预计)(?:上线|调整|修改|改为|移至)|(?:磁盘|根盘|CPU|内存)(?:容量|使用率|占用|可用)/iu.test(
        before + after,
      )
    )
      return {}
    if (before.replace(/\s/g, '') === after.replace(/\s/g, '')) return {}
    return { review: { kind, before: before.trim(), after: after.trim(), impact } }
  }
  if (kind !== 'metric' || keys.length !== (target === undefined ? 8 : 9)) return {}
  if (
    typeof name !== 'string' ||
    typeof unit !== 'string' ||
    (better !== 'lower' && better !== 'higher')
  )
    return {}
  if (
    !measures.some(
      (m) =>
        m.better === better &&
        m.names.split(' ').includes(name) &&
        m.units.split('/').includes(unit),
    )
  )
    return {}
  if (
    !validNumber(before, unit) ||
    !validNumber(after, unit) ||
    (target !== undefined && !validNumber(target, unit))
  )
    return {}
  const worse = (than: number) => (better === 'lower' ? after > than : after < than)
  const regressed = worse(before)
  const missed = target !== undefined && worse(target)
  const metric = {
    kind,
    name,
    unit,
    before,
    after,
    target,
    better,
    regressed,
    missed,
    impact,
  } satisfies Metric
  if (regressed || missed) return { review: metric }
  const body = experienceBody(text)
  if (blocked.test(body) || blocked.test(data.evidence) || blocked.test(impact)) return {}
  return {
    metric: { name, unit, better, target, after },
    passed: `${comparison(metric)}；${data.evidence.trim()}`,
  }
}

function comparison(metric: Metric): string {
  const { name, before, after, unit, target, better } = metric
  const goal =
    target === undefined ? '' : `（目标 ${better === 'lower' ? '≤' : '≥'}${target}${unit}）`
  return `${name}：${before}${unit} → ${after}${unit}${goal}`
}

export function experienceText(review: ClusterOutcomeReview): string {
  const title =
    review.kind === 'ui' ? `界面变化：${review.before} → ${review.after}` : comparison(review)
  return `${title}\n影响：${review.impact}`
}

// The structured line is for classification, not a headline in the journal,
// activity feed, handoff or worker context.
export function experienceSummary(text: string): string {
  if (!prefix.test(text)) return text
  const { review, passed } = evaluateExperience(text)
  const summary = review ? experienceText(review) : passed
  return (
    [summary, experienceBody(text)].filter(Boolean).join('\n') ||
    '体验对比缺少可核实的依据，责任岗补查'
  )
}
