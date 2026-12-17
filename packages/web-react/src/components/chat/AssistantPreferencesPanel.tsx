import type {
  AssistantMetricsResponse,
  AssistantPreferences,
  AssistantPreferencesPatch,
} from '@openclaude/protocol/browser'
import { useEffect, useRef, useState } from 'react'
import { getCachedPublicConfig } from '../../lib/api'
import { chatAppsApi, type ChatAppList, type ChatPlatform } from '../../lib/api/chatApps'
import {
  fetchAssistantMetrics,
  fetchAssistantPreferences,
  normalizeAssistantPreferences,
  resetAssistantLearning,
  updateAssistantPreferences,
} from '../../lib/assistantMode'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { Input } from '../ui/Input'
import { Switch } from '../ui/Switch'
import { AssistantAutonomyPanel } from './AssistantAutonomyPanel'
import { useToast } from '../ui/Toast'

const controlBtn =
  'oc-btn-tactile inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg px-2.5 text-meta font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [@media(hover:none)]:min-h-11'

const CHAT_PLATFORM_LABELS: Readonly<Record<ChatPlatform, string>> = {
  wechat: '微信',
  qq: 'QQ',
  wecom: '企业微信',
  feishu: '飞书',
  dingtalk: '钉钉',
}

function summarizeConnectedChatApps(list: ChatAppList): string {
  const names: string[] = []
  const seen = new Set<string>()
  const add = (label: string) => {
    if (!seen.has(label)) {
      seen.add(label)
      names.push(label)
    }
  }
  if (Array.isArray(list.items)) {
    for (const item of list.items) {
      if (item.verified && item.state !== 'failed' && item.state !== 'paused') {
        add(CHAT_PLATFORM_LABELS[item.platform] ?? item.platform)
      }
    }
  }
  if (list.qqShared?.bound) {
    add('QQ')
  }
  return names.length > 0 ? `已连接：${names.join('、')}` : '尚未连接聊天应用，可在设置中绑定'
}

export type AssistantPreferencesPanelProps = {
  auth: AuthSession
  cachedPrefs: AssistantPreferences | null
  onPrefsChange: (next: AssistantPreferences) => void
}

