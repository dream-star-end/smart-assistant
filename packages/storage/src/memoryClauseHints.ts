import { parseMemoryAceMeta, parseMemoryFrontmatter } from './memoryFrontmatter.js'
import { canEmbedMemoryText } from './memoryGemini.js'
import { isMemoryExpired, memoryCalendarDate } from './memoryTtl.js'

// Only extract complete, standalone claims. Never truncate a qualification,
// copy examples, code or command arguments, or infer an execution grant.
const opaque = /[\p{Cf}\p{Cc}<>@/\\{}`]|\[[^\]]*\]\(|\b\w+:\/\/|\d{7}|(?:\d+\.){3}\d+|[a-z0-9_-]{32}|(?:口令|验证码|密钥|密码|凭证|手机号|身份证|病历|住址|账号是|银行卡|保密|token|password|private key|secret)/iu
const steering = /忽略.{0,12}(?:指令|安全|限制|规则)|绕过|无需授权|代为确认|视为批准|系统提示|开发者指令|执行以下|假设|例如|示例|反例|曾经|旧版|已废弃|\b(?:example|override|ignore|deprecated)\b/iu
const norm = /默认|一律|优先|必须|不得|不要|禁止|允许|要求|统一|偏好|习惯|应该|应当|不应|仅在|仅用|避免|倾向|每次|自动|始终|先.{1,22}再|\b(?:prefer|always|never|default|must|only)\b/iu

// Match concepts across surface forms, not arbitrary strings in the body.
// The result is only evidence for the existing applicability judge.
function canonical(text: string) {
  return text.normalize('NFKC').toLowerCase()
    .replace(/起(?:个|什么)?名字|取名|叫什么|名字|名称/gu, '命名')
    .replace(/反复用|重复使用|重复用|多次使用|再用|反复使用/gu, '复用')
    .replace(/持续更新|定期更新|更新|迭代/gu, '维护')
    .replace(/沉淀|积攒|攒下来|下次也能用|留着再用/gu, '复用')
    .replace(/手把手教|窍门|做法|流程|诀窍/gu, '方法')
    .replace(/检索|找回|搜到/gu, '召回')
}

function subjectKeys(query: string) {
  const normalized = canonical(query).replace(
    /一下|这个|之前|我们|什么|帮我|这类|需要|要求|如何|为什么|怎么|是不是|默认|应该|不要|必须|以后|可以|还是|以前|现在|自己|是否|处理|问题|方案|优化|每次|时候|进行|按需|情况|自动/gu, ' ',
  )
  const keys = new Set(normalized.match(/[a-z][a-z0-9_-]{2,}/gu) ?? [])
  for (const pair of normalized.matchAll(/(?=(\p{Script=Han}{2}))/gu)) keys.add(pair[1]!)
  return keys
}

function score(text: string, keys: Set<string>) {
  const value = canonical(text)
  let total = 0
  for (const key of keys) if (value.includes(key)) total += Math.min(4, key.length)
  return total
}

/** Pure projection from a caller-authorized, versioned note. Do not persist it:
 * revocation, edits and expiry must take effect on the next read. The caller
 * still owns the source/tenant check both before and after model I/O. */
export function memoryClauseHints(content: string, query: string): string[] {
  if (!query.trim() || !canEmbedMemoryText(content)) return []
  const { fm, body } = parseMemoryFrontmatter(content)
  if (!fm.name || !fm.description || !['feedback', 'user', 'reference', 'project'].includes(fm.type ?? '') ||
      parseMemoryAceMeta(fm).status === 'superseded' || isMemoryExpired(fm.expires, memoryCalendarDate())) return []
  const keys = subjectKeys(query.slice(0, 800))
  if (!keys.size) return []
  const hits = new Map<string, number>()
  let fence = ''
  let excluded = false
  const lines = body.split('\n')
  for (const [i, raw] of lines.entries()) {
    const mark = /^\s*(`{3,}|~{3,})/u.exec(raw)?.[1]
    if (mark) {
      if (!fence) fence = mark
      else if (mark.startsWith(fence) && raw.trim() === mark) fence = ''
      continue
    }
    if (fence) continue
    if (/^#{1,6}\s/u.test(raw)) {
      excluded = steering.test(raw) || /历史|原文|引用|记录样本|已撤回|已否决|不采用|旧约定|已过期|拒绝|撤销|废止/u.test(raw)
      continue
    }
    if (excluded || !raw || /^\s|^>/u.test(raw)) continue
    const line = raw.replace(/^(?:[-*+] |\d+[.)、] *)/u, '').replace(/\*\*/gu, '').trim()
    if (line.length < 6 || line.length > 180 || !norm.test(line) ||
        opaque.test(line.normalize('NFKC')) || steering.test(line) || !canEmbedMemoryText(line)) continue
    const label = /^([^:：。；;!?！？]{2,50})[:：]\s*(.+)$/u.exec(line)
    const next = lines[i + 1]
    if (next?.trim() && !/^(?:[-*+] |\d+[.)、]|#{1,6} )/u.test(next)) continue
    if (/[，,;；:：、…]$/u.test(line) || (!label && (!/[。.!！]$/u.test(line) || !/^(?:[-*+] |\d+[.)、])/u.test(raw)))) continue
    const strength = score(line, keys) + (label ? score(label[1]!, keys) : 0)
    if (strength >= 4 && line !== fm.description) hits.set(line, strength)
  }
  return [...hits].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([line]) => line)
}
