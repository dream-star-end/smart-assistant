/**
 * L2 experience settings. Values are wire-compatible integers; text limits count
 * JS UTF-16 code units, not bytes/tokens. Recommendations are never applied on
 * startup: explicit overrides and existing installations retain their semantics.
 */
export const EXPERIENCE_POLICY = {
  readProbesWarn: {
    id: 'experience_guard_read_probes',
    wireKey: 'OC_EXPERIENCE_GUARD_READ_PROBES',
    label: '连续只读操作提醒',
    group: '效率提醒',
    unit: '次',
    value: 15,
    recommended: 40,
    min: 5,
    max: 500,
    owner: 'gateway-core',
    description: '连续读取达到阈值时，建议合并独立查询。每轮最多提醒一次，不中断任务。',
  },
  bashWarn: {
    id: 'experience_guard_bash_count',
    wireKey: 'OC_EXPERIENCE_GUARD_BASH_COUNT',
    label: '命令调用提醒',
    group: '效率提醒',
    unit: '次',
    value: 24,
    recommended: 80,
    min: 8,
    max: 2_000,
    owner: 'gateway-core',
    description: '单轮 Bash 调用达到阈值时提醒合并操作，不限制命令执行次数。',
  },
  toolWarn: {
    id: 'experience_guard_tool_count',
    wireKey: 'OC_EXPERIENCE_GUARD_TOOL_COUNT',
    label: '工具调用提醒',
    group: '效率提醒',
    unit: '次',
    value: 80,
    recommended: 240,
    min: 16,
    max: 8_000,
    owner: 'gateway-core',
    description: '单轮工具调用达到阈值时提醒检查进度，不中断任务。',
  },
  inlineFileChars: {
    id: 'experience_doc_inline_file_chars',
    wireKey: 'OC_EXPERIENCE_DOC_INLINE_FILE_CHARS',
    label: '单个文档正文',
    group: '附件与预览',
    unit: '字符',
    value: 16_000,
    recommended: 32_000,
    min: 4_096,
    max: 64_000,
    owner: 'gateway-core',
    description: '每份文档直接放入上下文的正文上限，受本轮剩余额度约束。超出后提供节选和原件路径。',
  },
  inlineTurnChars: {
    id: 'experience_doc_inline_turn_chars',
    wireKey: 'OC_EXPERIENCE_DOC_INLINE_TURN_CHARS',
    label: '每轮文档正文合计',
    group: '附件与预览',
    unit: '字符',
    value: 32_000,
    recommended: 64_000,
    min: 8_192,
    max: 128_000,
    owner: 'gateway-core',
    description: '同一条消息内各文档共享正文额度，不含说明及路径。调大会增加上下文占用，不改变上传或解析限制。',
  },
} as const

export type ExperiencePolicy = (typeof EXPERIENCE_POLICY)[keyof typeof EXPERIENCE_POLICY]

/** One resolver for runtime consumers and their observation; no coercion of malformed LKG data. */
export function resolveExperienceValue(policy: ExperiencePolicy, raw: unknown): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= policy.min && raw <= policy.max
    ? raw
    : policy.value
}
