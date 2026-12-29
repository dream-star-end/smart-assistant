/**
 * Hermetic model sessions and read-only proposal hydration. Application of a
 * proposal remains a separate user-authorized operation in the agent handler.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { AUTO_DREAM_ORGANIZER_RUNTIME, autoDreamOptimizerRuntime, type DurableCodexBilling } from '@openclaude/protocol'
import { type AgentDef, type AgentsConfig, buildAgentSkillStore, MemoryDir, paths, readUserProfile } from '@openclaude/storage'
import type { AgentHandlersHost } from './agentHandlers.js'
import {
  AUTO_DREAM_PROPOSAL_JSON_SCHEMA,
  AutoDreamStructuredOutputCollector,
  type AutoDreamModelRun,
} from './autoDream.js'
import {
  AUTO_DREAM_OPTIMIZER_JSON_SCHEMA,
  type AutoDreamOptimizerModelRun,
  type AutoDreamOptimizerProposal,
} from './autoDreamOptimizer.js'
import type { AutoDreamOptimizerClient } from './autoDreamOptimizerClient.js'
import { AutoDreamPolicyClient } from './autoDreamPolicy.js'
import type { CronJob } from './cron.js'
import type { LocalExecutionDecision, LocalExecutionPort } from './contracts/gatewayPorts.js'
import { normalizeAutoDreamSchedule } from './contracts/scheduleRequest.js'
import type { SessionRegistryPort as SessionManager } from './contracts/sessionRegistryPort.js'
import { resolveGatewayPort } from './gatewayTypes.js'

type DreamRunnerHost = Pick<AgentHandlersHost, '_getAgentsConfig' | '_localExecution' | 'deps' | 'sessions'>

function optimizerAgent(cfg: AgentsConfig, input: AutoDreamOptimizerModelRun): AgentDef {
  const sourceAgent =
    cfg.agents.find((row) => row.id === input.agentId) ??
    cfg.agents.find((row) => row.id === cfg.default)
  if (!sourceAgent) throw new Error('AUTO_DREAM_AGENT_NOT_FOUND')
  return {
    ...sourceAgent,
    model: input.model,
    provider: undefined,
    runnerKind: undefined,
    persona: undefined,
    cwd: undefined,
    mcpServers: [],
    toolsets: [],
  }
}

// Match the canonical projection before admitting a billable request. A missing
// projection may use only a known optimizer binding, never an arbitrary engine.
function optimizerBinding(input: AutoDreamOptimizerModelRun, execution: LocalExecutionDecision | undefined) {
  const model = execution?.canonicalModel ?? input.model
  const runtime = autoDreamOptimizerRuntime(model)
  const engine = execution?.engine ?? runtime?.engine
  if (!runtime || engine !== runtime.engine) {
    throw new Error('AUTO_DREAM_MODEL_ENGINE_MISMATCH')
  }
  return { model, runtime }
}

export async function _runAutoDreamOptimizerModel(
  this: DreamRunnerHost,
  input: AutoDreamOptimizerModelRun,
  client: AutoDreamOptimizerClient,
): Promise<string> {
  const agent = optimizerAgent(await this._getAgentsConfig(), input)
  const localExec = this._localExecution ?? resolveGatewayPort<LocalExecutionPort>('localExecution')
  const execution = await localExec.resolveLocalExecutionIfEnforced({
    agent,
    kind: 'auto_dream',
    model: input.model,
    defaultModel: this.deps.config.defaults.model,
  })
  const { model, runtime } = optimizerBinding(input, execution)
  const admission =
    runtime.admission === 'master'
      ? await client.admit(input)
      : await client.retryPending(input.agentId).then(() => null)
  const sessionKey =
    input.phase === 'map'
      ? `auto-dream-optimizer:${input.callId}`
      : `auto-dream-optimizer:${input.runId}:reduce`
  let session: Awaited<ReturnType<SessionManager['getOrCreate']>>
  try {
    session = await this.sessions.getOrCreate({
      sessionKey,
      agent,
      ...localExec.localExecutionOverride(execution),
      channel: 'auto-dream',
      peerId: sessionKey,
      ...(runtime.admission === 'session' ? { userId: input.userId } : {}),
      effortLevel: 'max',
      workload: 'auto-dream',
      hermeticNoTools: true,
      structuredOutputSchema: AUTO_DREAM_OPTIMIZER_JSON_SCHEMA,
    })
  } catch (err) {
    if (admission) await client.abandon(admission.requestId).catch(() => {})
    throw err
  }
  const structuredOutput = new AutoDreamStructuredOutputCollector()
  let invalidEvent: string | null = null
  let billing: DurableCodexBilling | null = null
  let stagedBilling = false
  let completed = false
  try {
    await this.sessions.submit(
      session,
      input.prompt,
      (event) => {
        if (event.kind === 'codex_billing') {
          if (!admission) {
            invalidEvent ??= 'unexpected_billing'
            return
          }
          if (billing) {
            invalidEvent ??= 'multiple_billing'
          } else {
            const { kind: _eventKind, ...receipt } = event
            billing = receipt
          }
          return
        }
        structuredOutput.accept(event)
      },
      'max',
      model,
      admission?.requestId,
      undefined,
      admission ? { codexRoute: admission.routeFrame } : undefined,
    )
    if (admission && billing) {
      const stage = await client.stageBilling(input.agentId, billing)
      stagedBilling = true
      await client.settleStaged(input.agentId, billing, stage)
    }
    if (admission && !billing) throw new Error('AUTO_DREAM_MISSING_BILLING')
    if (invalidEvent) throw new Error(`AUTO_DREAM_INVALID_EVENT_${invalidEvent}`)
    const output = structuredOutput.finish()
    completed = true
    return output
  } finally {
    if (admission && !billing && !stagedBilling) {
      await client.abandon(admission.requestId).catch(() => {})
    }
    if (input.phase === 'map' || !completed) {
      await this.sessions.destroySession(sessionKey).catch(() => {})
    }
  }
}

export type HydrateAutoDreamOptimizerProposalsInput = {
  runId: string
  agentId: string
  proposals: AutoDreamOptimizerProposal[]
}

type ProposalEdit = Pick<AutoDreamOptimizerProposal, 'targetId' | 'before' | 'after'>

// A missing value can be created, but cannot be deleted. In particular,
// an existing item with an empty body is not a missing item.
function fileEdit(
  proposal: AutoDreamOptimizerProposal,
  previous: string | undefined,
): ProposalEdit | null {
  const deleting = proposal.action === 'memory.delete' || proposal.action === 'skill.delete'
  if (deleting && previous === undefined) return null
  return { targetId: proposal.targetId, before: previous ?? '', after: deleting ? '' : proposal.after }
}

function scheduleEdit(
  input: HydrateAutoDreamOptimizerProposalsInput,
  proposal: AutoDreamOptimizerProposal,
  jobs: readonly CronJob[],
): ProposalEdit | null {
  let after = proposal.after
  const requestedId = proposal.targetId.replace(/^schedule\//, '')
  const jobId =
    requestedId === 'new'
      ? `auto-dream-${createHash('sha256')
          .update(`${input.runId}\0${proposal.after}`)
          .digest('hex')
          .slice(0, 24)}`
      : requestedId
  if (jobs.some((job) => job.id === jobId && job.agent !== input.agentId)) return null
  const current = jobs.find((job) => job.id === jobId && job.agent === input.agentId)
  if (proposal.action === 'schedule.delete') {
    if (!current) return null
    after = ''
  } else {
    try {
      after = JSON.stringify(normalizeAutoDreamSchedule(after, input.agentId, jobId))
    } catch {
      return null
    }
  }
  const before = current ? JSON.stringify(current) : ''
  return { targetId: `schedule/${jobId}`, before, after }
}

function textEdit(
  proposal: AutoDreamOptimizerProposal,
  profileText: string,
  persona: string,
  preferences: Record<string, unknown>,
): ProposalEdit | null {
  const { targetId, after } = proposal
  switch (proposal.action) {
    case 'profile.replace':
      return { targetId, before: profileText, after }
    case 'rule.replace':
    case 'agent.persona.replace':
      return { targetId, before: persona, after }
    case 'preference.patch': {
      const key = targetId.slice('preferences.'.length)
      const current = Object.prototype.hasOwnProperty.call(preferences, key) ? preferences[key] : null
      return { targetId, before: JSON.stringify(current), after }
    }
    case 'plugin.install':
      return { targetId, before: '', after }
    case 'manual.review':
      return { targetId, before: proposal.before, after }
    default:
      return null
  }
}

// The ordinal counts accepted edits only, not skipped targets. Identity and the
// before hash must describe the normalized edit later checked by the apply path.
function stampProposal(
  input: HydrateAutoDreamOptimizerProposalsInput,
  proposal: AutoDreamOptimizerProposal,
  { targetId, before, after }: ProposalEdit,
  ordinal: number,
): AutoDreamOptimizerProposal {
  const fingerprint = createHash('sha256')
    .update(`${proposal.action}\0${targetId}\0${before}\0${after}`)
    .digest('hex')
  return {
    ...proposal,
    id: createHash('sha256')
      .update(`${input.runId}\0${ordinal}\0${fingerprint}`)
      .digest('hex')
      .slice(0, 32),
    fingerprint,
    targetId,
    before,
    after,
    beforeFingerprint: createHash('sha256').update(before).digest('hex'),
  }
}

export async function _hydrateAutoDreamOptimizerProposals(
  this: Pick<AgentHandlersHost, 'cron'>,
  input: HydrateAutoDreamOptimizerProposalsInput,
): Promise<AutoDreamOptimizerProposal[]> {
  const policy = await new AutoDreamPolicyClient().get({ fresh: true })
  if (!policy?.enabled || policy.mode !== 'optimizer_v2') {
    throw new Error('AUTO_DREAM_OPTIMIZER_NOT_ENABLED')
  }
  const [profile, persona, jobs] = await Promise.all([
    readUserProfile(),
    readFile(paths.agentClaudeMd(input.agentId), 'utf8').catch(() => ''),
    this.cron ? this.cron.listJobs() : Promise.resolve([]),
  ])
  const skillStore = buildAgentSkillStore(input.agentId)
  const userSkills = new Map(
    (await skillStore.list({ includePlatform: false })).map((skill) => [skill.name, skill]),
  )
  const preferenceSnapshot = policy.auditContext?.preferences ?? {}
  const hydrated: AutoDreamOptimizerProposal[] = []

  for (const proposal of input.proposals) {
    const { action, targetId } = proposal
    let edit: ProposalEdit | null
    if (action === 'memory.upsert' || action === 'memory.delete') {
      const file = targetId.replace(/^memory\//, '')
      const current = await new MemoryDir(input.agentId).read(file)
      edit = fileEdit(proposal, current ? current.content ?? '' : undefined)
    } else if (action === 'skill.upsert' || action === 'skill.delete') {
      const name = targetId.replace(/^skill\//, '')
      const metadata = userSkills.get(name)
      if (metadata && !metadata.writable) continue
      const current = await skillStore.view(name, undefined, { includePlatform: false })
      edit = fileEdit(proposal, current && typeof current !== 'string' ? current.rawContent : undefined)
    } else if (action === 'schedule.upsert' || action === 'schedule.delete') {
      edit = scheduleEdit(input, proposal, jobs)
    } else {
      edit = textEdit(proposal, profile.text, persona, preferenceSnapshot)
    }
    if (edit) hydrated.push(stampProposal(input, proposal, edit, hydrated.length))
  }
  return hydrated
}

/**
 * Auto-Dream paid turn: exact local catalog authority path, but a hermetic
 * CCB process (`--bare --tools "" --strict-mcp-config`) with no ambient
 * persona/repo/memory/skills/MCP/resume context.
 */
