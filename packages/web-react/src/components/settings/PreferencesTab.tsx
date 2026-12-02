import type { PromptPrivacySupport } from '@openclaude/protocol/browser'
import { Check, Contrast, Moon, RotateCcw, Sun, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { COMPOSER_PREFS_STORAGE_KEY, useLocalComposerPrefs } from '../../hooks/useLocalComposerPrefs'
import type { Theme } from '../../hooks/useTheme'
import { api, apiErrorMessage } from '../../lib/api'
import {
  getDesktopNotifyState,
  requestDesktopNotifyToggle,
  subscribeDesktopNotifyState,
} from '../../lib/desktopNotifyPref'
import {
  type CustomizableHotkeyAction,
  DEFAULT_HOTKEY_BINDINGS,
  HOTKEY_ACTION_META,
  eventToHotkeyCombo,
  formatHotkeyDisplay,
  normalizeHotkeyCombo,
} from '../../lib/hotkeys'
import { setInputPredictionPref, setIntelligentUiPref, useIntelligentUiState } from '../../lib/intelligentUi'
import { longContextCostConfirmationRequired } from '../../lib/cursorModelPicker'
import {
  type PreferenceEffort,
  type PrefsView,
  initialModelFromPreferences,
} from '../../lib/modelPreferences'
import type { AuthSession, PublicModel } from '../../lib/types'
import { cn } from '../../lib/utils'
import {
  LONG_CONTEXT_CANCEL_TEXT,
  LONG_CONTEXT_CONFIRM_TEXT,
  LONG_CONTEXT_CONFIRM_TITLE,
  LongContextCostWarning,
} from '../LongContextCostWarning'
import { Alert, Button, Select, Switch, useConfirm, useToast } from '../ui'
import { QqBindingCard } from './QqBindingCard'
import { EFFORT_OPTIONS } from './labels'
import { AssistantPrivacyPreferences } from './AssistantPrivacyPreferences'

const THEME_OPTIONS: { value: Theme; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
  { value: 'system', label: '自动', icon: Contrast },
]

export type RunningSendBehavior = 'send-without-interrupting' | 'queue' | 'interrupt'

const RUNNING_SEND_BEHAVIOR_OPTIONS: { value: RunningSendBehavior; label: string }[] = [
  { value: 'send-without-interrupting', label: '发送但不中断' },
  { value: 'queue', label: '排队等待' },
  { value: 'interrupt', label: '打断并立即发送' },
]

const COMPOSER_PREFS_CHANGED_EVENT = 'oc:composer-prefs-changed'

function readRunningSendBehavior(): RunningSendBehavior {
  try {
    const raw = localStorage.getItem(COMPOSER_PREFS_STORAGE_KEY)
    if (!raw) return 'send-without-interrupting'
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      parsed.runningSendBehavior === 'queue' ||
      parsed.runningSendBehavior === 'interrupt' ||
      parsed.runningSendBehavior === 'send-without-interrupting'
    ) {
      return parsed.runningSendBehavior
    }
    return 'send-without-interrupting'
  } catch {
    return 'send-without-interrupting'
  }
}

function writeRunningSendBehavior(behavior: RunningSendBehavior): void {
  try {
    const raw = localStorage.getItem(COMPOSER_PREFS_STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    const next = {
      ...(parsed && typeof parsed === 'object' ? parsed : {}),
      runningSendBehavior: behavior,
    }
    localStorage.setItem(COMPOSER_PREFS_STORAGE_KEY, JSON.stringify(next))
  } catch {
    /* private mode / quota */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(COMPOSER_PREFS_CHANGED_EVENT))
  }
}

/** UI 主题枚举 ↔ 后端 preferences 枚举（system ↔ auto）。 */
const uiToServerTheme = (t: Theme): 'light' | 'dark' | 'auto' => (t === 'system' ? 'auto' : t)

const NOTIF_FIELDS: { key: keyof PrefsView; label: string; hint?: string }[] = [
  { key: 'notify_email', label: '邮件通知', hint: '支付到账、订阅到期等重要事件发送到账号邮箱' },
]

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
}

/** 修饰键按平台显示:macOS / iOS 为 ⌘,其余为 Ctrl(发送键选项与快捷键表共用)。 */
export function modifierKeyLabel(): string {
  return isMacPlatform() ? '⌘' : 'Ctrl'
}

