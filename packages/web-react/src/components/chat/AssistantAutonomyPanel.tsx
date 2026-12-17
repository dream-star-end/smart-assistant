import type {
  AssistantAutonomyChange,
  AssistantAutonomyGrant,
  AssistantAutonomyState,
} from '@openclaude/protocol/browser'
import {
  BookOpen,
  ClipboardCheck,
  History,
  LockKeyhole,
  Pause,
  Play,
  ShieldCheck,
  SquarePen,
} from 'lucide-react'
import { useState } from 'react'
import { Button } from '../ui/Button'
import { Select } from '../ui/Select'
import { Switch } from '../ui/Switch'
import { cn } from '../../lib/utils'

const modes = [
  ['careful', '谨慎', '只读查询可直接处理。修改和高耗任务先问你。'],
  ['balanced', '均衡', '常规任务直接完成，高耗任务和验收先问你。'],
  ['high', '高度自主', '日常任务先做后报，遇到例外再提醒你。'],
] as const
const permissions = [
  ['research', BookOpen, '检索资料、整理文档和起草邮件'],
  ['changes', SquarePen, '修改项目文件、测试和修复'],
  ['verify', ClipboardCheck, '按标准验收新建的低风险文档任务'],
] as const
const action =
  'inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-meta text-accent hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11'
const stamp = (at: number) =>
  new Date(at).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })

