// Session and delegation policy inputs. The consuming domains own validation,
// hot-config precedence, and caps. No boot snapshot: a default is read on use.
type Env = NodeJS.ProcessEnv

export function authorityRequirement(env: Env = process.env) {
  return {
    OC_MODEL_AUTHORITY: env.OC_MODEL_AUTHORITY,
  }
}

export function usesLiveSettings(env?: Env): boolean {
  return env === undefined || env === process.env
}

export function actionPolicySettings(env: Env = process.env) {
  return {
    OPENCLAUDE_ACTION_POLICY: env.OPENCLAUDE_ACTION_POLICY,
  }
}

export function delegateDrainSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_DELEGATE_INTERRUPT_DRAIN_MS: env.OPENCLAUDE_DELEGATE_INTERRUPT_DRAIN_MS,
    OPENCLAUDE_DELEGATE_SHUTDOWN_WAIT_MS: env.OPENCLAUDE_DELEGATE_SHUTDOWN_WAIT_MS,
    OPENCLAUDE_DELEGATE_OUTPUT_DRAIN_WAIT_MS: env.OPENCLAUDE_DELEGATE_OUTPUT_DRAIN_WAIT_MS,
    OPENCLAUDE_DELEGATE_SUBMIT_SETTLE_MS: env.OPENCLAUDE_DELEGATE_SUBMIT_SETTLE_MS,
  }
}

export function delegateCapacitySettings(env: Env = process.env) {
  return {
    OPENCLAUDE_DELEGATE_MAX_CONCURRENT: env.OPENCLAUDE_DELEGATE_MAX_CONCURRENT,
    OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS: env.OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS,
  }
}

export function syntheticTurnModel(env: Env = process.env) {
  return env.OPENCLAUDE_SYNTHETIC_TURN_MODEL
}

export function circuitCooldownSetting(env: Env = process.env) {
  return env.OPENCLAUDE_TASKBOARD_CIRCUIT_COOLDOWN_MS
}

export function autoCompactRatioSetting(env: Env = process.env) {
  return env.OC_AUTO_COMPACT_RATIO
}

export function autoCompactSetting(env: Env = process.env) {
  return enabledUnlessExplicitlyOff(env.OC_AUTO_COMPACT)
}

export function swarmWorkerLimit(env: Env = process.env) {
  return env.OC_REMOTE_SWARM_MAX_WORKERS
}

export function releaseJobDirectory(env: Env = process.env) {
  return env.OC_V5_RELEASE_JOB_DIR
}

export function efficiencyModelSetting(env: Env = process.env) {
  return env.OPENCLAUDE_MAIN_MODEL
}

export function autoSemanticConsolidation(env: Env = process.env) {
  return enabledUnlessExplicitlyOff(env.OC_AUTO_SEMANTIC_CONSOLIDATE)
}

export function delegatePressureLimit(env: Env = process.env) {
  return env.OPENCLAUDE_DELEGATE_MEMORY_PRESSURE_RATIO
}

export function hiddenDelegationLimit(env: Env = process.env) {
  return env.OPENCLAUDE_HIDDEN_DELEGATIONS_PER_TURN
}

export function delegateQueueWait(env: Env = process.env) {
  return env.OPENCLAUDE_DELEGATE_QUEUE_WAIT_MS
}

export function delegatePerParentLimit(env: Env = process.env) {
  return env.OPENCLAUDE_DELEGATE_MAX_PER_PARENT
}

export function delegateIntentSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_SEND_TO_AGENT_INTENT_DIR: env.OPENCLAUDE_SEND_TO_AGENT_INTENT_DIR,
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
  }
}

export function delegateSnapshotSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_DELEGATE_JOB_SNAPSHOT_DIR: env.OPENCLAUDE_DELEGATE_JOB_SNAPSHOT_DIR,
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
  }
}

export function delegateCutoverSettings(env: Env = process.env) {
  return {
    OC_DELEGATE_CUTOVER_FREEZE_MS: env.OC_DELEGATE_CUTOVER_FREEZE_MS,
  }
}

export function delegateJobSettings(env: Env = process.env) {
  return {
    OC_DELEGATE_HEARTBEAT_TIMEOUT_MS: env.OC_DELEGATE_HEARTBEAT_TIMEOUT_MS,
    OPENCLAUDE_DELEGATE_JOB_TTL_MS: env.OPENCLAUDE_DELEGATE_JOB_TTL_MS,
  }
}

export function delegateTimeoutSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_DELEGATE_IDLE_TIMEOUT_MS: env.OPENCLAUDE_DELEGATE_IDLE_TIMEOUT_MS,
    OPENCLAUDE_DELEGATE_CHECK_INTERVAL_MS: env.OPENCLAUDE_DELEGATE_CHECK_INTERVAL_MS,
  }
}

export function advisorEngineSettings(env: Env = process.env) {
  return {
    OC_ADVISOR_OPEN_ENGINES: env.OC_ADVISOR_OPEN_ENGINES,
  }
}

export function verificationGuardSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_VERIFICATION_BUDGET_MS: env.OPENCLAUDE_VERIFICATION_BUDGET_MS,
    OC_SELFHOST_DOGFOOD: env.OC_SELFHOST_DOGFOOD,
  }
}

