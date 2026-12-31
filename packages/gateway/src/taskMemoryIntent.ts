import { canEmbedMemoryText, type MemoryTurnPolicyDecision } from '@openclaude/storage'
import { generalQuestion, implicitMemoryTask, wantsPersonalRecall } from './engine/semanticIndex.js'

export type Goal = { topic: string; stage: 'diagnose' | 'verify' | 'plan' | 'produce' }
export interface TaskIntent extends Goal { query: string; continued: boolean }

const follow = /^(?:(?:请|就|那就|先|接着|直接|全面|再|继续){0,4}(?:继续|往下|做下去|开发|实现|优化|推进|改改|开始|验证|检查|验收|再画一版|再来一版|再改一版|按这个方案|照这个做|完成剩下的)(?:吧|下|一下|剩下的|剩余工作|这个|部分|开发|实现|下去){0,3}|go ahead|continue|do that|one more version)[,，。！! ]*$/iu
const forbidden = /(?:只用|只按|仅用|仅按|只根据|仅根据|无需参考|别参考|不参考|不要记|不记住|不要沿用|不要参照|独立完成|临时对话|破例|这次改用|除外|原话|原样|逐字|翻译|解释这句|(?:^|\s)(?:ignore|forget|verbatim|translate)\b|this time only)/iu
const troubleshoot = /排查|修复|修好|定位|根治|排障|找出|解决|诊断|追查|根因|debug|troubleshoot|\b(?:fix|investigate)\b/iu
const failure = /故障|异常|报错|失败|偏差|问题|不准|不对|没用上|没生效|不生效|卡住|卡了|堆积|不一致|不稳定|出错|不工作|超时|无响应|变慢|漏掉/u
const inspect = /查一下|查查|查明|查清|查证|分析|排查|追查|看看|检查|核实|找出|排障/u
const conceptual = /(?:什么是|是什么|的定义|原理|概念|的含义|有什么区别|什么意思|如何使用|使用方法)|\b(?:concept|definition|how to)\b/iu
const refersBack = /刚才那|上面这|这一版|这个方案|你的方案|这份报告|接着这个|(?:这|那|前述|上述)(?:[一二三四五六七八九十几\d]+个?|些|个)?(?:问题|故障|点|建议|方案|改动|事项)/u
const health = /(?:现在|刚才|最近|当前|最新版|今天|这次).{1,64}(?:运行|上线|部署|进度)(?:情况|状态|得)?(?:咋样|怎么样|如何|正常不)[？?。!！]*$/u
const validate = /验证|核实|复验|核对|检查|验收|回归|上线|发版|交付|发布|\b(?:verify|validate|release|deploy|test)\b/iu
const plan = /方案|设计|规划|选型|决策|比较|对比|取舍|调研|评估|\b(?:design|plan|compare|decide)\b/iu
// Parse the requested operation separately from optional politeness and
// urgency modifiers. An isolated lookup (weather, a definition, etc.) is not
// a request to personalize it; require a work/status or failure relation.
const lead = /^(?:(?:那就|请你|请|先|需要|全面|认真|继续|重新|再|直接|帮我|麻烦|现在|立即|准备|把|就按这个方案|给我|一并|开始|针对|对(?!比)|进一步|尽快|深入|仔细|详细|同时|接着|彻底|从头) *){0,6}/u
const action = /^(?:追查|开发|实现|测试|排查|修复|修好|定位|根治|解决|诊断|验证|核实|复验|核对|检查|验收|上线|发版|交付|发布|部署|评估|重做|重写|重画|优化|改进|完善|分析|修改|设计|写|画|做|制作|改成|调整|调研|对比|比较)|^(?:please )?(?:fix|implement|investigate|validate|verify|deploy|debug|audit|refactor|build|improve|test)\b/iu
const lookup = /^(?:查一下|查查|查明|查清|查证|看看)/u
const operating = /运行|进度|状态|进展|上线|验收|部署|项目|任务|服务|回归|生产|环境|恢复|变更/u
const question = /^(?:我想知道|请问|想问|什么|为什么|如何|怎么|怎样|能否解释|哪里|谁|是否|is |what |why |how |when |does )|(?:是什么|什么意思|有什么区别|是啥|吗|么)[？?。]*$/iu
const techId = /\b(?:[a-z]+[_-]\d+|[0-9a-f]{9,})\b/iu

