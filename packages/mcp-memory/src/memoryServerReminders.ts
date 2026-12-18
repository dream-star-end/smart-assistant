/**
 * Reminder (gateway /api/cron) tool handlers (OCV5-1153 P1-5b split of memoryServer.ts for the file-size ratchet).
 * Handlers take the per-connection `McpMemorySession`; they never read `process.env`.
 */
import { readGatewayToken } from './gatewayClient.js'
import { type ReminderJobView, formatReminderList } from './reminderFormat.js'
import { rejectClientAssignedResumeIds, resolveReminderResume } from './reminderResume.js'
import type { McpMemorySession } from './memoryServerSession.js'
import { toolError, toolOk } from './memoryServerSession.js'

// ── 定时任务工具族共用:gateway /api/cron 客户端 ────────────────────────────
function gatewayCronBase(s: McpMemorySession): { base: string; headers: Record<string, string> } {
  const gatewayPort = s.ctx.gatewayPort
  return {
    base: `http://127.0.0.1:${gatewayPort}/api/cron`,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${readGatewayToken(s.ctx.env)}`,
    },
  }
}

function broadcastPrompt(message: string): string {
  return `请直接输出以下提醒内容,不要添加任何额外文字:\n\n⏰ 提醒: ${message}`
}

async function readReminderJobs(base: string, headers: Record<string, string>): Promise<ReminderJobView[]> {
  const res = await fetch(base, { headers })
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`)
  const data = (await res.json()) as { ok?: boolean; jobs?: ReminderJobView[] }
  if (data?.ok === false || !Array.isArray(data?.jobs)) throw new Error('定时任务列表暂不可用')
  return data.jobs
}

function validModel(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(id)
}

export async function handleCreateReminder(s: McpMemorySession, args: {
  schedule: string
  model?: string
  message: string
  label?: string
  oneshot?: boolean
  kind?: 'reminder' | 'task'
  deliver?: 'webchat' | 'local'
  resume?: 'isolated' | 'origin-session'
}) {
  const forbidden = rejectClientAssignedResumeIds(args)
  if (forbidden) return toolError(forbidden)
  const resume = resolveReminderResume(args, s.ctx.env)
  if (!resume.ok) return toolError(resume.error)
  if (args.model !== undefined) {
    if (!validModel(args.model)) return toolError('请指定有效的后台模型 ID')
    if (resume.resume === 'origin-session') return toolError('回到原对话执行会继承其模型，不能另行指定')
  }
  const { base, headers } = gatewayCronBase(s)
  const isTask = args.kind === 'task'
  const explicitLabel = typeof args.label === 'string' ? args.label.trim() : ''
  try {
    const res = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        schedule: args.schedule,
        ...(args.model !== undefined ? { model: args.model } : {}),
        // reminder = 到点原样播报;task = message 即任务指令,到点真执行。
        prompt: isTask ? args.message : broadcastPrompt(args.message),
        deliver: args.deliver === 'local' ? 'local' : 'webchat',
        oneshot: args.oneshot !== false,
        // 仅在调用方显式指定时透传 label;缺省时交由网关 POST /api/cron 的
        // deriveDefaultCronLabel 统一生成,避免预截断 slice(0, 50) 把路径/URL 切半。
        ...(explicitLabel ? { label: explicitLabel } : {}),
        ...(resume.resume === 'origin-session'
          ? { resume: 'origin-session', originSessionKey: resume.originSessionKey }
          : {}),
      }),
    })
    if (!res.ok) {
      const err = await res.text()
      return toolError(`创建${isTask ? '任务' : '提醒'}失败: ${err}`)
    }
    const data = (await res.json()) as any
    return toolOk(
      `✅ ${isTask ? '定时任务' : '提醒'}已创建: "${args.message}"\n⏰ 计划: \`${args.schedule}\`\nID: \`${data.job?.id ?? '?'}\`${args.oneshot !== false ? ' (一次性)' : ' (重复)'}${resume.resume === 'origin-session' ? '\n🔁 到点将回到本对话继续' : ''}`,
    )
  } catch (err: any) {
    return toolError(`创建${isTask ? '任务' : '提醒'}失败: ${err?.message ?? String(err)}`)
  }
}

