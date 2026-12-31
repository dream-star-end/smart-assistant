// Read settings when the operation starts: live knobs must remain live, and injected
// environments must be complete overrides, never overlays on top of the host's secrets.
// No reader here returns process.env or propagates credentials to children.
type Env = NodeJS.ProcessEnv

// Registry defaults are read at resolution time. Explicit deployment/test maps
// are passed to resolver hooks as supplied; never merge the host into those maps.
export function enginePoolSettings(env: Env = process.env): Env {
  return {
    OPENCLAUDE_ENGINES: env.OPENCLAUDE_ENGINES,
    OC_UNIFIED_POOL_SELFHOST_ENABLED: env.OC_UNIFIED_POOL_SELFHOST_ENABLED,
    OC_SELFHOST_ENGINE_LOCAL_TURNS: env.OC_SELFHOST_ENGINE_LOCAL_TURNS,
    OC_REMOTE_DELEGATE_LANE_SELFHOST_POLICY: env.OC_REMOTE_DELEGATE_LANE_SELFHOST_POLICY,
  }
}

export function localClockZone(env: Env = process.env): string {
  return env.TZ || 'Asia/Shanghai'
}

export function seedCronDefaults(env: Env = process.env): boolean {
  return env.OC_SEED_DEFAULT_CRON !== '0'
}

export function preheatOverrides(env: Env = process.env) {
  return {
    concurrent: env.OC_PREHEAT_MAX_CONCURRENT,
    ttl: env.OC_PREHEAT_TTL_MS,
    debounce: env.OC_PREHEAT_DEBOUNCE_MS,
  }
}

export function desktopWorkspaceSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_PROJECT_ROOTS_FILE: env.OPENCLAUDE_PROJECT_ROOTS_FILE,
    OPENCLAUDE_DEFAULT_WORKSPACE: env.OPENCLAUDE_DEFAULT_WORKSPACE,
    OPENCLAUDE_DESKTOP_EXEC_ENV: env.OPENCLAUDE_DESKTOP_EXEC_ENV,
    OPENCLAUDE_ENGINE_CWD: env.OPENCLAUDE_ENGINE_CWD,
    OPENCLAUDE_ADD_DIRS: env.OPENCLAUDE_ADD_DIRS,
  }
}

export function currentAgentId(env: Env = process.env): string {
  return (env.OPENCLAUDE_AGENT_ID ?? env.OC_AGENT_ID ?? '').trim()
}

export function promptAudience(env: Env = process.env): 'admin' | 'user' {
  return env.OC_USER_ROLE === 'admin' ? 'admin' : 'user'
}

export function memberTimeoutSetting(env: Env = process.env): string | undefined {
  return env.OPENCLAUDE_ROUNDTABLE_MEMBER_TIMEOUT_MS?.trim()
}

export function roundtableEnabled(env: Env = process.env): boolean {
  return env.OPENCLAUDE_ROUNDTABLE_RUNTIME !== '0'
}

export function unifiedModelProgress(env: Env = process.env): boolean {
  return env.OC_GATEWAY_UNIFIED_MODEL_PROGRESS !== '0'
}

export function dispatchSweepPeriod(env: Env = process.env): number {
  const ms = Number(env.OC_TURN_DISPATCH_SWEEP_MS)
  return Number.isFinite(ms) && ms > 0 ? Math.min(Math.max(ms, 1_000), 600_000) : 60_000
}

export function remoteMountOr(fallback: string, env: Env = process.env): string {
  const value = env.OC_REMOTE_POOL_MOUNT
  return value?.startsWith('/') && !value.includes('..') ? value.replace(/\/+$/, '') : fallback
}

function switchSetting(value: string | undefined): boolean | undefined {
  const raw = value?.trim().toLowerCase()
  if (raw === 'off' || raw === '0' || raw === 'false') return false
  if (raw === 'on' || raw === '1' || raw === 'true') return true
  return undefined
}

export function failoverSetting(env: Env = process.env) {
  return switchSetting(env.OC_ANTIGRAVITY_FAILOVER)
}

