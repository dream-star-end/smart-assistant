import { Check, Copy, ExternalLink, Link2, RefreshCw, Unlink } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useState } from 'react'

import { qrDataUrl } from '../../lib/qr'
import { type QqBindingStart, type QqBindingStatus, api, apiErrorMessage } from '../../lib/api'
import type { PrefsView } from '../../lib/modelPreferences'
import type { AuthSession } from '../../lib/types'
import { Alert, Badge, Button, Spinner, Switch, useConfirm } from '../ui'

export function QqBindingCard({
  auth,
  prefs,
  onPatch,
  initialStatus,
  onBindingChange,
}: {
  initialStatus?: QqBindingStatus
  onBindingChange?: (status: QqBindingStatus) => void
  auth: AuthSession
  prefs: PrefsView
  onPatch: (patch: Record<string, unknown>) => Promise<void>
}) {
  const [status, setStatus] = useState<QqBindingStatus | null>(initialStatus ?? null)
  const [loading, setLoading] = useState(!initialStatus)
  const [saving, setSaving] = useState(false)
  const epoch = auth.snapshot().epoch
  const [reloadTick, setReloadTick] = useState(0)
  const [binding, setBinding] = useState<QqBindingStart | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDialog, confirmDialogEl] = useConfirm()
  // 「主动推送到 QQ」开关的可访问名 / 说明:左侧那两行文字就是标签,用 id 连过去而不是再抄一份
  //(t-762 settings#1:CDP 无障碍树里这枚 Switch 的 name 为空,读屏只播「开关,已开启」)。
  const pushLabelId = useId()
  const pushHintId = useId()

  const refresh = useCallback(async () => {
    const next = await api.getQqBinding(auth)
    if (auth.snapshot().epoch !== epoch) return next
    setStatus(next)
    if (next.bound) setBinding(null)
    if (next.bound !== initialStatus?.bound) onBindingChange?.(next)
    return next
  }, [auth, epoch, onBindingChange, initialStatus?.bound])

  useEffect(() => {
    if (initialStatus && !reloadTick) {
      setStatus(initialStatus)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    void refresh()
      .catch((err) => {
        if (alive) setError(apiErrorMessage(err, 'QQ 绑定状态加载失败'))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [refresh, reloadTick, initialStatus])

  useEffect(() => {
    if (!binding) return
    const poll = window.setInterval(() => {
      if (Date.now() >= binding.expires_at) {
        window.clearInterval(poll)
        return
      }
      void refresh().catch(() => {})
    }, 2_000)
    return () => window.clearInterval(poll)
  }, [binding, refresh])

  const qr = useMemo(
    () => (binding?.entry_url ? qrDataUrl(binding.entry_url, 220) : null),
    [binding?.entry_url],
  )

  // 复制失败要有提示，而不是红控制台（审计 SET-23）：非安全上下文 navigator.clipboard 是 undefined，
  // 直接 .writeText 会同步抛；权限被拒则 reject。两种都兜到同一句提示，绑定码本身仍可手抄。
  async function copyBindCommand(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_500)
    } catch {
      setCopied(false)
      setError('复制失败，请手动输入上面的绑定命令。')
    }
  }

  async function start() {
    setBusy(true)
    setError(null)
    try {
      const next = await api.startQqBinding(auth)
      setBinding(next)
      setStatus((current) => ({ ...(current ?? { bound: false }), available: true }))
    } catch (err) {
      setError(apiErrorMessage(err, '生成绑定码失败'))
    } finally {
      setBusy(false)
    }
  }

  async function savePush(checked: boolean) {
    if (saving || auth.snapshot().epoch !== epoch) return
    setSaving(true)
    setError(null)
    try {
      await onPatch({ qq_proactive_push: checked })
    } catch (err) {
      setError(apiErrorMessage(err, '未能更新提醒设置，请重试。'))
    } finally {
      setSaving(false)
    }
  }

  async function unbind() {
    const ok = await confirmDialog({
      title: '解绑 QQ？',
      body: '解绑后，尚未发出的 QQ 消息会立即取消。确定解绑吗？',
      confirmText: '解绑',
      danger: true,
    })
    if (!ok || auth.snapshot().epoch !== epoch) return
    setBusy(true)
    setError(null)
    try {
      await api.deleteQqBinding(auth)
      setBinding(null)
      await refresh()
    } catch (err) {
      setError(apiErrorMessage(err, '解绑失败'))
    } finally {
      setBusy(false)
    }
  }

  if (loading && !status) {
    return (
      <div className="oc-surface-recessed flex items-center gap-2 rounded-xl px-4 py-4 text-meta text-muted">
        <Spinner /> 正在读取 QQ 绑定状态…
      </div>
    )
  }

  if (!status) {
    return (
      <div className="oc-surface-card rounded-xl p-4">
        <Alert
          tone="danger"
          action={
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setReloadTick((n) => n + 1)}
            >
              重试
            </Button>
          }
        >
          {error || 'QQ 绑定状态加载失败'}
        </Alert>
      </div>
    )
  }

  if (!status.available && !status.bound) return null
  return (
    <div className="oc-surface-card overflow-hidden rounded-xl">
      {confirmDialogEl}
      <div className="flex items-start gap-3 px-4 py-3.5">
        <div className="oc-icon-badge oc-icon-badge-info h-9 w-9 rounded-md" aria-hidden>
          <Link2 size={18} strokeWidth={1.75} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-section font-semibold text-fg">平台机器人</span>
            {status.bound && (
              <Badge tone="success" size="sm">
                已绑定
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-meta leading-relaxed text-muted">
            {status.available
              ? '无需创建机器人，绑定后即可聊天并接收定时任务和提醒。'
              : '平台机器人暂时离线。原绑定已保留，可在这里解绑。'}
          </p>
        </div>
      </div>

      {error && (
        <div className="px-4 pb-3">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}

      {status.bound ? (
        <div className="border-t border-border px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div id={pushLabelId} className="text-body font-medium text-fg">
                主动推送到 QQ
              </div>
              <div id={pushHintId} className="mt-0.5 text-caption text-faint">
                定时任务与提醒优先发送到已绑定 QQ
              </div>
            </div>
            <Switch
              aria-labelledby={pushLabelId}
              aria-describedby={pushHintId}
              checked={prefs.qq_proactive_push !== false}
              disabled={saving || busy || !status.available}
              onCheckedChange={(checked) => void savePush(checked)}
            />
          </div>
          <div className="oc-surface-recessed mt-3 flex items-center justify-between gap-3 rounded-lg px-3 py-2">
            <span className="font-mono text-caption text-muted">
              QQ {status.maskedOpenid ?? '已安全绑定'}
            </span>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void unbind()}>
              <Unlink size={14} strokeWidth={1.75} /> 解绑
            </Button>
          </div>
        </div>
      ) : binding ? (
        <div className="border-t border-border px-4 py-4">
          <div className="grid gap-4">
            {qr && (
              <div className="oc-surface-card mx-auto overflow-hidden rounded-xl bg-white p-2">
                <img src={qr} alt="QQ Bot 入口二维码" className="size-[204px]" />
              </div>
            )}
            <div className="flex min-w-0 flex-col justify-center">
              <div className="text-meta font-medium text-fg">1. 用 QQ 扫码进入机器人</div>
              <a
                href={binding.entry_url}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-flex w-fit items-center gap-1 text-meta font-medium text-accent hover:underline"
              >
                手机端也可直接打开 <ExternalLink size={13} strokeWidth={1.75} />
              </a>
              <div className="mt-4 text-meta font-medium text-fg">2. 向机器人发送</div>
              <button
                type="button"
                aria-label="复制绑定命令"
                onClick={() => void copyBindCommand(`/bind ${binding.bind_code}`)}
                className="oc-code-shell oc-btn-tactile mt-2 flex items-center justify-between px-3.5 py-2.5 font-mono text-title font-semibold tracking-wider text-fg hover:border-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>/bind {binding.bind_code}</span>
                {copied ? (
                  <Check size={15} strokeWidth={2} className="text-success" />
                ) : (
                  <Copy size={15} strokeWidth={1.75} className="text-muted" />
                )}
              </button>
              <p className="mt-2 text-caption text-faint">
                绑定码 10 分钟内有效；发送成功后本页会自动变为已绑定。
              </p>
              <Button
                size="sm"
                variant="secondary"
                className="mt-3 w-fit"
                disabled={busy}
                onClick={() => void start()}
              >
                <RefreshCw size={14} strokeWidth={1.75} /> 换一个绑定码
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="border-t border-border px-4 py-3">
          <Button disabled={busy} onClick={() => void start()}>
            {busy ? <Spinner /> : <Link2 size={15} strokeWidth={1.75} />} 扫码绑定 QQ
          </Button>
        </div>
      )}
    </div>
  )
}