export async function handleListReminders(s: McpMemorySession) {
  const { base, headers } = gatewayCronBase(s)
  try {
    const jobs = await readReminderJobs(base, headers)
    if (jobs.length === 0) return toolOk('当前没有任何定时提醒/任务。可用 create_reminder 创建。')
    // 标题压平 + 系统任务友好名 + 逐行格式契约统一收口到 reminderFormat.ts(纯函数,单测钉死)。
    // 前端 parseReminderListOutput 严格依赖该逐行格式;系统任务 prompt 内嵌换行曾把行式输出
    // 拆碎、击穿前端逐行解析器(本批现网 bug),压平在 reminderTitle 里根治。
    return toolOk(formatReminderList(jobs))
  } catch (err: any) {
    return toolError(`获取定时任务失败: ${err?.message ?? String(err)}`)
  }
}

export async function handleUpdateReminder(s: McpMemorySession, args: {
  id: string
  model?: string
  schedule?: string
  message?: string
  label?: string
  enabled?: boolean
  oneshot?: boolean
  deliver?: 'webchat' | 'local'
}) {
  const { base, headers } = gatewayCronBase(s)
  const patch: Record<string, unknown> = {}
  // A targeted model repair must never reschedule, re-enable or replace
  // instructions. The scheduler validates the effective background route.
  if (args.model !== undefined) {
    if (!validModel(args.model)) {
      return toolError('请指定有效的后台模型 ID')
    }
    patch.model = args.model
  }
  if (args.schedule !== undefined) patch.schedule = args.schedule
  if (args.label !== undefined) patch.label = args.label
  if (args.enabled !== undefined) patch.enabled = args.enabled
  if (args.oneshot !== undefined) {
    patch.oneshot = args.oneshot
    // 一次性→重复:若任务曾触发后被自动停用,顺手重新启用(除非显式要求停用)。
    if (args.oneshot === false && args.enabled === undefined) patch.enabled = true
  }
  if (args.deliver !== undefined) patch.deliver = args.deliver
  try {
    if (args.message !== undefined) {
      // update_reminder has no kind field. Never turn a broadcast into an executable
      // prompt just because the user changed its text.
      const current = (await readReminderJobs(base, headers)).find(job => job.id === args.id)
      if (!current) return toolError(`任务不存在: ${args.id}(用 list_reminders 查 ID)`)
      if (typeof current.prompt !== 'string') return toolError('无法确认原任务类型，未修改')
      const broadcast = /^请直接输出以下提醒内容[,，]\s*不要添加任何额外文字[:：]/.test(current.prompt.trim())
      patch.prompt = broadcast ? broadcastPrompt(args.message) : args.message
    }
    if (Object.keys(patch).length === 0) return toolError('没有要修改的字段')
    const res = await fetch(`${base}/${encodeURIComponent(args.id)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(patch),
    })
    if (res.status === 404) return toolError(`任务不存在: ${args.id}(用 list_reminders 查 ID)`)
    if (!res.ok) return toolError(`修改失败: ${await res.text()}`)
    return toolOk(`✅ 已修改任务 \`${args.id}\`: ${Object.keys(patch).join(', ')}`)
  } catch (err: any) {
    return toolError(`修改失败: ${err?.message ?? String(err)}`)
  }
}

export async function handleDeleteReminder(s: McpMemorySession, args: { id: string }) {
  const { base, headers } = gatewayCronBase(s)
  try {
    const res = await fetch(`${base}/${encodeURIComponent(args.id)}`, {
      method: 'DELETE',
      headers,
    })
    if (res.status === 404) return toolError(`任务不存在: ${args.id}(用 list_reminders 查 ID)`)
    if (!res.ok) return toolError(`删除失败: ${await res.text()}`)
    return toolOk(`✅ 已删除任务 \`${args.id}\``)
  } catch (err: any) {
    return toolError(`删除失败: ${err?.message ?? String(err)}`)
  }
}