export function persistentProcessSettings(env: Env = process.env) {
  return {
    enabled: switchSetting(env.OC_ANTIGRAVITY_PERSISTENT_PROCESS) ?? true,
    idleMs: env.OC_ANTIGRAVITY_PERSISTENT_IDLE_MS?.trim(),
  }
}

export function thinkingWatcherSettings(env: Env = process.env) {
  return {
    enabled: switchSetting(env.OC_ANTIGRAVITY_THINKING_WATCHER) ?? true,
    pollMs: env.OC_ANTIGRAVITY_THINKING_POLL_MS?.trim(),
  }
}

export function ccbProcessSettings(env: Env = process.env) {
  return {
    subagent: env.OPENCLAUDE_CCB_SUBAGENT_MODEL?.trim(),
    secondary: env.OPENCLAUDE_SECONDARY_MODEL?.trim(),
    maxStdoutBytes: Number(env.OPENCLAUDE_CCB_MAX_STDOUT_BUF_BYTES),
  }
}

export function getCatchupMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_CATCHUP_MIN
  if (raw === undefined || raw.trim() === '') return 15
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 15
  return Math.trunc(n)
}

export function getMaxJobs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_MAX_JOBS
  if (raw === undefined || raw.trim() === '') return 50
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 50
  return Math.trunc(n)
}

export function getMaxPerHour(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_MAX_PER_HOUR
  if (raw === undefined || raw.trim() === '') return 12
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 12
  return Math.trunc(n)
}

export function getMaxConcurrentJobs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_MAX_CONCURRENT_JOBS
  if (raw === undefined || raw.trim() === '') return 16
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 1) return 16
  return n
}

/** 强制门 env:master flag 开启时由 supervisor 注入,容器侧同构 fail-closed。 */
const REQUIRE_AUTHORITY_ENV = 'OC_MODEL_AUTHORITY'

/**
 * flag 门的**单一权威**判定(`OC_MODEL_AUTHORITY=1`)。
 *
 * 两条路径同读这里:
 *   - bridge turn:inbound 必须带有效 authority(ModelAuthorityConsumer.required);
 *   - 本地路径(cron/synthetic/delegate/wechat/prewarm):判定源必须是 master 的 catalog
 *     投影(server.ts resolveLocalExecutionIfEnforced;registry.resolveEngine 的 requireAuthority 门)。
 *
 * 两者**不允许各自解释 flag** —— 半开状态(bridge 强制、本地仍 baked)正是本批要消灭的
 * 旁路形状:本地路径会继续用镜像里的 baked 表判 engine/可用性,与 catalog 漂移。
 * flag 未设 → 恒 false → 全部旧行为零变化(个人版 / 过渡期)。
 */
export function isModelAuthorityRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[REQUIRE_AUTHORITY_ENV] === '1'
}

/**
 * selfhost 豁免门(`OC_SELFHOST_ENGINE_LOCAL_TURNS=1`,deploy-v5-selfhost 显式写入):
 * 允许 engine-reported 计费引擎(codex/grok/cursor)在本地 turn
 * (delegate / skill-eval / 无 envelope inbound)上执行。
 *
 * 语义(单租户自用部署的知情选择):
 *   - delegate 的 codex/grok 路径会向 master 签 requestId + inflight journal
 *     (见 handleDelegateTask),usage 进 usage_records.mode=delegate。
 *   - 其它无 envelope 本地 turn 仍可能拿不到 bridge requestId;token 统计仍落
 *     event/usage log(turn.completed)与 durable tape(engineBilling)。
 *   - 生产(claudeai.chat)**不设此 env** -> decideLocalExecution 的 DELEGATE_CODEX_UNSUPPORTED
 *     与 sessionManager 的 CODEX_BILLING_GUARD 维持原样 fail-closed,零行为变化。
 *   - 两处消费点(decideLocalExecution 真值表 / CODEX_BILLING_GUARD)同读本判定,
 *     不允许各自解释 -- 与 isModelAuthorityRequired 同构的单一权威。
 */
