import { PROJECT_KEY_RE } from './taskboardModel'

/**
 * 看板项目标识（任务编号前缀，如 OCV5-12）：新建时按项目名自动生成，用户可选改。
 * 规则与 gateway `PROJECT_KEY_RE` 锁步：2–12 位大写字母或数字，以字母开头。
 */
export const PROJECT_KEY_MAX = 12 // limit-registered: web.taskboard.project_key_max_len

/** 32 位 FNV-1a，只用来给中文名生成稳定的短后缀。 */
function fnv1a(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** 项目名里的英文部分 → 标识；凑不出合法标识（如纯中文名）返回 null。 */
function keyFromAscii(name: string): string | null {
  // 驼峰拆词：OpenClaude → Open Claude；单词须以字母开头，纯数字段忽略。
  const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').match(/[A-Za-z][A-Za-z0-9]*/g) ?? []
  if (words.length === 0) return null
  const raw =
    words.length === 1
      ? (words[0] as string).slice(0, 4)
      : words.map((w) => w[0] + w.slice(1).replace(/[^0-9]/g, '')).join('')
  const key = raw.toUpperCase().slice(0, PROJECT_KEY_MAX)
  return PROJECT_KEY_RE.test(key) ? key : null
}

/**
 * 按项目名给出标识：英文名取首字母（单个词取前 4 位），中文名用 P + 名称的稳定短哈希。
 * 与 taken（已有项目的标识）重复时依次追加 2、3…。名称为空时返回空串。
 */
export function suggestProjectKey(name: string, taken: ReadonlySet<string> = new Set()): string {
  const title = name.trim()
  if (!title) return ''
  const base = keyFromAscii(title) ?? `P${fnv1a(title).toString(36).toUpperCase().padStart(3, '0').slice(-3)}`
  if (!taken.has(base)) return base
  for (let n = 2; n < 1000; n += 1) {
    const suffix = String(n)
    const candidate = base.slice(0, PROJECT_KEY_MAX - suffix.length) + suffix
    if (!taken.has(candidate)) return candidate
  }
  return base
}

/** 用户手填的标识有什么问题；合法返回 null。文案直接显示在输入框下方。 */
export function projectKeyProblem(key: string, taken: ReadonlySet<string> = new Set()): string | null {
  if (!/^[A-Z0-9]*$/.test(key)) return '只能使用英文字母和数字'
  if (!/^[A-Z]/.test(key)) return '需要以英文字母开头'
  if (key.length < 2) return '至少需要 2 个字符'
  if (key.length > PROJECT_KEY_MAX) return `最多 ${PROJECT_KEY_MAX} 个字符`
  if (taken.has(key)) return '已被其他项目使用，换一个吧'
  return null
}
