import {
  TOOL_ERROR_ENVELOPE_TAG_CLOSE,
  TOOL_ERROR_ENVELOPE_TAG_OPEN,
  type FormatToolErrorTextOptions,
  type ToolErrorEnvelope,
  formatToolErrorEnvelopeText,
  tryParseToolErrorEnvelope,
} from './toolErrorEnvelope.js'

export {
  TOOL_ERROR_ENVELOPE_TAG_CLOSE,
  TOOL_ERROR_ENVELOPE_TAG_OPEN,
  type FormatToolErrorTextOptions,
  type ToolErrorEnvelope,
  formatToolErrorEnvelopeText,
  tryParseToolErrorEnvelope,
}

/** Privacy-safe categories shared by the container reporter and commercial master. */
export const TOOL_FAILURE_ERROR_CLASSES_V4 = [
  'unknown_skill',
  'command_not_found',
  'not_executable',
  'file_not_found',
  'permission_denied',
  'edit_conflict',
  'timeout',
  'cancelled',
  'validation_error',
  'rate_limited',
  'service_unavailable',
  'network_error',
  'process_exit',
  'other',
] as const

/** Schema v5 adds three classes. Frozen: do not add a fourth in this change. */
export const V5_ONLY_ERROR_CLASSES = ['empty_output', 'task_not_found', 'task_dead'] as const

export const TOOL_FAILURE_ERROR_CLASSES = [
  ...TOOL_FAILURE_ERROR_CLASSES_V4,
  ...V5_ONLY_ERROR_CLASSES,
] as const

export type ToolFailureErrorClass = (typeof TOOL_FAILURE_ERROR_CLASSES)[number]
export type ToolFailureErrorClassV4 = (typeof TOOL_FAILURE_ERROR_CLASSES_V4)[number]

const TOOL_FAILURE_ERROR_CLASS_SET = new Set<string>(TOOL_FAILURE_ERROR_CLASSES)
const TOOL_FAILURE_ERROR_CLASS_V4_SET = new Set<string>(TOOL_FAILURE_ERROR_CLASSES_V4)

export function isToolFailureErrorClass(value: unknown): value is ToolFailureErrorClass {
  return typeof value === 'string' && TOOL_FAILURE_ERROR_CLASS_SET.has(value)
}

export function isLegacyToolFailureErrorClass(value: unknown): value is ToolFailureErrorClassV4 {
  return typeof value === 'string' && TOOL_FAILURE_ERROR_CLASS_V4_SET.has(value)
}

export function projectClassToLegacy(errorClass: ToolFailureErrorClass): ToolFailureErrorClassV4 {
  return (V5_ONLY_ERROR_CLASSES as readonly string[]).includes(errorClass)
    ? 'other'
    : (errorClass as ToolFailureErrorClassV4)
}

export const TOOL_FAILURE_KINDS = [
  'process_exit',
  'timeout',
  'cancelled',
  'tool_error',
  'external',
  'unknown',
] as const

export type ToolFailureKind = (typeof TOOL_FAILURE_KINDS)[number]

const TOOL_FAILURE_KIND_SET = new Set<string>(TOOL_FAILURE_KINDS)

export function isToolFailureKind(value: unknown): value is ToolFailureKind {
  return typeof value === 'string' && TOOL_FAILURE_KIND_SET.has(value)
}

export const TOOL_TERMINATION_REASONS = [
  'exit_code',
  'timeout',
  'cancelled',
  'signal',
  'tool_error',
  'unknown',
] as const

export type ToolTerminationReason = (typeof TOOL_TERMINATION_REASONS)[number]

const TOOL_TERMINATION_REASON_SET = new Set<string>(TOOL_TERMINATION_REASONS)

export function isToolTerminationReason(value: unknown): value is ToolTerminationReason {
  return typeof value === 'string' && TOOL_TERMINATION_REASON_SET.has(value)
}

export function isToolExitCode(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255
}

export interface ToolFailureClassification {
  errorClass: ToolFailureErrorClass
  failureKind: ToolFailureKind
}

function kindForClass(errorClass: ToolFailureErrorClass): ToolFailureKind {
  if (errorClass === 'timeout') return 'timeout'
  if (errorClass === 'cancelled') return 'cancelled'
  if (
    errorClass === 'command_not_found' ||
    errorClass === 'not_executable' ||
    errorClass === 'process_exit'
  )
    return 'process_exit'
  if (
    errorClass === 'rate_limited' ||
    errorClass === 'service_unavailable' ||
    errorClass === 'network_error'
  )
    return 'external'
  if (errorClass === 'other' || errorClass === 'empty_output') return 'unknown'
  return 'tool_error'
}

