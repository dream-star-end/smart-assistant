/**
 * Taskboard MCP ticket enums and alias normalizers (OCV5-910).
 *
 * Kept in lockstep with `packages/gateway/src/taskboard/domain.ts` (asserted in
 * `__tests__/taskboardMcp.test.ts`) so MCP tool schemas and `/api/board`
 * validation share identical canonical enums and alias behavior without
 * cross-package runtime coupling.
 */

export const TASKBOARD_TICKET_TYPES = ['bug', 'feature', 'spike', 'chore'] as const
export type TaskboardTicketType = (typeof TASKBOARD_TICKET_TYPES)[number]

export const TASKBOARD_TICKET_STATUSES = [
  'backlog',
  'ready',
  'running',
  'waiting_human',
  'blocked',
  'done',
  'canceled',
] as const
export type TaskboardTicketStatus = (typeof TASKBOARD_TICKET_STATUSES)[number]

export const TASKBOARD_TICKET_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const
export type TaskboardTicketPriority = (typeof TASKBOARD_TICKET_PRIORITIES)[number]

export const TASKBOARD_TICKET_SEVERITIES = ['critical', 'major', 'minor', 'trivial'] as const
export type TaskboardTicketSeverity = (typeof TASKBOARD_TICKET_SEVERITIES)[number]

export const TASKBOARD_STATUS_ALIASES: Readonly<Record<string, TaskboardTicketStatus>> = {
  in_progress: 'running',
  'in-progress': 'running',
  wip: 'running',
  cancelled: 'canceled',
}

export const TASKBOARD_TYPE_ALIASES: Readonly<Record<string, TaskboardTicketType>> = {
  task: 'chore',
}

export type TaskboardEnumResult<T extends string> =
  | { readonly ok: true; readonly value: T; readonly normalizedFrom?: string }
  | { readonly ok: false; readonly raw: string; readonly allowed: readonly T[]; readonly message: string }

export type TaskboardEnumCsvResult<T extends string> =
  | { readonly ok: true; readonly values: T[] }
  | { readonly ok: false; readonly raw: string; readonly allowed: readonly T[]; readonly message: string }

function resolveEnum<T extends string>(
  raw: string,
  field: string,
  allowed: readonly T[],
  opts: {
    readonly transform: 'lower' | 'upper'
    readonly aliases?: Readonly<Record<string, T>>
    readonly aliasHint?: string
  },
): TaskboardEnumResult<T> {
  const trimmed = raw.trim()
  const key = opts.transform === 'upper' ? trimmed.toUpperCase() : trimmed.toLowerCase()
  if ((allowed as readonly string[]).includes(key)) {
    const value = key as T
    return trimmed !== value ? { ok: true, value, normalizedFrom: trimmed } : { ok: true, value }
  }
  const alias = opts.aliases?.[key]
  if (alias) return { ok: true, value: alias, normalizedFrom: trimmed }
  const hint = opts.aliasHint ? ` (${opts.aliasHint})` : ''
  return {
    ok: false,
    raw: trimmed,
    allowed,
    message: `invalid ${field}: "${trimmed}". Allowed values: ${allowed.join(', ')}${hint}`,
  }
}

export function normalizeTaskboardStatus(raw: string): TaskboardEnumResult<TaskboardTicketStatus> {
  return resolveEnum(raw, 'status', TASKBOARD_TICKET_STATUSES, {
    transform: 'lower',
    aliases: TASKBOARD_STATUS_ALIASES,
    aliasHint: 'aliases: in_progress/in-progress/wip -> running, cancelled -> canceled',
  })
}

export function normalizeTaskboardType(raw: string): TaskboardEnumResult<TaskboardTicketType> {
  return resolveEnum(raw, 'type', TASKBOARD_TICKET_TYPES, {
    transform: 'lower',
    aliases: TASKBOARD_TYPE_ALIASES,
    aliasHint: 'alias: task -> chore',
  })
}

export function normalizeTaskboardPriority(raw: string): TaskboardEnumResult<TaskboardTicketPriority> {
  return resolveEnum(raw, 'priority', TASKBOARD_TICKET_PRIORITIES, { transform: 'upper' })
}

export function normalizeTaskboardSeverity(raw: string): TaskboardEnumResult<TaskboardTicketSeverity> {
  return resolveEnum(raw, 'severity', TASKBOARD_TICKET_SEVERITIES, { transform: 'lower' })
}

function normalizeCsv<T extends string>(
  raw: string,
  normalizeItem: (item: string) => TaskboardEnumResult<T>,
): TaskboardEnumCsvResult<T> {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const values: T[] = []
  const seen = new Set<T>()
  for (const part of parts) {
    const res = normalizeItem(part)
    if (!res.ok) return res
    if (!seen.has(res.value)) {
      seen.add(res.value)
      values.push(res.value)
    }
  }
  return { ok: true, values }
}

export function normalizeTaskboardStatusCsv(raw: string): TaskboardEnumCsvResult<TaskboardTicketStatus> {
  return normalizeCsv(raw, normalizeTaskboardStatus)
}

export function normalizeTaskboardTypeCsv(raw: string): TaskboardEnumCsvResult<TaskboardTicketType> {
  return normalizeCsv(raw, normalizeTaskboardType)
}
