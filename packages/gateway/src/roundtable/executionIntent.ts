import { detectAdvisorNoWrite } from '@openclaude/protocol/advisorNoWrite'
import { unwrapMessageReplyCurrentText } from '@openclaude/protocol/messageReplyTypes'
import type { ParsedJudgeVerdict, RoundtableMember } from './types.js'

/** Only text from the current user's own instruction can authorize work.
 * A plan, quoted example, attachment, vote or generated action list cannot. */
export interface ExecutionRequest {
  instruction: string
  reviewed: boolean
}

function ownText(raw: string): string {
  return unwrapMessageReplyCurrentText(raw).normalize('NFKC')
    .replace(/^\s*>.*$/gm, '')
    .replace(/~~~[\s\S]*?(?:~~~|$)|```[\s\S]*?(?:```|$)|`[^`\n]*`|「[^」]*」|“[^”]*”|"[^"]*"|『[^』]*』/g, ' ')
    .trim()
}

export function withholdsExecution(raw: string): boolean {
  const text = ownText(raw)
  return detectAdvisorNoWrite(text) ||
    /(?:^|[,。;:!】\s])(?:不用了|算了|撤回|停下|取消|暂停|先不做|到此为止|先到这里|不做了|不要做了|先等等|stop|cancel|hold off)(?:$|[,。;:!\s])/i.test(text) ||
    /(?:不(?:要|用|必|许|需要|允许|能)?|无需|禁止|别|勿|暂停|暂缓|停止|取消)(?:再|去|实际|直接|自动|立即|擅自|动手|进行|开始|继续|任何|做|对.{0,18}?){0,2}(?:执行|动|操作|改|修改|实施|落地|处理|写|修复|整改|优化)/.test(text) ||
    /(?:等我|待我|先问我|先确认|确认后|批准后|同意后|我拍板|先给我看|先让我看|先停|先等等|只读|暂不|暂停执行)|(?:只|仅)(?:要|需|用|做|是|先)?(?:讨论|分析|建议|研究|看看|评估|排查|对比|给|输出|审查|规划)/.test(text) ||
    /\b(?:do not|don['’]t|never|without|no)\s+(?:actually |yet )?(?:execut|implement|apply|chang|fix|run|modif|writ|edit|action)|\b(?:discuss(?:ion)?|analysis|review|plan) only\b|\b(?:wait for|ask for|after) (?:my )?(?:approval|confirmation)\b/i.test(text)
}

const action = /修复|修好|解决|修正|整改|优化|改成|改为|改好|改一下|改(?=$|[。!\s,])|修改|实现|实施|执行|落地|开发|编写|搭建|创建|新建|生成|重构|更新|部署|安装|做出|做一个|添加|接入|移除|删除|配置|上线|发布|\b(?:fix|implement|apply|build|create|write|edit|change|update|optimi[sz]e|refactor|deploy|execute|make|install|remove|delete|add)\b/i
const leadIn = /^(?:(?:好|请|麻烦|帮我|给我|现在|直接|就|再|并且?|然后|由|让|主模型|负责|动手|按(?:这个|该|上述|此|最终|讨论)?(?:方案|决议|结论)|落实|开始|继续|完成|先讨论|讨论后|讨论完|收敛后|(?:please|now|then|and|actually|go ahead and)\b)\s*){0,10}/i
const advisory = /(?:建议|意见|分析报告|步骤说明|可行性|方案设计|思路|计划书|修改方案|优化方案|整改方案|执行方案|的风险|的利弊|的难度|吗$|呢$|\b(?:suggestions?|advice|proposals?|plans?)\b)/i

function imperative(clause: string): boolean {
  if (advisory.test(clause)) return false
  const body = clause.replace(leadIn, '')
  const verb = action.exec(body)
  return !!verb && (verb.index === 0 || (body.startsWith('把') && verb.index <= 80))
}

// Require both a semantic classification by the read-only planner and a
// verifiable imperative in the original message. Unclear intent stays advisory.
export function requestedExecution(raw: string, quote?: string): ExecutionRequest | undefined {
  const instruction = unwrapMessageReplyCurrentText(raw).trim()
  if (!quote?.trim() || !instruction || instruction.length > 30_000 || withholdsExecution(instruction)) return
  const own = ownText(instruction)
  const evidence = quote.normalize('NFKC').trim()
  if (!action.test(evidence) || !own.includes(evidence) || /[?？]|(?:怎么|如何|是否|要不要|该不该|能否|可否|能不能|可不可以|值得|如果|假如|举例|例如|示例|比如|假设|模拟|翻译|复述|解释一下)|\b(?:how|should|would|whether|if|example|translate|simulate)\b/i.test(own)) return
  const clauses = own.split(/[,。;!\n]+/).map((s) => s.trim())
  if (!clauses.some((s) => s.includes(evidence) && imperative(s))) return
  return { instruction, reviewed: false }
}

export function readyForLeader(verdict: ParsedJudgeVerdict, members: readonly RoundtableMember[]): boolean {
  return verdict.verdict === 'CONVERGED' && !verdict.parseFallback &&
    Boolean(verdict.resolutionSummary?.trim() || verdict.resolutionSections?.conclusion.trim()) &&
    verdict.whiteboard.decisionsNeeded.length === 0 &&
    !verdict.whiteboard.conflicts.some((item) => item.status === 'open') &&
    members.some((m) => m.status !== 'killed' && m.turnsCompleted > 0)
}