const BASH_NONZERO_EXIT_RE =
  /(?:exit\s+code|exit_code|exited\s+with(?:\s+code)?|exit\s*=)\s*:?\s*(\d{1,3})\b/i

function extractNonZeroBashExitCode(text: string): number | null {
  const match = BASH_NONZERO_EXIT_RE.exec(text)
  if (!match) return null
  const code = Number(match[1])
  return Number.isInteger(code) && code >= 1 && code <= 255 ? code : null
}

function classifyToolFailureText(value: string | undefined): ToolFailureErrorClass {
  if (!value?.trim()) return 'empty_output'
  if (
    /^tool_failed:empty_output$/i.test(value.trim()) ||
    /^TaskOutput: empty failed output task_id=\S+ engine=(cursor|grok) status=\S+$/i.test(value)
  ) {
    return 'empty_output'
  }
  if (
    /^No task found with ID: /i.test(value) ||
    /task (id )?(not found|does not exist)|unknown task/i.test(value) ||
    /oc_bash:\s*未找到任务/i.test(value) ||
    /<retrieval_status>not_found<\/retrieval_status>/i.test(value) ||
    /^tool_failed:task_not_found$/i.test(value.trim())
  ) {
    return 'task_not_found'
  }
  if (
    /task (already )?(killed|exited|gone)\b/i.test(value) ||
    /^task \S+ already (completed|failed|killed|error)\b/i.test(value) ||
    /<retrieval_status>already_terminal<\/retrieval_status>/i.test(value) ||
    /^tool_failed:task_dead$/i.test(value.trim())
  ) {
    return 'task_dead'
  }
  const text = value.toLowerCase()
  if (
    /unknown skill|skill(?:_view)?\s*(?:draft\s*)?(?:subfile\s*)?not found|skill_view.*(?:未找到|不存在)|(?:未找到|找不到).*(?:skill|技能)|^tool_failed:skill_not_found$/.test(
      text,
    )
  ) {
    return 'unknown_skill'
  }
  if (
    /command not found|not recognized as (?:an internal|a) command|找不到\s*rg|^tool_failed:(?:command_not_found|bash_exit_code:127)$/.test(
      text,
    )
  ) {
    return 'command_not_found'
  }
  if (/cannot execute|not executable|^tool_failed:(?:not_executable|bash_exit_code:126)$/.test(text)) {
    return 'not_executable'
  }
  if (
    /old_string.*not found|string to replace.*not found|file (?:was|has been) modified|file has not been read yet|^tool_failed:(?:edit_conflict|edit_file_unread)$/.test(
      text,
    )
  ) {
    return 'edit_conflict'
  }
  if (
    /\benoent\b|no such file or directory|cannot find (?:the )?(?:file|path)|file does not exist|path does not exist|directory does not exist|文件不存在|路径不存在|目录不存在|^tool_failed:file_not_found$/.test(
      text,
    )
  ) {
    return 'file_not_found'
  }
  if (/\beacces\b|permission denied|operation not permitted|^tool_failed:permission_denied$/.test(text)) {
    return 'permission_denied'
  }
  if (
    /timed? out|timeout|deadline exceeded|<retrieval_status>timeout<\/retrieval_status>|^tool_failed:timeout$/.test(
      text,
    )
  )
    return 'timeout'
  if (/\babort(?:ed)?\b|cancelled|canceled|^tool_failed:cancelled$/.test(text)) return 'cancelled'
  if (
    /too many requests|rate.?limit|\bhttp\s*429\b|\bstatus\s*429\b|capacity_queue_full|委派队列已满|^tool_failed:(?:rate_limited|delegate_queue_full)$/.test(
      text,
    )
  ) {
    return 'rate_limited'
  }
  if (
    /service unavailable|bad gateway|\bhttp\s*50[23]\b|\bstatus\s*50[23]\b|model_catalog_unavailable|^tool_failed:(?:service_unavailable|model_catalog_unavailable)$/.test(
      text,
    )
  ) {
    return 'service_unavailable'
  }
  if (
    /\beconn(?:refused|reset|aborted)\b|\benotfound\b|network error|fetch failed|socket hang up|\bdns\b|^tool_failed:network_error$/.test(
      text,
    )
  ) {
    return 'network_error'
  }
  if (
    /validation|invalid (?:input|argument|request)|schema error|bad request|expectedversion\s*(?:必填|缺失|is required)|(?:^|[\s:：])id\s*(?:必填|缺失)|projectid.*必填|body\s*必填|没有要修改的字段|编号由服务端生成|不能为空|无效的\s*(?:action|lifecycle_class)|不能同时传入|不能指定\s*action|不能修改\s*lifecycle_class|delegate_model_family_not_allowed|delegate_model_unknown|delegate_codex_unsupported|model_not_available|不能把任务委派给自己|cursor mcp 已不再提供 delegate_task|goal required|缺少\s*goal|agentid\s*(?:必须是字符串|只能是平台成员)|model\s*(?:必须是字符串|无效)|tasks\s*必填|delegate_tasks\s*单次最多|no such tool available|not been discovered yet|deferred tool.*not (?:loaded|discovered)|regex parse error|error parsing glob|invalid regex|^tool_failed:(?:validation_error|taskboard_(?:(?:read|update|create|approve|comment|list)_)?validation_400|taskboard_missing_(?:expected_version|id)|skill_validation_400|mcp_validation_400|delegate_(?:model_family_not_allowed|model_invalid|self_not_allowed|unsupported|validation_400)|tool_not_available|grep_invalid_pattern)$/.test(
      text,
    )
  ) {
    return 'validation_error'
  }
  if (/^tool_failed:mcp_spawn_error$|oc_(?:grep|glob|bash|read|find|tree):\s*启动失败/.test(text)) {
    return 'process_exit'
  }
  if (/^tool_failed:bash_exit_code:(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/.test(text)) {
    return 'process_exit'
  }
  const bashExitCode = extractNonZeroBashExitCode(text)
  if (bashExitCode === 127) return 'command_not_found'
  if (bashExitCode === 126) return 'not_executable'
  if (bashExitCode !== null) return 'process_exit'
  return 'other'
}

/**
 * Single privacy-safe failure classifier. Engine-authored termination metadata
 * fixes the failure kind; bounded text heuristics only refine the error class
 * where the engine supplies no more specific class. Callers must leave
 * structured fields undefined when their engine does not expose them.
 */
export function classifyToolFailure(input: {
  outputPreview?: string
  exitCode?: number
  terminationReason?: ToolTerminationReason
  envelope?: ToolErrorEnvelope
}): ToolFailureClassification {
  if (input.terminationReason === 'timeout') {
    return { errorClass: 'timeout', failureKind: 'timeout' }
  }
  if (input.terminationReason === 'cancelled') {
    return { errorClass: 'cancelled', failureKind: 'cancelled' }
  }
  if (input.terminationReason === 'signal') {
    return { errorClass: 'process_exit', failureKind: 'process_exit' }
  }
  if (isToolExitCode(input.exitCode) && input.exitCode !== 0) {
    if (input.exitCode === 127) {
      return { errorClass: 'command_not_found', failureKind: 'process_exit' }
    }
    if (input.exitCode === 126) {
      return { errorClass: 'not_executable', failureKind: 'process_exit' }
    }
    return { errorClass: 'process_exit', failureKind: 'process_exit' }
  }
  const structuredEnvelope = input.envelope ?? tryParseToolErrorEnvelope(input.outputPreview)
  const errorClass = structuredEnvelope
    ? structuredEnvelope.errorClass
    : classifyToolFailureText(input.outputPreview)
  if (input.terminationReason === 'exit_code') {
    return { errorClass: 'process_exit', failureKind: 'process_exit' }
  }
  if (errorClass === 'empty_output') {
    return { errorClass: 'empty_output', failureKind: 'unknown' }
  }
  if (input.terminationReason === 'tool_error') {
    return { errorClass, failureKind: 'tool_error' }
  }
  if (input.terminationReason === 'unknown') {
    return { errorClass, failureKind: 'unknown' }
  }
  return { errorClass, failureKind: kindForClass(errorClass) }
}

/**
 * Reduce a raw tool error to a bounded, non-sensitive operational category.
 * Callers may hash the raw preview for exact grouping. Persist only the
 * allowlist short template or sentinel from `sanitizeToolFailureErrorMsg`.
 */
export function classifyToolFailureError(value: string | undefined): ToolFailureErrorClass {
  return classifyToolFailure({ outputPreview: value }).errorClass
}

export const TOOL_FAILURE_ERROR_MSG_MAX_CODE_POINTS = 240
export const TOOL_FAILURE_TRUNCATION_MARK = '…[truncated]'
export const TOOL_FAILED_EMPTY_SENTINEL = 'tool_failed:empty_output'
export const TOOL_FAILED_REDACTED_SENTINEL = 'tool_failed:redacted_output'

export type RedactedReason = 'empty' | 'unmatched_template' | 'secret_pattern' | 'sanitize_uncertain'

export const REDACTED_REASONS = [
  'empty',
  'unmatched_template',
  'secret_pattern',
  'sanitize_uncertain',
] as const

export function isRedactedReason(value: unknown): value is RedactedReason {
  return typeof value === 'string' && (REDACTED_REASONS as readonly string[]).includes(value)
}

export function codePointLength(value: string): number {
  return Array.from(value).length
}

export function truncateCodePoints(value: string, max = TOOL_FAILURE_ERROR_MSG_MAX_CODE_POINTS): string {
  const cps = Array.from(value)
  if (cps.length <= max) return value
  const mark = Array.from(TOOL_FAILURE_TRUNCATION_MARK)
  const keep = Math.max(0, max - mark.length)
  return cps.slice(0, keep).join('') + TOOL_FAILURE_TRUNCATION_MARK
}

function stripAnsi(value: string): string {
  return value
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, '')
}

