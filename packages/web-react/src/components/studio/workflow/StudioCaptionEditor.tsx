import { STUDIO_CAPTION_LIMITS } from '@openclaude/protocol/mediaGeneration'
import { Captions, ChevronLeft, ChevronRight, Plus, Trash2 } from 'lucide-react'
import { memo, useRef, useState } from 'react'
import type { StudioTake } from '../../../lib/studio/types'
import type {
  TimelineCaptionCue,
  TimelineCaptionTrack,
  WorkflowNode,
  WorkflowTimeline,
} from '../../../lib/studio/workflowTypes'
import { Button } from '../../ui/Button'

const { cues: MAX_CUES, endSec: MAX_SEC, chars: CUE_CHARS } = STUDIO_CAPTION_LIMITS
const inputClass =
  'min-w-0 rounded-md border border-border-strong bg-surface px-2 py-1 text-base text-fg outline-none focus:border-accent md:text-meta'
const numClass = `${inputClass} w-20 font-mono tabular-nums`

type Issue = { message: string; index?: number }

export function captionIssue(track?: TimelineCaptionTrack): Issue | undefined {
  if (!track) return
  const { cues, style } = track
  if (!Array.isArray(cues) || cues.length < 1 || cues.length > MAX_CUES)
    return { message: '请录入 1–400 条字幕，或还原自动字幕。' }
  for (const [index, cue] of cues.entries()) {
    const problem = (reason: string) => ({ index, message: `第 ${index + 1} 条字幕：${reason}` })
    if (
      !cue ||
      !Number.isFinite(cue.startSec) ||
      !Number.isFinite(cue.endSec) ||
      cue.startSec < 0 ||
      cue.endSec > MAX_SEC ||
      // The burn-in clock rounds to centiseconds. Both endpoints must remain distinct.
      Math.round(cue.endSec * 100) <= Math.round(cue.startSec * 100)
    )
      return problem('起止时间须在 0–600 秒内，结束须晚于开始（精度 0.01 秒）。')
    if (index && cue.startSec < cues[index - 1]!.endSec)
      return problem('请按时间排列，不能与上一条重叠。')
    if (
      typeof cue.text !== 'string' ||
      !cue.text.trim() ||
      cue.text.includes('\0') ||
      cue.text.length > 2 * CUE_CHARS ||
      [...cue.text].length > CUE_CHARS
    )
      return problem('请输入 1–200 个字。')
  }
  const { sizePct, outline, position } = style ?? {}
  if (sizePct !== undefined && !(Number.isFinite(sizePct) && sizePct >= 3 && sizePct <= 8))
    return { message: '字幕字号应为画面高度的 3%–8%。' }
  if (outline !== undefined && !(Number.isFinite(outline) && outline >= 0 && outline <= 6))
    return { message: '字幕描边应为 0–6。' }
  if (position !== undefined && position !== 'top' && position !== 'bottom')
    return { message: '请选择字幕位置。' }
}

// A take and its timing map belong to *one* revision of *one* composition.
// A branch's revision may differ from the project head used for PATCH.
export function captionsForCut(
  node: WorkflowNode | undefined,
  film: StudioTake | null,
  branch: WorkflowTimeline | undefined,
): TimelineCaptionTrack | undefined {
  if (
    !node ||
    node.kind !== 'compose_cut' ||
    node.stale ||
    node.status !== 'succeeded' ||
    !film?.blobSha ||
    film.status !== 'succeeded' ||
    film.final?.detached ||
    film.ownerKind !== 'final' ||
    film.ownerId !== node.id ||
    node.activeTakeId !== film.id ||
    (branch?.composeNodeId && branch.composeNodeId !== node.id)
  )
    return
  const output = node.outputData
  if (
    output?.takeId !== film.id ||
    output.blobSha !== film.blobSha ||
    output.revisionId !== branch?.revisionId ||
    (film.final?.revisionId && film.final.revisionId !== branch?.revisionId) ||
    !Array.isArray(output.cues) ||
    captionIssue({ cues: output.cues })
  )
    return
  return { cues: output.cues.map(({ startSec, endSec, text }) => ({ startSec, endSec, text })) }
}

