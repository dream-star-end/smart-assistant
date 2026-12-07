/**
 * Master-side two-phase container stop fence (OCV5-944).
 *
 * Separates two lifecycle states once `v3staleRuntimeRoll` initiates `docker stop`
 * (or remote `containerService.stop`) on an `agent_containers.id`:
 *   1. `inFlight`: `stopDockerThenConvergeVanished` is actively executing right now.
 *      `v3ensureRunning` yields `ContainerUnreadyError(2, "starting")` so reconnecting
 *      clients wait briefly for the active sweep to finish.
 *   2. `tainted`: `stop` was actually dispatched to Docker / remote node-agent. Because
 *      aborting a client HTTP socket or hitting a stop timeout does NOT cancel an
 *      already-accepted `SIGTERM`/`SIGKILL` inside `dockerd`, the container remains
 *      tainted even after `inFlight` exits unless/until the container is confirmed
 *      `stopped`/`gone` AND its DB row has converged non-active (`vanished`), or
 *      `v3ensureRunning` / `stopAndRemoveV3Container` completes replacement cleanup.
 *
 * While EITHER `inFlight` or `tainted` holds (`isContainerStopFenced(id) === true`),
 * Master refuses to bind (`turnDispatchAdmitHelpers`), route (`resolveDispatchEndpoint`),
 * or forward over a warm WebSocket (`connectionLifecycle.forwardInboundFrame`) any new
 * user turn to that retiring `containerId`.
 *
 * Layer: dispatch (L3). Zero imports, zero I/O, zero `process.env`, bounded memory.
 */

const MAX_TAINTED_CONTAINERS = 4_096

const REMOTE_CARRIER_ERROR_TOKEN_RE = /\bREMOTE_[A-Z0-9_]+\b/
const REMOTE_CARRIER_ERROR_CODE_RE =
  /^remote_(?:host|relay|lane|pool|driver|native|app|node|turn|session|observation|tool|interrupt|detach|permission|vision|image|content|prompt|http|output|finance|cumulative|read_only|config|ssh|transport)(?:_[a-z0-9]+)*$/i
const REMOTE_POOL_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,56}-remote$/i

/**
 * OCV5-1050: Returns true when an error code or error detail originates from a
 * remote execution carrier / relay / host control channel (e.g.
 * `REMOTE_HOST_CONTROL_FAILED`, `REMOTE_RELAY_FENCED`, `REMOTE_LANE_*`,
 * `remote_native_unavailable`). Such faults indicate remote lane trouble, NOT
 * local Docker container death, and MUST NOT trigger local container crash fencing.
 */
export function isRemoteCarrierFault(
  ...signals: Array<string | null | undefined>
): boolean {
  for (const raw of signals) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (REMOTE_CARRIER_ERROR_TOKEN_RE.test(trimmed)) return true
    const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_')
    if (REMOTE_CARRIER_ERROR_CODE_RE.test(normalized)) return true
  }
  return false
}

/**
 * OCV5-1050: Returns true when a canonical model ID targets the remote pool
 * (`*-remote`, matching `REMOTE_CANONICAL_MODEL_RE` in `@openclaude/protocol`).
 */
export function isRemotePoolModelId(model: string | null | undefined): boolean {
  return typeof model === 'string' && REMOTE_POOL_MODEL_ID_RE.test(model.trim())
}

export interface ContainerCrashFenceInfo {
  readonly fencedAtMs: number
  readonly reason: string
}

const activeStopOwnersByContainer = new Map<number, Set<string>>()
const taintedStopContainers = new Set<number>()
const crashedContainers = new Map<number, ContainerCrashFenceInfo>()

function isValidContainerId(containerId: number | null | undefined): containerId is number {
  return typeof containerId === 'number' && Number.isInteger(containerId) && containerId > 0
}