const SECRET_RULES: Array<{ re: RegExp; replace: string | ((match: string, ...args: string[]) => string) }> = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/i, replace: '[redacted]' },
  { re: /-----BEGIN [A-Z ]+-----[\s\S]*$/i, replace: '[redacted]' },
  { re: /Authorization:\s+\S+(?:\s+\S+)*/i, replace: 'Authorization:[redacted]' },
  { re: /\bbearer\s+\S+/gi, replace: '[redacted]' },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: '[redacted]' },
  { re: /github_pat_[A-Za-z0-9_]{20,}/g, replace: '[redacted]' },
  { re: /ghp_[A-Za-z0-9]{20,}/g, replace: '[redacted]' },
  { re: /sk-[A-Za-z0-9._-]{8,}/g, replace: '[redacted]' },
  { re: /xai-[A-Za-z0-9._-]{8,}/g, replace: '[redacted]' },
  { re: /xox[baprs]-[A-Za-z0-9-]{10,}/g, replace: '[redacted]' },
  { re: /AKIA[A-Z0-9]{16}/g, replace: '[redacted]' },
  { re: /postgres(?:ql)?:\/\/\S+/gi, replace: '[redacted]' },
  {
    re: /(password|secret|api[_-]?key|token)\s*[:=]\s*\S+/gi,
    replace: (_match, name: string) => `${name}=[redacted]`,
  },
]

