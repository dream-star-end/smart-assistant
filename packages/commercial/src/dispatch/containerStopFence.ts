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

const activeStopOwnersByContainer = new Map<number, Set<string>>()
const taintedStopContainers = new Set<number>()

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

export function isContainerStopFenced(containerId: number | null | undefined): boolean {
  return isContainerStopInFlight(containerId) || isContainerStopTainted(containerId)
}

export function _resetContainerStopFenceForTest(): void {
  activeStopOwnersByContainer.clear()
  taintedStopContainers.clear()
}
