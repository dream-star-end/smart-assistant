import { MemoryDir } from '@openclaude/storage'
import { mayProjectPersonalHints, memoryHintRevision } from '../engine/memoryPromptPolicy.js'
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
  bucket: 'important' | 'routine' | 'backlog'
  total: number
  priority: string
  version: number
  stageName: string | null
}

function readLocalBoardDecisions(db: TaskboardDb | null) {
  if (!db) return null
  try {
    // Count before limiting. A long backlog must never displace a decision.
    const rows = db
      .prepare<[], BoardDecisionRow>(
        `WITH candidates AS (
           SELECT t.identifier, t.title, t.priority, t.version, s.name AS stageName, t.updated_at,
             CASE WHEN t.status='backlog' THEN 'backlog'
                  WHEN t.priority IN ('P0','P1') THEN 'important' ELSE 'routine' END AS bucket
           FROM tb_ticket t
           JOIN tb_project p ON p.id=t.project_id AND p.archived_at IS NULL
           LEFT JOIN tb_pipeline_stage s ON s.id=t.stage_id
           WHERE t.status IN ('waiting_human','backlog')
         ), ranked AS (
           SELECT *, count(*) OVER (PARTITION BY bucket) AS total,
             row_number() OVER (PARTITION BY bucket ORDER BY priority,updated_at DESC,identifier) AS pos
           FROM candidates
         )
         SELECT * FROM ranked WHERE pos<=8 ORDER BY pos`,
      )
      .all()
    return {
      important: rows.filter((row) => row.bucket === 'important'),
      routine: rows.filter((row) => row.bucket === 'routine'),
      backlog: rows.filter((row) => row.bucket === 'backlog'),
    }
  } catch {
    return null
  }
}