const HOME_PATH_RE = /\/home\/[^/\s]+/g

/**
 * Closed allowlist of privacy-safe constant `tool_failed:*` sentinels.
 * Must stay strictly in sync with `agent_audit_privacy_guard()` in
 * `packages/commercial/src/db/migrations/0360_agent_audit_privacy_guard_sentinels.sql`.
 * Never widen to an open format regex, which would allow arbitrary identifiers
 * such as `tool_failed:other:customer_12345` to bypass audit redaction.
 */
export const ALLOWED_TOOL_FAILURE_SENTINELS = [
  TOOL_FAILED_EMPTY_SENTINEL,
  TOOL_FAILED_REDACTED_SENTINEL,
  'tool_failed:taskboard_read_not_found',
  'tool_failed:taskboard_read_version_conflict_409',
  'tool_failed:taskboard_read_forbidden',
  'tool_failed:taskboard_read_validation_400',
  'tool_failed:taskboard_read_generic',
  'tool_failed:taskboard_update_not_found',
  'tool_failed:taskboard_update_version_conflict_409',
  'tool_failed:taskboard_update_forbidden',
  'tool_failed:taskboard_update_validation_400',
  'tool_failed:taskboard_update_generic',
  'tool_failed:taskboard_create_not_found',
  'tool_failed:taskboard_create_version_conflict_409',
  'tool_failed:taskboard_create_forbidden',
  'tool_failed:taskboard_create_validation_400',
  'tool_failed:taskboard_create_generic',
  'tool_failed:taskboard_approve_not_found',
  'tool_failed:taskboard_approve_version_conflict_409',
  'tool_failed:taskboard_approve_forbidden',
  'tool_failed:taskboard_approve_validation_400',
  'tool_failed:taskboard_approve_generic',
  'tool_failed:taskboard_comment_not_found',
  'tool_failed:taskboard_comment_version_conflict_409',
  'tool_failed:taskboard_comment_forbidden',
  'tool_failed:taskboard_comment_validation_400',
  'tool_failed:taskboard_comment_generic',
  'tool_failed:taskboard_list_not_found',
  'tool_failed:taskboard_list_version_conflict_409',
  'tool_failed:taskboard_list_forbidden',
  'tool_failed:taskboard_list_validation_400',
  'tool_failed:taskboard_list_generic',
  'tool_failed:taskboard_version_conflict_409',
  'tool_failed:taskboard_missing_expected_version',
  'tool_failed:taskboard_missing_id',
  'tool_failed:taskboard_validation_400',
  'tool_failed:skill_not_found',
  'tool_failed:skill_validation_400',
  'tool_failed:container_path_mismatch',
  'tool_failed:delegate_model_family_not_allowed',
  'tool_failed:delegate_model_invalid',
  'tool_failed:model_catalog_unavailable',
  'tool_failed:delegate_self_not_allowed',
  'tool_failed:delegate_unsupported',
  'tool_failed:delegate_queue_full',
  'tool_failed:delegate_validation_400',
  'tool_failed:tool_not_available',
  'tool_failed:mcp_validation_400',
  'tool_failed:mcp_spawn_error',
  'tool_failed:task_not_found',
  'tool_failed:task_dead',
  'tool_failed:grep_invalid_pattern',
  'tool_failed:grep_no_matches',
  'tool_failed:file_not_found',
  'tool_failed:file_is_directory',
  'tool_failed:file_not_a_directory',
  'tool_failed:edit_file_unread',
  'tool_failed:edit_conflict',
  'tool_failed:command_not_found',
  'tool_failed:not_executable',
  'tool_failed:permission_denied',
  'tool_failed:timeout',
  'tool_failed:cancelled',
  'tool_failed:rate_limited',
  'tool_failed:service_unavailable',
  'tool_failed:network_error',
  'tool_failed:validation_error',
] as const

