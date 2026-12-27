import { RotateCcw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocalComposerPrefs } from "../../hooks/useLocalComposerPrefs";
import { apiErrorMessage } from '../../lib/api'
import {
  type CustomizableHotkeyAction, DEFAULT_HOTKEY_BINDINGS, HOTKEY_ACTION_META,
  eventToHotkeyCombo, formatHotkeyDisplay, normalizeHotkeyCombo,
} from '../../lib/hotkeys'
import { cn } from '../../lib/utils'
import { Alert, Button } from '../ui'

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
}

/** 修饰键按平台显示:macOS / iOS 为 ⌘,其余为 Ctrl(发送键选项与快捷键表共用)。 */
export function modifierKeyLabel(): string {
  return isMacPlatform() ? '⌘' : 'Ctrl'
}

const NON_MAC_BROWSER_CONFLICT_HINTS: Readonly<Record<string, string>> = {
  'mod+shift+o': 'Windows/Linux 浏览器中可能与书签管理器冲突，建议点击右侧自定义',
  'mod+shift+l': '部分密码管理器插件可能占用此快捷键，建议点击右侧自定义',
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
    { keys: "Esc", action: "停止生成（2 秒内按两次）" },
    { keys: sendKeys, action: '发送 / 换行（桌面端）' },
    { keys: `${mod}+V`, action: '粘贴图片为附件' },
    { keys: '↑（空输入框）', action: '编辑上一条' },
  ]

  return (
    <div id="settings-pref-hotkeys" className="scroll-mt-4 max-w-2xl px-5 py-4 md:px-7 md:py-5" data-testid="hotkeys-editor">
      {/* 分区 1：可自定义快捷键 */}
      <section aria-labelledby="hotkeys-customizable-heading" data-testid="hotkeys-customizable-section">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 id="hotkeys-customizable-heading" className="text-section font-semibold text-fg">
              可自定义快捷键
            </h3>
            <p className="mt-0.5 text-caption text-muted">
              点击动作右侧按键框，按下新的组合键即可保存（Backspace / Delete 清除）。
            </p>
          </div>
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
            className="shrink-0 rounded-lg"
          >
            重置为默认值
          </Button>
        </div>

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

        <ul className="flex flex-col divide-y divide-border rounded-xl border border-border bg-surface px-4">
          {HOTKEY_ACTION_META.map((meta) => {
            const combo = effectiveCombo(meta.action)
            const caps = formatHotkeyDisplay(combo, isMac)
            const isRecording = recordingAction === meta.action
            const isCustomized = Object.prototype.hasOwnProperty.call(overrides, meta.action)
            const hasConflict = isRecording && Boolean(conflictMsg)
            const browserConflictHint = !isMac && combo ? NON_MAC_BROWSER_CONFLICT_HINTS[combo] : undefined

            return (
              <li
                key={meta.action}
                className="flex flex-wrap items-center justify-between gap-4 py-3"
                data-hotkey-action={meta.action}
              >
                <div className="min-w-0 flex-1">
                  <div className="text-body font-medium text-fg">{meta.label}</div>
                  {meta.description && (
                    <div className="mt-0.5 text-caption text-faint">{meta.description}</div>
                  )}
                  {browserConflictHint && (
                    <div
                      data-testid={`hotkey-browser-hint-${meta.action}`}
                      className="mt-0.5 text-caption text-warning"
                    >
                      {browserConflictHint}
                    </div>
                  )}
                </div>

                <div
                  data-conflict={hasConflict || undefined}
                  className={cn(
                    "flex h-9 min-w-[184px] shrink-0 items-center justify-between gap-2 rounded-lg border bg-surface px-2.5 transition-colors focus-within:border-border-strong focus-within:ring-2 focus-within:ring-ring/30 [@media(hover:none)]:h-11",
                    hasConflict
                      ? "oc-callout-danger ring-2 ring-danger/25"
                      : isRecording
                        ? "border-fg ring-2 ring-fg/15"
                        : "border-border hover:border-border-strong",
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
                    className="flex size-5 shrink-0 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-9"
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
      </section>

      {/* 分区 2：系统保留快捷键 */}
      <section
        aria-labelledby="hotkeys-reserved-heading"
        data-testid="hotkeys-reserved-section"
        className="mt-6"
      >
        <div className="mb-2.5">
          <h3 id="hotkeys-reserved-heading" className="text-section font-semibold text-fg">
            系统保留快捷键
          </h3>
          <p className="mt-0.5 text-caption text-muted">
            用于对话输入与生成控制的系统固定绑定，暂不支持修改。
          </p>
        </div>
        <ul className="flex flex-col divide-y divide-border/70 rounded-xl border border-border/80 bg-bg/50 px-4">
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
      </section>
    </div>
  )
}
