import { Activity, AlertOctagon, Gauge, Settings, ShieldAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useUnsavedChangesGuard } from '../../hooks/useUnsavedChangesGuard'
import { AuthEpochStaleError } from '../../lib/api'
import {
  type TaskboardSettings,
  type TaskboardSettingsSnapshot,
  formatUsageReferenceCost,
  taskboardApi,
  taskboardErrorMessage,
} from '../../lib/taskboard'
import type { AuthSession } from '../../lib/types'
import {
  Badge,
  Button,
  DescriptionList,
  DescriptionRow,
  Field,
  IconButton,
  Input,
  ListSkeleton,
  Select,
  useConfirm,
  useToast,
} from '../ui'
import { PanelSheet } from './PanelSheet'

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => ({
  value: String(h),
  label: `${String(h).padStart(2, '0')}:00`,
}))

function emptySettings(): TaskboardSettings {
  return {
    maxConcurrentRuns: 2,
    maxRunsPerDay: 200,
    maxCostPerDayUsd: null,
    quietHoursStart: 23,
    quietHoursEnd: 8,
    circuitBreakerThreshold: 3,
    maxStageLoops: 5,
    maxRunsPerTick: 2,
    patrolPaused: false,
  }
}

/** 数字字段一律用字符串草稿:清空输入框不该立刻变成 0(审计 T-22 ①),保存时再统一校验。 */
interface NumericDraft {
  maxConcurrentRuns: string
  maxRunsPerDay: string
  maxCostPerDayUsd: string
  circuitBreakerThreshold: string
  maxStageLoops: string
  maxRunsPerTick: string
}

function draftFromSettings(s: TaskboardSettings): NumericDraft {
  return {
    maxConcurrentRuns: String(s.maxConcurrentRuns),
    maxRunsPerDay: String(s.maxRunsPerDay),
    maxCostPerDayUsd: s.maxCostPerDayUsd == null ? '' : String(s.maxCostPerDayUsd),
    circuitBreakerThreshold: String(s.circuitBreakerThreshold),
    maxStageLoops: String(s.maxStageLoops),
    maxRunsPerTick: String(s.maxRunsPerTick),
  }
}

type NumericField = {
  key: keyof Omit<NumericDraft, 'maxCostPerDayUsd'>
  label: string
  hint: string
  min: number
  error: string
}

const NUMERIC_FIELDS: NumericField[] = [
  {
    key: 'maxConcurrentRuns',
    label: '同时执行上限',
    hint: '同一时刻最多有几个任务在跑。',
    min: 1,
    error: '同时执行上限至少为 1',
  },
  {
    key: 'maxRunsPerDay',
    label: '每日执行上限',
    hint: '一天内专家最多启动多少次执行，到达后当天不再自动开工。',
    min: 1,
    error: '每日执行上限至少为 1',
  },
  {
    key: 'maxRunsPerTick',
    label: '每轮自动调度最多启动',
    hint: '每次自动调度最多同时拉起几个任务，避免一口气把额度用完。',
    min: 1,
    error: '每轮自动调度至少启动 1 条',
  },
  {
    key: 'circuitBreakerThreshold',
    label: '连续失败熔断',
    hint: '同一阶段连续失败达到这个次数后暂停该阶段，等人处理。',
    min: 1,
    error: '熔断阈值至少为 1',
  },
  {
    key: 'maxStageLoops',
    label: '同一阶段最多打回次数',
    hint: '一个任务在同一阶段来回超过这个次数就转为暂缓中，防止无限循环。',
    min: 1,
    error: '同一阶段打回次数至少为 1',
  },
]