const ALLOWED_TOOL_FAILURE_SENTINEL_SET = new Set<string>(ALLOWED_TOOL_FAILURE_SENTINELS)

export const BASH_EXIT_CODE_SENTINEL_RE =
  /^tool_failed:bash_exit_code:(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/

export function isAllowedToolFailureSentinel(text: string): boolean {
  return ALLOWED_TOOL_FAILURE_SENTINEL_SET.has(text) || BASH_EXIT_CODE_SENTINEL_RE.test(text)
}

/**
 * Normalize recognized English/system error templates to closed constant
 * sentinels so free-text details (emails, customer identifiers, file paths)
 * are never persisted verbatim.
 */
const ALLOWED_TEMPLATE_SENTINELS: ReadonlyArray<{ readonly re: RegExp; readonly sentinel: string }> = [
  { re: /unknown skill/i, sentinel: 'tool_failed:skill_not_found' },
  { re: /command not found|not recognized as (?:an internal|a) command/i, sentinel: 'tool_failed:command_not_found' },
  { re: /cannot execute|not executable/i, sentinel: 'tool_failed:not_executable' },
  { re: /old_string.*not found|string to replace.*not found|file (?:was|has been) modified/i, sentinel: 'tool_failed:edit_conflict' },
  { re: /\benoent\b|no such file or directory|cannot find (?:the )?(?:file|path)/i, sentinel: 'tool_failed:file_not_found' },
  { re: /\beacces\b|permission denied|operation not permitted/i, sentinel: 'tool_failed:permission_denied' },
  { re: /timed? out|timeout|deadline exceeded|<retrieval_status>timeout<\/retrieval_status>/i, sentinel: 'tool_failed:timeout' },
  { re: /\babort(?:ed)?\b|cancelled|canceled/i, sentinel: 'tool_failed:cancelled' },
  { re: /too many requests|rate.?limit|\bhttp\s*429\b|\bstatus\s*429\b/i, sentinel: 'tool_failed:rate_limited' },
  { re: /service unavailable|bad gateway|\bhttp\s*50[23]\b|\bstatus\s*50[23]\b/i, sentinel: 'tool_failed:service_unavailable' },
  { re: /\beconn(?:refused|reset|aborted)\b|\benotfound\b|network error|fetch failed|socket hang up|\bdns\b/i, sentinel: 'tool_failed:network_error' },
  { re: /validation|invalid (?:input|argument|request)|schema error|bad request/i, sentinel: 'tool_failed:validation_error' },
  { re: /^No task found with ID: \S+|<retrieval_status>not_found<\/retrieval_status>/i, sentinel: 'tool_failed:task_not_found' },
  { re: /^task \S+ already (?:completed|failed|killed|error)\b|<retrieval_status>already_terminal<\/retrieval_status>/i, sentinel: 'tool_failed:task_dead' },
  { re: /^TaskOutput: empty failed output task_id=\S+ engine=(cursor|grok) status=\S+$/i, sentinel: 'tool_failed:empty_output' },
]

function detectSecretBeforeRedaction(text: string): boolean {
  return SECRET_RULES.some((rule) => {
    rule.re.lastIndex = 0
    return rule.re.test(text)
  })
}

function applyOrderedRedaction(text: string): string {
  let next = text
  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0
    next = next.replace(rule.re, rule.replace as (substring: string, ...args: string[]) => string)
  }
  return next.replace(HOME_PATH_RE, '/home/[user]')
}