export function AssistantAutonomyPanel({
  state,
  saving,
  submit,
}: {
  state: AssistantAutonomyState
  saving: boolean
  submit: (change: AssistantAutonomyChange) => Promise<boolean>
}) {
  const { version, paused, expiresAt, used, projects, history } = state
  const [draft, set] = useState<AssistantAutonomyGrant>(() => {
    const { mode, research, changes, verify, projectId, days, daily } = state
    return { mode, research, changes, verify, projectId, days, daily }
  })
  const [log, showLog] = useState(false)
  const [edit, showEdit] = useState(false)
  const [failed, fail] = useState(false)
  const active = version > 0 && expiresAt > Date.now()
  const high = draft.mode === 'high'
  const project = projects.find((p) => p.id === draft.projectId)
  const save = async (change: AssistantAutonomyChange) => {
    fail(false)
    if (!(await submit(change))) fail(true)
  }
  return (
    <section
      aria-label="自主权限"
      data-testid="assistant-autonomy"
      className="mb-3 space-y-2 border-b border-border pb-3"
    >
      <div className="flex items-center justify-between">
        <h3 className="text-body font-semibold text-fg">自主权限</h3>
        <button
          type="button"
          data-product-control
          className={action}
          aria-expanded={log}
          onClick={() => showLog(!log)}
        >
          <History size={15} aria-hidden />
          {log ? '返回设置' : '操作记录'}
        </button>
      </div>
      {log ? (
        <div className="space-y-2">
          {!history.length && <p className="text-meta text-muted">还没有自主操作记录。</p>}
          {history.map((e) => (
            <div className="flex items-start gap-2 text-meta" key={e.id}>
              <span className="shrink-0 tabular-nums text-muted">{stamp(e.at)}</span>
              <span>{e.event}</span>
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-1 rounded-xl bg-hover p-1">
            {modes.map(([mode, name]) => (
              <button
                type="button"
                key={mode}
                data-product-control
                className={cn(
                  action,
                  'justify-center px-1',
                  draft.mode === mode ? 'oc-surface-card font-semibold text-accent' : 'text-muted',
                )}
                aria-pressed={draft.mode === mode}
                disabled={saving}
                onClick={() =>
                  set({
                    ...draft,
                    mode,
                    research: true,
                    changes: mode !== 'careful',
                    verify: mode === 'high' && !!project,
                    daily: mode === 'high' ? 3 : 0,
                  })
                }
              >
                {name}
              </button>
            ))}
          </div>
          <div className="flex gap-2 rounded-xl bg-accent-soft p-3">
            <ShieldCheck size={20} className="shrink-0 text-accent" aria-hidden />
            <div className="space-y-1">
              <p className="text-meta font-medium text-fg">
                {modes.find(([v]) => v === draft.mode)?.[2]}
              </p>
              <p className="text-caption text-muted">
                {version === 0
                  ? '尚未授权 · 保存后生效'
                  : !active
                    ? '授权已到期，已恢复常规确认'
                    : paused
                      ? '自主授权已暂停'
                      : `${stamp(expiresAt)} 到期，不自动续期`}
              </p>
            </div>
          </div>
          <div>
            {permissions.map(([key, Icon, label]) => {
              const disabled =
                saving ||
                (key === 'changes' && draft.mode === 'careful') ||
                (key === 'verify' && (!high || !project || !draft.research))
              return (
                <div key={key} className="flex min-h-10 items-center gap-2">
                  <Icon size={16} aria-hidden className="shrink-0 text-muted" />
                  <span className="min-w-0 flex-1 text-meta">{label}</span>
                  <Switch
                    data-product-control
                    aria-label={label}
                    checked={draft[key]}
                    disabled={disabled}
                    onCheckedChange={(v) =>
                      set({
                        ...draft,
                        [key]: v,
                        ...(key === 'research' && !v ? { verify: false } : {}),
                      })
                    }
                  />
                </div>
              )
            })}
          </div>
          <div className="rounded-xl border border-border px-3 py-2">
            <div className="flex items-center justify-between">
              <strong className="text-meta font-medium">授权范围</strong>
              <button
                type="button"
                data-product-control
                className={action}
                disabled={saving}
                aria-expanded={edit}
                onClick={() => showEdit(!edit)}
              >
                {edit ? '收起' : '编辑'}
              </button>
            </div>
            {edit ? (
              <div className="space-y-2 pb-1">
                <p className="text-caption text-muted">仅自动验收主助理新建、本人批准开工、有明确文件约定和成功记录的低风险 Markdown 报告。开启事务巡查后核对文件与格式，不替你判断内容质量。</p>
                <Select
                  inputSize="sm"
                  aria-label="自动验收项目"
                  disabled={saving}
                  value={draft.projectId ?? ''}
                  options={[
                    { value: '', label: '不自动验收' },
                    ...projects.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                  onValueChange={(v) =>
                    set({ ...draft, projectId: v || null, verify: !!v && high && draft.research })
                  }
                />
                <div className="grid grid-cols-2 gap-2">
                  <Select
                    inputSize="sm"
                    aria-label="自主授权期限"
                    disabled={saving}
                    value={String(draft.days)}
                    options={[7, 30].map((n) => ({ value: String(n), label: `${n} 天` }))}
                    onValueChange={(v) => set({ ...draft, days: Number(v) as 7 | 30 })}
                  />
                  <Select
                    inputSize="sm"
                    aria-label="高耗任务自动执行上限"
                    disabled={saving || !high}
                    value={String(draft.daily)}
                    options={[0, 1, 3, 5].map((n) => ({
                      value: String(n),
                      label: n ? `高耗 ${n} 次/天` : '高耗先确认',
                    }))}
                    onValueChange={(v) =>
                      set({ ...draft, daily: Number(v) as AssistantAutonomyGrant['daily'] })
                    }
                  />
                </div>
              </div>
            ) : (
              <p className="text-meta text-muted">
                {project?.name ?? '未选验收项目'} · {draft.days} 天 ·{' '}
                {draft.daily ? `高耗 ${used}/${draft.daily} 次（近 24h）` : '高耗先确认'}
              </p>
            )}
            <p className="mt-1 text-caption text-muted">
              仅主助理新任务，沿用现有额度。暂停不影响已开工的任务及独立日程。
            </p>
          </div>
          <p className="flex items-start gap-1.5 text-caption leading-relaxed text-muted">
            <LockKeyhole aria-hidden size={14} className="mt-0.5 shrink-0" />
            外发、付款、永久删除、变更权限和正式发布仍需本人确认。不会批准旧任务。
          </p>
          {failed && (
            <p role="alert" className="text-meta text-warning">
              未保存。设置可能已变更，请重新打开助理面板核对。
            </p>
          )}
          <div className="sticky bottom-0 flex items-center gap-2 rounded-xl bg-surface p-1 shadow-sm">
            {active && (
              <Button
                data-product-control
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => void save({ version, action: paused ? 'resume' : 'pause' })}
              >
                {paused ? <Play size={14} /> : <Pause size={14} />}
                {paused ? '恢复授权' : '暂停授权'}
              </Button>
            )}
            <Button
              data-product-control
              size="sm"
              variant="primary"
              className="flex-1"
              disabled={saving || (!!draft.projectId && !project)}
              onClick={() => void save({ version, action: 'save', grant: draft })}
            >
              {paused ? '保存并恢复' : version ? '保存并续期' : '启用设置'} · {draft.days} 天
            </Button>
          </div>
        </>
      )}
    </section>
  )
}
