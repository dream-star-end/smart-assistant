// Pure utilities for Google Flow service-pool agent IDs and dedicated container names.

export const FLOW_POOL_AGENT_ID_RE = /^flow-(?:pool|music)-[1-4]$/
export const FLOW_POOL_CONTAINER_RE = /^oc-v5-u[1-9][0-9]{0,9}$/
export const DEFAULT_FLOW_POOL_CONTAINER = 'oc-v5-u3'

export function isFlowPoolAgentId(id: string): boolean {
  return FLOW_POOL_AGENT_ID_RE.test(id)
}

export function flowPoolContainerName(poolUid: number): string {
  if (typeof poolUid !== 'number' || !Number.isSafeInteger(poolUid) || poolUid <= 0) {
    throw new RangeError(`invalid Flow pool uid: ${String(poolUid)}`)
  }
  return `oc-v5-u${poolUid}`
}

export function assertFlowPoolContainerName(container: string): string {
  if (typeof container !== 'string' || !/^oc-v5-u[1-9][0-9]{0,15}$/.test(container)) {
    throw new RangeError(`invalid Flow pool container: ${String(container)}`)
  }
  const uid = Number(container.slice('oc-v5-u'.length))
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new RangeError(`invalid Flow pool container: ${String(container)}`)
  }
  return container
}