function stillLooksSecret(text: string): boolean {
  return (
    /BEGIN /i.test(text) ||
    /bearer /i.test(text) ||
    /sk-/.test(text) ||
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/.test(text) ||
    /[A-Za-z0-9+/=]{40,}/.test(text)
  )
}

function matchAllowedTemplateSentinel(text: string): string | null {
  for (const rule of ALLOWED_TEMPLATE_SENTINELS) {
    if (rule.re.test(text)) return rule.sentinel
  }
  return null
}

const TASKBOARD_OP_RULES: ReadonlyArray<{ readonly re: RegExp; readonly op: string }> = [
  { re: /读取任务单失败/, op: 'taskboard_read' },
  { re: /更新任务单失败/, op: 'taskboard_update' },
  { re: /创建任务单失败/, op: 'taskboard_create' },
  { re: /批准任务单失败/, op: 'taskboard_approve' },
  { re: /评论任务单失败|写评论失败/, op: 'taskboard_comment' },
  { re: /列出任务单失败/, op: 'taskboard_list' },
]

function classifyTaskboardFailureReason(text: string): string {
  if (/\b404\b|not[_\s]?found|不存在|未找到/i.test(text)) return 'not_found'
  if (/\b409\b|version[_\s]?conflict|版本冲突/i.test(text)) return 'version_conflict_409'
  if (/\b403\b|forbidden|actor_denied|transition_denied|无权|禁止|不允许/i.test(text)) {
    return 'forbidden'
  }
  if (/\b400\b|validation|invalid\b|bad request|必填|非法/i.test(text)) return 'validation_400'
  return 'generic'
}

/**
 * Normalize deterministic, high-frequency Chinese MCP/Taskboard/Skill errors into
 * constant privacy-safe sentinels (zero user/ticket text persisted).
 */