export function AssistantPreferencesPanel({
  auth,
  cachedPrefs,
  onPrefsChange,
}: AssistantPreferencesPanelProps) {
  const toast = useToast()
  const epoch = auth.snapshot().epoch
  const [prefs, setPrefs] = useState<AssistantPreferences | null>(() =>
    cachedPrefs ? normalizeAssistantPreferences(cachedPrefs) : null,
  )
  const [loading, setLoading] = useState(!cachedPrefs)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveStatus, setSaveStatus] = useState<'saved' | 'failed' | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [keepChatAppsVisible, setKeepChatAppsVisible] = useState(false)
  const [chatAppsSummary, setChatAppsSummary] = useState<string | null>(null)
  const [metrics, setMetrics] = useState<AssistantMetricsResponse | null>(null)
  const [resettingLearning, setResettingLearning] = useState(false)
  const [learningResetDone, setLearningResetDone] = useState(false)
  const [requestingNotify, setRequestingNotify] = useState(false)
  const [notifyDeniedNotice, setNotifyDeniedNotice] = useState(false)
  const feedbackTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    setPrefs(cachedPrefs ? normalizeAssistantPreferences(cachedPrefs) : null)
  }, [cachedPrefs])

  useEffect(() => {
    void epoch
    setKeepChatAppsVisible(false)
    setChatAppsSummary(null)
    setMetrics(null)
    setResettingLearning(false)
    setLearningResetDone(false)
    setRequestingNotify(false)
    setNotifyDeniedNotice(false)
  }, [epoch])

  useEffect(() => {
    let cancelled = false
    void fetchAssistantMetrics(auth, 168)
      .then((res) => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        if (res?.ok && (res.counts || res.learning || res.routing)) {
          setMetrics(res)
        }
      })
      .catch(() => {
        // 统计与学习摘要为非阻塞辅助信息，失败时静默降级不报错。
      })
    return () => {
      cancelled = true
    }
  }, [auth, epoch])

  useEffect(() => {
    if (prefs?.chatAppsSyncEnabled) setKeepChatAppsVisible(true)
  }, [prefs?.chatAppsSyncEnabled])

  const showChatAppsSync = Boolean(
    getCachedPublicConfig()?.featureChatApps === true ||
      prefs?.chatAppsSyncEnabled ||
      keepChatAppsVisible,
  )

  useEffect(() => {
    if (!showChatAppsSync) return
    let cancelled = false
    void chatAppsApi
      .list(auth)
      .then((list) => {
        if (cancelled || auth.snapshot().epoch !== epoch || !list) return
        setChatAppsSummary(summarizeConnectedChatApps(list))
      })
      .catch(() => {
        // 聊天应用摘要为非阻塞辅助信息，失败时静默降级不报错。
      })
    return () => {
      cancelled = true
    }
  }, [auth, epoch, showChatAppsSync])

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== undefined) {
        window.clearTimeout(feedbackTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (cachedPrefs && reloadNonce === 0) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadFailed(false)
    void fetchAssistantPreferences(auth)
      .then((res) => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        if (!res.ok || !res.preferences) {
          setLoadFailed(true)
          setLoading(false)
          return
        }
        setPrefs(res.preferences)
        onPrefsChange(res.preferences)
        setLoading(false)
      })
      .catch(() => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        setLoadFailed(true)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [auth, cachedPrefs, epoch, onPrefsChange, reloadNonce])

  const handlePatch = async (patch: AssistantPreferencesPatch) => {
    if (!prefs) return
    const previous = prefs
    const fullPatch: AssistantPreferencesPatch = {
      ...patch,
      timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
    }
    const optimistic = { ...previous, ...fullPatch }
    setPrefs(optimistic)
    onPrefsChange(optimistic)
    setSaving(true)
    setSaveStatus(null)
    if (feedbackTimerRef.current !== undefined) {
      window.clearTimeout(feedbackTimerRef.current)
      feedbackTimerRef.current = undefined
    }
    try {
      const res = await updateAssistantPreferences(auth, fullPatch)
      if (auth.snapshot().epoch !== epoch) return
      if (!res.ok || !res.preferences) {
        setPrefs(previous)
        onPrefsChange(previous)
        setSaveStatus('failed')
        toast('提醒设置保存失败，请重试', 'error')
      } else {
        setPrefs(res.preferences)
        onPrefsChange(res.preferences)
        setSaveStatus('saved')
        toast('提醒设置已保存', 'success')
        feedbackTimerRef.current = window.setTimeout(() => {
          setSaveStatus(null)
        }, 2_000)
      }
    } catch {
      if (auth.snapshot().epoch !== epoch) return
      setPrefs(previous)
      onPrefsChange(previous)
      setSaveStatus('failed')
      toast('提醒设置保存失败，请重试', 'error')
    } finally {
      if (auth.snapshot().epoch === epoch) setSaving(false)
    }
  }

  const handleToggleDesktopNotify = async (checked: boolean) => {
    if (!checked) {
      setNotifyDeniedNotice(false)
      await handlePatch({ desktopNotificationsEnabled: false })
      return
    }
    if (typeof Notification === 'undefined') {
      toast('当前浏览器暂不支持桌面提醒', 'info')
      return
    }
    if (Notification.permission === 'denied') {
      setNotifyDeniedNotice(true)
      return
    }
    if (Notification.permission === 'default') {
      setRequestingNotify(true)
      setNotifyDeniedNotice(false)
      try {
        const permission = await Notification.requestPermission()
        if (auth.snapshot().epoch !== epoch) return
        if (permission === 'granted') {
          await handlePatch({ desktopNotificationsEnabled: true })
        } else if (permission === 'denied') {
          setNotifyDeniedNotice(true)
        }
      } catch {
        if (auth.snapshot().epoch === epoch) {
          setNotifyDeniedNotice(true)
        }
      } finally {
        if (auth.snapshot().epoch === epoch) setRequestingNotify(false)
      }
      return
    }
    setNotifyDeniedNotice(false)
    await handlePatch({ desktopNotificationsEnabled: true })
  }

  const handleResetLearning = async () => {
    if (resettingLearning) return
    setResettingLearning(true)
    try {
      const res = await resetAssistantLearning(auth)
      if (auth.snapshot().epoch !== epoch) return
      if (!res?.ok) {
        toast('重置学习偏好失败，请重试', 'error')
        return
      }
      setMetrics((cur) => (cur ? { ...cur, learning: res.learning } : cur))
      setLearningResetDone(true)
      toast('已重置学习偏好', 'success')
    } catch {
      if (auth.snapshot().epoch === epoch) {
        toast('重置学习偏好失败，请重试', 'error')
      }
    } finally {
      if (auth.snapshot().epoch === epoch) setResettingLearning(false)
    }
  }

  const completed7dCount =
    typeof metrics?.learning?.completed7dCount === 'number' &&
    metrics.learning.completed7dCount > 0
      ? metrics.learning.completed7dCount
      : typeof metrics?.counts?.completed === 'number' && metrics.counts.completed > 0
        ? metrics.counts.completed
        : 0

  const routingSummary = (() => {
    const routing = metrics?.routing
    if (!routing || !Number.isFinite(routing.totalRoutes) || routing.totalRoutes <= 0) return null
    const base = `智能分流 ${routing.totalRoutes} 次`
    if (
      typeof routing.avgLatencyMs === 'number' &&
      Number.isFinite(routing.avgLatencyMs) &&
      routing.avgLatencyMs >= 0
    ) {
      const avgText =
        routing.avgLatencyMs < 100 ? '<0.1' : (routing.avgLatencyMs / 1000).toFixed(1)
      return `${base} · 平均 ${avgText} 秒`
    }
    return base
  })()

  const hasLearningSignals = Boolean(
    metrics?.learning &&
      (metrics.learning.lightPreferenceCount > 0 || metrics.learning.escalateRetryCount > 0),
  )

  const showNotifyDenied =
    notifyDeniedNotice ||
    Boolean(
      prefs?.desktopNotificationsEnabled &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'denied',
    )

  return (
    <div
      data-testid="assistant-prefs-panel"
      className="oc-surface-recessed mb-3 space-y-2.5 rounded-xl p-3"
    >
      {loading && !prefs ? (
        <p className="text-meta text-muted">正在读取提醒设置…</p>
      ) : loadFailed && !prefs ? (
        <div className="flex items-center justify-between gap-2 text-meta text-danger">
          <span>暂时无法读取设置</span>
          <button
            type="button"
            data-product-control
            className={controlBtn}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            重试
          </button>
        </div>
      ) : prefs ? (
        <>
          {prefs.autonomy && <AssistantAutonomyPanel key={prefs.autonomy.version} state={prefs.autonomy}
            saving={saving} submit={async autonomyChange => {
              if (saving || auth.snapshot().epoch !== epoch) return false
              setSaving(true)
              try {
                const res = await updateAssistantPreferences(auth, {autonomyChange})
                if (auth.snapshot().epoch !== epoch || !res?.ok ||
                    res.preferences?.autonomy?.version !== autonomyChange.version+1) return false
                setPrefs(res.preferences)
                onPrefsChange(res.preferences)
                toast('自主权限已更新','success')
                return true
              } catch {
                return false
              } finally {
                if (auth.snapshot().epoch === epoch) setSaving(false)
              }
            }} />}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-meta font-medium text-fg">夜间免打扰</p>
              <p className="text-caption text-muted">免打扰时段内静默收纳普通完成提醒</p>
            </div>
            <Switch
              data-product-control
              data-testid="assistant-pref-quiet-switch"
              aria-label="夜间免打扰"
              checked={prefs.quietHoursEnabled}
              disabled={saving}
              onCheckedChange={(checked) => void handlePatch({ quietHoursEnabled: checked })}
            />
          </div>
          {prefs.quietHoursEnabled && (
            <div className="grid grid-cols-2 gap-2">
              <div className="min-w-0 space-y-1 text-caption text-muted">
                <label htmlFor="assistant-quiet-start" className="block">
                  开始时间
                </label>
                <Input
                  id="assistant-quiet-start"
                  type="time"
                  inputSize="sm"
                  data-testid="assistant-pref-quiet-start"
                  value={prefs.quietHoursStart}
                  disabled={saving}
                  onChange={(e) => {
                    if (e.target.value) void handlePatch({ quietHoursStart: e.target.value })
                  }}
                />
              </div>
              <div className="min-w-0 space-y-1 text-caption text-muted">
                <label htmlFor="assistant-quiet-end" className="block">
                  结束时间
                </label>
                <Input
                  id="assistant-quiet-end"
                  type="time"
                  inputSize="sm"
                  data-testid="assistant-pref-quiet-end"
                  value={prefs.quietHoursEnd}
                  disabled={saving}
                  onChange={(e) => {
                    if (e.target.value) void handlePatch({ quietHoursEnd: e.target.value })
                  }}
                />
              </div>
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-meta font-medium text-fg">高耗任务提醒</p>
              <p className="text-caption text-muted">{prefs.autonomy && !prefs.autonomy.paused && prefs.autonomy.expiresAt > Date.now() ? '授权期内按自主权限上限执行，此项用于授权结束后' : '复杂任务预计耗时较长时提前提示'}</p>
            </div>
            <Switch
              data-product-control
              data-testid="assistant-pref-budget-switch"
              aria-label="高耗任务提醒"
              checked={prefs.budgetNoticeEnabled}
              disabled={saving}
              onCheckedChange={(checked) => void handlePatch({ budgetNoticeEnabled: checked })}
            />
          </div>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-meta font-medium text-fg">根据习惯自动调整派发节奏</p>
              <p className="text-caption text-muted">参考你的确认与重试习惯，减少不必要打扰</p>
            </div>
            <Switch
              data-product-control
              data-testid="assistant-pref-adaptive-switch"
              aria-label="根据习惯自动调整派发节奏"
              checked={prefs.adaptiveRoutingEnabled}
              disabled={saving}
              onCheckedChange={(checked) => void handlePatch({ adaptiveRoutingEnabled: checked })}
            />
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-meta font-medium text-fg">后台完成或待确认时桌面提醒</p>
                <p className="text-caption text-muted">离开当前页面时，重要进展通过系统通知提醒</p>
              </div>
              <Switch
                data-product-control
                data-testid="assistant-pref-notify-switch"
                aria-label="后台完成或待确认时桌面提醒"
                checked={prefs.desktopNotificationsEnabled}
                disabled={saving || requestingNotify}
                onCheckedChange={(checked) => void handleToggleDesktopNotify(checked)}
              />
            </div>
            {showNotifyDenied && (
              <p data-testid="assistant-pref-notify-denied" className="text-caption text-warning">
                浏览器已关闭通知权限，请在地址栏开启
              </p>
            )}
          </div>
          {typeof prefs.sessionCoordinationEnabled === 'boolean' && (
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-meta font-medium text-fg">普通对话跨会话协调</p>
                <p className="text-caption text-muted">允许主助手查看你其他对话的进度和消息摘要，并向空闲对话发送继续指令。关闭后不影响已开始的任务。</p>
              </div>
              <Switch
                data-product-control
                aria-label="普通对话跨会话协调"
                checked={prefs.sessionCoordinationEnabled}
                disabled={saving}
                onCheckedChange={(checked) => void handlePatch({ sessionCoordinationEnabled: checked })}
              />
            </div>
          )}
          {showChatAppsSync && (
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-meta font-medium text-fg">同步到微信 / 飞书等聊天应用</p>
                <p data-testid="assistant-pref-chatapps-summary" className="text-caption text-muted">
                  {chatAppsSummary ?? '重要进度与提醒同步推送到已连接渠道'}
                  <span className="block">开启后，支持的渠道私聊也会进入主助理对话，群聊不变。</span>
                </p>
              </div>
              <Switch
                data-product-control
                data-testid="assistant-pref-chatapps-switch"
                aria-label="同步到微信 / 飞书等聊天应用"
                checked={prefs.chatAppsSyncEnabled}
                disabled={saving}
                onCheckedChange={(checked) => void handlePatch({ chatAppsSyncEnabled: checked })}
              />
            </div>
          )}
          {(completed7dCount > 0 || routingSummary !== null || hasLearningSignals || learningResetDone) && (
            <div className="space-y-1.5 border-t border-border/60 pt-2">
              {completed7dCount > 0 && (
                <p data-testid="assistant-prefs-summary" className="text-caption text-muted">
                  近 7 天已替你后台办成 {completed7dCount} 件事
                </p>
              )}
              {routingSummary && (
                <p data-testid="assistant-prefs-routing-summary" className="text-caption text-muted">
                  {routingSummary}
                </p>
              )}
              {hasLearningSignals && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption text-muted">已记录你的任务节奏偏好</span>
                  <button
                    type="button"
                    data-product-control
                    data-testid="assistant-pref-reset-learning"
                    disabled={resettingLearning}
                    className={cn(controlBtn, 'text-muted hover:text-fg')}
                    onClick={() => void handleResetLearning()}
                  >
                    {resettingLearning ? '重置中…' : '重置学习偏好'}
                  </button>
                </div>
              )}
              {learningResetDone && (
                <output
                  data-testid="assistant-pref-reset-status"
                  className="block text-caption text-muted"
                >
                  已重置
                </output>
              )}
            </div>
          )}
          {saveStatus && (
            <output
              data-testid="assistant-prefs-status"
              className={cn(
                'block text-caption',
                saveStatus === 'failed' ? 'text-danger' : 'text-muted',
              )}
            >
              {saveStatus === 'failed' ? '保存失败，请重试' : '已自动保存'}
            </output>
          )}
        </>
      ) : null}
    </div>
  )
}
