import { MemoryDir } from '@openclaude/storage'
import type { AssistantVisibleSurfaceSnapshot } from '@openclaude/protocol'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'
import { sameAssistantUserId } from './operations.js'
import { personalBoard } from './officeQueue.js'
import { boardPlan } from './contextPlan.js'
import { contextNeed, label, memoryPointers, renderBrief, type Fact } from './contextPolicy.js'
import { attachBrief, type BriefSession } from './contextPort.js'
import type { TaskboardDb } from '../taskboard/db/schema.js'

interface Sources {
  uid: string
  inbox: AssistantCallbackInbox
  board?: typeof personalBoard
  index?: (agentId: string) => Promise<string | null>
  visibleSurface?: () => Promise<AssistantVisibleSurfaceSnapshot | null>
  now?: () => number
  report?: (stats: { bytes: number; skipped: number; reused: number }) => void
  warn: (error: unknown) => void
}

interface BoardDecisionRow {
  identifier: string
  title: string
  status: string
  priority: string
  version: number
  stageName: string | null
}

function readLocalBoardDecisions(db: TaskboardDb | null): {
  importantWaiting: BoardDecisionRow[]
  routineWaiting: BoardDecisionRow[]
  backlog: BoardDecisionRow[]
} {
  if (!db) return { importantWaiting: [], routineWaiting: [], backlog: [] }
  try {
    const rows = db
      .prepare<[], BoardDecisionRow>(
        `SELECT t.identifier, t.title, t.status, t.priority, t.version, s.name AS stageName
         FROM tb_ticket t
         JOIN tb_project p ON p.id = t.project_id AND p.archived_at IS NULL
         LEFT JOIN tb_pipeline_stage s ON s.id = t.stage_id
         WHERE t.status IN ('waiting_human', 'backlog')
         ORDER BY CASE t.priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END,
                  t.updated_at DESC
         LIMIT 24`,
      )
      .all()
    const importantWaiting: BoardDecisionRow[] = []
    const routineWaiting: BoardDecisionRow[] = []
    const backlog: BoardDecisionRow[] = []
    for (const row of rows) {
      if (row.status === 'waiting_human') {
        if (row.priority === 'P0' || row.priority === 'P1') importantWaiting.push(row)
        else routineWaiting.push(row)
      } else if (row.status === 'backlog') {
        backlog.push(row)
      }
    }
    return { importantWaiting, routineWaiting, backlog }
  } catch {
    return { importantWaiting: [], routineWaiting: [], backlog: [] }
  }
}