export function BoardSettingsPanel({
  auth,
  open: openProp,
  onOpenChange,
  hideTrigger = false,
}: {
  auth: AuthSession
  /** 受控打开(TaskboardView 的移动端「配置」菜单)。不传则自管。 */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  hideTrigger?: boolean
}) {
  const toast = useToast()
  const [confirm, confirmEl] = useConfirm()
  const [openState, setOpenState] = useState(false)
  const open = openProp ?? openState
  const setOpen = (next: boolean) => {
    setOpenState(next)
    onOpenChange?.(next)
  }
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [pausing, setPausing] = useState(false)
  const [snap, setSnap] = useState<TaskboardSettingsSnapshot | null>(null)
  const [draft, setDraft] = useState<TaskboardSettings>(emptySettings())
  const [numbers, setNumbers] = useState<NumericDraft>(() => draftFromSettings(emptySettings()))

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    void taskboardApi
      .getSettings(auth)
      .then((fresh) => {
        if (cancelled) return
        setSnap(fresh)
        setDraft(fresh)
        setNumbers(draftFromSettings(fresh))
      })
      .catch((e) => {
        if (e instanceof AuthEpochStaleError || cancelled) return
        toast(taskboardErrorMessage(e, '加载护栏设置失败'), 'error')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [auth, open, toast])

  const applySnapshot = (fresh: TaskboardSettingsSnapshot) => {
    setSnap(fresh)
    setDraft(fresh)
    setNumbers(draftFromSettings(fresh))
  }

  const parseCost = (): number | null | undefined => {
    const raw = numbers.maxCostPerDayUsd.trim()
    if (!raw) return null
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) {
      toast('每日成本上限必须是非负数，留空表示不限', 'error')
      return undefined
    }
    return n
  }

  const save = async () => {
    const cost = parseCost()
    if (cost === undefined) return
    const parsed: Partial<Record<NumericField['key'], number>> = {}
    for (const field of NUMERIC_FIELDS) {
      const n = Number(numbers[field.key])
      if (!numbers[field.key].trim() || !Number.isInteger(n) || n < field.min) {
        toast(field.error, 'error')
        return
      }
      parsed[field.key] = n
    }
    setSaving(true)
    try {
      const out = await taskboardApi.patchSettings(auth, {
        maxConcurrentRuns: parsed.maxConcurrentRuns,
        maxRunsPerDay: parsed.maxRunsPerDay,
        maxCostPerDayUsd: cost,
        quietHoursStart: draft.quietHoursStart,
        quietHoursEnd: draft.quietHoursEnd,
        circuitBreakerThreshold: parsed.circuitBreakerThreshold,
        maxStageLoops: parsed.maxStageLoops,
        maxRunsPerTick: parsed.maxRunsPerTick,
      })
      applySnapshot(out)
      toast('已保存护栏设置', 'success')
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      toast(taskboardErrorMessage(e, '保存护栏设置失败'), 'error')
    } finally {
      setSaving(false)
    }
  }

  const togglePause = async () => {
    const next = !draft.patrolPaused
    const ok = await confirm({
      title: next ? '急停全部自动调度？' : '恢复自动调度？',
      body: next
        ? '正在跑的任务不受影响，但不会再启动新的自动调度。'
        : '恢复后将按护栏配置继续自动调度。',
      confirmText: next ? '急停' : '恢复',
      cancelText: '返回',
      danger: next,
    })
    if (!ok) return
    setPausing(true)
    try {
      const out = await taskboardApi.patchSettings(auth, { patrolPaused: next })
      applySnapshot(out)
      toast(next ? '已急停自动调度' : '已恢复自动调度', 'success')
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      toast(taskboardErrorMessage(e, '更新急停开关失败'), 'error')
    } finally {
      setPausing(false)
    }
  }

  const usage = snap?.usage
  const costLimitRaw = numbers.maxCostPerDayUsd.trim()
  const costLimitCnyApprox = computeCostLimitCnyApprox(costLimitRaw)
  const quietSame = draft.quietHoursStart === draft.quietHoursEnd
  const dirty = isBoardSettingsDirty(open, snap, draft, numbers)
  const guardClose = useUnsavedChangesGuard(dirty, confirm, {
    title: '放弃未保存的护栏设置？',
    body: '当前护栏修改尚未保存，关闭后将丢失本次调整。',
    confirmText: '放弃并关闭',
    cancelText: '继续编辑',
  })

  return (
    <>
      {hideTrigger ? null : (
        <IconButton
          data-testid="board-settings-open"
          aria-label="护栏设置"
          title="护栏设置"
          shape="square"
          onClick={() => setOpen(true)}
        >
          <Settings size={16} />
        </IconButton>
      )}
      <PanelSheet
        open={open}
        onOpenChange={(next) => {
          if (next) setOpen(true)
          else void guardClose(() => setOpen(false))
        }}
        title="护栏设置"
        hint="限制专家自动执行的频率与花费。只有你本人能改，专家调用会被拒绝。"
        testId="board-settings"
        width="narrow"
        footer={
          loading && !snap ? undefined : (
            <div className="flex items-center gap-2.5">
              <Button
                type="button"
                size="sm"
                variant="primary"
                loading={saving}
                data-testid="board-settings-save"
                onClick={() => void save()}
              >
                保存设置
              </Button>
              {dirty ? (
                <Badge tone="warning" size="sm">
                  有未保存的修改
                </Badge>
              ) : (
                <span className="text-caption text-faint">已同步最新配置</span>
              )}
            </div>
          )
        }
      >
        {loading && !snap ? (
          <ListSkeleton rows={6} variant="row" />
        ) : (
          <>
            {usage && (
              <BoardSettingsUsageCard
                usage={usage}
                numbers={numbers}
                costLimitRaw={costLimitRaw}
              />
            )}
            {draft.patrolPaused && (
              <p className="oc-callout oc-callout-danger rounded-xl px-3.5 py-2.5 text-body text-danger">
                全局自动调度已急停，恢复前不会自动启动新的执行。
              </p>
            )}
            <BoardSettingsQuotaSection
              numbers={numbers}
              costLimitCnyApprox={costLimitCnyApprox}
              onNumberChange={(key, value) => setNumbers((cur) => ({ ...cur, [key]: value }))}
            />
            <BoardSettingsPacingSection
              numbers={numbers}
              quietHoursStart={draft.quietHoursStart}
              quietHoursEnd={draft.quietHoursEnd}
              quietSame={quietSame}
              onNumberChange={(key, value) => setNumbers((cur) => ({ ...cur, [key]: value }))}
              onQuietHoursChange={(field, value) => setDraft((cur) => ({ ...cur, [field]: value }))}
            />
            <BoardSettingsEmergencySection
              patrolPaused={draft.patrolPaused}
              pausing={pausing}
              onTogglePause={() => void togglePause()}
            />
          </>
        )}
      </PanelSheet>
      {confirmEl}
    </>
  )
}

