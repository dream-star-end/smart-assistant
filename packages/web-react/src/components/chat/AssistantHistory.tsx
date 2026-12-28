import type { AssistantInflightItem, AssistantInflightResponse } from '@openclaude/protocol/browser'
import { taskResultText } from './assistantTaskPresentation'
import { useEffect, useState } from 'react'
import { fetchAuthenticatedJson } from '../../lib/api'
import type { AuthSession } from '../../lib/types'

type Props = { auth: AuthSession }
const control = 'oc-btn-tactile min-h-11 min-w-11 rounded-lg px-2 text-meta text-muted outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [@media(hover:none)]:min-h-11'

export function FullReport({ auth, item }: Props & { item: AssistantInflightItem }) {
  const [result, setResult] = useState<string>()
  const [failed, setFailed] = useState(false)
  const epoch = auth.snapshot().epoch
  useEffect(() => {
    if (!item.hasFullResult || !item.jobId) return
    const controller = new AbortController()
    setResult(undefined)
    setFailed(false)
    const url = `/api/assistant/inflight?jobId=${encodeURIComponent(item.jobId)}`
    void fetchAuthenticatedJson<AssistantInflightResponse>(auth, url, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted || epoch !== auth.snapshot().epoch) return
        const text = data.items.find(row => row.jobId === item.jobId)?.resultSummary
        if (text) setResult(text)
        else setFailed(true)
      }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [auth, epoch, item.hasFullResult, item.jobId])
  return <div className="max-h-72 overflow-y-auto whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">
    {taskResultText(item, result || item.resultSummary || item.liveHint) ||
      (item.state === 'failed' ? '这项任务未完成。' : item.state === 'cancelled' ? '这项任务已取消。' : null)}
    {item.hasFullResult && !result && <p className="text-muted">{failed ? '暂时只能显示摘要，请稍后重试。' : '正在取回全文…'}</p>}
  </div>
}

function Page({ auth }: Props) {
  const [items, setItems] = useState<readonly AssistantInflightItem[]>([])
  const [cursor, setCursor] = useState<number | undefined>()
  const [next, setNext] = useState<number | undefined>()
  const [expanded, setExpanded] = useState('')
  const [status, setStatus] = useState('正在读取…')
  const epoch = auth.snapshot().epoch
  useEffect(() => {
    const controller = new AbortController()
    setStatus('正在读取…')
    const url = `/api/assistant/inflight?history=1${cursor ? `&beforeId=${cursor}` : ''}`
    void fetchAuthenticatedJson<AssistantInflightResponse>(auth, url, { signal: controller.signal })
      .then(page => {
        if (controller.signal.aborted || epoch !== auth.snapshot().epoch) return
        setItems(page.items)
        setNext(page.nextBeforeId)
        setStatus(page.items.length ? '' : '暂无回报')
      }).catch(() => { if (!controller.signal.aborted) setStatus('暂时无法读取，请重新展开。') })
    return () => controller.abort()
  }, [auth, epoch, cursor])
  return <div className="space-y-2 text-meta">
    {status || items.map(item => (
      <div key={item.id} className="border-t border-border py-1">
        <button data-product-control type="button" className={`${control} w-full text-left [overflow-wrap:anywhere]`}
          aria-expanded={expanded === item.id} onClick={() => setExpanded(expanded === item.id ? '' : item.id)}>
          <span className="block text-caption">{new Date(item.updatedAt).toLocaleString('zh-CN')} · {taskResultText(item, item.phase) || (item.state === 'failed' ? '执行失败' : item.state === 'cancelled' ? '已取消' : '')}</span>
          <span className="text-fg">{item.title}</span>
        </button>
        {expanded === item.id && <FullReport key={item.id} item={item} auth={auth} />}
      </div>
    ))}
    {!status && next && <button data-product-control type="button" className={control} onClick={() => setCursor(next)}>更早的回报</button>}
    {cursor && <button data-product-control type="button" className={control} onClick={() => setCursor(undefined)}>回到最新</button>}
  </div>
}

export function AssistantHistory({ auth }: Props) {
  const [open, setOpen] = useState(false)
  return <div>
    <button data-product-control type="button" className={control} aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? '收起历史回报' : '查看历史回报'}</button>
    {open && <Page auth={auth} />}
  </div>
}