function buildVisibleUiFact(opts: {
  inbox: AssistantCallbackInbox
  uid: string
  parent: string
  now: number
  board: TaskboardDb | null
  masterSurface: AssistantVisibleSurfaceSnapshot | null
  includeRunningTitles: boolean
}): { fact: Fact; hasActionableVisibleState: boolean } {
  const { inbox, uid, parent, now, board, masterSurface, includeRunningTitles } = opts
  const pendingConfirmations = inbox
    .listPendingConfirmations(uid, now)
    .filter((c) => c.parentSessionKey === parent)
  const unreadItems = inbox
    .listUnreadCompleted(uid)
    .filter((item) => item.originSessionKey === parent)
  const unreadCount = unreadItems.length
  const activeOps = inbox
    .listActiveOperations(uid)
    .filter((op) => op.request?.parentSessionKey === parent)
  const boardDecisions = readLocalBoardDecisions(board)
  const platformDecisions = masterSurface?.pendingDecisions ?? []
  const quotaAnomaly = masterSurface?.quotaAnomaly ?? null

  const hasActionableVisibleState =
    pendingConfirmations.length > 0 ||
    unreadCount > 0 ||
    boardDecisions.importantWaiting.length > 0 ||
    boardDecisions.routineWaiting.length > 0 ||
    platformDecisions.length > 0 ||
    quotaAnomaly !== null

  const topCapsule: Record<string, unknown> = {
    进行中后台任务数: activeOps.length,
    ...(includeRunningTitles && activeOps.length > 0
      ? { 进行中任务: activeOps.slice(0, 4).map((op) => label(op.request?.goal || op.jobId, 60)) }
      : {}),
    未读事务更新数: unreadCount,
    ...(unreadItems.length > 0
      ? {
          未读摘要: unreadItems.slice(0, 4).map((item) => ({
            标题: label(String(item.payload.goal ?? '事务更新'), 60),
            类型: item.payload.office === true ? '托管复查/事务更新' : '后台任务回报',
          })),
        }
      : {}),
  }

  const dispatchConfirmations =
    pendingConfirmations.length === 0
      ? '当前无待确认的后台派发确认卡'
      : pendingConfirmations.slice(0, 6).map((c) => ({
          confirmationId: c.confirmationId,
          事项: label(c.request.goal || '待确认操作', 72),
          原因: label(c.reason, 96),
          可口头确认: !c.injectionRisk,
        }))

  const visible: Record<string, unknown> = {
    顶部状态胶囊: topCapsule,
    派发确认卡: dispatchConfirmations,
    ...(boardDecisions.importantWaiting.length > 0
      ? {
          底部重要确认横幅: {
            总数: boardDecisions.importantWaiting.length,
            列表: boardDecisions.importantWaiting.slice(0, 8).map((t) => ({
              单号: t.identifier,
              标题: label(t.title, 64),
              优先级: t.priority,
              版本: t.version,
              ...(t.stageName ? { 阶段: label(t.stageName, 24) } : {}),
            })),
          },
        }
      : {}),
    ...(boardDecisions.routineWaiting.length > 0
      ? {
          项目待确认队列: {
            总数: boardDecisions.routineWaiting.length,
            列表: boardDecisions.routineWaiting.slice(0, 6).map((t) => ({
              单号: t.identifier,
              标题: label(t.title, 64),
              优先级: t.priority,
              版本: t.version,
            })),
          },
        }
      : {}),
    ...(boardDecisions.backlog.length > 0
      ? {
          待批准立项任务: {
            总数: boardDecisions.backlog.length,
            列表: boardDecisions.backlog.slice(0, 5).map((t) => ({
              单号: t.identifier,
              标题: label(t.title, 64),
              优先级: t.priority,
              版本: t.version,
            })),
          },
        }
      : {}),
    ...(platformDecisions.length > 0
      ? {
          平台待确认: platformDecisions.slice(0, 6).map((d) => ({
            confirmationId: d.id,
            来源: d.source,
            标题: label(d.title, 64),
            说明: label(d.summary, 96),
            需界面亲自操作: d.source === 'browser_handoff' || d.requiresInteractiveAnswer === true,
          })),
        }
      : {}),
    ...(quotaAnomaly
      ? {
          额度异常提醒: {
            窗口: quotaAnomaly.windowLabel,
            消耗积分: quotaAnomaly.credits,
            ...(quotaAnomaly.baselineCredits != null ? { 平时均值: quotaAnomaly.baselineCredits } : {}),
            ...(quotaAnomaly.ratio != null ? { 倍数: `${quotaAnomaly.ratio}x` } : {}),
            ...(quotaAnomaly.topModel ? { 主要模型: quotaAnomaly.topModel } : {}),
            说明: '检测到额度消耗明显异常，请主动提醒用户核查是否有失控任务；正常额度不阻断执行。',
          },
        }
      : {}),
  }

  return {
    fact: { id: 'visible_ui', data: { 用户当前屏幕可见状态: visible } },
    hasActionableVisibleState,
  }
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
    const baseNeed = contextNeed(query)
    try {
      if (!current(s)) return
      const nowPre = sources.now?.() ?? Date.now()
      const boardDb = (sources.board ?? personalBoard)()
      let masterSurface: AssistantVisibleSurfaceSnapshot | null = null
      if (sources.visibleSurface) {
        try {
          masterSurface = await sources.visibleSurface()
        } catch (error) {
          warn(error)
        }
        if (!current(s)) return
      }
      const visibleUi = buildVisibleUiFact({
        inbox,
        uid,
        parent: s.sessionKey,
        now: nowPre,
        board: boardDb,
        masterSurface,
        includeRunningTitles: baseNeed.overview || baseNeed.surface || baseNeed.resume,
      })
      const need =
        baseNeed.bytes > 0
          ? baseNeed
          : visibleUi.hasActionableVisibleState
            ? { ...baseNeed, bytes: 2400 }
            : baseNeed
      if (!need.bytes) return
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
        visibleUi.fact,
        {
          id: 'settings',
          data: {
            明确设置: {
              ...(grant ? { 自主设置: { 模式:grant.mode, 文档:grant.research, 修改:grant.changes,
                自动核验:grant.verify, 到期:grant.expiresAt } } : {}),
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
        if (!grant && !visibleUi.hasActionableVisibleState && !need.surface && need.work && !need.recall && facts.length === 2) return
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