const SELFHOST_ENGINE_LOCAL_TURNS_ENV = 'OC_SELFHOST_ENGINE_LOCAL_TURNS'
export function isEngineLocalTurnExempt(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SELFHOST_ENGINE_LOCAL_TURNS_ENV] === '1'
}

// Telemetry gets two live inputs, never a copy of the deployment environment.
// A level override must not pin the native-link switch, or vice versa.
export const gatewayLogInputs = Object.freeze({
  level: (env: Env = process.env) => env.OPENCLAUDE_LOG_LEVEL,
  nativeLinksEnabled: (env: Env = process.env) => isEngineLocalTurnExempt(env),
})

/**
 * OCV5-22 phase 0 / stage 1 feature flags.
 *
 * OC_DELEGATE_SM=0 (default) keeps today's in-memory Map UX (running/done/expired).
 * OC_DELEGATE_SM=1 enables queued/failure_class/owner-lease/callback-owner.
 * OC_DELEGATE_DURABLE=0 (default) keeps JSON snapshots; 1 writes WAL SQLite.
 * OC_DELEGATE_NOTIFIER=0 (default) keeps Completer origin-inject; 1 enables
 * the EngineNotifier side channel (requires SM && DURABLE).
 * OC_DELEGATE_CUTOVER=0 (default) keeps today's recycle/SIGTERM path; 1 enables
 * BeginCutover freeze + runningDelegateJobs drain (requires SM && DURABLE && NOTIFIER).
 * OC_DELEGATE_INFLIGHT_SURFACE=0 (default) keeps today's turn_status working-detail
 * only; 1 dual-writes a session-level inflight slot (design v3 §N4 / R2).
 * OC_DELEGATE_INLINE_PUSH_CCB=0 / OC_DELEGATE_INLINE_PUSH_CODEX=0 (default)
 * keep the R0/R1 duck-type stdin probe; 1 uses EngineAdapter.writeDelegateTerminal.
 * Production semantics require both SM and durable on (design v3 §4).
 * Resume occupancy + idempotency is a bugfix and is always on.
 */
function delegateFlagOn(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = String(env[key] ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'on'
}

export function isDelegateSmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return delegateFlagOn(env, 'OC_DELEGATE_SM')
}

export function isDelegateDurableEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return delegateFlagOn(env, 'OC_DELEGATE_DURABLE')
}

/** Production durable path is SM && DURABLE. A lone DURABLE=1 is a no-op flag. */
export function isDelegateDurableEffective(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDelegateSmEnabled(env) && isDelegateDurableEnabled(env)
}

/**
 * R0/R1 EngineNotifier. Default off. Production notify requires SM && DURABLE
 * && NOTIFIER so SM=0 or DURABLE=0 stays byte-equivalent to 38c70b490.
 */
export function isDelegateNotifierEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return delegateFlagOn(env, 'OC_DELEGATE_NOTIFIER')
}

export function isDelegateNotifierEffective(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDelegateDurableEffective(env) && isDelegateNotifierEnabled(env)
}

export function buildProbeSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    OPENCLAUDE_DEFAULT_WORKSPACE: env.OPENCLAUDE_DEFAULT_WORKSPACE,
    PATH: env.PATH,
    ANDROID_HOME: env.ANDROID_HOME,
    ANDROID_SDK_ROOT: env.ANDROID_SDK_ROOT,
    HARMONYOS_SDK_HOME: env.HARMONYOS_SDK_HOME,
    DEVECO_SDK_HOME: env.DEVECO_SDK_HOME,
    OHOS_SDK_HOME: env.OHOS_SDK_HOME,
  }
}

export function qmdPathSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    OPENCLAUDE_QMD_WARM_EMBED: env.OPENCLAUDE_QMD_WARM_EMBED,
    OPENCLAUDE_QMD_MODEL_DIR: env.OPENCLAUDE_QMD_MODEL_DIR,
    OPENCLAUDE_CORE_MEMORY_MODEL_DIR: env.OPENCLAUDE_CORE_MEMORY_MODEL_DIR,
  }
}