function matchPreAllowlistSentinel(text: string): string | null {
  for (const rule of TASKBOARD_OP_RULES) {
    if (rule.re.test(text)) {
      return `tool_failed:${rule.op}_${classifyTaskboardFailureReason(text)}`
    }
  }
  if (/版本冲突\s*\(409\)/.test(text)) return 'tool_failed:taskboard_version_conflict_409'
  if (/expectedVersion\s*(?:必填|is required|缺失|必须是整数)/i.test(text)) {
    return 'tool_failed:taskboard_missing_expected_version'
  }
  if (/(?:^|[\s:：])id\s*(?:必填|is required|缺失)/i.test(text)) {
    return 'tool_failed:taskboard_missing_id'
  }
  if (/projectId.*必填|body\s*必填|没有要修改的字段|编号由服务端生成/i.test(text)) {
    return 'tool_failed:taskboard_validation_400'
  }
  if (
    /skill(?:_view)?\s*(?:draft\s*)?(?:subfile\s*)?not found|skill_view.*(?:未找到|不存在)|(?:未找到|找不到).*(?:skill|技能)/i.test(
      text,
    )
  ) {
    return 'tool_failed:skill_not_found'
  }
  if (/skill name required|query required/i.test(text)) {
    return 'tool_failed:skill_validation_400'
  }
  if (/容器内仓库路径为\s*\/opt\/openclaude|非法路径穿越|路径安全校验失败/i.test(text)) {
    return 'tool_failed:container_path_mismatch'
  }
  if (/DELEGATE_MODEL_FAMILY_NOT_ALLOWED/i.test(text)) {
    return 'tool_failed:delegate_model_family_not_allowed'
  }
  if (/DELEGATE_MODEL_UNKNOWN|DELEGATE_CODEX_UNSUPPORTED|MODEL_NOT_AVAILABLE/i.test(text)) {
    return 'tool_failed:delegate_model_invalid'
  }
  if (/MODEL_CATALOG_UNAVAILABLE/i.test(text)) {
    return 'tool_failed:model_catalog_unavailable'
  }
  if (/不能把任务委派给自己/.test(text)) {
    return 'tool_failed:delegate_self_not_allowed'
  }
  if (/Cursor MCP 已不再提供 delegate_task|delegate_task.*不支持|不支持.*delegate_task/i.test(text)) {
    return 'tool_failed:delegate_unsupported'
  }
  if (/capacity_queue_full|委派队列已满/i.test(text)) {
    return 'tool_failed:delegate_queue_full'
  }
  if (
    /goal required|缺少\s*goal|agentId\s*(?:必须是字符串|只能是平台成员)|model\s*(?:必须是字符串|无效)|tasks\s*必填|delegate_tasks\s*单次最多/i.test(
      text,
    )
  ) {
    return 'tool_failed:delegate_validation_400'
  }
  if (/no such tool available|not been discovered yet|deferred tool.*not (?:loaded|discovered)/i.test(text)) {
    return 'tool_failed:tool_not_available'
  }
  if (
    /oc_(?:grep|glob|bash|read|find|tree):.*(?:不能为空|无效的\s*(?:action|lifecycle_class)|不能同时传入|不能指定\s*action|不能修改\s*lifecycle_class|并发上限|正在等待中)/i.test(
      text,
    )
  ) {
    return 'tool_failed:mcp_validation_400'
  }
  if (/oc_(?:grep|glob|bash|read|find|tree):\s*启动失败/i.test(text)) {
    return 'tool_failed:mcp_spawn_error'
  }
  if (/oc_bash:\s*未找到任务/i.test(text)) {
    return 'tool_failed:task_not_found'
  }
  if (
    /regex parse error|error parsing glob|invalid regex|unclosed (?:group|character class)|(?:oc_grep|rg):.*(?:regex parse|error parsing glob|unrecognized flag|unexpected argument)/i.test(
      text,
    )
  ) {
    return 'tool_failed:grep_invalid_pattern'
  }
  return null
}

/**
 * Fallback sentinels for high-frequency file/directory/process errors that do not
 * match the verbatim English allowlist templates (OCV5-925).
 */
function matchFallbackFailureSentinel(text: string): string | null {
  if (/file does not exist|path does not exist|directory does not exist|文件不存在|路径不存在|目录不存在/i.test(text)) {
    return 'tool_failed:file_not_found'
  }
  if (/\beisdir\b|illegal operation on a directory|\bis a directory\b|目标不是常规文件/i.test(text)) {
    return 'tool_failed:file_is_directory'
  }
  if (/\benotdir\b|\bnot a directory\b/i.test(text)) {
    return 'tool_failed:file_not_a_directory'
  }
  if (/file has not been read yet/i.test(text)) {
    return 'tool_failed:edit_file_unread'
  }
  if (/找不到\s*rg/i.test(text)) {
    return 'tool_failed:command_not_found'
  }
  if (/^(?:(?:oc_(?:grep|glob)|rg):\s*)?(?:no matches|未找到匹配)(?:\s|$)/i.test(text)) {
    return 'tool_failed:grep_no_matches'
  }
  const code = extractNonZeroBashExitCode(text)
  if (code !== null) {
    return `tool_failed:bash_exit_code:${code}`
  }
  return null
}

export function synthesizeEmptyFailedToolPreview(args: {
  toolName: string
  engine: 'cursor' | 'grok'
  taskId?: string
  status?: string
}): string {
  if (args.toolName === 'TaskOutput') {
    const taskId = args.taskId?.trim() || 'unknown'
    const status = args.status?.trim() || 'failed'
    return `TaskOutput: empty failed output task_id=${taskId} engine=${args.engine} status=${status}`
  }
  return TOOL_FAILED_EMPTY_SENTINEL
}

