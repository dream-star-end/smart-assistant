import { MemoryDir } from '@openclaude/storage'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'
import { sameAssistantUserId } from './operations.js'
import { personalBoard } from './officeQueue.js'
import { boardPlan } from './contextPlan.js'
import { contextNeed, memoryPointers, renderBrief, type Fact } from './contextPolicy.js'
import { attachBrief, type BriefSession } from './contextPort.js'

interface Sources {
  uid: string
  inbox: AssistantCallbackInbox
  board?: typeof personalBoard
  index?: (agentId: string) => Promise<string | null>
  now?: () => number
  report?: (stats: { bytes: number; skipped: number; reused: number }) => void
  warn: (error: unknown) => void
}

const day = 86400000
export function learnedPractice(
  inbox: AssistantCallbackInbox,
  uid: string,
  parent: string,
  goal: string,
  now: number,
  learning = inbox.getLearningSummary(uid, now),
) {
  if (!learning.enabled) return ''
  return inbox.context.experience(
    uid,
    parent,
    goal,
    Math.max(now - 14 * day, (learning.resetAt ?? 0) + 1),
  )
}

export function installAssistantContext(host: object, sources: Sources) {
  const { uid, inbox, warn } = sources
  inbox.context.initialize()
  let stopped = false
  const current = (s: BriefSession) => {
    if (
      stopped ||
      !sameAssistantUserId(uid, s.userId) ||
      !isAssistantOrchestratorSession(s.sessionKey)
    )
      return false
    const primary = inbox.getPrimarySession(uid)
    return (
      primary?.agentId === s.agentId &&
      primary.sessionId === s.peerId &&
      s.sessionKey === `agent:${s.agentId}:webchat:dm:${s.peerId}` &&
      inbox.context.owns(uid, s.sessionKey)
    )
  }
  const off = attachBrief(host, async (s, raw) => {
    if (!isAssistantOrchestratorSession(s.sessionKey)) return
    const query = raw.slice(0, 1200)
    const need = contextNeed(query)
    if (!need.bytes) return
    try {
      if (!current(s)) return
      // Read only the existing index under the current turn's memory policy.
      // Revalidate ownership and fetch volatile state *after* the asynchronous read.
      let pointers: string[] = []
      if (need.recall) {
        try {
          const index = sources.index
            ? await sources.index(s.agentId)
            : await new MemoryDir(s.agentId).renderForInjectionReadonly(16 * 1024, 150)
          if (index) pointers = memoryPointers(index, query)
        } catch (error) {
          warn(error)
        }
        if (!current(s)) return
      }
      const parent = s.sessionKey
      const now = sources.now?.() ?? Date.now()
      const prefs = inbox.getPreferences(uid)
      const watch = inbox.officeState(uid).watching
      const grant = inbox.autonomy.active(uid,parent,now)
      const facts: Fact[] = [
        {
          id: 'settings',
          data: {
            明确设置: {
              ...(grant ? { 自主设置: { 模式:grant.mode, 文档:grant.research, 修改:grant.changes,
                自动核验:grant.verify, 高耗每日上限:grant.daily, 到期:grant.expiresAt } } : {}),
              通知: prefs.defaultNotifyPolicy,
              免打扰: prefs.quietHoursEnabled
                ? `${prefs.quietHoursStart}–${prefs.quietHoursEnd}`
                : '关',
              事务巡查: watch ? '开启' : '已暂停',
              偏好学习: prefs.adaptiveRoutingEnabled,
            },
          },
        },
      ]
      if (prefs.adaptiveRoutingEnabled) {
        const learned = inbox.getLearningSummary(uid, now)
        const practice = learnedPractice(inbox, uid, parent, query, now, learned)
        if (learned.hintSummary || practice)
          facts.push({
            id: 'learning',
            data: {
              近期观察非指令: learned.hintSummary || undefined,
              经验: practice || undefined,
            },
          })
      }
      let comparable = false
      const work: Fact[] = []
      if (watch && (need.overview || need.follow)) {
        const board = (sources.board ?? personalBoard)()
        if (board) {
          work.push(...boardPlan(board, query, need, now))
          comparable = need.overview && !need.ids.length
        } else facts.push({ id: 'offline', data: { 看板: '不可用，不得推断无待办' } })
        const { lastSweep, gapMs } = inbox.control.scan(uid)
        if (need.overview && (!lastSweep || now - lastSweep > 600000 || gapMs))
          facts.push({
            id: 'gap',
            data: {
              检查:
                !lastSweep || now - lastSweep > 600000
                  ? '缺少近期巡查证明，先复核'
                  : '曾有缺口，已恢复',
            },
          })
      }
      const tasks = inbox.context.tasks(uid, parent, query, need, now)
      // Reserve space for both the live board and worker evidence on busy days.
      if (need.overview || need.follow) {
        facts.push(...work.slice(0, 3), ...tasks.slice(0, 3), ...work.slice(3), ...tasks.slice(3))
      } else {
        if (tasks.length) facts.push(...tasks.slice(0, 2))
        if (!grant && need.work && !need.recall && facts.length === 1) return
      }
      if (pointers.length) facts.push({ id: 'recall', data: { 相关记忆标题_按需查原件: pointers } })
      const cursor = comparable ? inbox.context.baseline(uid, parent, now) : undefined
      const page = renderBrief(facts, need, cursor)
      const snapshot = comparable ? page.cursor : undefined
      sources.report?.({
        bytes: Buffer.byteLength(page.text),
        skipped: page.skipped,
        reused: page.reused,
      })
      return {
        text: page.text,
        acknowledge: snapshot !== undefined
          ? () => {
              try {
                if (current(s) && inbox.officeState(uid).watching)
                  inbox.context.delivered(uid, parent, snapshot, now)
              } catch (error) {
                warn(error)
              }
            }
          : undefined,
      }
    } catch (error) {
      warn(error)
      return {
        text: '<assistant-observations>事务资料暂不可核实；勿假定已完成或重派。</assistant-observations>\n\n',
      }
    }
  })
  return () => {
    stopped = true
    off()
  }
}