export async function _runAutoDreamModel(
  this: DreamRunnerHost,
  input: AutoDreamModelRun,
): Promise<string> {
  const cfg = await this._getAgentsConfig()
  const sourceAgent =
    cfg.agents.find((row) => row.id === input.agentId) ??
    cfg.agents.find((row) => row.id === cfg.default)
  if (!sourceAgent) throw new Error('AUTO_DREAM_AGENT_NOT_FOUND')
  const agent: AgentDef = {
    ...sourceAgent,
    model: input.model,
    provider: undefined,
    runnerKind: undefined,
    persona: undefined,
    mcpServers: [],
    toolsets: [],
  }
  const localExec = this._localExecution ?? resolveGatewayPort<LocalExecutionPort>('localExecution')
  const execution = await localExec.resolveLocalExecutionIfEnforced({
    agent,
    kind: 'turn',
    model: input.model,
    defaultModel: this.deps.config.defaults.model,
  })
  if (execution && execution.engine !== AUTO_DREAM_ORGANIZER_RUNTIME.engine) {
    throw new Error('AUTO_DREAM_MODEL_NOT_CCB')
  }
  if (input.signal?.aborted) throw new Error('AUTO_DREAM_ABORTED')
  const model = execution?.canonicalModel ?? input.model
  const sessionKey = `auto-dream:${input.attemptId}`
  const session = await this.sessions.getOrCreate({
    sessionKey,
    agent,
    ...localExec.localExecutionOverride(execution),
    channel: 'auto-dream',
    peerId: sessionKey,
    userId: input.userId,
    effortLevel: 'medium',
    workload: 'auto-dream',
    hermeticNoTools: true,
    // B6: Respect caller-specified L2 JSON schema while preserving v1 default.
    structuredOutputSchema: input.outputSchema ?? AUTO_DREAM_PROPOSAL_JSON_SCHEMA,
  })
  const collector = new AutoDreamStructuredOutputCollector()
  const onAbort = () => {
    try {
      this.sessions.interrupt(sessionKey)
    } catch {
      // The runner may already have exited. Teardown is still mandatory.
      return
    } finally {
      void this.sessions.destroySession(sessionKey).catch(() => {})
    }
  }
  input.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (input.signal?.aborted) throw new Error('AUTO_DREAM_ABORTED')
    await this.sessions.submit(
      session,
      input.prompt,
      (event) => collector.accept(event),
      'medium',
      model,
    )
    if (input.signal?.aborted) throw new Error('AUTO_DREAM_ABORTED')
    return collector.finish()
  } finally {
    input.signal?.removeEventListener('abort', onAbort)
    await this.sessions.destroySession(sessionKey).catch(() => {})
  }
}
