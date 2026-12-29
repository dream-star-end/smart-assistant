import {
  type CodexFileChange,
  collapseDiffContext,
  diffStats,
  parseCodexFileChanges,
  parseUnifiedDiffLines,
  stripAddDiffPrefix,
} from '@openclaude/client-core/tool/parsers'
import { Check, Copy, WrapText } from 'lucide-react'
import { type ReactNode, useContext, useMemo, useState } from 'react'
import { cn } from '../../../lib/utils'
import { Badge, useToast } from '../../ui'
import { ToolBodyFullContext, ToolInspectOpenContext } from '../context'
import { ExpandablePre, FULL_TEXT_CAP } from '../expandable'
import { type ToolLike, asStr, shortPath } from '../format'
import { languageForPath, useHighlighter } from '../highlight'
import { InlineAction } from '../inlineAction'
import {
  type InlineDiffSpan,
  type DiffRow as LineDiffRow,
  computeInlineDiffMap,
  diffLines,
} from '../lineDiff'
import { type BodyProps, FileMeta, ResultStatusLine, StatusLine } from './sharedPrimitives'

const MAX_DIFF_LINES = 60
const MAX_DIFF_LINES_FULL = 4000

const GUTTER_CLS =
  'w-9 shrink-0 select-none border-r border-border/60 bg-bg/35 pr-2 text-right font-mono text-micro leading-relaxed text-faint tabular-nums'

function DiffTruncationRow({
  shown,
  total,
  onShowAll,
}: {
  shown: number
  total: number
  onShowAll?: () => void
}) {
  const open = useContext(ToolInspectOpenContext)
  return (
    <div className="flex flex-wrap items-center gap-x-3 border-t border-border/70 bg-hover/30 px-3 py-1.5 font-sans text-caption tabular-nums">
      <span className="text-faint">已显示前 {shown.toLocaleString()} 行</span>
      {onShowAll && (
        <InlineAction onClick={onShowAll}>展开全部（共 {total.toLocaleString()} 行）</InlineAction>
      )}
      {open && <InlineAction onClick={open}>在详情面板查看全文</InlineAction>}
    </div>
  )
}

function DiffContainer({ children }: { children: ReactNode }) {
  return (
    <div
      // biome-ignore lint/a11y/noNoninteractiveTabindex: 可横向滚动的容器必须能聚焦,键盘用户才能滚动(T-23)
      tabIndex={0}
      className="oc-code-shell mt-1.5 overflow-x-auto rounded-md font-mono text-meta leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </div>
  )
}

function diffSignStickyCls(sign: '-' | '+' | ' '): string {
  return cn(
    'sticky left-0 z-[1] w-5 shrink-0 select-none border-r border-border/35 text-center font-semibold sm:static sm:border-r-0',
    sign === '-'
      ? 'bg-[color-mix(in_srgb,var(--danger)_14%,var(--code))] text-danger sm:bg-transparent'
      : sign === '+'
        ? 'bg-[color-mix(in_srgb,var(--success)_14%,var(--code))] text-success sm:bg-transparent'
        : 'bg-code text-faint sm:bg-transparent',
  )
}

function renderInlineSpans(spans: readonly InlineDiffSpan[], sign: '-' | '+'): ReactNode {
  const markCls =
    sign === '-'
      ? 'rounded-xs bg-[color-mix(in_srgb,var(--danger)_24%,transparent)] text-current'
      : 'rounded-xs bg-[color-mix(in_srgb,var(--success)_24%,transparent)] text-current'
  return spans.map((sp, i) =>
    sp.changed ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: 词段顺序由当前行静态划分决定
      <mark key={i} data-diff-inline-change="true" className={markCls}>
        {sp.text}
      </mark>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: 词段顺序由当前行静态划分决定
      <span key={i}>{sp.text}</span>
    ),
  )
}

