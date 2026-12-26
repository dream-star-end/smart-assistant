export const REMOTE_NODE_MEMORY_EXHAUSTED = 'REMOTE_NODE_MEMORY_EXHAUSTED'
export const REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED = 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED'
export const REMOTE_LANE_CAPACITY_EXHAUSTED = 'REMOTE_LANE_CAPACITY_EXHAUSTED'

export type RemoteResourceCode = 'REMOTE_NODE_MEMORY_EXHAUSTED' | 'REMOTE_NODE_TASKS_EXHAUSTED'
export type RemoteCapacityCode =
  | typeof REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED
  | typeof REMOTE_LANE_CAPACITY_EXHAUSTED
export type RemoteNodeAdmissionReason =
  | RemoteResourceCode
  | typeof REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED
export type RemoteNodeAdmissionErrorCode = RemoteResourceCode | RemoteCapacityCode

export function isRemoteResourceCode(value: unknown): value is RemoteResourceCode {
  return value === REMOTE_NODE_MEMORY_EXHAUSTED || value === 'REMOTE_NODE_TASKS_EXHAUSTED'
}

export function isRemoteCapacityCode(value: unknown): value is RemoteCapacityCode {
  return (
    value === REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED ||
    value === REMOTE_LANE_CAPACITY_EXHAUSTED
  )
}

export function isRemoteNodeAdmissionErrorCode(
  value: unknown,
): value is RemoteNodeAdmissionErrorCode {
  return isRemoteResourceCode(value) || isRemoteCapacityCode(value)
}

export function nodeMemoryError(
  active: unknown,
  code: RemoteResourceCode = REMOTE_NODE_MEMORY_EXHAUSTED,
): Error & { code: RemoteResourceCode; activeSessions: number } {
  if (!Number.isSafeInteger(active) || Number(active) < 0) {
    throw new Error('REMOTE_MEMORY_FRAME_INVALID')
  }
  const label = code === REMOTE_NODE_MEMORY_EXHAUSTED ? '内存不足' : '进程/线程额度不足'
  return Object.assign(
    new Error(`远端节点${label}，当前底座已有 ${active} 个会话在跑（本次未计费）`),
    { code, activeSessions: Number(active) },
  )
}

export function nodeProfileCapacityError(
  cap?: unknown,
  capDrift?: unknown,
): Error & {
  code: typeof REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED
  cap?: number
  capDrift?: boolean
} {
  const validCap =
    typeof cap === 'number' && Number.isSafeInteger(cap) && cap > 0 ? cap : undefined
  const detail =
    validCap !== undefined
      ? `当前远端执行节点并发槽位已满（上限 ${validCap}），请稍后重试或切换其他模型`
      : '当前远端执行节点并发槽位已满，请稍后重试或切换其他模型'
  const props: {
    code: typeof REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED
    cap?: number
    capDrift?: boolean
  } = {
    code: REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED,
    ...(validCap !== undefined ? { cap: validCap } : {}),
    ...(typeof capDrift === 'boolean' ? { capDrift } : {}),
  }
  return Object.assign(new Error(`${REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED}: ${detail}`), props)
}

export function memoryRejection(
  error: unknown,
): { error: RemoteResourceCode; activeSessions: number } | undefined {
  const e = error as { code?: string; activeSessions?: number } | undefined
  if (
    isRemoteResourceCode(e?.code) &&
    Number.isSafeInteger(e.activeSessions) &&
    Number(e.activeSessions) >= 0
  ) {
    return { error: e.code, activeSessions: e.activeSessions! }
  }
  return undefined
}

export function capacityRejection(
  error: unknown,
): { error: RemoteCapacityCode; cap?: number; capDrift?: boolean } | undefined {
  const e = error as { code?: unknown; message?: unknown; cap?: unknown; capDrift?: unknown } | undefined
  let code: RemoteCapacityCode | undefined
  if (isRemoteCapacityCode(e?.code)) {
    code = e.code
  } else if (typeof e?.message === 'string') {
    if (e.message.includes(REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED)) {
      code = REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED
    } else if (e.message.includes(REMOTE_LANE_CAPACITY_EXHAUSTED)) {
      code = REMOTE_LANE_CAPACITY_EXHAUSTED
    }
  }
  if (!code) return undefined
  const validCap =
    typeof e?.cap === 'number' && Number.isSafeInteger(e.cap) && e.cap > 0 ? e.cap : undefined
  return {
    error: code,
    ...(validCap !== undefined ? { cap: validCap } : {}),
    ...(typeof e?.capDrift === 'boolean' ? { capDrift: e.capDrift } : {}),
  }
}

export function extractRemoteAdmissionErrorCode(
  error: unknown,
): RemoteNodeAdmissionErrorCode | undefined {
  const cap = capacityRejection(error)
  if (cap) return cap.error
  const mem = memoryRejection(error)
  if (mem) return mem.error
  const obj = error as { code?: unknown; message?: unknown } | undefined
  if (isRemoteNodeAdmissionErrorCode(obj?.code)) return obj.code
  const msg = typeof error === 'string' ? error : typeof obj?.message === 'string' ? obj.message : ''
  if (!msg) return undefined
  if (msg.includes(REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED)) {
    return REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED
  }
  if (msg.includes(REMOTE_LANE_CAPACITY_EXHAUSTED)) {
    return REMOTE_LANE_CAPACITY_EXHAUSTED
  }
  if (msg.includes(REMOTE_NODE_MEMORY_EXHAUSTED)) {
    return REMOTE_NODE_MEMORY_EXHAUSTED
  }
  if (msg.includes('REMOTE_NODE_TASKS_EXHAUSTED')) {
    return 'REMOTE_NODE_TASKS_EXHAUSTED'
  }
  return undefined
}
