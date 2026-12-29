import {
  OUTPUT_MODE_LABELS,
  grepPatternRegex,
  isGlobPathListOutput,
  parseFilePathLines,
  parseTerminalOutputSegments,
  splitGrepLineMatches,
} from '@openclaude/client-core/tool/parsers'
import { FileText } from "lucide-react";
import { type ReactNode, useContext, useMemo, useState } from "react";
import { useDeveloperMode } from "../../../lib/developerMode";
import { diagnosticErrorText, userFacingError } from "../../../lib/userErrorView";
import { cn } from "../../../lib/utils";
import { ErrorTechDetails } from "../../ErrorTechDetails";
import { ToolBodyFullContext } from "../context";
import { ExpandControls, ExpandablePre, FULL_TEXT_CAP, useExpandableSlice } from "../expandable";
import {
  asArr,
  asStr,
  detectShellFileWrites,
  shortPath,
  stripShellWrapperForDisplay,
} from "../format";
import { INLINE_SUMMARY_CLS, InlineAction } from "../inlineAction";
import { renderReleaseJobCard } from "../releaseCards";
import { WebSearchResultsCard, researchToolCard } from "../researchCards";
import { extractShellStepIntent } from "../shellSummary";
import {
  type BodyProps,
  FileMeta,
  KvList,
  OutputBlock,
  PRE_CLS,
  Pre,
  StatusLine,
} from './sharedPrimitives'

export function TerminalBlock({ command, output }: { command: string; output: string | null }) {
  const segments = useMemo(() => parseTerminalOutputSegments(output), [output])
  const joined = useMemo(() => segments.map((s) => s.text).join(''), [segments])
  const slice = useExpandableSlice(joined, 2000)
  const nodes: ReactNode[] = []
  let remaining = slice.shown.length
  for (const seg of segments) {
    if (remaining <= 0) break
    const part = seg.text.length > remaining ? seg.text.slice(0, remaining) : seg.text
    remaining -= part.length
    nodes.push(
      seg.tone === 'stdout' ? (
        part
      ) : (
        <span key={`${seg.tone}-${nodes.length}`} className="text-danger">
          {part}
        </span>
      ),
    )
  }
  if (!command && nodes.length === 0) return null
  return (
    <>
      <Pre>
        {command && (
          <>
            <span className="select-none font-semibold text-success">$ </span>
            {command}
            {nodes.length > 0 ? '\n' : ''}
          </>
        )}
        {nodes}
        {slice.truncated ? '\n…' : null}
      </Pre>
      <ExpandControls slice={slice} />
    </>
  )
}

function resolveBashOutput(tool: BodyProps["tool"]) {
  const out = tool.output;
  const isBgPlaceholder =
    typeof out === "string" &&
    (out.startsWith("Command running in background with ID:") ||
      out.startsWith("Command was manually backgrounded by user with ID:") ||
      out.includes("was moved to the background with ID:"));
  if (out && !isBgPlaceholder) {
    return { outText: out, headTruncated: false, totalBytes: 0 };
  }
  if (tool.bashTail && typeof tool.bashTail.tail === "string") {
    return {
      outText: tool.bashTail.tail,
      headTruncated: !!tool.bashTail.truncatedHead,
      totalBytes: tool.bashTail.totalBytes ?? 0,
    };
  }
  return { outText: out ?? null, headTruncated: false, totalBytes: 0 };
}

function BashFileWriteBody({
  fileWrite,
  tool,
  outText,
  headNote,
  developerMode,
}: {
  fileWrite: NonNullable<ReturnType<typeof detectShellFileWrites>>;
  tool: BodyProps["tool"];
  outText: string | null;
  headNote: ReactNode;
  developerMode: boolean;
}) {
  const status = tool.error
    ? "写入文件未成功"
    : tool._completed
      ? `已写入 ${fileWrite.paths.length} 个文件`
      : "正在写入文件…";
  const errFriendly = tool.error && outText ? userFacingError(outText, "写入文件未成功，请稍后重试") : "";
  const errDiag = tool.error && outText ? diagnosticErrorText(outText) : "";
  return (
    <>
      <StatusLine
        text={errFriendly || status}
        error={tool.error}
        tone={tool.error || tool._completed ? undefined : "muted"}
      />
      <div
        className={cn(
          "oc-callout mt-1.5 rounded-md px-3 py-2 text-meta",
          tool.error ? "oc-callout-danger" : "oc-callout-success",
        )}
      >
        <div className={cn("font-medium", tool.error ? "text-danger" : "text-success")}>文件</div>
        <ul className="mt-1 flex flex-col gap-0.5">
          {fileWrite.paths.map((path) => (
            <li key={path} className="font-mono text-muted">
              {shortPath(path)}
            </li>
          ))}
        </ul>
      </div>
      {tool.error && errDiag && (developerMode || errDiag !== errFriendly) && (
        <ErrorTechDetails collapsible text={errDiag} />
      )}
      {developerMode ? (
        <>
          {headNote}
          <FileMeta>原始终端命令</FileMeta>
          <TerminalBlock command={fileWrite.rawCommand} output={outText} />
        </>
      ) : (
        <details className="mt-2">
          <summary className={INLINE_SUMMARY_CLS}>查看原始终端命令</summary>
          {headNote}
          <TerminalBlock command={fileWrite.rawCommand} output={outText} />
        </details>
      )}
    </>
  );
}