/** 迷你界面线框预览示意（浅色 / 深色 / 自动双拼，全部基于语义 Token）。 */
function ThemeMiniPreview({ variant }: { variant: Theme }) {
  if (variant === 'light') {
    return (
      <div
        aria-hidden="true"
        className="flex h-12 w-full overflow-hidden rounded-md border border-border bg-bg shadow-soft"
      >
        <div className="flex w-[30%] flex-col gap-1 border-r border-border bg-sidebar p-1.5">
          <span className="h-1.5 w-4 rounded-full bg-border-strong" />
          <span className="h-1 w-full rounded-full bg-border" />
          <span className="h-1 w-3/4 rounded-full bg-border" />
        </div>
        <div className="flex flex-1 flex-col justify-between bg-bg p-1.5">
          <div className="space-y-1">
            <span className="block h-1.5 w-1/2 rounded-full bg-fg/70" />
            <span className="block h-1 w-4/5 rounded-full bg-border-strong" />
          </div>
          <div className="h-3 w-full rounded-sm border border-border bg-surface" />
        </div>
      </div>
    )
  }
  if (variant === 'dark') {
    return (
      <div
        aria-hidden="true"
        className="dark flex h-12 w-full overflow-hidden rounded-md border border-border bg-bg shadow-soft"
      >
        <div className="flex w-[30%] flex-col gap-1 border-r border-border bg-sidebar p-1.5">
          <span className="h-1.5 w-4 rounded-full bg-border-strong" />
          <span className="h-1 w-full rounded-full bg-border" />
          <span className="h-1 w-3/4 rounded-full bg-border" />
        </div>
        <div className="flex flex-1 flex-col justify-between bg-bg p-1.5">
          <div className="space-y-1">
            <span className="block h-1.5 w-1/2 rounded-full bg-fg/80" />
            <span className="block h-1 w-4/5 rounded-full bg-border-strong" />
          </div>
          <div className="h-3 w-full rounded-sm border border-border bg-surface" />
        </div>
      </div>
    )
  }
  // auto / system: 左右双拼线框（左常规 + 右暗色语义块）
  return (
    <div
      aria-hidden="true"
      className="relative flex h-12 w-full overflow-hidden rounded-md border border-border shadow-soft"
    >
      <div className="flex w-1/2 flex-col justify-between bg-bg p-1.5">
        <div className="space-y-1">
          <span className="block h-1.5 w-3/4 rounded-full bg-fg/70" />
          <span className="block h-1 w-full rounded-full bg-border-strong" />
        </div>
        <div className="h-3 w-full rounded-l-sm border border-r-0 border-border bg-surface" />
      </div>
      <div className="dark flex w-1/2 flex-col justify-between border-l border-border bg-bg p-1.5">
        <div className="space-y-1">
          <span className="block h-1.5 w-3/4 rounded-full bg-fg/80" />
          <span className="block h-1 w-full rounded-full bg-border-strong" />
        </div>
        <div className="h-3 w-full rounded-r-sm border border-l-0 border-border bg-surface" />
      </div>
    </div>
  )
}

/**
 * 通用偏好 Tab（Manus 2.0 视觉重构）：
 *  - 外观主题三选一可视化图标大卡（浅色 / 深色 / 自动 + 迷你界面线框示意）；
 *  - 聊天与任务偏好（任务运行时的默认发送行为，写入 oc_v5_composer_prefs 并派发实时同步事件）；
 *  - 对话默认 / 回答样式 / 系统助手隐私 / 输入（仅本设备）/ 通知完整保留。
 */
