/** Snapshot projection for both direct notification and restart recovery. */
import {
  isDelegateTerminalState,
  type DelegateParentEngine,
  type JobTerminal,
} from '@openclaude/protocol'
import type { DelegateJobSnapshot } from './delegateJobs.js'
import { parseCronContinuation } from './contracts/cronContinuation.js'
import { boundCallbackResult, RESULT_REF_MAX } from './terminalMarkdown.js'
import { parseParentEngine, resultOkFromSnapshot } from './contracts/callbackPolicy.js'

export function resultRefFromSnapshot(
  job: DelegateJobSnapshot,
  opts?: { sessionKey?: string },
): string | undefined {
  const body = job.result?.body ?? {}
  const output = typeof body.output === 'string' ? body.output : undefined
  const error = typeof body.error === 'string' ? body.error : undefined
  const failed =
    job.state !== 'completed' ||
    job.failureClass != null ||
    body.ok === false ||
    Boolean(error && !output)
  const raw = failed ? job.failureDetail || error || output : output || error
  if (!raw) return undefined
  if (raw.length <= RESULT_REF_MAX) return raw
  const ownerSessionKey =
    opts?.sessionKey || job.callbackOriginSessionKey || job.parentSessionKey || job.sessionKey
  const gated = boundCallbackResult({ jobId: job.id, agentId: job.agentId }, ownerSessionKey, raw)
  return gated.text
}

export function buildJobTerminalFromSnapshot(
  job: DelegateJobSnapshot,
  extras: {
    parentEngine?: DelegateParentEngine
    parentNativeId?: string
    goal?: string
    parallelPolicy?: 'each' | 'all'
    callbackOriginSessionKey?: string
  } = {},
): JobTerminal | undefined {
  if (!isDelegateTerminalState(job.state)) return undefined
  const parentEngine = extras.parentEngine ?? parseParentEngine(job.parentEngine)
  if (!parentEngine) return undefined
  const parentSessionKey =
    extras.callbackOriginSessionKey ??
    job.callbackOriginSessionKey ??
    job.parentSessionKey
  if (!parentSessionKey) return undefined
  const callbackEpoch = job.callbackEpoch > 0 ? job.callbackEpoch : 1
  const cronContinuation =
    job.callback === 'cron-origin-inject' ? parseCronContinuation(job.result?.body) : undefined
  return {
    jobId: job.id,
    state: job.state as JobTerminal['state'],
    failureClass: job.failureClass,
    failureDetail: job.failureDetail,
    sessionKey: job.sessionKey,
    resultRef: resultRefFromSnapshot(job, { sessionKey: parentSessionKey }),
    parentSessionKey,
    parentEngine,
    parentNativeId: extras.parentNativeId,
    callback: job.callback,
    callbackEpoch,
    parallelPolicy: extras.parallelPolicy ?? 'all',
    agentId: job.agentId,
    goal: extras.goal,
    resultOk: resultOkFromSnapshot(job),
    terminalCommittedAt: job.terminalCommittedAt,
    callbackOriginUserId: job.callbackOriginUserId,
    cronContinuation,
  }
}
