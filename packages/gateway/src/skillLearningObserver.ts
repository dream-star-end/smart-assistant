import { createLimitRegistry } from '@openclaude/kernel'
import { setSkillMaintenanceGrant, type SkillMaintenanceGrant } from './contracts/skillMaintenance.js'
import { observeSkillOutcome, watchSkillLearning, type SkillOutcome } from '@openclaude/storage'
import type { ToolCalledEvent, TurnCompletedEvent } from '@openclaude/protocol'
import { eventBus, type GatewayEventBus } from './eventBus.js'
import type { AgentSession } from './sessionTypes.js'
import { extractSkillViewSlug } from './skillUsageReporter.js'

type SessionLookup = (key: string) => Pick<AgentSession,
  'agentId' | 'projectId' | 'turnChatProjectId' | 'frozenProjectContext' | 'parentSessionKey' |
  '_advisorTurn' | '_currentTurnTraceId' | 'desktopProjectRoot'
> | undefined | null

interface Trace {
  startedAt: number
  name?: string
  topic?: string
  hinted?: boolean
  failed?: boolean
  ambiguous?: boolean
}

const limits = createLimitRegistry()
const active = 'gateway.skill_learning.active'
limits.register({ id: active, domain: 'gateway.skill_learning', owner: 'gateway', tier: 'L2_budget',
  value: 64, unit: 'turns', tunable: true, onHit: 'backpressure',
  rationale: 'Bound incomplete private skill observations, never block the turn.' })

// Codex wraps the MCP receipt in item/completed JSON. tool.called may
// end mid-string at the preview boundary. Accept only the first text block
// in the result, never the input arguments, annotations or subsequent blocks.
function searchReceipt(event: ToolCalledEvent) {
  const raw = event.outputPreview
  if (!raw || event.toolName !== 'codex:mcpToolCall' || !raw.startsWith('{')) return raw
  const first = /"result":\{"content":\[\{(?:"type":"text",)?"text":"((?:[^"\\]|\\.)*)/u.exec(raw)
  if (!first || !first[1]?.includes('\\n')) return
  // Decode only complete lines; a clipped hint cannot become a new vote.
  const lines = first[1].split('\\n')
  if (!lines[1]?.startsWith('Try a broader query') && !lines[1]?.startsWith('按需查阅线索：')) return
  return JSON.parse('"' + lines.slice(0, 2).join('\\n') + '"') as string
}

// Do not infer feedback from user prose or a model-authored verdict. Recognise
// only the exact no-match receipt of our own discovery tool.
function miss(event: ToolCalledEvent) {
  if (event.isError || !event.outputPreview) return
  let query: unknown
  let receipt: string | undefined
  try {
    receipt = searchReceipt(event)
    if (!receipt?.startsWith('No matching skills found for "')) return
    const args = JSON.parse(event.inputPreview ?? '{}')
    if (/^mcp__openclaude[-_]memory__skill_search$/.test(event.toolName)) query = args.query
    if (event.toolName === 'codex:mcpToolCall' && args.tool === 'skill_search' &&
      /^openclaude[-_]memory$/.test(args.server)) {
      query = (typeof args.arguments === 'string' ? JSON.parse(args.arguments) : args.arguments)?.query
    }
  } catch { return }
  if (typeof query !== 'string' || !/^[\p{Script=Han}a-zA-Z]{4,32}$/u.test(query)) return
  if (receipt.split('\n')[0] !== 'No matching skills found for "' + query + '".') return
  return { topic: query, hinted: receipt.includes('按需查阅线索：') }
}

function eligible(session: ReturnType<SessionLookup>, event: ToolCalledEvent) {
  return !!session && session.agentId === event.agentId && session._currentTurnTraceId === event.traceId &&
    !session.projectId && !session.turnChatProjectId && !session.frozenProjectContext &&
    !session.desktopProjectRoot && !session.parentSessionKey && !session._advisorTurn
}

const traceKey = (event: ToolCalledEvent | TurnCompletedEvent) =>
  JSON.stringify([event.agentId, event.sessionKey, event.traceId, event.turnIndex])

export function bindSkillLearningObserver(
  bus: GatewayEventBus,
  lookup: SessionLookup,
  write: (event: SkillOutcome) => Promise<void> = observeSkillOutcome,
  watch = watchSkillLearning,
) {
  const turns = new Map<string, Trace>()
  let generation = 0
  let enabled = false
  const release = watch(value => {
    generation++
    enabled = value
    turns.clear()
  })

  function tool(event: ToolCalledEvent) {
    if (!enabled || !event.traceId || event.agentId !== 'main' ||
      !/^agent:main:webchat:dm:[a-z0-9_-]+$/i.test(event.sessionKey)) return
    const id = traceKey(event)
    if (!eligible(lookup(event.sessionKey), event)) {
      turns.delete(id)
      return
    }
    const name = extractSkillViewSlug(event.toolName, event.inputPreview)
    const search = miss(event)
    let trace = turns.get(id)
    if (!trace) {
      if (!search && !name) return
      if (turns.size >= limits.resolve(active)) turns.delete(turns.keys().next().value!)
      trace = { startedAt: event.timestamp }
      turns.set(id, trace)
    }
    if (search) {
      if (trace.topic || trace.name) trace.ambiguous = true
      trace.topic = search.topic
      trace.hinted = search.hinted
    }
    if (name) {
      if (trace.name && trace.name !== name) trace.ambiguous = true
      if (!event.isError) trace.name = name
    }
    if (event.isError || (event.exitCode !== undefined && event.exitCode !== 0)) trace.failed = true
  }

  function complete(event: TurnCompletedEvent) {
    if (!enabled || !event.traceId) return
    const id = traceKey(event)
    const trace = turns.get(id)
    turns.delete(id)
    if (!trace?.name || trace.ambiguous || !event.terminalStatus || event.terminalStatus === 'stopped') return
    const observed = generation
    const result: SkillOutcome = {
      sessionKey: event.sessionKey, agentId: event.agentId, startedAt: trace.startedAt,
      name: trace.name, query: trace.topic, hinted: trace.hinted,
      outcome: !trace.failed && event.terminalStatus === 'completed' ? 'unknown' : 'issue',
    }
    setImmediate(() => {
      if (enabled && generation === observed) void write(result).catch(() => {})
    })
  }

  bus.on('tool.called', tool)
  bus.on('turn.completed', complete)
  return () => {
    enabled = false
    release()
    turns.clear()
    bus.off('tool.called', tool)
    bus.off('turn.completed', complete)
  }
}

let stop: (() => void) | undefined

export function startSkillLearningObserver(lookup: SessionLookup, maintenanceGrant: (generation: string) => SkillMaintenanceGrant) {
  stop?.()
  stop = bindSkillLearningObserver(eventBus, lookup, observeSkillOutcome, update =>
    watchSkillLearning((enabled, generation) => {
      setSkillMaintenanceGrant(enabled && generation
        ? maintenanceGrant(generation)
        : undefined)
      update(enabled)
    }))
}

export function stopSkillLearningObserver() {
  stop?.()
  stop = undefined
  setSkillMaintenanceGrant(undefined)
}
