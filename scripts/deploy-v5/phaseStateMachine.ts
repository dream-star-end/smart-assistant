import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEPLOY_PHASES = ['build', 'prewarm', 'fence-drain', 'flip', 'verify'] as const
export type DeployPhase = (typeof DEPLOY_PHASES)[number]
export type DeployState = DeployPhase | 'rollback' | 'completed' | 'rolled_back' | 'failed'
export type DeployStatus = 'in_progress' | 'completed' | 'rolled_back' | 'failed'

export interface DeployTransitionRecord {
  from: DeployState
  to: DeployState
  at: string
  reason?: string
}

export interface DeployCheckpoint {
  schemaVersion: 1
  deployId: string
  targetSha: string
  env: string
  currentPhase: DeployState
  status: DeployStatus
  completedPhases: DeployPhase[]
  history: DeployTransitionRecord[]
  createdAt: string
  updatedAt: string
  error?: string
  metadata?: Record<string, unknown>
}

export const ALLOWED_TRANSITIONS: Record<DeployState, readonly DeployState[]> = {
  build: ['prewarm', 'rollback', 'failed'],
  prewarm: ['fence-drain', 'rollback', 'failed'],
  'fence-drain': ['flip', 'rollback', 'failed'],
  flip: ['verify', 'rollback', 'failed'],
  verify: ['completed', 'rollback', 'failed'],
  rollback: ['rolled_back', 'failed'],
  completed: [],
  rolled_back: [],
  failed: [],
}

export function isDeployPhase(value: string): value is DeployPhase {
  return (DEPLOY_PHASES as readonly string[]).includes(value)
}

export function isValidTransition(from: DeployState, to: DeployState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to)
}

export function createInitialCheckpoint(params: {
  deployId: string
  targetSha: string
  env: string
  now?: () => Date
  metadata?: Record<string, unknown>
}): DeployCheckpoint {
  const nowIso = (params.now ?? (() => new Date()))().toISOString()
  if (!params.deployId.trim()) throw new Error('deployId must be non-empty')
  if (!params.targetSha.trim()) throw new Error('targetSha must be non-empty')
  if (!params.env.trim()) throw new Error('env must be non-empty')
  return {
    schemaVersion: 1,
    deployId: params.deployId.trim(),
    targetSha: params.targetSha.trim(),
    env: params.env.trim(),
    currentPhase: 'build',
    status: 'in_progress',
    completedPhases: [],
    history: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    ...(params.metadata ? { metadata: params.metadata } : {}),
  }
}

export function transitionCheckpoint(
  checkpoint: DeployCheckpoint,
  to: DeployState,
  options: { reason?: string; error?: string; now?: () => Date } = {},
): DeployCheckpoint {
  if (!isValidTransition(checkpoint.currentPhase, to)) {
    throw new Error(`Invalid deploy phase transition: ${checkpoint.currentPhase} -> ${to}`)
  }
  const nowIso = (options.now ?? (() => new Date()))().toISOString()
  const completedPhases = [...checkpoint.completedPhases]
  if (
    isDeployPhase(checkpoint.currentPhase) &&
    to !== 'rollback' &&
    to !== 'failed' &&
    !completedPhases.includes(checkpoint.currentPhase)
  ) {
    completedPhases.push(checkpoint.currentPhase)
  }

  let status: DeployStatus = 'in_progress'
  if (to === 'completed') status = 'completed'
  else if (to === 'rolled_back') status = 'rolled_back'
  else if (to === 'failed') status = 'failed'

  return {
    ...checkpoint,
    currentPhase: to,
    status,
    completedPhases,
    history: [
      ...checkpoint.history,
      {
        from: checkpoint.currentPhase,
        to,
        at: nowIso,
        ...(options.reason ? { reason: options.reason } : {}),
      },
    ],
    updatedAt: nowIso,
    ...(options.error ? { error: options.error } : {}),
  }
}