function computeCostLimitCnyApprox(costLimitRaw: string): number | null {
  const num = costLimitRaw ? Number(costLimitRaw) : Number.NaN
  return Number.isFinite(num) && num > 0 ? Math.round(num * 7.2 * 100) / 100 : null
}

function isBoardSettingsDirty(
  open: boolean,
  snap: TaskboardSettingsSnapshot | null,
  draft: TaskboardSettings,
  numbers: NumericDraft,
): boolean {
  if (!open || !snap) return false
  if (draft.quietHoursStart !== snap.quietHoursStart || draft.quietHoursEnd !== snap.quietHoursEnd) {
    return true
  }
  const baseline = draftFromSettings(snap)
  return (Object.keys(baseline) as Array<keyof NumericDraft>).some((k) => numbers[k] !== baseline[k])
}

function BoardSettingsUsageCard({
  usage,
  numbers,
  costLimitRaw,
}: {
  usage: NonNullable<TaskboardSettingsSnapshot['usage']>
  numbers: NumericDraft
  costLimitRaw: string
}) {
  const costToday = formatUsageReferenceCost(usage)
  return (
    <div className="oc-surface-card flex flex-col gap-2 rounded-xl p-3.5" data-testid="board-settings-usage">
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge oc-icon-badge-info size-7 rounded-lg" aria-hidden>
          <Activity size={14} />
        </span>
        <h3 className="text-section font-semibold tracking-tight text-fg">今日运行概览</h3>
      </div>
      <DescriptionList divided>
        <DescriptionRow label="今天已执行" value={`${usage.runsToday} / ${numbers.maxRunsPerDay || '—'} 次`} />
        <DescriptionRow label="正在执行" value={`${usage.activeRuns} / ${numbers.maxConcurrentRuns || '—'} 条`} />
        <DescriptionRow
          label="今日花费"
          value={`${costToday ?? '暂无记录'} · 上限 ${costLimitRaw ? `$${costLimitRaw}` : '不限'}`}
        />
      </DescriptionList>
    </div>
  )
}

