import { nativeTerminal, type NativeState } from '@openclaude/protocol/teamCards'
import type { CodexNotificationHost } from './codexAppServerNotifications.js'
import { collabAgentsStates, collabReceiverThreadIds, usesTeamFallback, type RunnerMessage } from './codexAppServerProtocol.js'
import { NativeMembers } from './nativeDelegation.js'
import { CodexChildTurns } from './codexChildTurns.js'
import { codexRelayEvidence } from './codexRelayEvidence.js'

type Item = Record<string, unknown>
type Group = { id: string; members: NativeMembers; revision: number; closed: boolean }
type Observation = { state: NativeState; model?: unknown }

function normalize(status: unknown): NativeState | undefined {
  switch (status) {
    case 'completed': return 'completed'
    case 'errored': case 'failed': return 'failed'
    case 'shutdown': case 'interrupted': case 'cancelled': return 'interrupted'
    case 'notFound': return 'unknown'
    case 'started': case 'interacted': case 'running': return 'running'
    case 'pendingInit': return 'accepted'
    default: return undefined
  }
}

/**
 * Attempt-local alias index. Neither the source ids nor the raw control payloads
 * are part of the public projection. Only the original call is a tool boundary;
 * wait/status notifications are patches, not billable tools or dispatches.
 */
export class CodexNativeDelegation {
  private readonly groups = new Map<string, Group>()
  private readonly owners = new Map<string, Group>()
  private readonly early = new Map<string, Observation>()
  private host?: CodexNotificationHost
  private root?: { parent: string; turn: string }
  readonly children = new CodexChildTurns((child, state, tokens, childTurn) => {
    const group = this.owners.get(child)
    if (!group) return
    if (this.root) codexRelayEvidence.bound(this.root.parent, this.root.turn, child, childTurn, state, tokens)
    const changed = group.members.update(child, state)
    if (changed && this.host && !group.closed) this.publish(this.host, group)
    // Late completion/usage can update the journal, never reopen a tool.
    group.members.report(child, tokens)
  })

  private group(id: string): Group {
    let group = this.groups.get(id)
    if (!group) {
      group = { id, members: new NativeMembers('codex'), revision: 0, closed: false }
      this.groups.set(id, group)
    }
    return group
  }

  private bind(group: Group, child: string): void {
    if (!child || child === this.host?.threadId || child.length > 256 || this.owners.has(child)) return
    // Bind at most the projected slots plus one overflow sentinel. Never
    // silently pass a truncated group off as a complete result.
    if (group.members.full) {
      group.members.update(child, 'accepted')
      return
    }
    this.owners.set(child, group)
    const held = this.early.get(child)
    if (held && nativeTerminal(held.state)) this.children.settle(child)
    group.members.update(child, held?.state ?? 'accepted', held?.model)
    this.early.delete(child)
  }

  private publish(host: CodexNotificationHost, group: Group, failed = false, ended = false): void {
    if (group.closed) return
    const snapshot = group.members.snapshot()
    const input = {
      openclaudeOrigin: 'codex-collab', codexTool: 'spawnAgent', description: 'Codex 子任务',
      ...(usesTeamFallback(host.currentCollabAgentPolicy) ? { openclaudeTeamFallback: true } : {}),
      nativeDelegation: snapshot,
    }
    if (!group.revision) {
      host.emitAssistantToolUse(group.id, 'Agent', input)
    } else if (snapshot.revision !== group.revision) {
      host.emit('message', {
        type: 'openclaude_native_snapshot', session_id: host.threadId,
        tool: { id: group.id, snapshot },
      } as unknown as RunnerMessage)
    }
    group.revision = snapshot.revision
    const members = snapshot.members
    const settled = !snapshot.truncated && members.length > 0 && members.every(m => nativeTerminal(m.state))
    if (!failed && !settled && !ended) return
    group.closed = true
    const succeeded = members.filter(m => m.state === 'completed').length
    const summary = failed ? '原生委派调用失败' : !settled ? '子任务结果待确认'
      : '子任务完成 ' + succeeded + '/' + members.length
    host.emitToolResult(group.id, summary, failed || (settled && succeeded !== members.length))
  }

  private record(child: string, entry: Observation, touched: Set<Group>): void {
    if (!child || child.length > 256) return
    const group = this.owners.get(child)
    if (group) {
      if (nativeTerminal(entry.state)) this.children.settle(child)
      if (!group.closed && group.members.update(child, entry.state, entry.model)) touched.add(group)
      return
    }
    const prior = this.early.get(child)
    if (prior && nativeTerminal(prior.state)) return
    if (prior || this.early.size < 128) this.early.set(child, entry)
  }

  handle(host: CodexNotificationHost, id: string, type: string | null, item: Item, done: boolean): boolean {
    if (type !== 'collabAgentToolCall' && type !== 'subAgentActivity') return false
    if (typeof item.id !== 'string' || !item.id) return true
    this.host = host
    if (host.threadId && host.activeTurnId) this.root ??= { parent: host.threadId, turn: host.activeTurnId }
    const touched = new Set<Group>()
    if (type === 'subAgentActivity') {
      const state = normalize(item.kind)
      const child = item.agentThreadId
      if (!state || typeof child !== 'string' || !child || child.length > 256) return true
      // v2 can report activity without a collab call. If spawn is still
      // awaiting receiver ids, defer binding rather than guessing by order.
      if (!this.owners.has(child) && ![...this.groups.values()].some(g => !g.closed && g.members.empty)) {
        const group = this.group(id)
        this.bind(group, child)
        touched.add(group)
      }
      this.record(child, { state, model: item.model }, touched)
      if (item.kind === 'started' && this.owners.has(child)) {
        for (const group of touched) this.publish(host, group)
        this.children.bind(child)
        return true
      }
    } else {
      const spawn = item.tool === 'spawnAgent'
      const failed = done && (item.status === 'failed' || item.status === 'errored')
      const states = collabAgentsStates(item)
      const ids = collabReceiverThreadIds(item)
      const receivers = ids.length ? ids : Object.keys(states)
      if (spawn) {
        const matched = receivers.length ? this.owners.get(receivers[0]!) : undefined
        const group = this.groups.get(id) ?? matched ?? this.group(id)
        if (group.closed) return true
        for (const child of receivers) this.bind(group, child)
        touched.add(group)
      }
      for (const [child, value] of Object.entries(states)) {
        const state = normalize(value.status)
        if (state) this.record(child, { state }, touched)
      }
      // Child completion is not inferred from a successful wait/close RPC.
      if (failed && !spawn && !host.emittedToolUseIds.has(id)) {
        host.emitAssistantToolUse(id, 'Codex:multiAgent', { description: '子任务控制' })
        host.emitToolResult(id, '子任务控制请求失败，结果待确认', true)
      }
      for (const group of touched) this.publish(host, group, failed && spawn && group.id === id)
      if (spawn && !failed) for (const child of receivers) {
        if (this.owners.has(child)) this.children.bind(child)
      }
      return true
    }
    for (const group of touched) this.publish(host, group)
    return true
  }

  finish(host: CodexNotificationHost): void {
    for (const group of this.groups.values()) this.publish(host, group, false, true)
    this.host = undefined
  }
}