function stage(query: string): Goal['stage'] {
  if (troubleshoot.test(query) || (inspect.test(query) && failure.test(query))) return 'diagnose'
  if (validate.test(query) || health.test(query) || /查一下|查查|查证|运行情况|运行状态/u.test(query)) return 'verify'
  if (/对比表|比较表|(?:开发|实现|编写|制作|绘制|重画|重写)/u.test(query)) return 'produce'
  return plan.test(query) ? 'plan' : 'produce'
}

// Keep only subject tokens locally, for the immediately following work order.
// No assistant text, evidence, file path or unrelated prior messages.
let segmenter: Intl.Segmenter | undefined
function subject(query: string) {
  segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' })
  const tokens = new Set<string>()
  for (const { segment } of segmenter.segment(query)) {
    if (/^(?:帮我|这个|那个|一下|继续|再来|请你|全面|刚才|按照|要求|之前|上次|我们|一份|直接|需要|给我|处理|你的|我的|方案|问题|深入|仔细|详细|查查|目前|现在|运行|咋样|情况|状态|最新版|please|the|this|that|with|and|for)$/iu.test(segment)) continue
    if (/^[\p{L}]{2,22}$/u.test(segment)) tokens.add(segment)
    if (tokens.size === 8) break
  }
  return [...tokens].join(' ').slice(0, 90)
}

export function taskIntent(
  input: string, policy: MemoryTurnPolicyDecision, previous?: Goal,
): TaskIntent | undefined {
  if (!policy.allowed || !['on_demand_session', 'explicit_continuity'].includes(policy.reason)) return
  const q = input.trim().normalize('NFKC')
  if (!q || q.length > 800 || q.startsWith('/') || q.split('\n').length > 6 ||
    /[\x60<>]|https?:\/\/|(?:^|[\s:：\p{Script=Han}])(?:~?\/|[a-z]:\\)[\w./\\]+|[\w.+-]+@[\w.-]+|[0-9]{7,}|(?:\d{1,3}\.){3}\d{1,3}|(?:^|\n)\s*(?:at |traceback|error:)/iu.test(q) ||
    forbidden.test(q) || techId.test(q) || !canEmbedMemoryText(q)) return
  const kind = stage(q)
  if (follow.test(q)) {
    if (!previous?.topic) return
    const query = `${q}（接续当前任务：${previous.topic}）`
    return { query, topic: previous.topic, stage: kind === 'produce' ? previous.stage : kind, continued: true }
  }
  // Preserve the existing exact-reference/history path and ordinary Q&A.
  if (q.length < 4 || question.test(q) || wantsPersonalRecall(q, policy)) return
  // Asking for a concept is not an instruction to reuse a personal routine.
  // A failure investigation may contain “why” inside the work order itself.
  const diagnostic = kind === 'diagnose' && !conceptual.test(q)
  const heads = q.split(/[,;:。\n]/u).map(part => part.trim().replace(lead, ''))
  const check = heads.some(x => lookup.test(x))
  const workOrder = heads.some(x => action.test(x)) || health.test(q) ||
    (check && (diagnostic || operating.test(q)))
  if (check && !workOrder) return
  if (conceptual.test(q) && !/(?:写|制作|生成|拟定|设计).{0,40}(?:报告|海报|文案|教程|文章|简报)/u.test(q)) return
  if (previous?.topic && refersBack.test(q) &&
      (workOrder || /(?:改成|优化|完善|复验|修改|实现|继续|验收|开发|验证|接着分析)/u.test(q))) {
    return { query: `${q}（接续当前任务：${previous.topic}）`, topic: previous.topic, stage: kind, continued: true }
  }
  if (!(workOrder && (!generalQuestion(q) || diagnostic)) && !implicitMemoryTask(q, policy)) return
  const topic = subject(q)
  if (!topic || !canEmbedMemoryText(topic)) return
  return { query: q, topic, stage: kind, continued: false }
}