// Pasting is local and synchronous: no upload, stale file read or partially imported track.
function readSrt(text: string): TimelineCaptionTrack {
  if (text.length > 250000) throw new Error('SRT 内容过长，请检查字幕文件。')
  const blocks = text
    .replace(/\r\n?/g, '\n')
    .trim()
    .split(/\n(?:[ \t]*\n)+/)
  if (blocks.length > MAX_CUES) throw new Error('每次最多可导入 400 条字幕。')
  const seconds = (stamp: string) => {
    const [h, m, s, ms] = stamp.split(/[:.,]/).map(Number)
    return h! * 3600 + m! * 60 + s! + ms! / 1000
  }
  const cues = blocks.map((block, i) => {
    const lines = block.split('\n')
    if (/^\d+$/.test(lines[0]?.trim() ?? '')) lines.shift()
    const times = lines
      .shift()
      ?.split('-->')
      .map((t) => t.trim())
    if (
      times?.length !== 2 ||
      !times.every((t) => /^\d{2}:[0-5]\d:[0-5]\d[,.]\d{3}$/.test(t)) ||
      lines.some((line) => line.includes('-->'))
    )
      throw new Error(`第 ${i + 1} 条 SRT 格式有误，请检查时间码及条目之间的空行。`)
    return {
      startSec: seconds(times[0]!),
      endSec: seconds(times[1]!),
      text: lines.join('\n').trim(),
    }
  })
  const issue = captionIssue({ cues })
  if (issue) throw new Error(issue.message)
  return { cues }
}

type Props = {
  track?: TimelineCaptionTrack
  source?: TimelineCaptionTrack
  mode: WorkflowTimeline['subtitles']
  durationSec: number
  disabled: boolean
  issue?: Issue
  onChange: (track?: TimelineCaptionTrack) => void
  onSeek: (time: number) => void
}

const value = (n: number) => (Number.isFinite(n) ? n : '')