// Project assets, project binding and remote prompt slots use the supervisor's
// original pair as-is: no trimming, token-file fallback or mixing sources.
export function directMasterSettings(env: Env = process.env) {
  return {
    baseUrl: env.OPENCLAUDE_V3_MASTER_BASE_URL,
    bearer: env.OPENCLAUDE_V3_CONTAINER_TOKEN,
  }
}

export function hasDirectMaster(env: Env = process.env): boolean {
  return Boolean(env.OPENCLAUDE_V3_MASTER_BASE_URL && env.OPENCLAUDE_V3_CONTAINER_TOKEN)
}

export function remoteMcpTimingSettings(env: Env = process.env) {
  return {
    listTtl: env.OPENCLAUDE_REMOTE_MCP_LIST_TTL_MS,
    listTimeout: env.OPENCLAUDE_REMOTE_MCP_LIST_TIMEOUT_MS,
    callTimeout: env.OPENCLAUDE_REMOTE_MCP_CALL_TIMEOUT_MS,
  }
}

// Resolve this at each response, not when creating a long-lived bridge. The
// transport independently owns endpoint/token-file selection and fallback.
export function containerRedactionSettings(env: Env = process.env) {
  return { OPENCLAUDE_V3_CONTAINER_TOKEN: env.OPENCLAUDE_V3_CONTAINER_TOKEN }
}

export function containerOwnerSetting(env: Env = process.env): string | undefined {
  return env.OC_USER_ID
}

export function baselineSkillsDirSetting(env: Env = process.env): string | undefined {
  return env.OPENCLAUDE_BASELINE_SKILLS_DIR?.trim() || undefined
}

// Catalog readiness, unlike raw project transport, rejects whitespace-only values.
export function hasContainerCatalogEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim() && env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim(),
  )
}

/**
 * Stage 3 cutover immunity. Default off. Production freeze/drain/ClaimPaused
 * requires SM && DURABLE && NOTIFIER && CUTOVER so a lone CUTOVER=1 is a no-op.
 */
export function isDelegateCutoverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return delegateFlagOn(env, 'OC_DELEGATE_CUTOVER')
}

export function isDelegateCutoverEffective(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDelegateNotifierEffective(env) && isDelegateCutoverEnabled(env)
}

/**
 * R2 session-level inflight surface. Default off. A lone INFLIGHT_SURFACE=1
 * enables the slot (in-process always; restart rebuild uses durable jobs when
 * SM&&DURABLE). Flag-off is byte-equivalent to 653ef6339 for turn_status.
 */
export function isDelegateInflightSurfaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return delegateFlagOn(env, 'OC_DELEGATE_INFLIGHT_SURFACE')
}

export function isDelegateInflightSurfaceEffective(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDelegateInflightSurfaceEnabled(env)
}

/**
 * R3 档 A InlinePush. Default off per engine. A lone flag is a no-op until
 * EngineNotifier is effective (SM && DURABLE && NOTIFIER); server wiring
 * only reaches this predicate from the notifier port.
 * Flag-off keeps the R0/R1 duck-type stdin probe (653ef6339 equivalent).
 */
export function isDelegateInlinePushCcbEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return delegateFlagOn(env, 'OC_DELEGATE_INLINE_PUSH_CCB')
}

export function isDelegateInlinePushCodexEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return delegateFlagOn(env, 'OC_DELEGATE_INLINE_PUSH_CODEX')
}

export function resolveDelegateCallbackOwner(
  env: NodeJS.ProcessEnv = process.env,
): 'job' | 'intent' {
  const raw = String(env.OC_DELEGATE_CALLBACK_OWNER ?? '').trim().toLowerCase()
  if (raw === 'intent') return 'intent'
  if (raw === 'job') return 'job'
  // SM on still defaults to job, but Completer + snapshot persist must be live
  // before any shadow is deleted (see recover + shutdown).
  return isDelegateSmEnabled(env) ? 'job' : 'intent'
}

export function gatewayBridgeIp(env: Env = process.env): string {
  return env.OPENCLAUDE_TRUST_BRIDGE_IP || ''
}

