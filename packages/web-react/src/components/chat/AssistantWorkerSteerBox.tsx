import { type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react'
import { Button } from '../ui/Button'

export type AssistantWorkerSteerBoxProps = {
  itemId: string
  jobId: string
  parentSessionId?: string
  onSubmit: (jobId: string, message: string, parentSessionId?: string) => Promise<boolean>
  onClose: () => void
}

export function AssistantWorkerSteerBox(props: AssistantWorkerSteerBoxProps) {
  const owner = JSON.stringify([props.itemId, props.jobId, props.parentSessionId])
  return <WorkerSteerForm key={owner} {...props} />
}

function WorkerSteerForm({
  itemId,
  jobId,
  parentSessionId,
  onSubmit,
  onClose,
}: AssistantWorkerSteerBoxProps) {
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [failed, setFailed] = useState(false)
  const sending = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useLayoutEffect(() => {
    textareaRef.current?.focus()
    return () => {
      sending.current = false
    }
  }, [])

  const trimmed = text.trim()

  const handleSend = async () => {
    if (!trimmed || sending.current) return
    sending.current = true
    setFailed(false)
    setSubmitting(true)
    let ok = false
    try {
      ok = await onSubmit(jobId, trimmed, parentSessionId)
    } catch {
      // A transport failure does not prove that the server rejected the request.
      // Keep the draft and let the user check the refreshed task list first.
    }
    if (!sending.current) return
    sending.current = false
    setSubmitting(false)
    if (ok) {
      setText('')
      onClose()
    } else {
      setFailed(true)
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (!sending.current) onClose()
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
            未能发送补充要求或确认送达，内容已保留。请先核对后台任务和待确认项。需要确认时，原任务会继续，替换任务受理后才停止原任务。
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
