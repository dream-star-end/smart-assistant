import {
  type AgentProcessState,
  CapabilityRef,
  EffectId,
  type EffectIntent,
  LeaseEpoch,
  ProcessId,
  RootTaskId,
  type StepJournalEntry,
  StepSeq,
} from '@openclaude/protocol/ocp'

export type Owner = Pick<StepJournalEntry, 'process_id' | 'lease_epoch'>
export type NewProcess = Owner & { root_task_id: RootTaskId; deadline_at?: Date | null }
export type AgentProcess = StepJournalEntry & {
  parent_process_id: ProcessId | null
  deadline_at: Date | null
}
export type ProcessCommand =
  | { type: 'transition'; state: AgentProcessState }
  | { type: 'step' }
  | { type: 'takeover'; lease_epoch: LeaseEpoch }

export class ProcessConflict extends Error {
  readonly retryable = false
}

const terminal = ['COMPLETED', 'FAILED', 'CANCELLED'] as const
const transitions: Record<AgentProcessState, readonly AgentProcessState[]> = {
  CREATED: ['RUNNING', 'CANCELLED'],
  RUNNING: ['SUSPENDED', 'WAITING_HUMAN', ...terminal],
  SUSPENDED: ['RUNNING', ...terminal],
  WAITING_HUMAN: ['RUNNING', ...terminal],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
}

export function isTerminal(state: AgentProcessState): boolean {
  return transitions[state].length === 0
}

export function assertOwner(process: AgentProcess, owner: Owner): void {
  if (process.process_id !== owner.process_id || process.lease_epoch !== owner.lease_epoch)
    throw new ProcessConflict('Stale process lease')
}

function assertLive(deadline: Date | null, now: Date): void {
  if (deadline && !(deadline > now)) throw new ProcessConflict('Process deadline reached')
}

export function createProcess(input: NewProcess, now: Date, parent?: AgentProcess): AgentProcess {
  let deadline = input.deadline_at ?? null
  if (parent) {
    if (parent.state !== 'RUNNING' || parent.root_task_id !== input.root_task_id)
      throw new ProcessConflict('Invalid parent process')
    if (parent.deadline_at && (!deadline || parent.deadline_at < deadline))
      deadline = parent.deadline_at
  }
  assertLive(deadline, now)
  return {
    process_id: ProcessId(input.process_id),
    root_task_id: RootTaskId(input.root_task_id),
    parent_process_id: parent?.process_id ?? null,
    deadline_at: deadline,
    lease_epoch: LeaseEpoch(input.lease_epoch),
    state: 'CREATED',
    step_seq: StepSeq(0),
    event_seq: StepSeq(0),
  }
}

// One journal entry per command. A checkpoint is not a RUNNING -> RUNNING transition.
export function advanceProcess(
  process: AgentProcess,
  owner: Owner,
  command: ProcessCommand,
  now: Date,
): AgentProcess {
  assertOwner(process, owner)
  let { state, lease_epoch } = process
  if (isTerminal(state)) throw new ProcessConflict('Terminal process')
  if (command.type !== 'transition' || command.state !== 'CANCELLED')
    assertLive(process.deadline_at, now)

  switch (command.type) {
    case 'transition':
      if (!transitions[state].includes(command.state))
        throw new ProcessConflict(`Illegal transition ${state} -> ${command.state}`)
      state = command.state
      break
    case 'step':
      if (state !== 'RUNNING') throw new ProcessConflict('Process not running')
      break
    case 'takeover':
      if (BigInt(LeaseEpoch(command.lease_epoch)) <= BigInt(lease_epoch))
        throw new ProcessConflict('Lease must increase')
      lease_epoch = command.lease_epoch
      break
  }
  return {
    ...process,
    state,
    lease_epoch,
    step_seq: StepSeq(process.step_seq + 1),
    event_seq: StepSeq(process.event_seq + 1),
  }
}

export function journalEntry(process: AgentProcess): StepJournalEntry {
  const { process_id, root_task_id, lease_epoch, step_seq, event_seq, state } = process
  return { process_id, root_task_id, lease_epoch, step_seq, event_seq, state }
}

export function cancelChild(parent: AgentProcess, child: AgentProcess, now: Date): AgentProcess {
  if (parent.process_id !== child.parent_process_id || parent.root_task_id !== child.root_task_id)
    throw new ProcessConflict('Unrelated child process')
  if (isTerminal(child.state)) return child
  return advanceProcess(child, child, { type: 'transition', state: 'CANCELLED' }, now)
}

// The initiator supplies one UUID per logical write. Only created=true permits dispatch.
// A replay reads the original receipt, including after a step or lease change.
export type EffectRequest = Pick<EffectIntent, 'effect_id' | 'capability_ref' | 'step_seq'>
export type Registration = { created: boolean; intent: EffectIntent }
export type Outcome = Exclude<EffectIntent['status'], 'INTENT'>

export function registerIntent(
  process: AgentProcess,
  owner: Owner,
  request: EffectRequest,
  now: Date,
  existing?: EffectIntent,
): Registration {
  assertOwner(process, owner)
  if (existing) {
    if (
      existing.process_id !== process.process_id ||
      existing.root_task_id !== process.root_task_id ||
      existing.step_seq !== request.step_seq ||
      existing.capability_ref !== request.capability_ref ||
      existing.effect_id !== request.effect_id
    )
      throw new ProcessConflict('Effect identity conflict')
    return { created: false, intent: existing }
  }
  assertLive(process.deadline_at, now)
  if (process.state !== 'RUNNING' || process.step_seq !== request.step_seq)
    throw new ProcessConflict('Effect requires current running step')
  return {
    created: true,
    intent: {
      effect_id: EffectId(request.effect_id),
      capability_ref: CapabilityRef(request.capability_ref),
      process_id: process.process_id,
      root_task_id: process.root_task_id,
      lease_epoch: process.lease_epoch,
      step_seq: process.step_seq,
      status: 'INTENT',
    },
  }
}

export function settleIntent(
  process: AgentProcess,
  owner: Owner,
  intent: EffectIntent,
  outcome: Outcome,
): EffectIntent {
  assertOwner(process, owner)
  if (intent.process_id !== process.process_id || intent.root_task_id !== process.root_task_id)
    throw new ProcessConflict('Unrelated effect')
  if (intent.status === outcome) return intent
  if (intent.status !== 'INTENT') throw new ProcessConflict('Effect already settled')
  assertOwner(process, intent)
  return { ...intent, status: outcome }
}
