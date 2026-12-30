/**
 * Single source of truth for delegate concurrency caps.
 *
 * Review vs non-review use different effective maxima (one reserved slot).
 * Gateway's resource gate (`_checkDelegateResourceGate`) and the reject copy
 * (`formatDelegateConcurrencyReject`) both read these values via
 * `delegateConcurrencyCap` — do not duplicate the numeric literals in server.ts.
 *
 * Defaults are the exported constants. Call-time env overlays:
 *   OPENCLAUDE_DELEGATE_MAX_CONCURRENT        integer ≥1, else 6
 *   OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS integer ≥0, else 1,
 *     clamped to max−1 so ordinary work always keeps ≥1 slot.
 * Non-integers (including 2.9) fall back; they are not floored.
 */

import { DELEGATE_QUEUE_MAX_WAITERS, MAX_HIDDEN_DELEGATIONS_PER_TURN } from './contracts/delegationQuota.js'
import { delegateCapacitySettings, delegatePerParentLimit, hiddenDelegationLimit } from './settings/sessionPolicy.js'
import { runtimeConfigClient } from './runtimeConfigClient.js'

export const DELEGATE_MAX_CONCURRENT_DELEGATIONS = 6
export const DELEGATE_REVIEW_RESERVED_SLOTS = 1
export const DELEGATE_MAX_PER_PARENT_DEFAULT = 4

function parseDelegateEnvInt(name: keyof ReturnType<typeof delegateCapacitySettings>, min: number, fallback: number): number {
  const hot = runtimeConfigClient.getRuntimeValue(name)
  if (typeof hot === 'number') {
    return Number.isInteger(hot) && hot >= min ? hot : fallback
  }
  if (typeof hot === 'string') {
    const trimmedHot = hot.trim()
    if (trimmedHot) {
      const parsedHot = Number(trimmedHot)
      return Number.isInteger(parsedHot) && parsedHot >= min ? parsedHot : fallback
    }
  }
  const trimmed = delegateCapacitySettings()[name]?.trim()
  if (!trimmed) return fallback
  const raw = Number(trimmed)
  if (!Number.isInteger(raw)) return fallback
  return raw >= min ? raw : fallback
}

export function getDelegateMaxConcurrent(): number {
  return parseDelegateEnvInt(
    'OPENCLAUDE_DELEGATE_MAX_CONCURRENT',
    1,
    DELEGATE_MAX_CONCURRENT_DELEGATIONS,
  )
}

export function getDelegateReviewReservedSlots(): number {
  const max = getDelegateMaxConcurrent()
  const parsed = parseDelegateEnvInt(
    'OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS',
    0,
    DELEGATE_REVIEW_RESERVED_SLOTS,
  )
  return Math.min(parsed, Math.max(0, max - 1))
}

/**
 * P2 债C/3.5 — 单父会话(队长)并行 fan-out 上限。非 review 委派按父分桶计数,
 * 超上限进排队;review 委派豁免此桶(有独立保留槽)。消"一个队长把全局槽占光"。
 * env OPENCLAUDE_DELEGATE_MAX_PER_PARENT 可配(下限 1,取整,否则 DELEGATE_MAX_PER_PARENT_DEFAULT=4,
 * 与单批大小解耦,超出父桶的任务排队等待),调用时读取。
 * 原 Gateway.MAX_CONCURRENT_DELEGATIONS_PER_PARENT 静态 getter,原样搬来(OCV5-533)。
 */
export function getDelegateMaxPerParent(): number {
  const hot = runtimeConfigClient.getRuntimeValue('OPENCLAUDE_DELEGATE_MAX_PER_PARENT')
  if (typeof hot === 'number') {
    return Number.isFinite(hot) && hot >= 1 ? Math.floor(hot) : DELEGATE_MAX_PER_PARENT_DEFAULT
  }
  if (typeof hot === 'string' && hot.trim() !== '') {
    const parsedHot = Number(hot.trim())
    return Number.isFinite(parsedHot) && parsedHot >= 1
      ? Math.floor(parsedHot)
      : DELEGATE_MAX_PER_PARENT_DEFAULT
  }
  const raw = Number(delegatePerParentLimit())
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DELEGATE_MAX_PER_PARENT_DEFAULT
}

export function delegateConcurrencyCap(isReview: boolean): number {
  const max = getDelegateMaxConcurrent()
  return isReview ? max : max - getDelegateReviewReservedSlots()
}

export function formatDelegateConcurrencyReject(args: {
  isReview: boolean
  inUse: number
  perParentInUse?: number
  perParentMax?: number
  waitedS?: number
  queueFull?: boolean
  queueMaxWaiters?: number
}): string {
  const max = delegateConcurrencyCap(args.isReview)
  const role = args.isReview ? 'review' : 'non-review'
  const parts = [`max ${max} ${role}`, `in-use ${args.inUse}/${max}`]
  if (!args.isReview && args.perParentMax != null && args.perParentInUse != null) {
    const full = args.perParentInUse >= args.perParentMax
    parts.push(`per-parent ${args.perParentInUse}/${args.perParentMax}${full ? ' full' : ''}`)
  }
  let msg = `too many concurrent delegations (${parts.join('; ')})`
  if (args.queueFull) {
    const n = args.queueMaxWaiters ?? DELEGATE_QUEUE_MAX_WAITERS
    msg += `; 排队等待者已满(${n} 个)`
  } else if (args.waitedS !== undefined) {
    msg += `; 已等待 ${args.waitedS}s 资源仍紧张,请稍后重试`
  }
  return msg
}

export function resolveHiddenDelegationsPerTurn(): number {
  const hot = runtimeConfigClient.getRuntimeValue('OPENCLAUDE_HIDDEN_DELEGATIONS_PER_TURN')
  if (typeof hot === 'number' && Number.isFinite(hot) && hot >= 1) return Math.floor(hot)
  if (typeof hot === 'string' && hot.trim() !== '') {
    const parsedHot = Number(hot.trim())
    if (Number.isFinite(parsedHot) && parsedHot >= 1) return Math.floor(parsedHot)
  }
  const raw = Number(hiddenDelegationLimit())
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : MAX_HIDDEN_DELEGATIONS_PER_TURN
}
