/**
 * 工具卡展开体的二级分派门面（OCV5-1185 P2-2A）：
 * - 零 DOM 纯解析器已下沉至 `@openclaude/client-core/tool/parsers`；
 * - 重型子视图已拆分至 `./views/{sharedPrimitives,DiffAndEditViews,TerminalAndSearchViews,McpAndCodexViews}.tsx`；
 * - 本文件保持 `ToolBody` 及原有渲染不变量与选择器 100% 兼容。
 */
import { shortBackgroundTaskId } from "@openclaude/client-core/tool/parsers";
import { parseSearchExtraToolsResult, searchExtraToolsQuery } from "../../lib/chat/extraTool";
import { formatLiveActivityAction, mappedLiveActivityLabel } from "../../lib/chat/liveActivityLabel";
import { useDeveloperMode } from "../../lib/developerMode";
import { diagnosticErrorText, userFacingError } from "../../lib/userErrorView";
import { ErrorTechDetails } from "../ErrorTechDetails";
import { Badge } from "../ui";
import {
  type ToolLike,
  clampStr,
  isInternalSubtaskInput,
  isOpaqueArgToolName,
  parseCodexTypeName,
  safeSubtaskDescription,
} from "./format";
import { INLINE_SUMMARY_CLS } from "./inlineAction";
import { renderMcpResourcesCard } from './mcpResourceCards'
import { parseMcpName } from './meta'
import { EditBody, ReadBody, WriteBody } from './views/DiffAndEditViews'
import {
  BrowserBody,
  CodexBody,
  MediaBody,
  MemoryBody,
  ScanSciBody,
  VisionBody,
} from './views/McpAndCodexViews'
import {
  BashBody,
  GlobBody,
  GrepBody,
  TodoWriteBody,
  WebFetchBody,
  WebSearchBody,
} from './views/TerminalAndSearchViews'
import { type BodyProps, FileMeta, type Input, KvList, OutputBlock, StatusLine } from "./views/sharedPrimitives";

export {
  parseCodexFileChanges,
  parseOcBashOutputStreams,
  parseUnifiedDiffLines,
} from '@openclaude/client-core/tool/parsers'

function TaskBody({ input, tool, name }: BodyProps & { name?: string }) {
  const desc = safeSubtaskDescription(input)
  const waiting = name === 'TaskOutput' || !!shortBackgroundTaskId(input)
  const title = desc || (waiting ? '等待后台命令' : '运行子任务')
  const hasOutput = typeof tool.output === 'string' && tool.output.trim().length > 0
  return (
    <>
      {(!hasOutput || !desc) && <div className="mt-1.5 text-xs text-muted">{title}</div>}
      <OutputBlock output={tool.output} />
    </>
  )
}

function shortToolName(name: string): string {
  const mcp = parseMcpName(name)
  return mcp ? `${mcp.server}: ${mcp.op}` : name
}

function SearchExtraToolsBody({ input, tool }: BodyProps) {
  const query = searchExtraToolsQuery(input)
  const parsed = parseSearchExtraToolsResult(tool.output)
  return (
    <>
      {query && (
        <div className="mt-1.5 text-xs text-muted">
          查找 <span className="font-mono text-fg">{clampStr(query, 120)}</span>
        </div>
      )}
      {parsed ? (
        parsed.none ? (
          <FileMeta>未找到匹配的工具</FileMeta>
        ) : (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {parsed.found.map((name) => (
              <Badge key={name} tone="neutral" className="font-mono">
                {shortToolName(name)}
              </Badge>
            ))}
          </div>
        )
      ) : (
        <OutputBlock output={tool.output} />
      )}
    </>
  )
}

function describeGenericTool(name: string, input: Input): { hideArgs: boolean; summary: string } {
  const mapped = mappedLiveActivityLabel(name);
  const hideArgs = !!mapped || isOpaqueArgToolName(name) || isInternalSubtaskInput(input);
  const isSubtask = isInternalSubtaskInput(input) || /^(task|agent)$/i.test(name);
  const summary = isSubtask
    ? safeSubtaskDescription(input) || "运行子任务"
    : mapped || formatLiveActivityAction(name) || "执行操作";
  return { hideArgs, summary };
}

