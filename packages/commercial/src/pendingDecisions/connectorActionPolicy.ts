/** Synchronous decision-hub API. RPCs load asynchronously; all paths evaluate
 * the same policy document on every call. Only ENOENT selects defaults. */
import { readFileSync } from 'node:fs'
import type { ActionPolicyRequest } from '@openclaude/protocol'
import {
  type ConnectorPolicySnapshot,
  connectorPolicyReadError,
  connectorWritePolicyPath,
  evaluateConnectorPolicySnapshot,
  parseConnectorPolicy,
} from '../connectors/writePolicy.js'

export { type ConnectorActionPolicyEvaluator, evaluateConnectorWritePolicy } from '../connectors/writePolicy.js'

export function loadConnectorActionPolicy(policyPath?: string): ConnectorPolicySnapshot {
  const path = connectorWritePolicyPath(policyPath)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    return connectorPolicyReadError(err)
  }
  return parseConnectorPolicy(text)
}

export function evaluateConnectorActionPolicyFromFile(req: ActionPolicyRequest, policyPath?: string) {
  return evaluateConnectorPolicySnapshot(req, loadConnectorActionPolicy(policyPath))
}
