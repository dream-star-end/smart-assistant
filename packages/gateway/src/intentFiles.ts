import { delegateIntentSettings } from './settings/sessionPolicy.js'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'

export interface SendToAgentIntent {
  v: 1
  jobId: string
  originSessionKey: string
  userId?: string
  agentId: string
  goal: string
  createdAt: number
}

export const JOB_RE = /^dlgjob-[A-Za-z0-9-]{1,160}$/

export function intentDir(env: NodeJS.ProcessEnv = delegateIntentSettings()): string {
  if (env.OPENCLAUDE_SEND_TO_AGENT_INTENT_DIR?.trim()) {
    return env.OPENCLAUDE_SEND_TO_AGENT_INTENT_DIR.trim()
  }
  const home = env.OPENCLAUDE_HOME?.trim() || join(homedir(), '.openclaude')
  return join(home, 'runtime', 'send-to-agent-intents')
}

export function intentPath(jobId: string, env?: NodeJS.ProcessEnv): string {
  if (!JOB_RE.test(jobId)) throw new Error('invalid send_to_agent job id')
  return join(intentDir(env), `${jobId}.json`)
}

export async function persistSendToAgentIntent(
  intent: SendToAgentIntent,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const path = intentPath(intent.jobId, env)
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => {})
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    await writeFile(tmp, `${JSON.stringify(intent)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
    await chmod(path, 0o600).catch(() => {})
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

export async function removeSendToAgentIntent(
  jobId: string,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  await rm(intentPath(jobId, env), { force: true })
}