function buildUserGenericView(
  input: Input,
  tool: ToolLike,
  hideArgs: boolean,
  summary: string,
) {
  const rawOut = typeof tool.output === "string" ? tool.output.trim() : "";
  const looksJson = rawOut.startsWith("{") || rawOut.startsWith("[");
  const hasInputFields =
    !hideArgs && !!input && typeof input === "object" && Object.keys(input).length > 0;
  const statusText = tool.error
    ? userFacingError(rawOut, `${summary}未成功`)
    : tool._completed
      ? `已完成：${summary}`
      : `正在${summary}…`;
  const errDiag = tool.error && rawOut ? diagnosticErrorText(rawOut) : "";
  const showDirectOutput = !tool.error && !!rawOut && !looksJson && !hasInputFields;
  const showDetails = hasInputFields || (!!rawOut && !tool.error);
  return { statusText, errDiag, hasInputFields, showDirectOutput, showDetails };
}

function UserGenericBody({
  input,
  tool,
  hideArgs,
  summary,
}: BodyProps & { hideArgs: boolean; summary: string }) {
  const { statusText, errDiag, hasInputFields, showDirectOutput, showDetails } =
    buildUserGenericView(input, tool, hideArgs, summary);
  const showErrDiag = Boolean(tool.error && errDiag && errDiag !== statusText);
  return (
    <>
      <StatusLine text={statusText} error={tool.error} tone={tool.error ? "danger" : "muted"} />
      {showErrDiag && <ErrorTechDetails collapsible text={errDiag} />}
      {showDirectOutput ? (
        <OutputBlock output={tool.output} />
      ) : showDetails ? (
        <details className="mt-2">
          <summary className={INLINE_SUMMARY_CLS}>查看原始参数与输出</summary>
          {hasInputFields && <KvList obj={input} />}
          <OutputBlock output={tool.output} />
        </details>
      ) : null}
    </>
  );
}

function GenericBody({ name, input, tool }: BodyProps & { name: string }) {
  const [developerMode] = useDeveloperMode();
  const { hideArgs, summary } = describeGenericTool(name, input);

  if (!developerMode) {
    return <UserGenericBody input={input} tool={tool} hideArgs={hideArgs} summary={summary} />;
  }

  return (
    <>
      {hideArgs ? (
        <div className="mt-1.5 text-xs text-muted">{summary}</div>
      ) : (
        input && typeof input === "object" && <KvList obj={input} />
      )}
      <OutputBlock output={tool.output} />
    </>
  );
}

export function ToolBody({ name, input, tool }: { name: string; input: Input; tool: ToolLike }) {
  switch (name) {
    case 'Bash':
      return <BashBody input={input} tool={tool} />
    case 'Edit':
      return <EditBody input={input} tool={tool} />
    case 'Read':
      return <ReadBody input={input} tool={tool} />
    case 'Write':
      return <WriteBody input={input} tool={tool} />
    case 'Grep':
      return <GrepBody input={input} tool={tool} />
    case 'Glob':
      return <GlobBody input={input} tool={tool} />
    case 'TodoWrite':
      return <TodoWriteBody input={input} tool={tool} />
    case 'WebFetch':
      return <WebFetchBody input={input} tool={tool} />
    case 'WebSearch':
      return <WebSearchBody input={input} tool={tool} />
    case 'SearchExtraTools':
      return <SearchExtraToolsBody input={input} tool={tool} />
    case 'Task':
    case 'Agent':
    case 'TaskOutput':
    case 'TaskStop':
      return <TaskBody name={name} input={input} tool={tool} />
  }
  const codexType = parseCodexTypeName(name)
  if (codexType) return <CodexBody type={codexType} input={input} tool={tool} />
  const mcp = parseMcpName(name)
  if (mcp) {
    if (mcp.server === 'browser') return <BrowserBody op={mcp.op} input={input} tool={tool} />
    if (mcp.server === 'minimax-media') return <MediaBody input={input} tool={tool} />
    if (mcp.server === 'minimax-vision' || mcp.server === 'openclaude-vision') {
      return <VisionBody input={input} tool={tool} />
    }
    if (mcp.server === 'openclaude-memory') {
      return <MemoryBody op={mcp.op} input={input} tool={tool} />
    }
    if (mcp.server === 'scansci-pdf') return <ScanSciBody op={mcp.op} input={input} tool={tool} />
    if (mcp.server === 'codex') {
      const card = renderMcpResourcesCard(tool.output)
      if (card) return card
    }
  }
  return <GenericBody name={name} input={input} tool={tool} />
}