export function containerInstanceId(env: Env = process.env): number | null {
  return Number(env.OC_CONTAINER_ID) || null
}

export function turnRuntimeBase(env: Env = process.env) {
  return env.OC_TURN_RUNTIME_BASE
}

export function codexFeatureSettings(env: Env = process.env) {
  return {
    OC_CODEX_NATIVE_MULTI_AGENT: env.OC_CODEX_NATIVE_MULTI_AGENT,
    OC_CODEX_REASONING_SUMMARY: env.OC_CODEX_REASONING_SUMMARY,
  }
}

export function codexMcpSettings(env: Env = process.env) {
  return { OPENCLAUDE_CODEX_MCP_TOOL_TIMEOUT_SEC: env.OPENCLAUDE_CODEX_MCP_TOOL_TIMEOUT_SEC }
}

export function platformHome(env: Env = process.env) {
  return env.OPENCLAUDE_HOME
}

// Preserve the raw value for child argv and omit the key entirely when unset.
export function baselineSkillsEnv(env: Env = process.env): Record<string, string> {
  const child: Record<string, string> = {}
  const path = env.OPENCLAUDE_BASELINE_SKILLS_DIR
  if (path) child.OPENCLAUDE_BASELINE_SKILLS_DIR = path
  return child
}

export function cursorStallSetting(env: Env = process.env) {
  return env.OPENCLAUDE_CURSOR_SAND_STALL_MS
}

export function cursorRelaySettings(env: Env = process.env) {
  return { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN: env.ANTHROPIC_AUTH_TOKEN }
}

// This is the probe's input only. It must never be copied into child configuration.
export function mcpEndpointProbeSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_REMOTE_MCP_BRIDGE_DISABLED: env.OPENCLAUDE_REMOTE_MCP_BRIDGE_DISABLED,
    OPENCLAUDE_V3_MASTER_BASE_URL: env.OPENCLAUDE_V3_MASTER_BASE_URL,
    OPENCLAUDE_V3_CONTAINER_TOKEN: env.OPENCLAUDE_V3_CONTAINER_TOKEN,
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE,
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    HOME: env.HOME,
  }
}

export function mcpBridgeLaunchSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    OPENCLAUDE_V3_MASTER_BASE_URL: env.OPENCLAUDE_V3_MASTER_BASE_URL,
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE,
    OPENCLAUDE_REMOTE_MCP_LIST_TTL_MS: env.OPENCLAUDE_REMOTE_MCP_LIST_TTL_MS,
    OPENCLAUDE_REMOTE_MCP_LIST_TIMEOUT_MS: env.OPENCLAUDE_REMOTE_MCP_LIST_TIMEOUT_MS,
    OPENCLAUDE_REMOTE_MCP_CALL_TIMEOUT_MS: env.OPENCLAUDE_REMOTE_MCP_CALL_TIMEOUT_MS,
  }
}

export function standbyToolHostSettings(env: Env = process.env) {
  return { OC_CC5_TOOLHOST_STANDBY: env.OC_CC5_TOOLHOST_STANDBY }
}

export function officialClaudeBinaryPath(env: Env = process.env): string {
  return env.OPENCLAUDE_OFFICIAL_CLAUDE_PATH?.trim() || '/usr/local/bin/claude'
}

/** Only the CCB deadline input; the budget helper owns parsing and tool-only caps. */
export function ccbMcpDeadlineSettings(env: Env = process.env) {
  return { MCP_TOOL_TIMEOUT: env.MCP_TOOL_TIMEOUT }
}

/** Local preflight only. Never pass host credentials, shell or proxy settings to the probe. */
export function desktopNativeProbeSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    OPENCLAUDE_DEFAULT_WORKSPACE: env.OPENCLAUDE_DEFAULT_WORKSPACE,
    OPENCLAUDE_DESKTOP_EXEC_ENV: env.OPENCLAUDE_DESKTOP_EXEC_ENV,
  }
}

