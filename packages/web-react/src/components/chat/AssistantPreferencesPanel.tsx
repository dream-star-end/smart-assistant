import type {
  AssistantPreferences,
  AssistantPreferencesPatch,
} from '@openclaude/protocol/browser'
import { useEffect, useRef, useState } from 'react'
import { getCachedPublicConfig } from '../../lib/api'
import { chatAppsApi, type ChatAppList, type ChatPlatform } from '../../lib/api/chatApps'
import {
  fetchAssistantPreferences,
  normalizeAssistantPreferences,
  updateAssistantPreferences,
} from '../../lib/assistantMode'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { Input } from '../ui/Input'
import { Switch } from '../ui/Switch'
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
  const feedbackTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    setPrefs(cachedPrefs ? normalizeAssistantPreferences(cachedPrefs) : null)
  }, [cachedPrefs])

  useEffect(() => {
    void epoch
    setKeepChatAppsVisible(false)
    setChatAppsSummary(null)
  }, [epoch])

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
              <p className="text-caption text-muted">复杂任务预计耗时较长时提前提示</p>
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
          {showChatAppsSync && (
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-meta font-medium text-fg">同步到微信 / 飞书等聊天应用</p>
                <p data-testid="assistant-pref-chatapps-summary" className="text-caption text-muted">
                  {chatAppsSummary ?? '重要进度与提醒同步推送到已连接渠道'}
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
