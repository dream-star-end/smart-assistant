import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { Button } from '../ui/Button'

export type AssistantWorkerSteerBoxProps = {
  itemId: string
  jobId: string
  parentSessionId?: string
  onSubmit: (jobId: string, message: string, parentSessionId?: string) => Promise<boolean>
  onClose: () => void
}

export function AssistantWorkerSteerBox({
  itemId,
  jobId,
  parentSessionId,
  onSubmit,
  onClose,
}: AssistantWorkerSteerBoxProps) {
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [failed, setFailed] = useState(false)
  const mountedRef = useRef(true)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    mountedRef.current = true
    textareaRef.current?.focus()
    return () => {
      mountedRef.current = false
    }
  }, [])

  const trimmed = text.trim()

  const handleSend = async () => {
    if (!trimmed || submitting) return
    setFailed(false)
    setSubmitting(true)
    try {
      const ok = await onSubmit(jobId, trimmed, parentSessionId)
      if (!mountedRef.current) return
      if (ok) {
        setText('')
        onClose()
      } else {
        setFailed(true)
      }
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (!submitting) onClose()
      return
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void handleSend()
    }
  }

  return (
    <div
      data-testid={`assistant-steer-box-${itemId}`}
      className="w-full min-w-0 space-y-1.5 rounded-xl border border-border/70 bg-surface p-2"
    >
      <textarea
        ref={textareaRef}
        rows={2}
        maxLength={2000}
        disabled={submitting}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          if (failed) setFailed(false)
        }}
        onKeyDown={handleKeyDown}
        data-testid={`assistant-steer-input-${itemId}`}
        aria-label="向执行中的任务补充要求"
        placeholder="补充新要求或调整方向…"
        className="w-full min-w-0 resize-none rounded-lg border border-border bg-bg px-2.5 py-1.5 text-body text-fg placeholder:text-faint outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {failed && (
          <output
            data-testid={`assistant-steer-error-${itemId}`}
            className="mr-auto text-meta text-danger"
          >
            未能发送补充要求，请重试
          </output>
        )}
        <Button
          data-product-control
          data-testid={`assistant-steer-cancel-${itemId}`}
          variant="ghost"
          size="sm"
          disabled={submitting}
          onClick={onClose}
        >
          收起
        </Button>
        <Button
          data-product-control
          data-testid={`assistant-steer-submit-${itemId}`}
          variant="primary"
          size="sm"
          loading={submitting}
          disabled={!trimmed || submitting}
          onClick={() => void handleSend()}
        >
          发送
        </Button>
      </div>
    </div>
  )
}
