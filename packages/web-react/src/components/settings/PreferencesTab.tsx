import { BuiltinHotkeysTable, modifierKeyLabel } from './BuiltinHotkeysTable'
export { BuiltinHotkeysTable, isMacPlatform, modifierKeyLabel } from './BuiltinHotkeysTable'
import type { PromptPrivacySupport } from '@openclaude/protocol/browser'
import { Check, Contrast, Moon, Sun } from 'lucide-react'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { type RunningSendBehavior, useLocalComposerPrefs } from "../../hooks/useLocalComposerPrefs";
import type { Theme } from '../../hooks/useTheme'
import { api, apiErrorMessage } from '../../lib/api'
import { isRunningInDesktopApp } from '../../lib/desktopClientEnv'
import { getDesktopNotifyState, requestDesktopNotifyToggle, subscribeDesktopNotifyState } from '../../lib/desktopNotifyPref'
import { FORCED_UNATTENDED_SETTINGS_HINT, isForcedUnattendedModel } from '../../lib/engineCapabilityHints'
import { setInputPredictionPref, setIntelligentUiPref, useIntelligentUiState } from '../../lib/intelligentUi'
import { longContextCostConfirmationRequired } from '../../lib/cursorModelPicker'
import { type AutoDreamFeatureView, type PreferenceEffort, type PrefsView, initialModelFromPreferences } from '../../lib/modelPreferences'
import type { AuthSession, PublicModel } from '../../lib/types'
import { cn } from '../../lib/utils'
import { LONG_CONTEXT_CANCEL_TEXT, LONG_CONTEXT_CONFIRM_TEXT, LONG_CONTEXT_CONFIRM_TITLE, LongContextCostWarning } from '../ui/LongContextCostWarning'
import { Alert, Button, Select, SteppedLevelSlider, Switch, useConfirm, useToast } from '../ui'
import { EFFORT_OPTIONS } from './labels'

const THEME_OPTIONS: { value: Theme; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Contrast },
]

export type { RunningSendBehavior };

/** UI 主题枚举 ↔ 后端 preferences 枚举（system ↔ auto）。 */
const uiToServerTheme = (t: Theme): 'light' | 'dark' | 'auto' => (t === 'system' ? 'auto' : t)

const NOTIF_FIELDS: { key: keyof PrefsView; label: string; hint?: string }[] = [
  { key: 'notify_email', label: '邮件通知', hint: '支付到账、订阅到期等重要事件发送到账号邮箱' },
]

/** 迷你界面线框预览示意（浅色 / 深色 / 跟随系统左右双拼，通过 .oc-theme-light / .dark 语义作用域固定预览效果）。 */
function ThemeMiniPreview({ variant }: { variant: Theme }) {
  if (variant === 'light') {
    return (
      <div
        aria-hidden="true"
        data-theme-preview="light"
        className="oc-theme-light flex h-12 w-full overflow-hidden rounded-md border border-border-strong bg-bg shadow-soft"
      >
        <div className="flex w-[30%] flex-col gap-1 border-r border-border bg-sidebar p-1.5">
          <span className="h-1.5 w-4 rounded-sm bg-faint/55" />
          <span className="h-1 w-full rounded-sm bg-border-strong" />
          <span className="h-1 w-3/4 rounded-sm bg-border-strong" />
        </div>
        <div className="flex flex-1 flex-col justify-between bg-bg p-1.5">
          <div className="space-y-1">
            <span className="block h-1.5 w-1/2 rounded-sm bg-fg/70" />
            <span className="block h-1 w-4/5 rounded-sm bg-border-strong" />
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
        data-theme-preview="dark"
        className="dark flex h-12 w-full overflow-hidden rounded-md border border-border-strong bg-bg shadow-soft"
      >
        <div className="flex w-[30%] flex-col gap-1 border-r border-border bg-sidebar p-1.5">
          <span className="h-1.5 w-4 rounded-sm bg-faint/60" />
          <span className="h-1 w-full rounded-sm bg-border-strong" />
          <span className="h-1 w-3/4 rounded-sm bg-border-strong" />
        </div>
        <div className="flex flex-1 flex-col justify-between bg-bg p-1.5">
          <div className="space-y-1">
            <span className="block h-1.5 w-1/2 rounded-sm bg-fg/80" />
            <span className="block h-1 w-4/5 rounded-sm bg-faint/55" />
          </div>
          <div className="h-3 w-full rounded-sm border border-border-strong bg-surface" />
        </div>
      </div>
    )
  }
  // auto / system: 左浅右深固定分屏示意
  return (
    <div
      aria-hidden="true"
      data-theme-preview="system"
      className="relative flex h-12 w-full overflow-hidden rounded-md border border-border-strong shadow-soft"
    >
      <div className="oc-theme-light flex w-1/2 flex-col justify-between bg-bg p-1.5">
        <div className="space-y-1">
          <span className="block h-1.5 w-3/4 rounded-sm bg-fg/70" />
          <span className="block h-1 w-full rounded-sm bg-border-strong" />
        </div>
        <div className="h-3 w-full rounded-l-sm border border-r-0 border-border bg-surface" />
      </div>
      <div className="dark flex w-1/2 flex-col justify-between border-l border-border-strong bg-bg p-1.5">
        <div className="space-y-1">
          <span className="block h-1.5 w-3/4 rounded-sm bg-fg/80" />
          <span className="block h-1 w-full rounded-sm bg-faint/55" />
        </div>
        <div className="h-3 w-full rounded-r-sm border border-l-0 border-border-strong bg-surface" />
      </div>
    </div>
  )
}