export const StudioCaptionEditor = memo(function StudioCaptionEditor({
  track,
  source,
  mode,
  durationSec,
  disabled,
  issue,
  onChange,
  onSeek,
}: Props) {
  const [selected, setSelected] = useState(0)
  const [pasting, setPasting] = useState(false)
  const paste = useRef<HTMLTextAreaElement>(null)
  const [pasteError, setPasteError] = useState('')
  const cues = track?.cues ?? []
  const index = Math.min(selected, Math.max(0, cues.length - 1))
  const cue = cues[index]
  const setCue = (patch: Partial<TimelineCaptionCue>) =>
    onChange({ ...track, cues: cues.map((c, i) => (i === index ? { ...c, ...patch } : c)) })
  const setStyle = (patch: TimelineCaptionTrack['style']) =>
    onChange({ cues, style: { ...track?.style, ...patch } })
  const reset = (next?: TimelineCaptionTrack) => {
    setSelected(0)
    setPasting(false)
    setPasteError('')
    onChange(next)
  }
  const add = () => {
    const startSec = cues.at(-1)?.endSec ?? 0
    const limit = durationSec > startSec ? Math.min(MAX_SEC, durationSec) : MAX_SEC
    const endSec = Math.min(limit, Math.round((startSec + 2) * 1000) / 1000)
    onChange({ ...track, cues: [...cues, { startSec, endSec, text: '' }] })
    setSelected(cues.length)
  }
  const style = track?.style
  return (
    <fieldset
      disabled={disabled}
      aria-label="字幕轨"
      className="flex min-w-0 flex-col gap-2 border-b border-border px-3.5 py-2.5 text-meta text-muted"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5">
          <Captions size={14} className="text-accent" />
          <span className="font-semibold text-fg">字幕轨</span>
          <span>{track ? `手动 · ${cues.length} 条` : '跟随自动字幕'}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {track ? (
            <Button variant="ghost" size="sm" onClick={() => reset()}>
              还原自动字幕
            </Button>
          ) : (
            <>
              {source && !pasting && (
                <Button variant="link" size="sm" onClick={() => reset(source)}>
                  复制成片字幕（{source.cues.length} 条）
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={pasting}
                onClick={() => {
                  setPasting(!pasting)
                  setPasteError('')
                }}
              >
                {pasting ? '取消粘贴' : '粘贴 SRT'}
              </Button>
            </>
          )}
          {(track || !pasting) && (
            <Button
              size="sm"
              disabled={cues.length >= MAX_CUES || (cues.at(-1)?.endSec ?? 0) >= MAX_SEC}
              onClick={add}
            >
              <Plus size={13} />
              新增字幕
            </Button>
          )}
        </div>
      </div>
      {!track && pasting && (
        <>
          <p>请粘贴完整 SRT 内容。点击「导入字幕」后，再保存剪辑。</p>
          <textarea
            ref={paste}
            aria-label="SRT 字幕内容"
            rows={4}
            className={`${inputClass} w-full font-mono`}
            onChange={() => setPasteError('')}
            placeholder={'1\n00:00:00,000 --> 00:00:02,000\n第一句字幕'}
          />
          {pasteError && (
            <p role="alert" className="text-warning">
              {pasteError}
            </p>
          )}
          <Button
            size="sm"
            className="self-end"
            onClick={() => {
              try {
                reset(readSrt(paste.current?.value ?? ''))
              } catch (e) {
                setPasteError(e instanceof Error ? e.message : '请检查 SRT 格式。')
              }
            }}
          >
            导入字幕
          </Button>
        </>
      )}
      {track && (
        <>
          {cue && (
            <div className="oc-surface-recessed flex min-w-0 flex-col gap-2 rounded-lg p-2">
              <div className="flex flex-wrap items-center gap-1">
                <div className="flex min-w-0 flex-[1_1_14rem] items-center">
                  <Button
                    variant="ghost"
                    size="sm"
                    shape="square"
                    aria-label="上一条字幕"
                    disabled={!index}
                    onClick={() => setSelected(index - 1)}
                  >
                    <ChevronLeft size={14} />
                  </Button>
                  <select
                    className={`${inputClass} w-0 flex-1`}
                    aria-label="选择字幕"
                    value={index}
                    onChange={(e) => setSelected(Number(e.currentTarget.value))}
                  >
                    {cues.map((c, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: stateless option for the Nth position, not an editable row
                      <option key={i} value={i}>
                        {i + 1} · {c.speaker && `${c.speaker}：`}
                        {c.text.slice(0, 30) || '待填写'}
                      </option>
                    ))}
                  </select>
                  <Button
                    variant="ghost"
                    size="sm"
                    shape="square"
                    aria-label="下一条字幕"
                    disabled={index + 1 >= cues.length}
                    onClick={() => setSelected(index + 1)}
                  >
                    <ChevronRight size={14} />
                  </Button>
                </div>
                <label className="flex items-center gap-1">
                  开始 (秒)
                  <input
                    type="number"
                    aria-label="字幕开始时间"
                    min={0}
                    max={MAX_SEC}
                    step={0.001}
                    className={numClass}
                    value={value(cue.startSec)}
                    onChange={(e) => setCue({ startSec: e.currentTarget.valueAsNumber })}
                  />
                </label>
                <label className="flex items-center gap-1">
                  结束 (秒)
                  <input
                    type="number"
                    aria-label="字幕结束时间"
                    min={0}
                    max={MAX_SEC}
                    step={0.001}
                    className={numClass}
                    value={value(cue.endSec)}
                    onChange={(e) => setCue({ endSec: e.currentTarget.valueAsNumber })}
                  />
                </label>
                <Button
                  size="sm"
                  variant="link"
                  disabled={!(cue.startSec >= 0 && cue.startSec < durationSec)}
                  onClick={() => onSeek(cue.startSec)}
                >
                  定位
                </Button>
                <Button
                  size="sm"
                  shape="square"
                  variant="ghost"
                  aria-label="删除这条字幕"
                  onClick={() => {
                    onChange({ ...track, cues: cues.filter((_, i) => i !== index) })
                    setSelected(Math.max(0, Math.min(index, cues.length - 2)))
                  }}
                >
                  <Trash2 size={13} />
                </Button>
              </div>
              <textarea
                rows={2}
                className={`${inputClass} w-full`}
                aria-label="字幕文字"
                placeholder="输入字幕，最多 200 字"
                value={cue.text}
                onChange={(e) => setCue({ text: e.currentTarget.value })}
              />
              <div className="flex flex-wrap items-center gap-2">
                <span>按成片时间定位，调整片段后请核对时间。样式以导出为准。</span>
                <span className="ml-auto tabular-nums">
                  {[...cue.text].length}/{CUE_CHARS}
                </span>
              </div>
            </div>
          )}
          {mode === 'burn' || (issue && issue.index === undefined) ? (
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1">
                字号（画高 %）
                <input
                  type="number"
                  aria-label="字幕字号"
                  min={3}
                  max={8}
                  step={0.1}
                  className={numClass}
                  value={value(style?.sizePct ?? 4.5)}
                  onChange={(e) => setStyle({ sizePct: e.currentTarget.valueAsNumber })}
                />
              </label>
              <label className="flex items-center gap-1">
                位置
                <select
                  aria-label="字幕位置"
                  className={inputClass}
                  value={style?.position ?? 'bottom'}
                  onChange={(e) =>
                    setStyle({ position: e.currentTarget.value === 'top' ? 'top' : 'bottom' })
                  }
                >
                  <option value="bottom">底部居中</option>
                  <option value="top">顶部居中</option>
                </select>
              </label>
              <label className="flex items-center gap-1">
                描边
                <input
                  type="number"
                  aria-label="字幕描边"
                  min={0}
                  max={6}
                  step={0.1}
                  className={numClass}
                  value={value(style?.outline ?? 3)}
                  onChange={(e) => setStyle({ outline: e.currentTarget.valueAsNumber })}
                />
              </label>
            </div>
          ) : (
            <p>
              {mode === 'none'
                ? '将保存字幕轨，但本次不导出字幕。'
                : 'SRT 只包含时间和文字，样式仅用于画面内嵌字幕。'}
            </p>
          )}
          {issue && (
            <p role="alert" className="text-warning">
              {issue.message}
              {issue.index !== undefined && issue.index !== index && (
                <Button size="sm" variant="link" onClick={() => setSelected(issue.index!)}>
                  去修改
                </Button>
              )}
            </p>
          )}
        </>
      )}
    </fieldset>
  )
})