function BashFriendlySummaryBody({
  rawCommand,
  command,
  tool,
  outText,
  headNote,
}: {
  rawCommand: string;
  command: string;
  tool: BodyProps["tool"];
  outText: string | null;
  headNote: ReactNode;
}) {
  const intent = extractShellStepIntent(rawCommand);
  const summaryText = tool.error
    ? userFacingError(outText ?? "", "命令执行未成功")
    : tool._completed
      ? intent
        ? `已完成：${intent}`
        : "命令已执行完成"
      : intent
        ? `正在${intent}…`
        : "正在执行命令…";
  const errDiag = tool.error && outText ? diagnosticErrorText(outText) : "";
  return (
    <>
      <StatusLine
        text={summaryText}
        error={tool.error}
        tone={tool.error ? "danger" : "muted"}
      />
      {tool.error && errDiag && errDiag !== summaryText && (
        <ErrorTechDetails collapsible text={errDiag} />
      )}
      <details className="mt-2">
        <summary className={INLINE_SUMMARY_CLS}>查看终端命令与输出</summary>
        {headNote}
        <TerminalBlock command={command} output={outText} />
      </details>
    </>
  );
}

export function BashBody({ input, tool }: BodyProps) {
  const full = useContext(ToolBodyFullContext);
  const [developerMode] = useDeveloperMode();
  const rawCommand = stripShellWrapperForDisplay(asStr(input?.command));
  const command = rawCommand.slice(0, full ? FULL_TEXT_CAP : 2000);
  const ocCard = researchToolCard(command, tool);
  if (ocCard) return ocCard;
  const releaseCard = renderReleaseJobCard(command, tool);
  if (releaseCard) return releaseCard;
  const fileWrite = detectShellFileWrites(rawCommand);
  const { outText, headTruncated, totalBytes } = resolveBashOutput(tool);
  if (!command && !outText) return null;
  const headNote = headTruncated ? (
    <FileMeta>输出过长，已省略开头部分（共 {totalBytes.toLocaleString()} 字节）</FileMeta>
  ) : null;
  if (fileWrite) {
    return (
      <BashFileWriteBody
        fileWrite={fileWrite}
        tool={tool}
        outText={outText}
        headNote={headNote}
        developerMode={developerMode}
      />
    );
  }
  if (!developerMode) {
    return (
      <BashFriendlySummaryBody
        rawCommand={rawCommand}
        command={command}
        tool={tool}
        outText={outText}
        headNote={headNote}
      />
    );
  }
  return (
    <>
      {headNote}
      <TerminalBlock command={command} output={outText} />
    </>
  );
}

function renderGrepLine(line: string, re: RegExp): ReactNode {
  const segments = splitGrepLineMatches(line, re)
  if (segments.length === 1 && !segments[0]!.matched) return line
  return segments.map((seg, idx) =>
    seg.matched ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: static regex match partition within line
      <mark key={idx} className="rounded-sm bg-warning-soft px-0.5 text-fg">
        {seg.text}
      </mark>
    ) : (
      seg.text
    ),
  )
}

export function GrepOutput({ text, pattern }: { text: string; pattern: string }) {
  const slice = useExpandableSlice(text, 2000)
  const re = useMemo(() => grepPatternRegex(pattern), [pattern])
  return (
    <>
      <pre className={PRE_CLS}>
        {re
          ? slice.shown.split('\n').map((line, i) => (
              <span key={`${i}-${line.slice(0, 16)}`}>
                {i > 0 ? '\n' : null}
                {renderGrepLine(line, re)}
              </span>
            ))
          : slice.shown}
        {slice.truncated ? '\n…' : null}
      </pre>
      <ExpandControls slice={slice} />
    </>
  )
}