function buildVisibleUiFacts(opts: {
  inbox: AssistantCallbackInbox
  uid: string
  parent: string
  now: number
  board: TaskboardDb | null
  masterSurface: AssistantVisibleSurfaceSnapshot | null
  includeRunningTitles: boolean
  includeQuota: boolean
  includeNotifications: boolean
}) {
  const { inbox, uid, parent, now, board, masterSurface, includeRunningTitles } = opts
  const pendingConfirmations = inbox
    .listPendingConfirmations(uid, now)
    .filter((c) => c.parentSessionKey === parent)
  const unreadItems = inbox.listUnreadCompleted(uid, 50, parent).filter(item => {
    if (opts.includeNotifications) return true
    if (item.jobId.startsWith('quota-anomaly-')) return opts.includeQuota
    return item.payload.office !== true || item.notifyPolicy !== 'quiet_pill' ||
      Boolean(item.payload.error || item.payload.riskAlert || item.payload.deliveryFailed) ||
      item.jobId.startsWith('scope-')
  })
  const unreadCount = inbox.countUnread(uid, parent)
  const activeOps = inbox
    .listActiveOperations(uid)
    .filter((op) => op.request?.parentSessionKey === parent)
  const local = readLocalBoardDecisions(board)
  const platform = masterSurface?.pendingDecisions ?? []
  // Only the office watcher initiates alerts. A normal turn must not echo
  // live spend or old unread notices, but the capsule count stays truthful.
  const quotaAnomaly = opts.includeQuota ? masterSurface?.quotaAnomaly : null
  const hasActionableVisibleState = Boolean(pendingConfirmations.length || unreadItems.length ||
    local?.important.length || local?.routine.length || platform.length || quotaAnomaly)
  const status = masterSurface?.pendingStatus ?? (masterSurface ? 'partial' : 'unavailable')
  const complete = status === 'ok' && !masterSurface?.pendingTruncated
  const summary: Fact = {
    id: 'visible_ui',
    data: {
      用户当前屏幕可见状态: {
        顶部状态胶囊: { 进行中后台任务数: activeOps.length, 未读事务更新数: unreadCount },
        派发确认卡: pendingConfirmations.length || '当前无待确认的后台派发确认卡',
        平台待确认: complete ? platform.length : {
          状态: status === 'unavailable' ? '暂时无法同步' : status === 'partial' ? '部分来源未同步' : '仅列前页',
          ...(platform.length ? { 已查到: platform.length } : {}),
          提醒: '不能推断为空或仅此一项；操作前复核当前对象，不凭历史批准',
        },
        ...(local ? {
          底部重要确认横幅: local.important[0]?.total ?? 0,
          项目待确认队列: local.routine[0]?.total ?? 0,
          待批准立项任务: local.backlog[0]?.total ?? 0,
        } : { 看板待确认: '不可用，勿推断为空' }),
        ...(quotaAnomaly ? {
          额度异常提醒: {
            窗口: label(quotaAnomaly.windowLabel, 36),
            消耗积分: quotaAnomaly.credits,
            ...(quotaAnomaly.baselineCredits != null ? { 平时均值: quotaAnomaly.baselineCredits } : {}),
            ...(quotaAnomaly.ratio != null ? { 倍数: `${quotaAnomaly.ratio}x` } : {}),
            ...(quotaAnomaly.topModel ? { 主要模型: label(quotaAnomaly.topModel, 64) } : {}),
            说明: '仅供回答用量问题，不重复推送或中断任务。',
          },
        } : {}),
      },
    },
  }
  // Pack one whole decision per fact. Addressable IDs stay intact; overflow
  // can drop an individual detail, never all screen counts and urgent items.
  const tickets = (rows: BoardDecisionRow[], title: string) => rows.map((row): Fact => ({
    id: 'ticket-ui:' + row.identifier,
    data: { [title]: {
      单号: row.identifier,
      标题: label(row.title, 54),
      优先级: row.priority,
      版本: row.version,
      ...(row.stageName ? { 阶段: label(row.stageName, 24) } : {}),
    } },
  }))
  const groups: Fact[][] = [
    pendingConfirmations.slice(0, 6).map((c) => ({
      id: 'dispatch:' + c.confirmationId,
      data: { 派发确认卡: { confirmationId: c.confirmationId, 事项: label(c.request.goal || '待确认操作', 60),
        原因: label(c.reason, 72), 可口头确认: !c.injectionRisk } },
    })),
    tickets(local?.important ?? [], '重要确认'),
    platform.slice(0, 6).map((d) => ({
      id: 'platform:' + d.id,
      data: { 平台待确认: { confirmationId: d.id, 来源: d.source, 标题: label(d.title, 54),
        说明: label(d.summary, 72), 需界面亲自操作: d.source === 'browser_handoff' || d.requiresInteractiveAnswer === true } },
    })),
    tickets(local?.routine ?? [], '项目待确认'),
    tickets(local?.backlog ?? [], '待批准立项'),
    unreadItems.slice(0, 4).map((item) => ({
      id: 'unread:' + item.id,
      data: { 未读摘要: { 标题: label(String(item.payload.goal ?? '事务更新'), 60),
        类型: item.payload.office === true ? '托管复查/事务更新' : '后台任务回报' } },
    })),
    ...(includeRunningTitles ? [activeOps.slice(0, 4).map((op) => ({
      id: 'active:' + op.jobId,
      data: { 进行中任务: label(op.request?.goal || op.jobId, 60) },
    }))] : []),
  ]
  // Round-robin keeps a busy source from monopolising the observation budget.
  const first = groups.flatMap((group) => group.slice(0, 1))
  const rest: Fact[] = []
  for (let i = 1; i < Math.max(...groups.map((g) => g.length)); i++) {
    for (const group of groups) {
      const fact = group[i]
      if (fact) rest.push(fact)
    }
  }
  return { summary, first, rest, hasActionableVisibleState }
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
      // A pure greeting or arithmetic expression cannot authorize a decision.
      // Keep local alerts and the independent office watcher; never reuse a
      // previous master response for a follow-up, approval or cancellation.
      const casual = /^(?:你好|您好|早安|晚安|早上好|嗨|hello|hi|[0-9][0-9. ]*[+*/×÷-][0-9+*/(). =×÷-]+)[啊呀！!。？?]*$/iu.test(raw.trim())
      const surface = async () => {
        if (casual || !sources.visibleSurface) return null
        try {
          return await sources.visibleSurface()
        } catch (error) {
          warn(error)
          return null
        }
      }
      const revision = memoryHintRevision()
      const mayRecall = () => mayProjectPersonalHints(s.agentId, s.sessionKey, revision)
      const recall = async () => {
        if (!baseNeed.recall || !mayRecall()) return []
        try {
          const index = sources.index
            ? await sources.index(s.agentId)
            : await new MemoryDir(s.agentId).renderForInjectionReadonly(16 * 1024, 150)
          return index && mayRecall() ? memoryPointers(index, query) : []
        } catch (error) {
          warn(error)
          return []
        }
      }
      const [masterSurface, pointers] = await Promise.all([surface(), recall()])
      if (!current(s)) return
      const parent = s.sessionKey
      const now = sources.now?.() ?? Date.now()
      const board = (sources.board ?? personalBoard)()
      const includeNotifications = /通知|未读|事务更新|托管复查|巡查|\b(?:unread|notifications?)\b/i.test(query)
      const visibleUi = buildVisibleUiFacts({
        inbox, uid, parent, now, board, masterSurface,
        includeRunningTitles: baseNeed.overview || baseNeed.surface || baseNeed.resume,
        includeQuota: /额度|用量|积分|消耗|开销|\b(?:quota|credits?|usage|spend)\b/i.test(query),
        includeNotifications,
      })
      const need = !baseNeed.bytes && visibleUi.hasActionableVisibleState
        ? { ...baseNeed, bytes: 2400 }
        : baseNeed
      if (!need.bytes) return
      const prefs = inbox.getPreferences(uid)
      const watch = inbox.officeState(uid).watching
      const grant = inbox.autonomy.active(uid,parent,now)
      const facts: Fact[] = [
        visibleUi.summary,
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
      if (prefs.adaptiveRoutingEnabled && mayRecall()) {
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
        if (board) {
          work.push(...boardPlan(board, query, need, now))
          comparable = need.overview && !need.blocked && !need.ids.length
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
      // Keep the first decisions ahead of secondary suggestions. An explicitly
      // named ticket takes precedence over detail on unrelated pending items.
      if (need.ids.length) facts.push(...work)
      facts.push(...visibleUi.first)
      if (need.surface || includeNotifications) facts.push(...visibleUi.rest)
      if (need.overview || need.follow) {
        facts.push(...work.slice(0, 3), ...tasks.slice(0, 3), ...work.slice(3), ...tasks.slice(3))
      } else {
        if (tasks.length) facts.push(...tasks.slice(0, 2))
        if (!grant && !visibleUi.hasActionableVisibleState && !need.surface && need.work && !need.recall && facts.length === 2) return
      }
      if (pointers.length && mayRecall()) facts.push({ id: 'recall', data: { 相关记忆标题_按需查原件: pointers } })
      if (!need.surface && !includeNotifications && (need.overview || need.follow)) facts.push(...visibleUi.rest)
      const cursor = comparable ? inbox.context.baseline(uid, parent, now) : undefined
      const page = renderBrief(facts, need, cursor)
      const snapshot = comparable ? page.cursor : undefined
      // renderBrief emits atomic JSON lines. Only count a whole rendered
      // fact, never a skipped item or an escaped key inside another field.
      const shown = pointers.length && page.text.includes('\n{"相关记忆标题_按需查原件":')
      const personal = shown || facts.some(fact => fact.id === 'learning')
      sources.report?.({
        bytes: Buffer.byteLength(page.text),
        skipped: page.skipped,
        reused: page.reused,
      })
      return {
        text: page.text,
        ...(shown ? { providedMemoryCount: pointers.length } : {}),
        ...(personal ? {
          withoutMemory: page.text.split('\n').filter(line =>
            !/^\{"(?:相关记忆标题_按需查原件|近期观察非指令|经验)":/.test(line)).join('\n'),
        } : {}),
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
