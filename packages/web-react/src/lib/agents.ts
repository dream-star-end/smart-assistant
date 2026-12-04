import { type LucideIcon, Sparkles } from 'lucide-react'

export type Agent = {
  id: string
  name: string
  /** lucide icon for built-in agents; market agents use avatarEmoji instead. */
  icon?: LucideIcon
  /** tailwind gradient stops, e.g. "from-emerald-500 to-teal-600" */
  grad?: string
  /** market agent avatar (emoji); falls back to illustrated avatar/icon when absent. */
  avatarEmoji?: string | null
  /** custom illustrated avatar asset path (e.g. /assets/experts/<slug>.webp). */
  avatarUrl?: string | null
  tagline?: string
  description: string
  category?: string
  starters?: string[]
  system?: string
  /** 平台预设(编程/办公/科研):开箱即用、不显示卸载语义。 */
  preset?: boolean
  /** marketplace provenance (B-positioning picker). */
  installed?: boolean
  isDefault?: boolean
  /** Required Skill/Plugin composition is executable for the current user. */
  ready?: boolean
  /** Required Plugins that still need an account authorization. */
  needsAuthorization?: string[]
}

/**
 * The default agent (B-positioning): 全能助手, backend id `main`. This is the only
 * agent every user has by default; everything else is installed from the market.
 * (Unifies the old frontend `general` id with the backend `main` authority.)
 */
export const MAIN_AGENT: Agent = {
  id: 'main',
  name: '全能助手',
  icon: Sparkles,
  grad: 'from-emerald-500 to-teal-600',
  avatarUrl: '/assets/experts/main.webp',
  description: '通用全能助手，内置工具齐全，可随时召唤专家、搭配技能与插件。',
  starters: [
    '把这段文字整理成表格：周一开会、周二写周报、周三客户拜访、周四复盘、周五总结',
    '帮我写一封请假邮件：明天因身体不适请一天病假，收件人是直属主管',
    '解释这段代码在做什么：const uniq = (arr) => [...new Set(arr)]',
  ],
  isDefault: true,
  installed: true,
  ready: true,
}

export const DEFAULT_AGENT = MAIN_AGENT

/** 平台预设助手欢迎页起步语。id 与 seedPlatformAgents slug 对齐；未知 id 不编造。 */
export const PRESET_STARTERS: Record<string, string[]> = {
  'coding-assistant': [
    '帮我读懂这个仓库的结构，并指出我该从哪改',
    '这段报错怎么复现、根因是什么',
    '给这个函数补一组有意义的测试',
  ],
  'office-assistant': [
    '把下面的周报要点整理成一份可下载的周报',
    '根据这段会议记录写纪要和待办',
    '帮我做一份 10 页的汇报 PPT 大纲',
  ],
  'research-assistant': [
    '帮我检索这个题目的近期文献并列出可溯源综述提纲',
    '把这篇论文的方法、结论和局限拆清楚',
    '帮我把研究问题拆成可验证的假设',
  ],
  'general-assistant': [
    '帮我把这件事拆成可执行的步骤',
    '用一句话说明你现在能帮我做什么',
    '把下面材料整理成要点，并标出待明确的信息',
  ],
}

export function agentById(_id?: string): Agent {
  // The picker is data-driven (/api/marketplace/my-agents); this legacy fallback
  // never resolves the Landing-only AGENTS list, so the old hardcoded agents can't
  // leak back into runtime selection. Any id → the default 全能助手.
  return MAIN_AGENT
}

/** Build a picker Agent from a /api/marketplace/my-agents row. */
export function agentFromApiRow(row: {
  id: string
  name: string
  description?: string
  avatarEmoji?: string | null
  avatarUrl?: string | null
  installed?: boolean
  isDefault?: boolean
  preset?: boolean
  capabilityReadiness?: { ready: boolean; needsAuthorization?: string[] }
}): Agent {
  if (row.id === 'main' || row.isDefault) return MAIN_AGENT
  return {
    id: row.id,
    name: row.name,
    avatarEmoji: row.avatarEmoji ?? null,
    avatarUrl: row.avatarUrl ?? null,
    grad: 'from-violet-500 to-fuchsia-600',
    description: row.description ?? '',
    installed: row.installed,
    preset: row.preset,
    ready: row.capabilityReadiness?.ready ?? true,
    needsAuthorization: row.capabilityReadiness?.needsAuthorization ?? [],
    starters: PRESET_STARTERS[row.id],
  }
}

// 注意：模型与人设(agent→model / persona)的唯一权威源在 v5 后端
// (packages/commercial，internalServerAuthored 等)。前端只发送 agentId、只做展示，
// 刻意不在此持有模型映射；上面的 `system` 字段仅为占位，不参与真实请求，避免两套权威源漂移。