const ENVELOPE_CLASS_TO_SENTINEL: Readonly<Partial<Record<ToolFailureErrorClass, string>>> = {
  unknown_skill: 'tool_failed:skill_not_found',
  command_not_found: 'tool_failed:command_not_found',
  not_executable: 'tool_failed:not_executable',
  file_not_found: 'tool_failed:file_not_found',
  permission_denied: 'tool_failed:permission_denied',
  edit_conflict: 'tool_failed:edit_conflict',
  timeout: 'tool_failed:timeout',
  cancelled: 'tool_failed:cancelled',
  validation_error: 'tool_failed:validation_error',
  rate_limited: 'tool_failed:rate_limited',
  service_unavailable: 'tool_failed:service_unavailable',
  network_error: 'tool_failed:network_error',
  task_not_found: 'tool_failed:task_not_found',
  task_dead: 'tool_failed:task_dead',
  empty_output: TOOL_FAILED_EMPTY_SENTINEL,
}

/**
 * Map a structured `ToolErrorEnvelope` directly to a closed, privacy-safe sentinel
 * in `ALLOWED_TOOL_FAILURE_SENTINELS` before falling back to multi-language regexes.
 */
function resolveEnvelopeSentinel(envelope: ToolErrorEnvelope): string | null {
  const normalizedCode = envelope.code.trim().toLowerCase().replace(/^tool_failed:/, '')
  const directSentinel = `tool_failed:${normalizedCode}`
  if (isAllowedToolFailureSentinel(directSentinel)) {
    return directSentinel
  }
  const byClass = ENVELOPE_CLASS_TO_SENTINEL[envelope.errorClass]
  return byClass && isAllowedToolFailureSentinel(byClass) ? byClass : null
}

export function sanitizeToolFailureErrorMsg(
  raw: string | undefined,
  opts?: { exitCode?: number; envelope?: ToolErrorEnvelope },
): {
  errorMsg: string
  redactedReason?: RedactedReason
} {
  try {
    const nonZeroExitCode =
      opts?.exitCode !== undefined && isToolExitCode(opts.exitCode) && opts.exitCode !== 0
        ? opts.exitCode
        : undefined
    if (!raw || !raw.trim()) {
      if (opts?.envelope) {
        const envSentinel = resolveEnvelopeSentinel(opts.envelope)
        if (envSentinel) return { errorMsg: envSentinel }
      }
      if (nonZeroExitCode !== undefined) {
        return { errorMsg: `tool_failed:bash_exit_code:${nonZeroExitCode}` }
      }
      return { errorMsg: TOOL_FAILED_EMPTY_SENTINEL, redactedReason: 'empty' }
    }
    let text = stripAnsi(raw).replace(/\s+/g, ' ').trim()
    const hadSecret = detectSecretBeforeRedaction(text)
    text = applyOrderedRedaction(text)
    if (hadSecret || stillLooksSecret(text)) {
      return { errorMsg: TOOL_FAILED_REDACTED_SENTINEL, redactedReason: 'secret_pattern' }
    }
    const structuredEnvelope = opts?.envelope ?? tryParseToolErrorEnvelope(text)
    if (structuredEnvelope) {
      const envSentinel = resolveEnvelopeSentinel(structuredEnvelope)
      if (envSentinel) {
        return { errorMsg: envSentinel }
      }
    }
    if (text === 'command not found') {
      return { errorMsg: 'command not found' }
    }
    if (/^tool_failed:/i.test(text)) {
      return isAllowedToolFailureSentinel(text)
        ? { errorMsg: text }
        : { errorMsg: TOOL_FAILED_REDACTED_SENTINEL, redactedReason: 'unmatched_template' }
    }
    const preSentinel = matchPreAllowlistSentinel(text)
    if (preSentinel) {
      return { errorMsg: preSentinel }
    }
    const templateSentinel = matchAllowedTemplateSentinel(text)
    if (templateSentinel) {
      return { errorMsg: templateSentinel }
    }
    const fallbackSentinel = matchFallbackFailureSentinel(text)
    if (fallbackSentinel) {
      return { errorMsg: fallbackSentinel }
    }
    if (nonZeroExitCode !== undefined) {
      return { errorMsg: `tool_failed:bash_exit_code:${nonZeroExitCode}` }
    }
    return {
      errorMsg: TOOL_FAILED_REDACTED_SENTINEL,
      redactedReason: 'unmatched_template',
    }
  } catch {
    return { errorMsg: TOOL_FAILED_REDACTED_SENTINEL, redactedReason: 'sanitize_uncertain' }
  }
}