export function acquireContainerStopInFlight(containerId: number, ownerToken: string): () => void {
  if (!isValidContainerId(containerId) || !ownerToken) {
    return () => {}
  }
  let owners = activeStopOwnersByContainer.get(containerId)
  if (!owners) {
    owners = new Set<string>()
    activeStopOwnersByContainer.set(containerId, owners)
  }
  owners.add(ownerToken)

  let released = false
  return () => {
    if (released) return
    released = true
    const cur = activeStopOwnersByContainer.get(containerId)
    if (!cur) return
    cur.delete(ownerToken)
    if (cur.size === 0) {
      activeStopOwnersByContainer.delete(containerId)
    }
  }
}

export const acquireContainerStopFence = acquireContainerStopInFlight

export function isContainerStopInFlight(containerId: number | null | undefined): boolean {
  if (!isValidContainerId(containerId)) return false
  const owners = activeStopOwnersByContainer.get(containerId)
  return Boolean(owners && owners.size > 0)
}

export function markContainerStopTainted(containerId: number): void {
  if (!isValidContainerId(containerId)) return
  if (taintedStopContainers.has(containerId)) {
    taintedStopContainers.delete(containerId)
  } else if (taintedStopContainers.size >= MAX_TAINTED_CONTAINERS) {
    const oldest = taintedStopContainers.values().next().value
    if (oldest !== undefined) taintedStopContainers.delete(oldest)
  }
  taintedStopContainers.add(containerId)
}

export function isContainerStopTainted(containerId: number | null | undefined): boolean {
  if (!isValidContainerId(containerId)) return false
  return taintedStopContainers.has(containerId)
}

export function clearContainerStopTaint(containerId: number | null | undefined): void {
  if (!isValidContainerId(containerId)) return
  taintedStopContainers.delete(containerId)
}

/**
 * OCV5-995: Immediately fence a crashed docker container (e.g. `RUNNER_CRASHED` or
 * repeated `not_accepted` on the same dead carrier) so no new admission, takeover,
 * dispatch probe, container link, or recovery carrier lookup re-binds it.
 */
export function markContainerCrashFenced(
  containerId: number | null | undefined,
  reason = 'runner_crashed',
  nowMs = Date.now(),
): void {
  if (!isValidContainerId(containerId)) return
  if (crashedContainers.has(containerId)) {
    crashedContainers.delete(containerId)
  } else if (crashedContainers.size >= MAX_TAINTED_CONTAINERS) {
    const oldest = crashedContainers.keys().next().value
    if (oldest !== undefined) crashedContainers.delete(oldest)
  }
  crashedContainers.set(containerId, { fencedAtMs: nowMs, reason })
}

export function isContainerCrashFenced(containerId: number | null | undefined): boolean {
  if (!isValidContainerId(containerId)) return false
  return crashedContainers.has(containerId)
}

export function getContainerCrashFenceInfo(
  containerId: number | null | undefined,
): ContainerCrashFenceInfo | null {
  if (!isValidContainerId(containerId)) return null
  return crashedContainers.get(containerId) ?? null
}

export function clearContainerCrashFence(containerId: number | null | undefined): void {
  if (!isValidContainerId(containerId)) return
  crashedContainers.delete(containerId)
}

export function listCrashFencedContainerIds(): number[] {
  return [...crashedContainers.keys()]
}

export function listAllFencedContainerIds(): number[] {
  const ids = new Set<number>()
  for (const id of activeStopOwnersByContainer.keys()) ids.add(id)
  for (const id of taintedStopContainers) ids.add(id)
  for (const id of crashedContainers.keys()) ids.add(id)
  return [...ids]
}

export function isContainerStopFenced(containerId: number | null | undefined): boolean {
  return (
    isContainerStopInFlight(containerId)
    || isContainerStopTainted(containerId)
    || isContainerCrashFenced(containerId)
  )
}

export function _resetContainerStopFenceForTest(): void {
  activeStopOwnersByContainer.clear()
  taintedStopContainers.clear()
  crashedContainers.clear()
}