export function PreferencesTab({
  activeSessionId,
  privacySupport,
  auth,
  prefs,
  theme,
  onSetTheme,
  onPatch,
}: {
  activeSessionId?: string
  privacySupport?: PromptPrivacySupport
  auth: AuthSession
  prefs: PrefsView
  theme: Theme
  onSetTheme: (t: Theme) => void
  /** 透传 patch 到后端（null 删除该字段）；父组件用返回快照刷新 prefs。 */
  onPatch: (patch: Record<string, unknown>) => Promise<void>
}) {
  const [models, setModels] = useState<PublicModel[]>([])
  const [modelsErr, setModelsErr] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [savingFields, setSavingFields] = useState<ReadonlySet<string>>(() => new Set())
  const [optimizerClosing, setOptimizerClosing] = useState(false)
  const [confirmLongContext, confirmLongContextEl] = useConfirm()
  const toast = useToast()
  const composerPrefs = useLocalComposerPrefs()
  const [runningSendBehavior, setRunningSendBehavior] = useState<RunningSendBehavior>(() =>
    readRunningSendBehavior(),
  )
  const iui = useIntelligentUiState()
  const desktopNotify = useSyncExternalStore(
    subscribeDesktopNotifyState,
    getDesktopNotifyState,
    getDesktopNotifyState,
  )

  useEffect(() => {
    const sync = () => setRunningSendBehavior(readRunningSendBehavior())
    window.addEventListener(COMPOSER_PREFS_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(COMPOSER_PREFS_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  function handleRunningSendBehaviorChange(value: string) {
    const next: RunningSendBehavior =
      value === 'queue' || value === 'interrupt' ? value : 'send-without-interrupting'
    setRunningSendBehavior(next)
    writeRunningSendBehavior(next)
  }

  function handleSendKeyChange(next: 'enter' | 'mod-enter') {
    composerPrefs.setSendKey(next)
    // useLocalComposerPrefs.writePrefs 只写 sendKey/fontSize，写回保留 runningSendBehavior。
    writeRunningSendBehavior(runningSendBehavior)
  }

  function handleFontSizeChange(next: 'default' | 'large') {
    composerPrefs.setFontSize(next)
    writeRunningSendBehavior(runningSendBehavior)
  }

  useEffect(() => {
    let alive = true
    setModelsErr(null)
    api
      .getPublicModels(auth)
      .then((res) => {
        if (alive) setModels(Array.isArray(res?.models) ? res.models : [])
      })
      .catch(() => {
        if (alive) setModelsErr('模型列表暂时无法加载，仅展示当前已选值。')
      })
    return () => {
      alive = false
    }
  }, [auth])

  async function patch(
    p: Record<string, unknown>,
    opts?: { field?: string; savedToast?: string },
  ) {
    const field = opts?.field
    if (field && savingFields.has(field)) return
    setErr(null)
    if (field) {
      setSavingFields((prev) => {
        const next = new Set(prev)
        next.add(field)
        return next
      })
    }
    try {
      await onPatch(p)
      if (opts?.savedToast) toast(opts.savedToast, 'success')
    } catch (e) {
      setErr(apiErrorMessage(e, '保存失败'))
    } finally {
      if (field) {
        setSavingFields((prev) => {
          const next = new Set(prev)
          next.delete(field)
          return next
        })
      }
    }
  }

  async function changeIntelligentUi(checked: boolean) {
    const prev = iui.pref
    setIntelligentUiPref(checked)
    setErr(null)
    try {
      await onPatch({ intelligent_ui: checked })
    } catch (e) {
      setIntelligentUiPref(prev)
      setErr(apiErrorMessage(e, '保存失败'))
    }
  }

  async function changeInputPrediction(checked: boolean) {
    const prev = iui.predict
    setInputPredictionPref(checked)
    setErr(null)
    try {
      await onPatch({ input_prediction: checked })
    } catch (e) {
      setInputPredictionPref(prev)
      setErr(apiErrorMessage(e, '保存失败'))
    }
  }

  function changeTheme(t: Theme) {
    onSetTheme(t)
    void patch({ theme: uiToServerTheme(t) })
  }

  async function changeDefaultModel(value: string) {
    const nextModelId = value === '' ? null : value
    if (nextModelId && longContextCostConfirmationRequired(prefs.default_model, nextModelId)) {
      const confirmed = await confirmLongContext({
        title: LONG_CONTEXT_CONFIRM_TITLE,
        body: <LongContextCostWarning />,
        confirmText: LONG_CONTEXT_CONFIRM_TEXT,
        cancelText: LONG_CONTEXT_CANCEL_TEXT,
      })
      if (!confirmed) return
    }
    await patch({ default_model: nextModelId }, { field: 'default_model', savedToast: '已保存默认模型' })
  }

  const effortModelId = initialModelFromPreferences(models, prefs)
  const effortModel = models.find((m) => m.id === effortModelId)
  const supportedEfforts = effortModel?.supported_efforts ?? []
  const effortOptions = EFFORT_OPTIONS.filter((o) => supportedEfforts.includes(o.value))
  const selectedEffort: PreferenceEffort | '' =
    prefs.default_effort && supportedEfforts.includes(prefs.default_effort)
      ? prefs.default_effort
      : ''
  const effortDisabled = models.length > 0 && effortOptions.length === 0
  const modelOptions = [
    { value: '', label: '跟随智能体默认' },
    ...(prefs.default_model && !models.some((m) => m.id === prefs.default_model)
      ? [{ value: prefs.default_model, label: prefs.default_model }]
      : []),
    ...models.map((m) => ({ value: m.id, label: modelLabel(m) })),
  ]
  const effortSelectOptions = [
    { value: '', label: effortDisabled ? '当前模型不支持' : '跟随模型默认' },
    ...effortOptions.map((o) => ({ value: o.value, label: o.label })),
  ]
  const mod = modifierKeyLabel()

  return (
    <div className="flex max-w-2xl flex-col divide-y divide-border px-5 pb-6 md:px-7">
      {err && (
        <div className="py-3">
          <Alert tone="danger" className="text-meta">
            {err}
          </Alert>
        </div>
      )}

      {/* 外观：Manus 2.0 三选一可视化图标大卡（浅色 / 深色 / 自动） */}
      <section className="py-5 first:pt-4">
        <div className="mb-1 text-section font-semibold text-fg">外观</div>
        <div className="mb-3 text-caption text-muted">主题</div>
        <div className="grid max-w-md grid-cols-3 gap-3" data-testid="theme-selector-grid">
          {THEME_OPTIONS.map((o) => {
            const active = theme === o.value
            return (
              <button
                key={o.value}
                type="button"
                data-active={active}
                onClick={() => changeTheme(o.value)}
                aria-pressed={active}
                className={cn(
                  'oc-manus-theme-card relative flex flex-col items-center gap-2.5 p-2.5 text-body font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                  active
                    ? 'text-fg'
                    : 'text-muted hover:border-border-strong hover:text-fg',
                )}
              >
                <ThemeMiniPreview variant={o.value} />
                <span className="inline-flex items-center gap-1.5 pb-0.5 text-meta">
                  <o.icon size={15} strokeWidth={1.7} aria-hidden />
                  <span>{o.label}</span>
                </span>
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute right-1.5 top-1.5 flex size-4 items-center justify-center rounded-full bg-fg text-surface"
                  >
                    <Check size={10} strokeWidth={2.5} />
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </section>

      {/* 聊天与任务偏好（对标 Manus 2.0 图 3 Chat preferences） */}
      <section className="py-5" data-testid="chat-task-preferences">
        <div className="mb-2 text-section font-semibold text-fg">聊天与任务偏好</div>
        <div className="divide-y divide-border">
          <label className="flex flex-wrap items-center justify-between gap-4 py-3.5">
            <span className="min-w-0 flex-1">
              <span className="block text-body font-medium text-fg">任务运行时的默认发送行为</span>
              <span className="mt-0.5 block text-caption leading-relaxed text-muted">
                选择在任务执行期间发送新消息时，是不中断继续发送、排队等待，还是立即打断任务。
              </span>
            </span>
            <Select
              aria-label="任务运行时的默认发送行为"
              inputSize="sm"
              className="w-44 shrink-0"
              value={runningSendBehavior}
              onValueChange={handleRunningSendBehaviorChange}
              options={RUNNING_SEND_BEHAVIOR_OPTIONS}
            />
          </label>
        </div>
      </section>

      {/* 默认模型 + 思考深度 */}
      <section className="py-5">
        <div className="mb-2 text-section font-semibold text-fg">对话默认</div>
        <div className="divide-y divide-border">
          <label className="flex items-center justify-between gap-4 py-3.5">
            <span className="text-body font-medium text-fg">默认模型</span>
            <Select
              aria-label="默认模型"
              inputSize="sm"
              className="w-auto max-w-[55%]"
              value={prefs.default_model ?? ''}
              disabled={savingFields.has('default_model')}
              onValueChange={(v) => {
                void changeDefaultModel(v)
              }}
              options={modelOptions}
            />
          </label>
          <label className="flex items-center justify-between gap-4 py-3.5">
            <span className="text-body font-medium text-fg">思考深度</span>
            <Select
              aria-label="思考深度"
              inputSize="sm"
              className="w-auto max-w-[55%]"
              value={selectedEffort}
              onValueChange={(v) =>
                void patch(
                  { default_effort: v === '' ? null : v },
                  { field: 'default_effort', savedToast: '已保存思考深度' },
                )
              }
              disabled={effortDisabled || savingFields.has('default_effort')}
              options={effortSelectOptions}
            />
          </label>
        </div>
        {modelsErr && (
          <p className="mt-2 text-caption text-warning" role="status">
            {modelsErr}
          </p>
        )}
      </section>

      {/* 回答样式：Intelligent UI */}
      <section className="py-5">
        <div className="mb-2 text-section font-semibold text-fg">回答样式</div>
        <div className="divide-y divide-border">
          <div className="flex items-start justify-between gap-6 py-3.5">
            <div className="min-w-0">
              <div className="text-body font-medium text-fg">交互式回答</div>
              <p className="mt-1 text-meta leading-relaxed text-muted">
                回答里直接给出表格、图表、清单、对比卡和可调的计算器,可以点选、排序、改数。关闭后只用文字回答,已有的组件也按文字显示。
              </p>
              {!iui.available && (
                <p className="mt-1 text-meta text-warning">服务端已暂停此功能。</p>
              )}
            </div>
            <Switch
              aria-label="交互式回答"
              checked={iui.available && iui.pref}
              disabled={!iui.available}
              onCheckedChange={(checked) => {
                void changeIntelligentUi(checked)
              }}
            />
          </div>
          <div className="flex items-start justify-between gap-6 py-3.5">
            <div className="min-w-0">
              <div className="text-body font-medium text-fg">输入预测</div>
              <p className="mt-1 text-meta leading-relaxed text-muted">
                每条回答的末尾，助手会预测你接下来可能要说的话，用浅色字显示在输入框里：不打字直接点发送就发出这句，想改就按 Tab 或 → 填入后再改。每条回答约多写几十个字，按正常回答计费。打字时也会按本会话说过的话补全。
              </p>
              {!iui.predictAvailable && (
                <p className="mt-1 text-meta text-warning">服务端已暂停此功能。</p>
              )}
            </div>
            <Switch
              aria-label="输入预测"
              checked={iui.predictAvailable && iui.predict}
              disabled={!iui.predictAvailable}
              onCheckedChange={(checked) => {
                void changeInputPrediction(checked)
              }}
            />
          </div>
        </div>
      </section>

      <div className="py-5 -mx-5 md:-mx-7">
        <AssistantPrivacyPreferences key={`${auth.snapshot().epoch}:${activeSessionId ?? "none"}`} auth={auth} privacySupport={privacySupport} sessionId={activeSessionId} profile={prefs.system_assistant_profile} onPatch={onPatch} />
      </div>

      {/* 输入：仅本设备 */}
      <section className="py-5">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="text-section font-semibold text-fg">输入</div>
          <span className="text-caption text-faint">仅本设备生效</span>
        </div>
        <div className="space-y-4">
          <div>
            <div className="mb-2 text-meta font-medium text-muted">发送键</div>
            <div className="grid max-w-md grid-cols-2 gap-2.5">
              {(
                [
                  { value: 'enter' as const, label: 'Enter 发送' },
                  { value: 'mod-enter' as const, label: `${mod}+Enter 发送` },
                ] as const
              ).map((o) => {
                const active = composerPrefs.sendKey === o.value
                return (
                  <button
                    key={o.value}
                    type="button"
                    data-active={active}
                    onClick={() => handleSendKeyChange(o.value)}
                    aria-pressed={active}
                    className={cn(
                      'oc-manus-theme-card flex items-center justify-center px-3 py-2.5 text-body font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                      active
                        ? 'text-fg'
                        : 'text-muted hover:border-border-strong hover:text-fg',
                    )}
                  >
                    {o.label}
                  </button>
                )
              })}
            </div>
          </div>
          <div>
            <div className="mb-2 text-meta font-medium text-muted">字号</div>
            <div className="grid max-w-md grid-cols-2 gap-2.5">
              {(
                [
                  { value: 'default' as const, label: '默认' },
                  { value: 'large' as const, label: '大' },
                ] as const
              ).map((o) => {
                const active = composerPrefs.fontSize === o.value
                return (
                  <button
                    key={o.value}
                    type="button"
                    data-active={active}
                    onClick={() => handleFontSizeChange(o.value)}
                    aria-pressed={active}
                    className={cn(
                      'oc-manus-theme-card flex items-center justify-center px-3 py-2.5 text-body font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
                      active
                        ? 'text-fg'
                        : 'text-muted hover:border-border-strong hover:text-fg',
                    )}
                  >
                    {o.label}
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </section>

      {/* 全面优化已下线关闭出口 */}
      {prefs.auto_optimizer_enabled === true && (
        <div className="py-4">
          <div className="oc-callout oc-callout-warning flex items-center justify-between gap-3 rounded-xl px-4 py-3.5">
            <span className="min-w-0">
              <span className="block text-section font-medium text-fg">全面优化已下线</span>
              <span className="block text-caption text-faint">关闭后不再在后台审计你的会话</span>
            </span>
            <Button
              size="sm"
              variant="secondary"
              loading={optimizerClosing}
              onClick={async () => {
                setOptimizerClosing(true)
                try {
                  await patch({ auto_optimizer_enabled: false })
                } finally {
                  setOptimizerClosing(false)
                }
              }}
            >
              关闭
            </Button>
          </div>
        </div>
      )}

      {/* 通知 */}
      <section className="py-5">
        <div className="mb-3 text-section font-semibold text-fg">通知</div>
        <div className="mb-3">
          <QqBindingCard auth={auth} prefs={prefs} onPatch={patch} />
        </div>
        <div className="divide-y divide-border">
          <label className="flex items-center justify-between gap-4 py-3.5" data-testid="desktop-notify-pref">
            <span className="min-w-0">
              <span className="block text-body font-medium text-fg">桌面通知</span>
              <span className="mt-0.5 block text-meta text-muted">
                {desktopNotify.permission === 'unsupported'
                  ? '当前浏览器不支持系统桌面通知'
                  : desktopNotify.permission === 'denied'
                    ? '浏览器已拦截通知权限，请在地址栏站点设置中允许后重新开启'
                    : '后台会话完成、出错或等待你拍板时发送系统通知'}
              </span>
            </span>
            <Switch
              aria-label="桌面通知"
              checked={desktopNotify.enabled}
              disabled={
                desktopNotify.permission === 'unsupported' || desktopNotify.permission === 'denied'
              }
              onCheckedChange={(checked) => {
                void requestDesktopNotifyToggle(checked)
              }}
            />
          </label>
          {NOTIF_FIELDS.map((f) => {
            const fieldKey = String(f.key)
            return (
              <label key={fieldKey} className="flex items-center justify-between gap-4 py-3.5">
                <span className="min-w-0">
                  <span className="block text-body font-medium text-fg">{f.label}</span>
                  {f.hint && <span className="mt-0.5 block text-meta text-muted">{f.hint}</span>}
                </span>
                <Switch
                  checked={prefs[f.key] === true}
                  disabled={savingFields.has(fieldKey)}
                  onCheckedChange={(c) =>
                    void patch({ [f.key]: c }, { field: fieldKey, savedToast: `已更新${f.label}` })
                  }
                />
              </label>
            )
          })}
        </div>
      </section>

      {confirmLongContextEl}
    </div>
  )
}

function sanitizeHotkeyOverrides(raw?: Record<string, string>): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, string> = {}
  for (const meta of HOTKEY_ACTION_META) {
    if (!Object.prototype.hasOwnProperty.call(raw, meta.action)) continue
    const val = raw[meta.action]
    if (typeof val !== 'string') continue
    if (val === '') {
      out[meta.action] = ''
      continue
    }
    const norm = normalizeHotkeyCombo(val)
    if (norm && norm !== meta.defaultCombo) {
      out[meta.action] = norm
    }
  }
  return out
}

/**
 * 交互式键盘快捷键自定义面板（保持 `BuiltinHotkeysTable` 导出名向后兼容）。
 * 支持真实按键录制、冲突红框提示、单行清除/重置、底部「重置为默认值」，
 * 并读写 `PATCH /api/me/preferences` 的 `hotkeys: Record<string, string>`。
 * 无 props 调用时不发起任何网络请求，直接渲染默认快捷键与固定交互说明。
 */
export function BuiltinHotkeysTable({
  hotkeys,
  onSaveHotkeys,
}: {
  hotkeys?: Record<string, string>
  onSaveHotkeys?: (next: Record<string, string>) => Promise<void> | void
} = {}) {
  const isMac = isMacPlatform()
  const mod = modifierKeyLabel()
  const composerPrefs = useLocalComposerPrefs()
  const [overrides, setOverrides] = useState<Record<string, string>>(() =>
    sanitizeHotkeyOverrides(hotkeys),
  )
  const [recordingAction, setRecordingAction] = useState<CustomizableHotkeyAction | null>(null)
  const [conflictMsg, setConflictMsg] = useState<string | null>(null)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const prevOverridesRef = useRef<Record<string, string>>(overrides)

  // 外部 prefs 水合或更新时同步本地绑定（仅当外部确实传入 hotkeys 时同步）。
  useEffect(() => {
    if (hotkeys !== undefined) {
      const next = sanitizeHotkeyOverrides(hotkeys)
      setOverrides(next)
      prevOverridesRef.current = next
    }
  }, [hotkeys])

  const effectiveCombo = useCallback(
    (action: CustomizableHotkeyAction): string => {
      if (Object.prototype.hasOwnProperty.call(overrides, action)) {
        return overrides[action] ?? ''
      }
      return DEFAULT_HOTKEY_BINDINGS[action]
    },
    [overrides],
  )

  const commitOverrides = useCallback(
    async (next: Record<string, string>) => {
      const prev = prevOverridesRef.current
      setOverrides(next)
      setSaveErr(null)
      if (!onSaveHotkeys) {
        prevOverridesRef.current = next
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('oc:hotkeys-changed', { detail: next }))
        }
        return
      }
      setSaving(true)
      try {
        await onSaveHotkeys(next)
        prevOverridesRef.current = next
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('oc:hotkeys-changed', { detail: next }))
        }
      } catch (e) {
        setOverrides(prev)
        setSaveErr(apiErrorMessage(e, '保存快捷键失败'))
      } finally {
        setSaving(false)
      }
    },
    [onSaveHotkeys],
  )

  const applyBinding = useCallback(
    (action: CustomizableHotkeyAction, combo: string) => {
      if (combo) {
        const conflict = HOTKEY_ACTION_META.find(
          (m) => m.action !== action && effectiveCombo(m.action) === combo,
        )
        if (conflict) {
          const disp = formatHotkeyDisplay(combo, isMac).join('+')
          setConflictMsg(`快捷键「${disp}」与「${conflict.label}」冲突，请换一个组合键`)
          return
        }
      }
      setConflictMsg(null)
      setRecordingAction(null)
      const next = { ...overrides }
      if (combo === DEFAULT_HOTKEY_BINDINGS[action]) {
        delete next[action]
      } else {
        next[action] = combo
      }
      void commitOverrides(next)
    },
    [commitOverrides, effectiveCombo, isMac, overrides],
  )

  useEffect(() => {
    if (!recordingAction) return
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecordingAction(null)
        setConflictMsg(null)
        return
      }
      if (
        (e.key === 'Backspace' || e.key === 'Delete') &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        applyBinding(recordingAction, '')
        return
      }
      const combo = eventToHotkeyCombo(e)
      if (!combo) return
      applyBinding(recordingAction, combo)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [recordingAction, applyBinding])

  const hasCustomOverrides = useMemo(
    () => Object.keys(overrides).length > 0,
    [overrides],
  )

  const sendKeys =
    composerPrefs.sendKey === 'mod-enter' ? `${mod}+Enter / Enter` : 'Enter / Shift+Enter'
  const fixedRows: Array<{ keys: string; action: string }> = [
    { keys: 'Esc', action: '确认停止（生成中）' },
    { keys: sendKeys, action: '发送 / 换行（桌面）' },
    { keys: `${mod}+V`, action: '粘贴图片为附件' },
    { keys: '↑(空输入框)', action: '编辑上一条' },
  ]

  return (
    <div className="max-w-2xl px-5 py-4 md:px-7 md:py-5" data-testid="hotkeys-editor">
      <p className="mb-4 text-meta text-muted">
        个性化你的快捷键 — 点击任意动作右侧的按键框，按下新的组合键即可保存。
      </p>

      {conflictMsg && (
        <Alert tone="danger" className="mb-3 text-meta" data-testid="hotkey-conflict-alert">
          {conflictMsg}
        </Alert>
      )}
      {saveErr && (
        <Alert tone="danger" className="mb-3 text-meta">
          {saveErr}
        </Alert>
      )}

      <ul className="flex flex-col divide-y divide-border">
        {HOTKEY_ACTION_META.map((meta) => {
          const combo = effectiveCombo(meta.action)
          const caps = formatHotkeyDisplay(combo, isMac)
          const isRecording = recordingAction === meta.action
          const isCustomized = Object.prototype.hasOwnProperty.call(overrides, meta.action)
          const hasConflict = isRecording && Boolean(conflictMsg)

          return (
            <li
              key={meta.action}
              className="flex flex-wrap items-center justify-between gap-4 py-3.5"
              data-hotkey-action={meta.action}
            >
              <div className="min-w-0 flex-1">
                <div className="text-body font-medium text-fg">{meta.label}</div>
                {meta.description && (
                  <div className="mt-0.5 text-caption text-faint">{meta.description}</div>
                )}
              </div>

              <div
                data-conflict={hasConflict || undefined}
                className={cn(
                  'flex h-9 min-w-[184px] shrink-0 items-center justify-between gap-2 rounded-lg border bg-surface px-2.5 transition-colors',
                  hasConflict
                    ? 'oc-callout-danger ring-2 ring-danger/25'
                    : isRecording
                      ? 'border-fg ring-2 ring-fg/15'
                      : 'border-border hover:border-border-strong',
                )}
              >
                <button
                  type="button"
                  disabled={saving}
                  aria-label={`录制快捷键：${meta.label}`}
                  onClick={() => {
                    setConflictMsg(null)
                    setRecordingAction(isRecording ? null : meta.action)
                  }}
                  className="flex min-w-0 flex-1 items-center gap-1 text-left outline-none"
                >
                  {isRecording ? (
                    <span className="truncate text-caption font-medium text-fg">
                      按下新组合键…（Esc 取消）
                    </span>
                  ) : caps.length > 0 ? (
                    <>
                      <span className="sr-only">{caps.join('+')}</span>
                      <span aria-hidden="true" className="inline-flex items-center gap-1">
                        {caps.map((cap, idx) => (
                          <kbd
                            key={`${meta.action}-${idx}`}
                            className="oc-kbd-cap"
                          >
                            {cap}
                          </kbd>
                        ))}
                      </span>
                    </>
                  ) : (
                    <span className="text-caption text-faint">点击录制</span>
                  )}
                </button>

                <button
                  type="button"
                  disabled={saving}
                  aria-label={isCustomized ? `重置 ${meta.label} 为默认` : `清除 ${meta.label}`}
                  title={isCustomized ? '恢复默认' : '清除快捷键'}
                  onClick={() => {
                    setConflictMsg(null)
                    setRecordingAction(null)
                    if (isCustomized) {
                      const next = { ...overrides }
                      delete next[meta.action]
                      void commitOverrides(next)
                    } else {
                      void commitOverrides({ ...overrides, [meta.action]: '' })
                    }
                  }}
                  className="flex size-5 shrink-0 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {isCustomized ? (
                    <RotateCcw size={12} strokeWidth={1.8} />
                  ) : (
                    <X size={13} strokeWidth={1.8} />
                  )}
                </button>
              </div>
            </li>
          )
        })}
      </ul>

      <div className="mt-4 flex justify-end border-t border-border pt-4">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={!hasCustomOverrides || saving}
          onClick={() => {
            setRecordingAction(null)
            setConflictMsg(null)
            void commitOverrides({})
          }}
          className="rounded-lg"
        >
          重置为默认值
        </Button>
      </div>

      {/* 固定交互快捷键说明 */}
      <div className="mt-6 border-t border-border pt-5">
        <div className="mb-2 text-caption font-medium text-faint">内置快捷键</div>
        <ul className="flex flex-col divide-y divide-border/70">
          {fixedRows.map((row) => (
            <li
              key={row.action}
              className="flex items-center justify-between gap-4 py-2.5"
            >
              <span className="min-w-0 flex-1 text-body text-muted">{row.action}</span>
              <kbd className="oc-kbd shrink-0">{row.keys}</kbd>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function modelLabel(m: PublicModel): string {
  const raw = (m as Record<string, unknown>).label ?? (m as Record<string, unknown>).name
  return typeof raw === 'string' && raw.length > 0 ? raw : m.id
}
