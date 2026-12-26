import { isAntigravityEngineModel, STATIC_KEY_INBOUND_MODEL_IDS } from '@openclaude/protocol'
import { nativeReceiptMode } from './nativeReceiptPolicy.js'
import {
  NATIVE_MEMBER_LIMIT, nativeModel, nativeTerminal,
  type NativeDelegation, type NativeEngine, type NativeMember, type NativeState,
} from '@openclaude/protocol/teamCards'
import { isEngineLocalTurnExempt } from '../gatewayRuntimeSettings.js'

// Engine-specific tool signatures only. The hook owner still decides whether
// the request, model, session and durable reservation are admissible.
export function nativeHookTool(tool: string) {
  if (tool.toLowerCase() === 'invoke_subagent') {
    return { engine: 'antigravity' as const, requiresCallId: false, matchesModel: isAntigravityEngineModel }
  }
  if (!/^(Agent|Task)$/i.test(tool)) return undefined
  return {
    engine: 'ccb' as const,
    requiresCallId: true,
    matchesModel: (model: string) => STATIC_KEY_INBOUND_MODEL_IDS.includes(model),
  }
}

// Only the personal deployment projects new events. This does NOT grant spawn,
// route a tool, change model effort or mark a child billable.
export const observeNativeDelegation = isEngineLocalTurnExempt

// Only live in-process engine receipts can consume a slot. Rehydrated histories,
// tool arguments and model-supplied JSON lose object identity.
const receipts = new WeakSet<NativeDelegation>()
type PrivateEvidence = { report?: (snapshot: NativeDelegation, slot: number, tokens?: number) => void }
const evidence = new WeakMap<NativeDelegation, PrivateEvidence>()
export function bindNativeEvidence(snapshot: NativeDelegation, report: PrivateEvidence['report']): void {
  const channel = evidence.get(snapshot)
  if (channel && !channel.report) channel.report = report
}
// The parser also serves other engines. Check the session engine at consumption.
export const parsedAgentCalls = new WeakSet<object>()
export function isNativeReceipt(raw: unknown): raw is NativeDelegation {
  return typeof raw === 'object' && raw !== null && receipts.has(raw as NativeDelegation)
}

/** One tracker per tool call. Provider ids stay here and expire with the turn. */
export class NativeMembers {
  private readonly slots = new Map<string, NativeMember>()
  private readonly channel: PrivateEvidence = {}
  private revision = 1
  private truncated = false

  constructor(readonly engine: NativeEngine) {}

  get empty(): boolean { return this.slots.size === 0 }
  get full(): boolean { return this.slots.size >= NATIVE_MEMBER_LIMIT }

  report(id: string, tokens?: number): void {
    if (!this.channel.report || !this.slots.has(id)) return
    this.channel.report(this.snapshot(), [...this.slots.keys()].indexOf(id), tokens)
  }

  update(id: unknown, state: NativeState, model?: unknown): boolean {
    if (typeof id !== 'string' || !id.trim() || id.length > 256) return false
    const prior = this.slots.get(id)
    if (!prior && this.slots.size >= NATIVE_MEMBER_LIMIT) {
      if (this.truncated) return false
      this.truncated = true
      this.revision++
      return true
    }
    if (prior && (nativeTerminal(prior.state) ||
        (prior.state === 'running' && state === 'accepted'))) state = prior.state
    const actualModel = prior?.actualModel ?? nativeModel(model)
    if (prior && state === prior.state && actualModel === prior.actualModel) return false
    this.slots.set(id, { state, ...(actualModel ? { actualModel } : {}) })
    this.revision++
    return true
  }

  snapshot(): NativeDelegation {
    const receipt: NativeDelegation = {
      version: 1, engine: this.engine, revision: this.revision,
      members: Array.from(this.slots.values(), m => ({ ...m })),
      ...(this.truncated ? { truncated: true } : {}),
    }
    receipts.add(receipt)
    if (nativeReceiptMode(this.engine) === 'managed-evidence') evidence.set(receipt, this.channel)
    return receipt
  }
}