function BoardSettingsQuotaSection({
  numbers,
  costLimitCnyApprox,
  onNumberChange,
}: {
  numbers: NumericDraft
  costLimitCnyApprox: number | null
  onNumberChange: (key: keyof NumericDraft, value: string) => void
}) {
  return (
    <section className="oc-surface-card flex flex-col gap-3 rounded-xl p-3.5">
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg" aria-hidden>
          <Gauge size={14} />
        </span>
        <h3 className="text-section font-semibold tracking-tight text-fg">额度</h3>
      </div>
      {NUMERIC_FIELDS.slice(0, 2).map((field) => (
        <Field key={field.key} label={field.label} hint={field.hint}>
          <Input
            aria-label={field.label}
            data-testid={`board-settings-${field.key}`}
            type="number"
            min={field.min}
            inputSize="sm"
            value={numbers[field.key]}
            onChange={(e) => onNumberChange(field.key, e.target.value)}
          />
        </Field>
      ))}
      <Field
        label="每日费用上限（美元）"
        hint={
          costLimitCnyApprox != null
            ? `约合人民币 ¥${costLimitCnyApprox.toFixed(2)}（仅供参考）。只统计有单价的执行；留空表示不限。`
            : '按美元计价控制上限，只统计有单价的执行；留空表示不限。'
        }
      >
        <Input
          aria-label="每日成本上限"
          type="number"
          min={0}
          step="0.01"
          inputSize="sm"
          placeholder="留空不限"
          value={numbers.maxCostPerDayUsd}
          onChange={(e) => onNumberChange('maxCostPerDayUsd', e.target.value)}
        />
      </Field>
    </section>
  )
}

function BoardSettingsPacingSection({
  numbers,
  quietHoursStart,
  quietHoursEnd,
  quietSame,
  onNumberChange,
  onQuietHoursChange,
}: {
  numbers: NumericDraft
  quietHoursStart: number
  quietHoursEnd: number
  quietSame: boolean
  onNumberChange: (key: keyof NumericDraft, value: string) => void
  onQuietHoursChange: (field: 'quietHoursStart' | 'quietHoursEnd', value: number) => void
}) {
  return (
    <section className="oc-surface-card flex flex-col gap-3 rounded-xl p-3.5">
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge oc-icon-badge-warning size-7 rounded-lg" aria-hidden>
          <ShieldAlert size={14} />
        </span>
        <h3 className="text-section font-semibold tracking-tight text-fg">节奏与保护</h3>
      </div>
      {NUMERIC_FIELDS.slice(2).map((field) => (
        <Field key={field.key} label={field.label} hint={field.hint}>
          <Input
            aria-label={field.label}
            data-testid={`board-settings-${field.key}`}
            type="number"
            min={field.min}
            inputSize="sm"
            value={numbers[field.key]}
            onChange={(e) => onNumberChange(field.key, e.target.value)}
          />
        </Field>
      ))}
      <div className="grid grid-cols-2 gap-2.5">
        <Field label="静默开始">
          <Select
            aria-label="静默开始"
            inputSize="sm"
            value={String(quietHoursStart)}
            onValueChange={(v) => onQuietHoursChange('quietHoursStart', Number(v))}
            options={HOUR_OPTIONS}
          />
        </Field>
        <Field label="静默结束">
          <Select
            aria-label="静默结束"
            inputSize="sm"
            value={String(quietHoursEnd)}
            onValueChange={(v) => onQuietHoursChange('quietHoursEnd', Number(v))}
            options={HOUR_OPTIONS}
          />
        </Field>
      </div>
      <p
        className="oc-surface-recessed rounded-lg px-2.5 py-1.5 text-caption text-muted"
        data-testid="board-settings-quiet-hint"
      >
        {quietSame
          ? '开始与结束相同，表示不设静默时段，全天都可能自动执行。'
          : `${String(quietHoursStart).padStart(2, '0')}:00 到 ${String(quietHoursEnd).padStart(2, '0')}:00 之间不会自动启动新的执行。`}
      </p>
    </section>
  )
}

function BoardSettingsEmergencySection({
  patrolPaused,
  pausing,
  onTogglePause,
}: {
  patrolPaused: boolean
  pausing: boolean
  onTogglePause: () => void
}) {
  return (
    <section className="oc-callout oc-callout-danger flex flex-col gap-2.5 rounded-xl p-3.5">
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge oc-icon-badge-danger size-7 rounded-lg" aria-hidden>
          <AlertOctagon size={14} />
        </span>
        <h3 className="text-section font-semibold tracking-tight text-danger">紧急</h3>
      </div>
      <p className="text-caption leading-relaxed text-muted">
        {patrolPaused
          ? '恢复后将按上面的护栏配置继续自动调度。'
          : '急停后不再启动新的执行；正在跑的任务不受影响。'}
      </p>
      <div>
        <Button
          type="button"
          size="sm"
          variant={patrolPaused ? 'secondary' : 'danger'}
          loading={pausing}
          data-testid="board-settings-pause"
          onClick={onTogglePause}
        >
          {patrolPaused ? '恢复自动调度' : '急停自动调度'}
        </Button>
      </div>
    </section>
  )
}
