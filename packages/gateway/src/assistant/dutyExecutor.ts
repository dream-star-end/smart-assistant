import type { finalizeIsolatedCronRun } from '../cronJobRunner.js'
import { createRunContextDescriptor } from '@openclaude/storage'
import type { CronRunOutcome } from '../cronTypes.js'
import type { GatewayHostPort } from '../contracts/gatewayHostPort.js'
import { limitedDuty, ROUTINE_MODEL, type OfficeBinding } from './officeControl.js'
import { validDuty } from './dutySpec.js'

export type ManagedOffice = OfficeBinding & { run: GatewayHostPort['_runDelegateTask'] }
type Args = Omit<Parameters<typeof finalizeIsolatedCronRun>[0], 'output' | 'finalSegment' | 'submitError'> & {
  office: ManagedOffice
  prompt: string
  unchanged: () => boolean
  active: (key: string) => boolean
  track: (key: string) => void
  untrack: (key: string) => void
}

// There is one schedule, occurrence journal, output archive and delivery path.
// Use the gateway's routed turn primitive (catalog, capacity, signed route,
// settlement, cleanup), not a raw AGY session and never a second cron task.
export async function runDuty(args: Args, finalize: typeof finalizeIsolatedCronRun): Promise<CronRunOutcome> {
  const { job, office, prompt, durability, deliveryContext, project, capture } = args
  const fail = (code: string, message: string): CronRunOutcome => {
    if (capture) capture.error = message
    return { kind: 'terminal_failure', code }
  }
  if (!validDuty(job,office.uid)) return fail('OFFICE_SCOPE_DENIED','职责配置已变化，未提交。')
  const sessionKey = `agent:${job.agent}:cron:dm:${job.id}:${deliveryContext.deliveryId}`
  try { await durability.consumeOccurrence() }
  catch { return { kind: 'retryable_failure', code: 'OCCURRENCE_PERSIST_FAILED' } }
  try { await durability.markSubmitStarted?.() }
  catch { return fail('OFFICE_CLAIM_DENIED','未能确认执行票据，未提交。') }

  let submitted = false
  args.track(sessionKey)
  try {
    durability.beginExecutionHeartbeat?.()
    const result = await office.run({
      targetAgentId: job.agent, sourceAgent: 'cron', goal: prompt, depth: 0, channel: 'cron',
      sessionKey, model: ROUTINE_MODEL, delegationGuardOwnerKey: 'assistant-duty:' + sessionKey,
      projectId: project.boardProjectId ?? undefined,
      runContext: createRunContextDescriptor({
        runId: `cron:${job.id}:${deliveryContext.deliveryId}`, boardProjectId: project.boardProjectId,
        channel: 'cron', agentId: job.agent, sessionKey, persistSnapshot: Boolean(project.boardProjectId),
      }),
      beforeSubmit(model) {
        if (submitted || !args.unchanged() || !args.active(sessionKey) || (model !== ROUTINE_MODEL && model !== ROUTINE_MODEL + '-remote')) return false
        if (limitedDuty(job.id) && !office.control.reserve(office.uid,job,deliveryContext.deliveryId,Date.now())) return false
        submitted = true
        return true
      },
    })
    if (!submitted) return fail('OFFICE_NOT_SUBMITTED','未取得指定模型的执行许可。请核对授权和模型可用性，本次未提交。')
    if (result.kind === 'completed' && capture) {
      capture.officeUsage = { model: result.actualModel, input: result.tokensIn, output: result.tokensOut,
        cacheRead: result.cacheRead, cacheWrite: result.cacheWrite }
    }
    if (result.kind !== 'completed' || !result.ok || result.timedOut || result.cancelled || !args.active(sessionKey)) {
      return fail('OFFICE_TURN_FAILED','执行未正常结束，不自动重派。')
    }
    return await finalize({ ...args, output: result.output, finalSegment: result.output, submitError: null })
  } catch {
    return fail('OFFICE_UNCONFIRMED', '执行结果未确认，不自动重派。')
  } finally {
    args.untrack(sessionKey)
    durability.endExecutionHeartbeat?.()
  }
}
