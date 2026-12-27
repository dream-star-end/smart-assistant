// The session and recovery paths share one rejection transition and one
// error class. A failed running claim can never advance to model submission.
import { casTurnDispatchState, type TurnDispatchInboxRow } from '@openclaude/storage'
import { extractTurnFailureCode } from '../contracts/dispatchFailureCode.js'
import { createLogger } from '../logger.js'

const log = createLogger({ module: 'turnDispatchInbox' })

export interface LogicalKey {
  userId: string
  sessionId: string
  clientMessageId: string
}

/** 异常出口:queued → rejected(not_accepted)。 */
export function inboxReject(
  key: LogicalKey,
  now?: number,
  userFailureCode?: unknown,
): Promise<TurnDispatchInboxRow | null> {
  const normalized = extractTurnFailureCode(userFailureCode)
  return casTurnDispatchState({
    ...key,
    fromStates: ['queued'],
    toState: 'rejected',
    outcome: 'not_accepted',
    ...(now !== undefined ? { now } : {}),
    ...(normalized ? { userFailureCode: normalized } : {}),
  })
}

/**
 * B3 fail-closed 终局错误:queued→running CAS 未确认(返回 null / 抛异常)时抛出。
 * 语义 = 本 turn 未被容器接受执行(not_accepted);调用方(runOneTurnWithRetry)据此**在调用
 * 模型前中断**,经既有失败路径把用户可见错误投影出去,绝不继续跑出真 tape。
 */
export class TurnDispatchNotAcceptedError extends Error {
  readonly dispatchId: string
  constructor(dispatchId: string, message: string) {
    super(message)
    this.name = 'TurnDispatchNotAcceptedError'
    this.dispatchId = dispatchId
  }
}

/**
 * B3:running CAS 未确认 → CAS inbox → rejected(not_accepted)+ 抛 TurnDispatchNotAcceptedError。
 *
 * 铁律:**先落 durable rejected 墓碑(negative proof)再抛**,不留孤儿。reject 写入本身失败
 * (DB 异常)→ error log,行仍 queued,由 boot/周期 recovery(queued→rejected)兜底收敛;
 * 无论 reject 是否落地,**必抛**以阻断模型调用(不抛=继续跑出真 tape=rejected 与真 tape 双终态)。
 */
export async function failClosedOnRunningCasMiss(input: {
  userId: string
  sessionId: string
  clientMessageId: string
  dispatchId: string
  cause?: unknown
  now?: number
}): Promise<never> {
  const key: LogicalKey = {
    userId: input.userId,
    sessionId: input.sessionId,
    clientMessageId: input.clientMessageId,
  }
  const rejectFailureInput = input.cause ?? 'DURABLE_DISPATCH_UNAVAILABLE'
  try {
    const rejected = await inboxReject(key, input.now, rejectFailureInput)
    if (!rejected) {
      // CAS 落空:行已非 queued(并发 boot recovery / 已终态)或行缺失。不能保证 rejected 落地,
      // 但仍必须抛错阻断模型调用;周期 recovery 会收敛任何残留 queued 行。
      log.error('turn dispatch running CAS miss: rejected tombstone CAS did not apply', {
        dispatchId: input.dispatchId,
      })
    } else {
      log.warn('turn dispatch running CAS miss: rejected tombstone written', {
        dispatchId: input.dispatchId,
        sessionId: input.sessionId,
        reason: 'running_cas_miss',
        ...(rejected.userFailureCode ? { userFailureCode: rejected.userFailureCode } : {}),
      })
    }
  } catch (err) {
    log.error(
      'turn dispatch running CAS miss: rejected tombstone write failed (leaving to recovery)',
      { dispatchId: input.dispatchId },
      err,
    )
  }
  throw new TurnDispatchNotAcceptedError(
    input.dispatchId,
    '任务受理后未能进入执行(内部状态未确认),本轮未执行,请重试。',
  )
}