function DiffStatsBar({
  path,
  added,
  removed,
  wrap,
  onToggleWrap,
  copyText,
}: {
  path?: string
  added: number
  removed: number
  wrap: boolean
  onToggleWrap: () => void
  copyText?: string
}) {
  const [copied, setCopied] = useState(false)
  const toast = useToast()
  const handleCopy = async () => {
    if (!copyText) return
    try {
      await navigator.clipboard.writeText(copyText)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      toast('复制失败，请手动选中文本复制', 'error')
    }
  }
  return (
    <div
      data-testid="diff-stats-bar"
      className="oc-code-shell-header flex items-center gap-2 px-3 py-1.5 font-sans text-caption"
    >
      {path && (
        <span className="min-w-0 truncate font-mono font-medium text-muted">{shortPath(path)}</span>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
        {added > 0 && (
          <Badge tone="success" size="sm" className="font-mono">
            +{added}
          </Badge>
        )}
        {removed > 0 && (
          <Badge tone="danger" size="sm" className="font-mono">
            -{removed}
          </Badge>
        )}
        <button
          type="button"
          onClick={onToggleWrap}
          aria-label="自动折行"
          aria-pressed={wrap}
          title={wrap ? '取消自动折行' : '自动折行'}
          className={cn(
            'oc-mobile-target max-sm:justify-center',
            'oc-btn-tactile inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-sans text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11 [@media(hover:none)]:justify-center',
            wrap
              ? 'border-accent/30 bg-accent-soft text-accent'
              : 'border-transparent text-faint hover:bg-hover hover:text-fg',
          )}
        >
          <WrapText size={12} strokeWidth={1.75} aria-hidden="true" />
          <span className="hidden sm:inline">自动折行</span>
        </button>
        {copyText !== undefined && (
          <button
            type="button"
            onClick={() => void handleCopy()}
            aria-label="复制新代码"
            title="复制新代码"
            className={cn(
              'oc-mobile-target max-sm:justify-center',
              'oc-btn-tactile inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-sans text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11 [@media(hover:none)]:justify-center',
              copied
                ? 'border-success/30 bg-success-soft text-success'
                : 'border-transparent text-faint hover:bg-hover hover:text-fg',
            )}
          >
            {copied ? (
              <Check size={12} strokeWidth={2} aria-hidden="true" className="oc-check-pop" />
            ) : (
              <Copy size={12} strokeWidth={1.75} aria-hidden="true" />
            )}
            <span className="hidden sm:inline">{copied ? '已复制' : '复制新代码'}</span>
          </button>
        )}
      </span>
    </div>
  )
}

function DiffRowView({
  row,
  html,
  gutters,
  inlineSpans,
  wrap = false,
}: {
  row: LineDiffRow
  html: string | null
  gutters: { old: boolean; new: boolean }
  inlineSpans?: readonly InlineDiffSpan[] | null
  wrap?: boolean
}) {
  return (
    <div
      className={cn(
        'flex',
        wrap ? 'w-auto' : 'w-max min-w-full sm:w-auto',
        row.sign === '-' ? 'oc-diff-del' : row.sign === '+' ? 'oc-diff-add' : undefined,
      )}
    >
      {gutters.old && (
        <span className={cn(GUTTER_CLS, gutters.new && 'hidden sm:block')}>{row.oldNo ?? ''}</span>
      )}
      {gutters.new && <span className={GUTTER_CLS}>{row.newNo ?? ''}</span>}
      <span className={diffSignStickyCls(row.sign)}>{row.sign === ' ' ? '' : row.sign}</span>
      <span
        className={cn(
          'min-w-0 flex-1 pr-3',
          wrap
            ? 'whitespace-pre-wrap break-words'
            : 'whitespace-pre sm:whitespace-pre-wrap sm:break-words',
          row.sign === '-' ? 'text-danger' : row.sign === '+' ? 'text-success' : 'text-muted',
        )}
      >
        {inlineSpans && (row.sign === '-' || row.sign === '+') ? (
          renderInlineSpans(inlineSpans, row.sign)
        ) : html ? (
          // biome-ignore lint/security/noDangerouslySetInnerHtml: hljs 输出对源码已做 HTML 转义
          <span dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          row.text || ' '
        )}
      </span>
    </div>
  )
}

export function DiffView({
  oldStr,
  newStr,
  path,
}: {
  oldStr: string
  newStr: string
  path?: string
}) {
  const full = useContext(ToolBodyFullContext)
  const [showAll, setShowAll] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [expandedGaps, setExpandedGaps] = useState<Set<number>>(() => new Set())
  const rows = useMemo(() => diffLines(oldStr, newStr), [oldStr, newStr])
  const inlineMap = useMemo(() => computeInlineDiffMap(rows), [rows])
  const stats = useMemo(() => diffStats(rows), [rows])
  const entries = useMemo(
    () =>
      full
        ? rows.map((row, index) => ({ kind: 'row' as const, row, index }))
        : collapseDiffContext(rows, 3, expandedGaps),
    [rows, full, expandedGaps],
  )
  const maxLines = full || showAll ? MAX_DIFF_LINES_FULL : MAX_DIFF_LINES
  const truncated = entries.length > maxLines
  const highlight = useHighlighter(languageForPath(path ?? null))
  const gutters = useMemo(
    () => ({
      old: rows.some((r) => r.oldNo !== null),
      new: rows.some((r) => r.newNo !== null),
    }),
    [rows],
  )
  const expandGap = (start: number) => {
    setExpandedGaps((prev) => {
      const next = new Set(prev)
      next.add(start)
      return next
    })
  }
  return (
    <DiffContainer>
      {(stats.added > 0 || stats.removed > 0) && (
        <DiffStatsBar
          path={path}
          added={stats.added}
          removed={stats.removed}
          wrap={wrap}
          onToggleWrap={() => setWrap((v) => !v)}
          copyText={newStr ? newStr : undefined}
        />
      )}
      {entries.slice(0, maxLines).map((entry) =>
        entry.kind === 'gap' ? (
          <button
            key={`gap-${entry.start}`}
            type="button"
            data-testid="diff-context-gap"
            onClick={() => expandGap(entry.start)}
            className="flex w-full items-center gap-2 border-y border-border/60 bg-hover/55 px-3 py-1.5 text-left font-sans text-caption font-medium text-faint transition-colors hover:bg-hover hover:text-fg [@media(hover:none)]:min-h-11"
          >
            <span>⋯ 展开 {entry.count} 行未改动上下文</span>
          </button>
        ) : (
          <DiffRowView
            key={`${entry.index}-${entry.row.sign}`}
            row={entry.row}
            html={highlight(entry.row.text)}
            gutters={gutters}
            inlineSpans={inlineMap.get(entry.index)}
            wrap={wrap}
          />
        ),
      )}
      {truncated && (
        <DiffTruncationRow
          shown={maxLines}
          total={entries.length}
          onShowAll={showAll ? undefined : () => setShowAll(true)}
        />
      )}
    </DiffContainer>
  )
}

export function UnifiedDiffView({ diff, path }: { diff: string; path?: string }) {
  const full = useContext(ToolBodyFullContext)
  const [showAll, setShowAll] = useState(false)
  const [wrap, setWrap] = useState(false)
  const maxLines = full || showAll ? MAX_DIFF_LINES_FULL : MAX_DIFF_LINES
  const parsed = useMemo(() => parseUnifiedDiffLines(diff), [diff])
  const inlineMap = useMemo(
    () =>
      computeInlineDiffMap(
        parsed.lines.map((l) => ({
          sign: l.kind === 'del' ? '-' : l.kind === 'add' ? '+' : ' ',
          text: l.text,
        })),
      ),
    [parsed.lines],
  )
  const newCode = useMemo(
    () =>
      parsed.lines
        .filter((l) => l.kind === 'context' || l.kind === 'add')
        .map((l) => l.text)
        .join('\n'),
    [parsed.lines],
  )
  const highlight = useHighlighter(languageForPath(path ?? null))
  const hasOldNo = useMemo(() => parsed.lines.some((l) => l.oldNo !== null), [parsed.lines])
  const hasNewNo = useMemo(() => parsed.lines.some((l) => l.newNo !== null), [parsed.lines])
  const indexedLines = useMemo(
    () => parsed.lines.map((line, index) => ({ line, index })),
    [parsed.lines],
  )
  const truncated = parsed.lines.length > maxLines
  return (
    <DiffContainer>
      {(parsed.added > 0 || parsed.removed > 0) && (
        <DiffStatsBar
          path={path}
          added={parsed.added}
          removed={parsed.removed}
          wrap={wrap}
          onToggleWrap={() => setWrap((v) => !v)}
          copyText={newCode ? newCode : undefined}
        />
      )}
      {indexedLines.slice(0, maxLines).map(({ line, index }) => {
        if (line.kind === 'file-header') {
          return (
            <div
              key={`hdr-${index}`}
              data-diff-line-kind="file-header"
              className="w-max min-w-full border-b border-border/40 bg-hover/50 px-3 py-0.5 font-medium text-muted sm:w-auto sm:whitespace-pre-wrap sm:break-words"
            >
              {line.raw}
            </div>
          )
        }
        if (line.kind === 'hunk-header') {
          return (
            <div
              key={`hunk-${index}`}
              data-diff-line-kind="hunk-header"
              className="w-max min-w-full bg-accent-soft/45 px-3 py-0.5 text-accent sm:w-auto sm:whitespace-pre-wrap sm:break-words"
            >
              {line.raw}
            </div>
          )
        }
        const html = highlight(line.text)
        const spans = inlineMap.get(index)
        const sign: '-' | '+' | ' ' = line.kind === 'del' ? '-' : line.kind === 'add' ? '+' : ' '
        return (
          <div
            key={`${index}-${line.kind}`}
            className={cn(
              'flex',
              wrap ? 'w-auto' : 'w-max min-w-full sm:w-auto',
              line.kind === 'del'
                ? 'oc-diff-del'
                : line.kind === 'add'
                  ? 'oc-diff-add'
                  : undefined,
            )}
          >
            {hasOldNo && (
              <span className={cn(GUTTER_CLS, hasNewNo && 'hidden sm:block')}>
                {line.oldNo ?? ''}
              </span>
            )}
            {hasNewNo && <span className={GUTTER_CLS}>{line.newNo ?? ''}</span>}
            <span className={diffSignStickyCls(sign)}>{sign === ' ' ? '' : sign}</span>
            <span
              className={cn(
                'min-w-0 flex-1 pr-3',
                wrap
                  ? 'whitespace-pre-wrap break-words'
                  : 'whitespace-pre sm:whitespace-pre-wrap sm:break-words',
                line.kind === 'del'
                  ? 'text-danger'
                  : line.kind === 'add'
                    ? 'text-success'
                    : 'text-muted',
              )}
            >
              {spans && (sign === '-' || sign === '+') ? (
                renderInlineSpans(spans, sign)
              ) : html ? (
                // biome-ignore lint/security/noDangerouslySetInnerHtml: hljs 输出对源码已做 HTML 转义
                <span dangerouslySetInnerHTML={{ __html: html }} />
              ) : (
                line.text || ' '
              )}
            </span>
          </div>
        )
      })}
      {truncated && (
        <DiffTruncationRow
          shown={maxLines}
          total={parsed.lines.length}
          onShowAll={showAll ? undefined : () => setShowAll(true)}
        />
      )}
    </DiffContainer>
  )
}

export function CodexFileChangesView({
  changes,
  tool,
}: {
  changes: CodexFileChange[]
  tool: ToolLike
}) {
  return (
    <>
      {changes.map((c, i) => (
        <div key={`${i}-${c.path}`}>
          {c.path && <FileMeta>{shortPath(c.path)}</FileMeta>}
          {c.kind === 'delete' ? (
            <div className="mt-1.5 text-xs text-danger">删除文件</div>
          ) : c.kind === 'update' ? (
            c.diff && <UnifiedDiffView diff={c.diff} path={c.path} />
          ) : (
            c.diff && (
              <>
                <div className="mt-1.5 text-xs text-success">新增文件</div>
                <ExpandablePre
                  text={stripAddDiffPrefix(c.diff)}
                  max={1500}
                  language={languageForPath(c.path)}
                />
              </>
            )
          )}
        </div>
      ))}
      {tool.error && tool.output && <ResultStatusLine output={tool.output} error max={300} />}
    </>
  )
}

export function EditBody({ input, tool }: BodyProps) {
  const oldStr = asStr(input?.old_string).slice(0, FULL_TEXT_CAP)
  const newStr = asStr(input?.new_string).slice(0, FULL_TEXT_CAP)
  if (!oldStr && !newStr) {
    const changes = parseCodexFileChanges(input)
    if (changes) return <CodexFileChangesView changes={changes} tool={tool} />
  }
  const out = tool.output
  return (
    <>
      {(oldStr || newStr) && (
        <DiffView oldStr={oldStr} newStr={newStr} path={asStr(input?.file_path)} />
      )}
      {out && <ResultStatusLine output={out} error={tool.error} max={tool.error ? 300 : 200} />}
    </>
  )
}

export function ReadBody({ input, tool }: BodyProps) {
  const parts: string[] = []
  if (input?.offset != null && input.offset !== '') parts.push(`从第 ${String(input.offset)} 行起`)
  if (input?.limit != null && input.limit !== '') parts.push(`读取 ${String(input.limit)} 行`)
  const out = tool.output
  return (
    <>
      {parts.length > 0 && <FileMeta>{parts.join(' · ')}</FileMeta>}
      {out && (
        <ExpandablePre text={out} max={2000} language={languageForPath(asStr(input?.file_path))} />
      )}
    </>
  )
}

export function WriteBody({ input, tool }: BodyProps) {
  const content = asStr(input?.content)
  if (!content) {
    const changes = parseCodexFileChanges(input)
    if (changes) return <CodexFileChangesView changes={changes} tool={tool} />
  }
  const out = tool.output
  return (
    <>
      {content && (
        <ExpandablePre
          text={content}
          max={500}
          language={languageForPath(asStr(input?.file_path))}
        />
      )}
      {out && <ResultStatusLine output={out} error={tool.error} max={200} />}
    </>
  )
}