function PreferencesNotifySection({
  desktopNotify,
  isDesktopApp,
  prefs,
  savingFields,
  onPatchField,
  toast,
}: {
  desktopNotify: ReturnType<typeof getDesktopNotifyState>
  isDesktopApp: boolean
  prefs: PrefsView
  savingFields: ReadonlySet<string>
  onPatchField: (p: Record<string, unknown>, opts?: { field?: string; savedToast?: string }) => Promise<boolean>
  toast: ReturnType<typeof useToast>
}) {
  return (
    <section id="settings-pref-notify" className="scroll-mt-4 py-5">
      <div className="mb-3 text-section font-semibold text-fg">通知</div>
      <div className="divide-y divide-border">
        <label className="flex items-center justify-between gap-4 py-3.5" data-testid="desktop-notify-pref">
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-body font-medium text-fg">桌面通知</span>
              <span className="rounded-md bg-bg px-1.5 py-0.5 text-caption text-faint">仅本设备</span>
            </span>
            <span className="mt-0.5 block text-meta text-muted">
              {desktopNotify.permission === 'unsupported'
                ? isDesktopApp
                  ? '当前系统暂不支持桌面通知'
                  : '当前浏览器不支持系统桌面通知'
                : desktopNotify.permission === 'denied'
                  ? isDesktopApp
                    ? '请在系统通知设置中允许「从简」发送通知'
                    : '浏览器已拦截通知权限，请在地址栏站点设置中允许后重新开启'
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
              void requestDesktopNotifyToggle(checked).then(() => {
                const next = getDesktopNotifyState()
                if (next.enabled === checked) {
                  toast(checked ? '已开启桌面通知（仅本设备）' : '已关闭桌面通知（仅本设备）', 'success')
                }
              })
            }}
          />
        </label>
        {NOTIF_FIELDS.map((f) => {
          const fieldKey = String(f.key)
          return (
            <label key={fieldKey} className="flex items-center justify-between gap-4 py-3.5">
              <span className="min-w-0">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-body font-medium text-fg">{f.label}</span>
                  <span className="rounded-md bg-bg px-1.5 py-0.5 text-caption text-faint">跨设备同步</span>
                </span>
                {f.hint && <span className="mt-0.5 block text-meta text-muted">{f.hint}</span>}
              </span>
              <Switch
                checked={prefs[f.key] === true}
                disabled={savingFields.has(fieldKey)}
                onCheckedChange={(c) =>
                  void onPatchField({ [f.key]: c }, { field: fieldKey, savedToast: `已更新${f.label}` })
                }
              />
            </label>
          )
        })}
      </div>
    </section>
  )
}

/**
 * 通用偏好 Tab（Manus 2.0 视觉重构）：
 *  - 外观主题三选一可视化图标大卡（浅色 / 深色 / 自动 + 迷你界面线框示意）；
 *  - 对话默认 / 回答样式 / 系统助手隐私 / 输入（仅本设备）/ 通知完整保留。
 */
