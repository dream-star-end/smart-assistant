import type { ClusterNode, ClusterWorkEntry } from '@openclaude/protocol'
import { randomUUID } from 'node:crypto'
import type { ClusterBoardLookup } from './clusterBoard.js'
import { experienceText, experienceSummary } from './clusterExperience.js'
import { reportFingerprint } from './clusterReportFingerprint.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import type { AssistantClusterStore } from './clusterStore.js'
import { redactTraceText, MAX_RUN_SUMMARY_CHARS } from './clusterRunsStore.js'

type WorkKind = ClusterWorkEntry['kind']
const titles: Record<WorkKind,string> = {
  question: '直接提问', reply: '岗位答复', report: '岗位报告', alert: '重要告警',
  update: '跟进', resolved: '已恢复', escalate: '需要协调', failure: '值守异常',
}

// A user inbox entry, not a synthetic chat turn. Never nudge replay or sync to external apps.
function postDirect(inbox: AssistantCallbackInbox, uid: string, node: ClusterNode, kind: WorkKind,
  body: string, runId: string, now: number): string | undefined {
  const primary = inbox.getPrimarySession(uid)
  if (!primary) return undefined
  const jobId = `cluster-notify-${node.id}-direct_${Buffer.from(runId).toString('hex')}`
  const result = inbox.enqueueCallback({
    userId: uid, originSessionKey: `agent:${primary.agentId}:webchat:dm:${primary.sessionId}`,
    jobId, terminalVersion: 1, notifyPolicy: 'quiet_pill', createdAt: now,
    payload: { jobId, agentId: node.targetAgentId, goal: `${titles[kind]} · ${node.name}`,
      output: redactTraceText(body, MAX_RUN_SUMMARY_CHARS), clusterDirect: true,
      riskAlert: ['alert','escalate','failure'].includes(kind) },
  })
  return result.item.jobId
}

export interface ReportPorts {
  lookupTickets?: ClusterBoardLookup
  store: AssistantClusterStore
  inbox: AssistantCallbackInbox
  emitPush?: (userId: string, jobId?: string) => void
  warn?: (error: unknown) => void
}

export function recordReport(ports: ReportPorts, uid: string, node: ClusterNode, input: {
  text: string; kind: WorkKind; topic?: string; at: number; runId: string
}) {
  const { store, inbox } = ports
  const mode = node.reportMode ?? 'handoff'
  const entry = { ...input, nodeId: node.id }
  const fingerprint = input.topic ? reportFingerprint(input.text) : null
  const plan = store.experienceOnly(uid) ? store.outcomes.experiencePlan(uid, entry, ports.lookupTickets) : undefined
  const merged = store.journal.repeated(uid, entry, mode, fingerprint)
  const reply = input.kind === 'reply'
  const notify = !merged && !reply && (plan
    ? !!plan.review && (mode === 'direct' || mode === 'escalate')
    : input.kind === 'failure' || mode === 'direct' ||
    (mode === 'escalate' && input.kind !== 'update'))
  let sent: string | undefined
  if (notify) {
    try {
      sent = postDirect(inbox,uid,node,input.kind,plan?.review ? experienceText(plan.review) : input.text,input.runId,input.at)
      if (plan) plan.jobId = sent
    } catch (err) {
      // Busy writers can be retried by the existing durable job reconciler. A bad
      // receipt must not pin a worker open or cause an unbounded delivery loop.
      const code = (err as {code?:string} | null)?.code
      if (code && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) throw err
      ports.warn?.(err)
    }
  }
  const route: ClusterWorkEntry['route'] = reply ? 'thread' : merged ? 'merged' : sent ? 'inbox' : notify ? 'held'
    : mode === 'handoff' ? 'handoff' : 'copy'
  const report = { ...entry, route, text: plan && entry.topic ? experienceSummary(input.text) : input.text }
  if (store.journal.add(uid, report, plan)) store.journal.follow(uid, report, mode, fingerprint)
  if (route === 'held') store.appendNodeLog(uid,node.id,'error','未能写入站内收件箱，报告已保留在岗位台账',input.at)
  return { sent, merged, route }
}

export function postDutyIssue(ports: ReportPorts, uid: string, node: ClusterNode, text: string, at: number) {
  const result = ports.store.journal.atomic(() => recordReport(ports,uid,node,{
    text, kind:'failure', at, runId: randomUUID(),
  }))
  if (result.sent) ports.store.appendNodeLog(uid,node.id,'system','值守异常已写入站内收件箱',at)
  ports.emitPush?.(uid,result.sent)
}