export function saveDeployCheckpoint(filePath: string, checkpoint: DeployCheckpoint): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.deploy-checkpoint.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, `${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8')
  renameSync(tmp, filePath)
}

export function loadDeployCheckpoint(filePath: string): DeployCheckpoint {
  if (!existsSync(filePath)) {
    throw new Error(`Checkpoint file not found: ${filePath}`)
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<DeployCheckpoint>
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) {
    throw new Error('Invalid checkpoint schemaVersion (expected 1)')
  }
  if (!parsed.deployId || !parsed.targetSha || !parsed.env || !parsed.currentPhase) {
    throw new Error('Checkpoint missing required fields')
  }
  if (!(parsed.currentPhase in ALLOWED_TRANSITIONS)) {
    throw new Error(`Unknown checkpoint currentPhase: ${String(parsed.currentPhase)}`)
  }
  return parsed as DeployCheckpoint
}

export interface ResumeValidationResult {
  resumable: boolean
  nextPhase: DeployPhase | null
  reason: string
}

export function validateResumeCheckpoint(
  checkpoint: DeployCheckpoint,
  expectedTargetSha?: string,
): ResumeValidationResult {
  if (checkpoint.schemaVersion !== 1) {
    return { resumable: false, nextPhase: null, reason: 'unsupported_schema_version' }
  }
  if (expectedTargetSha && checkpoint.targetSha !== expectedTargetSha) {
    return {
      resumable: false,
      nextPhase: null,
      reason: `target_sha_mismatch: checkpoint=${checkpoint.targetSha} expected=${expectedTargetSha}`,
    }
  }
  if (checkpoint.status === 'completed') {
    return { resumable: false, nextPhase: null, reason: 'already_completed' }
  }
  if (checkpoint.status === 'rolled_back' || checkpoint.status === 'failed') {
    return { resumable: false, nextPhase: null, reason: `terminal_state:${checkpoint.status}` }
  }
  // Verify completedPhases form a contiguous prefix of DEPLOY_PHASES
  for (let i = 0; i < checkpoint.completedPhases.length; i++) {
    if (checkpoint.completedPhases[i] !== DEPLOY_PHASES[i]) {
      return {
        resumable: false,
        nextPhase: null,
        reason: `non_contiguous_completed_phases:${checkpoint.completedPhases.join(',')}`,
      }
    }
  }
  if (checkpoint.currentPhase === 'rollback') {
    return { resumable: false, nextPhase: null, reason: 'in_rollback_phase' }
  }
  if (!isDeployPhase(checkpoint.currentPhase)) {
    return {
      resumable: false,
      nextPhase: null,
      reason: `non_resumable_phase:${checkpoint.currentPhase}`,
    }
  }
  const currentIdx = DEPLOY_PHASES.indexOf(checkpoint.currentPhase)
  if (currentIdx < checkpoint.completedPhases.length) {
    return {
      resumable: false,
      nextPhase: null,
      reason: `phase_order_inconsistent:${checkpoint.currentPhase}`,
    }
  }
  return {
    resumable: true,
    nextPhase: checkpoint.currentPhase,
    reason: 'ok',
  }
}

export type DeployPhaseHandlers = Record<DeployPhase, (checkpoint: DeployCheckpoint) => Promise<void>> & {
  rollback?: (checkpoint: DeployCheckpoint, err: Error) => Promise<void>
}

export async function runDeployStateMachine(params: {
  checkpointPath: string
  deployId: string
  targetSha: string
  env: string
  handlers: DeployPhaseHandlers
  now?: () => Date
}): Promise<DeployCheckpoint> {
  let cp: DeployCheckpoint
  if (existsSync(params.checkpointPath)) {
    cp = loadDeployCheckpoint(params.checkpointPath)
    const validation = validateResumeCheckpoint(cp, params.targetSha)
    if (!validation.resumable) {
      if (cp.status === 'completed' && cp.targetSha === params.targetSha) {
        return cp
      }
      throw new Error(`Cannot resume deploy checkpoint: ${validation.reason}`)
    }
  } else {
    cp = createInitialCheckpoint({
      deployId: params.deployId,
      targetSha: params.targetSha,
      env: params.env,
      now: params.now,
    })
    saveDeployCheckpoint(params.checkpointPath, cp)
  }

  const startIdx = DEPLOY_PHASES.indexOf(cp.currentPhase as DeployPhase)
  for (let i = startIdx; i < DEPLOY_PHASES.length; i++) {
    const phase = DEPLOY_PHASES[i]!
    if (cp.completedPhases.includes(phase)) {
      continue
    }
    try {
      await params.handlers[phase](cp)
      const nextState: DeployState = i + 1 < DEPLOY_PHASES.length ? DEPLOY_PHASES[i + 1]! : 'completed'
      cp = transitionCheckpoint(cp, nextState, {
        reason: `phase_${phase}_succeeded`,
        now: params.now,
      })
      saveDeployCheckpoint(params.checkpointPath, cp)
    } catch (rawErr) {
      const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr))
      cp = transitionCheckpoint(cp, 'rollback', {
        reason: `phase_${phase}_failed`,
        error: err.message,
        now: params.now,
      })
      saveDeployCheckpoint(params.checkpointPath, cp)
      try {
        if (params.handlers.rollback) {
          await params.handlers.rollback(cp, err)
        }
        cp = transitionCheckpoint(cp, 'rolled_back', {
          reason: 'rollback_succeeded',
          now: params.now,
        })
        saveDeployCheckpoint(params.checkpointPath, cp)
      } catch (rbErr) {
        const rbMessage = rbErr instanceof Error ? rbErr.message : String(rbErr)
        cp = transitionCheckpoint(cp, 'failed', {
          reason: 'rollback_failed',
          error: `${err.message}; rollback: ${rbMessage}`,
          now: params.now,
        })
        saveDeployCheckpoint(params.checkpointPath, cp)
      }
      return cp
    }
  }

  return cp
}

function parseCliArgs(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const val = argv[i + 1]
      if (val && !val.startsWith('--')) {
        out[key] = val
        i++
      } else {
        out[key] = 'true'
      }
    }
  }
  return out
}

export function runCli(argv: readonly string[]): number {
  const cmd = argv[0] ?? 'help'
  const opts = parseCliArgs(argv.slice(1))
  const checkpointPath = opts.checkpoint ?? ''

  switch (cmd) {
    case 'init': {
      if (!checkpointPath || !opts['deploy-id'] || !opts.sha || !opts.env) {
        console.error('Usage: phaseStateMachine.ts init --checkpoint <path> --deploy-id <id> --sha <sha> --env <env>')
        return 2
      }
      const cp = createInitialCheckpoint({
        deployId: opts['deploy-id'],
        targetSha: opts.sha,
        env: opts.env,
      })
      saveDeployCheckpoint(checkpointPath, cp)
      console.log(JSON.stringify(cp))
      return 0
    }
    case 'status': {
      if (!checkpointPath) {
        console.error('Usage: phaseStateMachine.ts status --checkpoint <path>')
        return 2
      }
      console.log(JSON.stringify(loadDeployCheckpoint(checkpointPath)))
      return 0
    }
    case 'advance': {
      if (!checkpointPath || !opts.to) {
        console.error('Usage: phaseStateMachine.ts advance --checkpoint <path> --to <state> [--reason <text>]')
        return 2
      }
      const cp = transitionCheckpoint(loadDeployCheckpoint(checkpointPath), opts.to as DeployState, {
        reason: opts.reason,
        error: opts.error,
      })
      saveDeployCheckpoint(checkpointPath, cp)
      console.log(JSON.stringify(cp))
      return 0
    }
    case 'validate-resume': {
      if (!checkpointPath) {
        console.error('Usage: phaseStateMachine.ts validate-resume --checkpoint <path> [--sha <sha>]')
        return 2
      }
      const res = validateResumeCheckpoint(loadDeployCheckpoint(checkpointPath), opts.sha)
      console.log(JSON.stringify(res))
      return res.resumable ? 0 : 1
    }
    default: {
      console.log('Usage: phaseStateMachine.ts <init|status|advance|validate-resume> --checkpoint <path> ...')
      return cmd === 'help' || cmd === '--help' || cmd === '-h' ? 0 : 2
    }
  }
}

const __filename_ = fileURLToPath(import.meta.url)
if (process.argv[1] && path.resolve(process.argv[1]) === __filename_) {
  process.exit(runCli(process.argv.slice(2)))
}
