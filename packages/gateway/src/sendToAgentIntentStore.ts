import { join } from 'node:path'
import { readFile, readdir, rm } from 'node:fs/promises'
import { intentDir, intentPath, JOB_RE, type SendToAgentIntent } from './intentFiles.js'
export { persistSendToAgentIntent, removeSendToAgentIntent, type SendToAgentIntent } from './intentFiles.js'
import { decideSendToAgentIntentRecovery } from './delegateCallbackOwner.js'
import type { DelegateJobSnapshot } from './delegateJobs.js'

export async function readSendToAgentIntent(
  jobId: string,
  env?: NodeJS.ProcessEnv,
): Promise<SendToAgentIntent | null> {
  let path: string
  try {
    path = intentPath(jobId, env)
  } catch {
    return null
  }
  const raw = await readFile(path, 'utf8').catch(() => '')
  if (!raw) return null
  return parseIntent(raw)
}

function parseIntent(raw: string): SendToAgentIntent | null {
  try {
    const value = JSON.parse(raw) as Partial<SendToAgentIntent>
    if (
      value.v !== 1 || !JOB_RE.test(String(value.jobId ?? '')) ||
      typeof value.originSessionKey !== 'string' || !value.originSessionKey ||
      typeof value.agentId !== 'string' || !value.agentId ||
      typeof value.goal !== 'string' || typeof value.createdAt !== 'number'
    ) return null
    return value as SendToAgentIntent
  } catch {
    return null
  }
}

/**
 * A leftover intent means the old process never confirmed callback delivery.
 * Recovery deliberately emits a terminal notice only; it never re-dispatches a
 * model turn, avoiding duplicate execution after an unknown crash boundary.
 */
export async function recoverInterruptedSendToAgentIntents(
  deliver: (intent: SendToAgentIntent) => Promise<boolean>,
  env?: NodeJS.ProcessEnv,
  opts?: {
    callbackOwner?: 'job' | 'intent'
    resolveJob?: (jobId: string) => DelegateJobSnapshot | undefined
    ensureCallback?: (job: DelegateJobSnapshot, intent: SendToAgentIntent) => Promise<boolean>
  },
): Promise<{ recovered: number; retained: number; malformed: number; skippedShadow?: number }> {
  const dir = intentDir(env)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { recovered: 0, retained: 0, malformed: 0 }
    throw err
  }
  let recovered = 0
  let retained = 0
  let malformed = 0
  let skippedShadow = 0
  const callbackOwner = opts?.callbackOwner ?? 'intent'
  for (const name of names.sort()) {
    if (!/^dlgjob-[A-Za-z0-9-]{1,160}\.json$/.test(name)) continue
    const path = join(dir, name)
    const intent = parseIntent(await readFile(path, 'utf8').catch(() => ''))
    if (!intent) {
      malformed += 1
      await rm(path, { force: true }).catch(() => {})
      continue
    }
    const job = opts?.resolveJob?.(intent.jobId)
    const decision = decideSendToAgentIntentRecovery({
      callbackOwner,
      job: job
        ? { jobId: job.id, state: job.state, callbackState: job.callbackState }
        : undefined,
    })
    if (decision.action === 'ack_delivered') {
      await rm(path, { force: true }).catch(() => {})
      skippedShadow += 1
      continue
    }
    if (decision.action === 'drop_shadow') {
      // Job still running: keep the shadow. Completer is the consumer; do not
      // emit a legacy interrupt and do not delete the only recovery record.
      skippedShadow += 1
      continue
    }
    if (decision.action === 'ensure_callback') {
      const ok = job && opts?.ensureCallback ? await opts.ensureCallback(job, intent) : false
      if (ok) {
        await rm(path, { force: true }).catch(() => {})
        skippedShadow += 1
      } else {
        retained += 1
      }
      continue
    }
    try {
      if (await deliver(intent)) {
        await rm(path, { force: true })
        recovered += 1
      } else {
        retained += 1
      }
    } catch {
      retained += 1
    }
  }
  return { recovered, retained, malformed, skippedShadow }
}
