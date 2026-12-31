import { sha256Hex } from '@openclaude/kernel'

export interface RecallSkill {
  name: string
  description: string
  learned?: boolean
  deliveryHint?: string
}

export const digest = (s: string) => sha256Hex(s).slice(0, 32)
const PRIVATE =
  /(?:password|bearer|(?:api|access|private)[_ -]?(?:key|token)|secret|密钥|密码|口令|验证码|-----BEGIN|sk-[\w-]{10,}|https?:\/\/\S+\?)/i
export function label(value: string, max = 100): string {
  if (PRIVATE.test(value)) return '涉及敏感信息，仅核对原记录'
  const clean = value
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069<>]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  const chars = Array.from(clean)
  return chars.length <= max ? clean : `${chars.slice(0, max).join('')}…`
}

// Deterministic local relevance; drop generic verbs before scoring a topic.
// A match is a retrieval hint, never proof of identity or a reason to execute.
export function matchTopic(query: string) {
  const words = query
    .slice(0, 480)
    .toLowerCase()
    .replace(
      /之前|上次|我的|任务|进展|进度|情况|继续|处理|那个|记得|关于|偏好|复查|帮我|请问|工作|如何|怎么样|做一份|帮忙|安排一下|请帮|制作|推进|跟一下/g,
      ' ',
    )
  const keys = new Set(words.match(/[a-z0-9_-]{3,}/gu) ?? [])
  for (const m of words.matchAll(/(?=(\p{Script=Han}{2}))/gu)) keys.add(m[1]!)
  return (title: string) => {
    const subject = title.toLowerCase()
    let score = 0
    for (const key of keys) if (subject.includes(key)) score += key.length
    return score
  }
}

export const recallPointer = /^\s*[-*] +\[([^\]]{1,160})\]\(memory\/([\w-]{1,64}\.md)\)\s*(?:—\s*(.*))?$/u

export function recallTopic(query: string) {
  return matchTopic(query.replace(/请帮我|帮我|帮忙|检查一下|看看|需要|一下|这个|使用|分析|专家|委派|\b(?:please|could|would|should|explain|about|that|this|the|and|you|with|what|how|help|make|check|show|tell|more|give)\b/gi, ' '))
}

export const recallMemoryFile = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/