// Desktop capability checks consume only the trusted process switches, never
// the merged tool-host environment or a per-agent override. Read again per turn.
export function desktopComputerTurnSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_DESKTOP_EXEC_ENV: env.OPENCLAUDE_DESKTOP_EXEC_ENV,
    OC_DESKTOP_COMPUTER_USE: env.OC_DESKTOP_COMPUTER_USE,
  }
}

// Lane startup merges the host environment back in after prompt construction.
// Never pass local IPC credentials, the egress proxy or Electron launch controls
// through to an approved user command. Windows environment names ignore case.
const PRIVATE_SHELL_ENV =
  /^(?:OC_|OPENCLAUDE_|CLARVY_|ANTHROPIC_AUTH_TOKEN$|ANTHROPIC_BASE_URL$|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$)/i

export function desktopShellEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key]) => !PRIVATE_SHELL_ENV.test(key)))
}

// These controls are for the in-process native host, not its child shell.
// Preserve the ordinary desktop environment and exact-case override ordering.
// A second, stricter projection (desktopShellEnvironment) runs at every spawn.
const DESKTOP_TOOL_HOST_CONTROLS = new Set([
  'OPENCLAUDE_DESKTOP_EXEC_ENV', 'OC_DESKTOP_COMPUTER_USE', 'OPENCLAUDE_GIT_BASH',
  'OPENCLAUDE_ENGINE_CWD', 'OPENCLAUDE_ADD_DIRS', 'OPENCLAUDE_PROJECT_ROOTS_FILE',
  'OPENCLAUDE_DEFAULT_WORKSPACE',
])

export function desktopToolHostEnvironment(overlay: Env, base: Env = process.env): Env {
  const merged = { ...base, ...overlay }
  return Object.fromEntries(Object.entries(merged).filter(([key]) =>
    DESKTOP_TOOL_HOST_CONTROLS.has(key) || !PRIVATE_SHELL_ENV.test(key),
  ))
}

export function laneStandbySelection(env: Env = process.env) {
  return { ...standbyToolHostSettings(env), OPENCLAUDE_DESKTOP_EXEC_ENV: env.OPENCLAUDE_DESKTOP_EXEC_ENV }
}

export function managedHookSettings(env: Env = process.env) {
  return { OC_CODEX_ADMISSION_PUBLIC: env.OC_CODEX_ADMISSION_PUBLIC }
}

/** No inherited provider environment, auth directory or journal override.
 * The launcher uses env -i; a new variable must be reviewed before use. */
export function isolatedWorkerHome(env: NodeJS.ProcessEnv, cwd: string | undefined) {
  const allowed = new Set(['HOME', 'OPENCLAUDE_HOME', 'CODEX_HOME', 'PATH', 'OC_SELFHOST_ENGINE_LOCAL_TURNS'])
  return Object.keys(env).every(k => allowed.has(k)) &&
    env.PATH === '/usr/local/bin:/usr/bin:/bin' && env.OC_SELFHOST_ENGINE_LOCAL_TURNS === '1' &&
    env.HOME === '/tmp' && env.OPENCLAUDE_HOME === '/tmp/probe' &&
    /^\/tmp\/oc-real-[\w-]+$/.test(env.CODEX_HOME ?? '') && env.CODEX_HOME === cwd
}

// Evaluate against the entire environment: projecting allowed keys before
// checking the isolated worker would accidentally hide forbidden additions.
export function isCurrentIsolatedWorkerHome(cwd: string | undefined): boolean {
  return isolatedWorkerHome(process.env, cwd)
}

export function antigravityNodeOptionsSetting(env: Env = process.env) {
  return env.NODE_OPTIONS
}

export function antigravityCacheTtlSetting(env: Env = process.env) {
  return env.OC_ANTIGRAVITY_PROMPT_CACHE_TTL_MS
}

export function antigravityComposeSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    OPENCLAUDE_BASELINE_SKILLS_DIR: env.OPENCLAUDE_BASELINE_SKILLS_DIR,
    OPENCLAUDE_PLATFORM_PROMPTS_DIR: env.OPENCLAUDE_PLATFORM_PROMPTS_DIR,
    OC_USER_ROLE: env.OC_USER_ROLE,
  }
}