export function PreferencesTab({
  activeSessionId,
  privacySupport,
  autoDreamFeature,
  auth,
  prefs,
  theme,
  onSetTheme,
  onPatch,
}: {
  activeSessionId?: string
  privacySupport?: PromptPrivacySupport
  autoDreamFeature?: AutoDreamFeatureView | null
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
  const [effortPreview, setEffortPreview] = useState<string | null>(null)
  const [optimizerClosing, setOptimizerClosing] = useState(false)
  const [confirmLongContext, confirmLongContextEl] = useConfirm()
  const toast = useToast()
  const composerPrefs = useLocalComposerPrefs();
  const iui = useIntelligentUiState();
  const isDesktopApp = isRunningInDesktopApp()
  const themeReqSeqRef = useRef(0)
  void activeSessionId
  void privacySupport
  void autoDreamFeature
  const desktopNotify = useSyncExternalStore(
    subscribeDesktopNotifyState,
    getDesktopNotifyState,
    getDesktopNotifyState,
  );

  function handleSendKeyChange(next: "enter" | "mod-enter") {
    composerPrefs.setSendKey(next);
    toast(next === "enter" ? "已保存发送键：Enter 发送（仅本设备）" : `已保存发送键：${modifierKeyLabel()}+Enter 发送（仅本设备）`, "success");
  }

  function handleFontSizeChange(next: "default" | "large") {
    composerPrefs.setFontSize(next);
    toast(next === "large" ? "已切换为大字号（仅本设备）" : "已恢复默认字号（仅本设备）", "success");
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
  ): Promise<boolean> {
    const field = opts?.field
    if (field && savingFields.has(field)) return false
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
      return true
    } catch (e) {
      setErr(apiErrorMessage(e, '保存失败'))
      return false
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
      toast(checked ? '已开启交互式回答' : '已关闭交互式回答', 'success')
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
      toast(checked ? '已开启输入预测' : '已关闭输入预测', 'success')
    } catch (e) {
      setInputPredictionPref(prev)
      setErr(apiErrorMessage(e, '保存失败'))
    }
  }

  async function changeTheme(t: Theme) {
    const prev = theme
    const seq = ++themeReqSeqRef.current
    onSetTheme(t)
    const ok = await patch(
      { theme: uiToServerTheme(t) },
      { savedToast: `已切换为${THEME_OPTIONS.find((o) => o.value === t)?.label ?? t}外观` },
    )
    if (!ok && themeReqSeqRef.current === seq) {
      onSetTheme(prev)
    }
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
    { value: '', label: '跟随最近使用' },
    ...(prefs.default_model && !models.some((m) => m.id === prefs.default_model)
      ? [{ value: prefs.default_model, label: prefs.default_model }]
      : []),
    ...models.map((m) => ({ value: m.id, label: modelLabel(m) })),
  ]
  const effortSliderOptions = [
    { value: '' as const, label: '默认', summaryLabel: '跟随模型默认' },
    ...effortOptions.map((o) => ({ value: o.value, label: o.label, summaryLabel: o.label })),
  ]
  const activeEffortSummary =
    selectedEffort === ''
      ? effortDisabled
        ? '当前模型不支持'
        : '跟随模型默认'
      : (EFFORT_OPTIONS.find((o) => o.value === selectedEffort)?.label ?? selectedEffort)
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
      <section id="settings-pref-theme" className="scroll-mt-4 py-5 first:pt-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="text-section font-semibold text-fg">外观</div>
          <span className="text-caption text-faint">随账号跨设备同步</span>
        </div>
        <div className="grid max-w-md grid-cols-3 gap-3" data-testid="theme-selector-grid">
          {THEME_OPTIONS.map((o) => {
            const active = theme === o.value
            return (
              <button
                key={o.value}
                type="button"
                data-active={active}
                onClick={() => void changeTheme(o.value)}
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

      {/* 默认模型 + 思考深度 */}
      <section id="settings-pref-model" className="scroll-mt-4 py-5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="text-section font-semibold text-fg">新对话默认</div>
          <span className="text-caption text-faint">随账号跨设备同步</span>
        </div>
        <div className="divide-y divide-border">
          <div className="py-3.5">
            <label className="flex items-center justify-between gap-4">
              <span className="text-body font-medium text-fg">默认模型</span>
              <Select
                aria-label="默认模型"
                inputSize="sm"
                className="w-auto max-w-[55%]"
                value={prefs.default_model ?? ''}
                disabled={savingFields.has('default_model')}
                onValueChange={(v) => { void changeDefaultModel(v) }}
                options={modelOptions}
              />
            </label>
            <p className="mt-1.5 text-caption text-muted">用于新对话。已有对话保留各自选择。</p>
            {Boolean(prefs.default_model && isForcedUnattendedModel(effortModel, prefs.default_model)) && (
              <p data-testid="settings-forced-unattended-hint" className="mt-1.5 text-caption text-muted">
                {FORCED_UNATTENDED_SETTINGS_HINT}
              </p>
            )}
          </div>
          <div className="py-3.5">
            <div className="mb-2.5 flex items-center justify-between gap-4">
              <span className="text-body font-medium text-fg">思考深度</span>
              <span
                className={cn(
                  'shrink-0 rounded-full px-2.5 py-0.5 text-caption font-medium tabular-nums',
                  effortPreview || selectedEffort !== ''
                    ? 'bg-accent-soft text-accent ring-1 ring-inset ring-accent/25'
                    : 'bg-bg text-muted ring-1 ring-inset ring-border',
                )}
              >
                {effortPreview ?? activeEffortSummary}
              </span>
            </div>
            {effortDisabled ? (
              <p className="text-caption text-faint">当前默认模型不支持单独调节思考深度。</p>
            ) : effortOptions.length === 0 ? (
              <p className="text-caption text-faint">跟随模型默认思考深度。</p>
            ) : (
              <div className="max-w-md">
                <SteppedLevelSlider
                  ariaLabel="思考深度"
                  options={effortSliderOptions}
                  value={selectedEffort}
                  disabled={savingFields.has('default_effort')}
                  onPreviewChange={(opt) => setEffortPreview(opt?.summaryLabel ?? null)}
                  onChange={(v) =>
                    void patch(
                      { default_effort: v === '' ? null : v },
                      { field: 'default_effort', savedToast: '已保存思考深度' },
                    )
                  }
                  testId="settings-default-effort-slider"
                />
              </div>
            )}
          </div>
        </div>
        {modelsErr && (
          <p className="mt-2 text-caption text-warning" role="status">
            {modelsErr}
          </p>
        )}
      </section>

      {/* 智能交互：Intelligent UI & 输入预测 */}
      <section id="settings-pref-iui" className="scroll-mt-4 py-5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="text-section font-semibold text-fg">智能交互</div>
          <span className="text-caption text-faint">随账号跨设备同步</span>
        </div>
        <div className="divide-y divide-border">
          <div className="flex items-start justify-between gap-6 py-3.5">
            <div className="min-w-0">
              <div className="text-body font-medium text-fg">交互式回答</div>
              <p className="mt-1 text-meta leading-relaxed text-muted">
                在回答里查看表格和对比卡，拖动滑块、切换方案时，数字和图表会一起更新。关闭后只显示文字。
              </p>
              {!iui.available && (
                <p className="mt-1 text-meta text-warning">此功能暂未开放。</p>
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
                回复后在输入框提示下一句，直接发送或按 Tab / → 编辑，打字时也会自动补全。每条回复约多生成几十字，按正常用量计费。
              </p>
              {!iui.predictAvailable && (
                <p className="mt-1 text-meta text-warning">此功能暂未开放。</p>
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

      {/* 输入与显示：仅本设备 */}
      <section id="settings-pref-send-key" className="scroll-mt-4 py-5">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="text-section font-semibold text-fg">输入与显示</div>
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
              <span className="block text-caption text-faint">
                旧版后台优化功能已下线，建议关闭；关闭不影响你已有的长期记忆。
              </span>
            </span>
            <Button
              size="sm"
              variant="secondary"
              loading={optimizerClosing}
              onClick={async () => {
                setOptimizerClosing(true)
                try {
                  await patch(
                    { auto_optimizer_enabled: false },
                    { savedToast: '已关闭旧版全面优化' },
                  )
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
      <PreferencesNotifySection
        desktopNotify={desktopNotify}
        isDesktopApp={isDesktopApp}
        prefs={prefs}
        savingFields={savingFields}
        onPatchField={patch}
        toast={toast}
      />

      {confirmLongContextEl}
    </div>
  )
}

function modelLabel(m: PublicModel): string {
  const raw = (m as Record<string, unknown>).label ?? (m as Record<string, unknown>).name
  return typeof raw === 'string' && raw.length > 0 ? raw : m.id
}
