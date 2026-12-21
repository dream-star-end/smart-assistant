import { SENT_LABEL, sentDetail, sentState } from '../../lib/studio/annotations'
import { eventText, eventTone } from '../../lib/studio/model'
import type { StudioEvent, StudioProjectView, StudioStatus } from '../../lib/studio/types'

const statusText: Record<StudioStatus, string> = {
  draft: '等待开拍',
  planning: '正在写分镜',
  running: '正在生成镜头',
  awaiting_user: '等待你确认',
  composing: '正在合成成片',
  done: '成片已完成',
  failed: '项目失败，可以重试',
  paused: '已暂停',
  canceled: '已取消',
}

export function directorStatus({ project }: StudioProjectView) {
  if (project.status === 'awaiting_user' && project.settings?.awaitingReason === 'compose_failed') {
    return '合成失败，可在成片页重新合成'
  }
  if (project.status === 'awaiting_user' && project.settings?.awaitingReason === 'provider_failure')
    return '生成已暂停'
  return statusText[project.status]
}

export function shotNumber(ordinal: number) {
  return `镜头 ${String(ordinal + 1).padStart(2, '0')}`
}

export interface DirectorTurn {
  id: string
  ts: number
  text: string
  shotId?: string
  label?: string
  explanation?: string
  failure?: string
}

export interface DirectorActivity {
  id: string
  ts: number
  text: string
  shotId?: string
  tone: ReturnType<typeof eventTone>
}

const activityNames: Record<string, string> = {
  'take.queued': '已加入生成队列',
  'take.succeeded': '版本已生成',
  'take.selected': '已采用版本',
  'project.started': '项目已开拍',
  'project.approved': '已确认继续制作',
  'project.awaiting_user': '等待你确认',
  'annotation.sent': '已发送批注',
  'annotation.rejected': '未采用批注',
  'annotation.applied': '已执行批注',
  'annotation.failed': '批注执行失败',
}

function field(event: StudioEvent, key: string) {
  const value = event.payload?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

// The aggregate contains the same instruction twice: a complete annotation and a
// 200-character director.message preview. Join by identity, never by prose alone.
export function directorFeed(view: StudioProjectView) {
  const shots = new Set(view.shots.map((s) => s.id))
  const lines = new Map(view.lines.map((l) => [l.id, l.shotId]))
  const takes = new Map(view.takes.map((t) => [t.id, t]))
  function resolve(owner: string | null | undefined): string | undefined {
    if (!owner) return
    if (shots.has(owner)) return owner
    const shot = lines.get(owner)
    return shot && shots.has(shot) ? shot : undefined
  }
  function eventShot(e: StudioEvent) {
    const target = field(e, 'targetShotId') || field(e, 'shotId')
    if (target) return resolve(target)
    const owner = field(e, 'ownerId') || takes.get(field(e, 'takeId'))?.ownerId
    if (owner) return resolve(owner)
    // Older event rows sometimes have only a human-readable shot number.
    const number = /(?:#|镜头\s*)(\d+)\b/.exec(field(e, 'message'))?.[1]
    return number ? view.shots.find((s) => s.ordinal + 1 === Number(number))?.id : undefined
  }

  const annotations = new Map((view.annotations ?? []).map((a) => [a.id, a]))
  const events = [...new Map(view.events.map((e) => [e.id, e])).values()]
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
  const turns: DirectorTurn[] = []
  const activity: DirectorActivity[] = []
  const previews = new Set<string>()
  for (const a of annotations.values()) {
    if (a.status === 'draft') continue
    const state = sentState(a)
    const linked = events.filter((e) => field(e, 'annotationId') === a.id)
    const failure = linked.find((e) => e.type === 'annotation.failed')
    const interpreted = linked.find((e) => e.type === 'annotation.interpreted')
    const target = a.targetKind === 'shot' || a.targetKind === 'line' ? resolve(a.targetId) : undefined
    turns.push({
      id: `annotation:${a.id}`,
      ts: Date.parse(a.createdAt) || 0,
      text: a.text,
      shotId: target ?? resolve(takes.get(a.takeId ?? '')?.ownerId) ??
        resolve(takes.get(a.appliedTakeId ?? '')?.ownerId),
      label: a.interpretation?.reply ? '导演建议' : a.interpretation?.state === 'done' ? SENT_LABEL.applied : SENT_LABEL[state],
      explanation: a.interpretation?.explanation?.trim() ||
        (interpreted ? field(interpreted, 'message').replace(/^agent 理解为：/, '') : ''),
      failure: state === 'failed' ? (failure && field(failure, 'message')) || sentDetail(a) : '',
    })
  }
  for (const e of events) {
    // Plan deltas are partial JSON for the live board, not chat messages.
    if (e.type === 'plan.delta') continue
    // Low-level DAG node status pulses belong to the workflow canvas, not the legacy director log.
    if (e.type.startsWith('workflow.') && !field(e, 'message')) continue
    const annotationId = field(e, 'annotationId')
    const linked = annotations.has(annotationId)
    const ts = Date.parse(e.ts) || 0
    const shotId = eventShot(e)
    if (e.type === 'director.message') {
      if (linked || (annotationId && previews.has(annotationId))) continue
      const text = (field(e, 'text') || field(e, 'message')).replace(/^你对导演说[:：]\s*/, '')
      if (text) {
        turns.push({ id: `event:${e.id}`, ts, text, shotId })
        if (annotationId) previews.add(annotationId)
        continue
      }
    }
    if (linked && e.type.startsWith('annotation.')) continue
    const text = field(e, 'message') || activityNames[e.type] || eventText(e)
    activity.push({ id: e.id, ts, text, shotId, tone: eventTone(e) })
  }
  return { turns: turns.sort((a, b) => a.ts - b.ts), activity }
}