export function memoryMcpLaunchSettings(env: Env = process.env) {
  return {
    OC_MCP_MEMORY_DAEMON: env.OC_MCP_MEMORY_DAEMON,
    OPENCLAUDE_BASELINE_SKILLS_DIR: env.OPENCLAUDE_BASELINE_SKILLS_DIR,
  }
}

export function antigravityProjectionSettings(env: Env = process.env) {
  return {
    ...memoryMcpLaunchSettings(env),
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    OC_MAX_CONCURRENT_LOCAL_SWARMS: env.OC_MAX_CONCURRENT_LOCAL_SWARMS,
  }
}

/** Read the launch-time denylist without adding it to other child environments. */
export function disabledMemoryMcpTools(env: Env = process.env): ReadonlySet<string> {
  return new Set(env.OPENCLAUDE_MCP_MEMORY_DISABLE?.split(',').map(name => name.trim()).filter(Boolean))
}

export function piProgramSettings(env: Env = process.env) {
  return { OPENCLAUDE_HOME: env.OPENCLAUDE_HOME, OC_PI_CLI_BIN: env.OC_PI_CLI_BIN }
}

export type PiTimeoutName =
  | 'OC_PI_INIT_TIMEOUT_MS'
  | 'OC_PI_PROMPT_ACK_TIMEOUT_MS'
  | 'OC_PI_STREAM_STALL_TIMEOUT_MS'
  | 'OC_PI_FIRST_CHUNK_TIMEOUT_MS'
  | 'OC_PI_ABORT_GRACE_MS'
  | 'OC_PI_COMPACT_TIMEOUT_MS'

export function piTimeoutMs(name: PiTimeoutName, fallback: number, env: Env = process.env): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function resolveDelegateJobsDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENCLAUDE_DELEGATE_JOBS_DB?.trim()
  if (override) return override
  const home = env.OPENCLAUDE_HOME?.trim() || join(homedir(), '.openclaude')
  return join(home, 'delegate-jobs.db')
}

import { MEMBER_DELEGATIONS_PER_TURN_DEFAULT, readServerFeatures, resolveContextFeature } from '@openclaude/protocol/portable'

// Bind the gateway singleton once, not a snapshot. Every reservation sees the
// current Master value (including LKG), then the live environment and protocol default.
let memberLimitReader: (() => unknown) | undefined
export function bindMemberDelegationLimitReader(read: () => unknown): () => number {
  if (memberLimitReader) throw new Error('member delegation configuration already bound')
  memberLimitReader = read
  return resolveMemberDelegationsPerTurn
}

export function resolveMemberDelegationsPerTurn(): number {
  // An isolated hook without its gateway must not grant capacity using a stale fallback.
  if (!memberLimitReader) throw new Error('member delegation configuration is not bound')
  const hot = memberLimitReader()
  if (typeof hot === 'number' && Number.isFinite(hot) && hot >= 1) return Math.floor(hot)
  if (typeof hot === 'string' && hot.trim() !== '') {
    const parsedHot = Number(hot.trim())
    if (Number.isFinite(parsedHot) && parsedHot >= 1) return Math.floor(parsedHot)
  }
  const raw = Number(process.env.OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN)
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : MEMBER_DELEGATIONS_PER_TURN_DEFAULT
}

export function transientRetrySettings(env: Env = process.env) {
  return { OPENCLAUDE_TRANSIENT_BREAKER: env.OPENCLAUDE_TRANSIENT_BREAKER }
}

// Assistant classifier: the connector still verifies a paired endpoint; never
// forward its inputs to a runner or fall through from an injected empty source.
export function assistantRouterEndpointSettings(env: Env = process.env) {
  return {
    HOME: env.HOME,
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    OPENCLAUDE_V3_MASTER_BASE_URL: env.OPENCLAUDE_V3_MASTER_BASE_URL,
    ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE,
    OPENCLAUDE_V3_CONTAINER_TOKEN: env.OPENCLAUDE_V3_CONTAINER_TOKEN,
  }
}