export function FileList({ text }: { text: string }) {
  const [showAll, setShowAll] = useState(false)
  const files = useMemo(() => parseFilePathLines(text), [text])
  if (files.length === 0) return null
  const limit = showAll ? files.length : 30
  return (
    <div className="mt-1.5">
      <ul className="flex flex-col gap-0.5">
        {files.slice(0, limit).map((f) => (
          <li
            key={f}
            className="flex items-center gap-1.5 rounded-xs px-1.5 py-0.5 font-mono text-meta text-muted transition-colors hover:bg-hover/60"
          >
            <FileText
              size={12}
              strokeWidth={1.75}
              className="shrink-0 text-faint"
              aria-hidden="true"
            />
            <span className="min-w-0 break-all">{shortPath(f)}</span>
          </li>
        ))}
      </ul>
      {files.length > limit && (
        <InlineAction className="mt-1" onClick={() => setShowAll(true)}>
          展开全部（共 {files.length.toLocaleString()} 个文件）
        </InlineAction>
      )}
    </div>
  )
}

export function GrepBody({ input, tool }: BodyProps) {
  const parts: string[] = []
  if (input?.path) parts.push(shortPath(input.path))
  if (input?.glob) parts.push(`文件匹配 ${asStr(input.glob)}`)
  const mode = asStr(input?.output_mode)
  if (mode) parts.push(OUTPUT_MODE_LABELS[mode] ?? mode.replace(/_/g, ' '))
  const out = tool.output
  const filesMode = mode === 'files_with_matches'
  return (
    <>
      {parts.length > 0 && <FileMeta>{parts.join(' · ')}</FileMeta>}
      {out &&
        (filesMode ? (
          <FileList text={out} />
        ) : (
          <GrepOutput text={out} pattern={asStr(input?.pattern)} />
        ))}
    </>
  )
}

export function GlobBody({ input, tool }: BodyProps) {
  const out = tool.output
  const isPathList = isGlobPathListOutput(out)
  return (
    <>
      {input?.path && <FileMeta>{shortPath(input.path)}</FileMeta>}
      {out && (isPathList ? <FileList text={out} /> : <ExpandablePre text={out} max={2000} />)}
    </>
  )
}

export function TodoWriteBody({ input, tool }: BodyProps) {
  const todos = asArr(input?.todos).filter(
    (t): t is Record<string, unknown> => !!t && typeof t === 'object',
  )
  if (todos.length === 0) return <OutputBlock output={tool.output} />
  return (
    <div className="mt-1.5 flex flex-col gap-1">
      {todos.map((t, i) => {
        const status = asStr(t.status) || "pending";
        const mark = status === "completed" ? "✓" : status === "in_progress" ? "◐" : "○";
        const statusSrLabel =
          status === "completed" ? "已完成：" : status === "in_progress" ? "进行中：" : "待开始：";
        const text =
          status === "in_progress" && t.activeForm ? asStr(t.activeForm) : asStr(t.content);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: ordered todo snapshot
          <div key={i} className="flex items-start gap-2 text-body">
            <span
              aria-hidden="true"
              className={cn(
                "mt-px shrink-0",
                status === "completed"
                  ? "text-success"
                  : status === "in_progress"
                    ? "text-accent"
                    : "text-faint",
              )}
            >
              {mark}
            </span>
            <span className="sr-only">{statusSrLabel}</span>
            <span
              className={cn(
                "min-w-0 break-words",
                status === "completed" ? "text-faint line-through" : "text-fg",
              )}
            >
              {text}
            </span>
          </div>
        );
      })}
    </div>
  )
}

export function WebFetchBody({ input, tool }: BodyProps) {
  return (
    <>
      {input && <KvList obj={{ url: input.url, prompt: input.prompt }} />}
      <OutputBlock output={tool.output} />
    </>
  )
}

export function WebSearchBody({ input, tool }: BodyProps) {
  const card = tool.error ? null : WebSearchResultsCard({ tool })
  return (
    <>
      {input && (
        <KvList
          obj={{
            query: input.query,
            results: input.results,
            allowed_domains: input.allowed_domains,
            blocked_domains: input.blocked_domains,
          }}
        />
      )}
      {card ?? <OutputBlock output={tool.output} />}
    </>
  )
}