export function boxBudgetSettings(env: Env = process.env) {
  return {
    OC_BOX_AUTO_COMPACT_WINDOW: env.OC_BOX_AUTO_COMPACT_WINDOW,
    OC_BOX_IDLE_PRE_EXPIRY_MS: env.OC_BOX_IDLE_PRE_EXPIRY_MS,
  }
}

export function boxCompactSettings(env: Env = process.env) {
  return {
    OC_BOX_IDLE_COMPACT_ALWAYS: env.OC_BOX_IDLE_COMPACT_ALWAYS,
    OC_BOX_IDLE_PROOF_WAIT_MS: env.OC_BOX_IDLE_PROOF_WAIT_MS,
  }
}

export function boxTurnSettings(env: Env = process.env) {
  return {
    OC_BOX_IDLE_TURN_TIMEOUT_MS: env.OC_BOX_IDLE_TURN_TIMEOUT_MS,
  }
}

export function residentMemorySettings(env: Env = process.env) {
  return {
    OC_MAX_RESIDENT_RUNNERS: env.OC_MAX_RESIDENT_RUNNERS,
    OC_MEMORY_PRESSURE_RATIO: env.OC_MEMORY_PRESSURE_RATIO,
  }
}

export function reviewStoreSettings(env: Env = process.env) {
  return {
    OC_CONTENT_REVIEW_DB: env.OC_CONTENT_REVIEW_DB,
    OC_SESSIONS_STORE: env.OC_SESSIONS_STORE,
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
  }
}

export function contextFacadeSettings(env: Env = process.env) {
  return {
    OC_CONTEXT_FACADE: env.OC_CONTEXT_FACADE,
  }
}

export function efficiencyHookSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_EFFICIENCY_HOOK_TIMEOUT_MS: env.OPENCLAUDE_EFFICIENCY_HOOK_TIMEOUT_MS,
  }
}

export function envelopeDedupSettings(env: Env = process.env) {
  return {
    OC_RESUMED_ENVELOPE_DEDUP: env.OC_RESUMED_ENVELOPE_DEDUP,
  }
}

export function reviewEnabledSettings(env: Env = process.env) {
  return {
    OC_JEV_CONTENT_REVIEW: env.OC_JEV_CONTENT_REVIEW,
  }
}

export function windowsProfileSettings(env: Env = process.env) {
  return {
    USERPROFILE: env.USERPROFILE,
  }
}

export function freezeSettings(env: Env = process.env) {
  return {
    OC_PROMPT_FREEZE: env.OC_PROMPT_FREEZE,
  }
}

export function registryDirectorySettings(env: Env = process.env) {
  return {
    OC_BASH_REGISTRY_DIR: env.OC_BASH_REGISTRY_DIR,
    OPENCLAUDE_STATE_DIR: env.OPENCLAUDE_STATE_DIR,
    OPENCLAUDE_RUNTIME_DIR: env.OPENCLAUDE_RUNTIME_DIR,
  }
}

export function taskboardFeatureSettings(env: Env = process.env) {
  return {
    OC_TASKBOARD_ENABLED: env.OC_TASKBOARD_ENABLED,
  }
}

export function workspaceSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_DEFAULT_WORKSPACE: env.OPENCLAUDE_DEFAULT_WORKSPACE,
  }
}

export function wsPayloadSettings(env: Env = process.env) {
  return {
    OC_WS_MAX_PAYLOAD_BYTES: env.OC_WS_MAX_PAYLOAD_BYTES,
    OC_WS_LEGACY_BASE64_MAX_BYTES: env.OC_WS_LEGACY_BASE64_MAX_BYTES,
  }
}

export function projectSearchSettings(env: Env = process.env) {
  return {
    OC_PROJECT_CONTEXT: env.OC_PROJECT_CONTEXT,
    OC_P5_PROJECT_SEARCH: env.OC_P5_PROJECT_SEARCH,
  }
}

export function configuredLedgerRetentionMs(env: Env = process.env) {
  const days = Number.parseFloat(String(env.OC_DELEGATE_LEDGER_RETENTION_DAYS ?? ''))
  if (!Number.isFinite(days) || days <= 0) return undefined
  return Math.round(days * 24 * 60 * 60_000)
}

export function skillRegressionSchedule(env: Env = process.env) {
  return {
    checkMs: Number(env.OC_SKILL_REGRESSION_CHECK_MS) || 60 * 60 * 1000,
    minGapMs: Number(env.OC_SKILL_REGRESSION_MIN_GAP_MS) || 22 * 60 * 60 * 1000,
  }
}

function enabledUnlessExplicitlyOff(value: string | undefined): boolean {
  const raw = value?.trim().toLowerCase()
  return raw !== 'off' && raw !== '0' && raw !== 'false'
}

export function enginePreheatDeadlineMs(fallback: number, env: Env = process.env) {
  const raw = Number(env.OC_ENGINE_PREHEAT_DEADLINE_MS)
  return Number.isFinite(raw) && raw >= 20 ? Math.floor(raw) : fallback
}

export function enginePreheatSetting(env: Env = process.env) {
  return env.OC_ENGINE_PREHEAT
}