export function remoteRelayHttpSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_REMOTE_RELAY_URL: env.OPENCLAUDE_REMOTE_RELAY_URL,
    OPENCLAUDE_LOCAL_BRIDGE_TOKEN: env.OPENCLAUDE_LOCAL_BRIDGE_TOKEN,
  }
}

export function hasRemoteStandbyIdentity(env: Env = process.env): boolean {
  return Boolean(env.OPENCLAUDE_V3_CONTAINER_TOKEN)
}

// The prewarmed (unclaimed) host and an attached lane deliberately have
// different inherited-env policies. Neither returns the raw source.
const STANDBY_CREDENTIAL_ENV_RE =
  /(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD|PRIVATE_KEY|COOKIE|SESSION_TOKEN|BEARER|CREDENTIAL)(?:$|_)|^(?:ANTHROPIC|CLAUDE_CODE_OAUTH|OPENAI|GEMINI|GOOGLE|GROK|XAI|DEEPSEEK|OPENCLAUDE_V3_CONTAINER_TOKEN|OPENCLAUDE_TOOL_BROKER_|OC_TOOL_BROKER_)/i

export function standbyToolHostInheritance(baseEnv: Env = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (STANDBY_CREDENTIAL_ENV_RE.test(key)) continue
    sanitized[key] = value
  }
  return sanitized
}

/** Never handed to a remote lane's container tool host: it makes no model calls. */
const CC5_LANE_CREDENTIAL_ENV =
  /^(?:ANTHROPIC_|CLAUDE_CODE_OAUTH|OPENAI_|GEMINI_|GOOGLE_API|NODE_OPTIONS$)|(?:_API_KEY|_AUTH_TOKEN|_SECRET)$/

export function remoteToolLaneInheritance(source: Env = process.env): Record<string, string> {
  const laneEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (
      value !== undefined &&
      !CC5_LANE_CREDENTIAL_ENV.test(key) &&
      !key.startsWith('OPENCLAUDE_TOOL_BROKER_') &&
      !key.startsWith('OC_TOOL_BROKER_')
    ) {
      laneEnv[key] = value
    }
  }
  return laneEnv
}

/** Node's test runner may inherit the caller's real storage root. */
export function useIsolatedFailureJournal(env: Env = process.env): boolean {
  return Boolean(env.NODE_TEST_CONTEXT)
}

export function resolveDelegateInflightSurfaceDbPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.OPENCLAUDE_DELEGATE_INFLIGHT_DB?.trim()
  if (override) return override
  return join(dirname(resolveDelegateJobsDbPath(env)), 'delegate-inflight-surface.db')
}

/** Exact container path check: no trimming or home-directory fallback. */
export function nativeCodexHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CODEX_HOME
}

/** Non-secret personal memory runtime flags forwarded to MCP subprocesses so
 * they can use the container gateway's loopback managed embed/decide proxy
 * without ever receiving plaintext EMBEDDING_API_KEY (OCV5-1729). */
export function personalMemoryBridgeSettings(env: Env = process.env): Record<string, string> {
  if (env.OC_SELFHOST_ENGINE_LOCAL_TURNS !== '1' || env.EMBEDDING_PROVIDER !== 'gemini') return {}
  const out: Record<string, string> = {
    OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
    EMBEDDING_PROVIDER: 'gemini',
    ...(!resolveContextFeature('memory53Ranking', env.OC_CONTEXT_GOVERNANCE)
      ? { OC_CONTEXT_GOVERNANCE: 'memory53Ranking=off' } : {}),
  }
  for (const key of [
    'EMBEDDING_MODEL',
    'EMBEDDING_DIMENSIONS',
    'EMBEDDING_BASE_URL',
    'EMBEDDING_BATCH_SIZE',
    'OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC',
  ] as const) {
    const value = env[key]
    if (value !== undefined && value !== '') out[key] = value
  }
  return out
}

export function serverFeatureSnapshot(env: Env = process.env) {
  return readServerFeatures(env)
}
