import {
  extractImageGenerationPath,
  findPdfPath,
  parseJsonObjectSafe,
  parseToolJson,
  scanSciIdentifier,
  stripDuplicateImageGenerationOutput,
} from '@openclaude/client-core/tool/parsers'
import { FileText, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { useDeveloperMode } from "../../../lib/developerMode";
import { diagnosticErrorText, userFacingError } from "../../../lib/userErrorView";
import { cn } from "../../../lib/utils";
import { LazyBoundary } from "../../ChunkErrorBoundary";
import { ErrorTechDetails } from "../../ErrorTechDetails";
import { SignedImg } from "../../chat/media";
import { Badge, Button, Spinner } from '../../ui'
import { createRetryableLazy } from '../../ui/retryableLazy'
import { BrowserStepCard } from '../BrowserStepCard'
import { browserStepOf } from '../browserSteps'
import { useToolCardActions } from '../context'
import { renderDelegateFanoutCard } from '../delegateFanoutCard'
import { ExpandablePre } from '../expandable'
import {
  advisorConsultStatusLabel,
  asStr,
  formatToolDuration,
  isToolInFlight,
  safeSubtaskDescription,
  shortPath,
} from '../format'
import { INLINE_SUMMARY_CLS } from '../inlineAction'
import { ReminderStatusCard, renderReminderListCard } from '../memoryReminderCards'
import { safeArtifactSrc } from '../researchCards'
import { renderSkillListCard, renderSkillSearchCard, renderSkillViewCard } from '../skillCards'
import { BashBody, TerminalBlock } from './TerminalAndSearchViews'
import {
  type BodyProps,
  FileMeta,
  KvList,
  OutputBlock,
  Pre,
  PromptBlock,
  StatusLine,
} from './sharedPrimitives'

const TaskApprovalCard = createRetryableLazy(() =>
  import('../taskApprovalCard').then((m) => ({ default: m.TaskApprovalCard })),
)

export function BrowserBody({ op, input, tool }: BodyProps & { op: string }) {
  const step = browserStepOf(tool)
  if (step && step.actions.length > 0) {
    const code =
      op === 'browser_evaluate' || op === 'browser_run_code'
        ? asStr(input?.code) || asStr(input?.function)
        : ''
    return (
      <>
        <BrowserStepCard step={step} tool={tool} />
        {code && (
          <div className="mt-2">
            <ExpandablePre text={code} max={1500} language="javascript" />
          </div>
        )}
      </>
    )
  }
  return (
    <>
      {input && <KvList obj={input} skip={['_meta']} />}
      <OutputBlock output={tool.output} />
    </>
  )
}

export function MediaBody({ input, tool }: BodyProps) {
  let prompt = ''
  if (input) {
    for (const k of [
      'prompt',
      'text',
      'lyrics',
      'first_frame_image',
      'last_frame_image',
      'subject_reference',
    ]) {
      const v = input[k]
      if (typeof v === 'string' && v) {
        prompt = v
        break
      }
    }
  }
  return (
    <>
      {prompt && <PromptBlock>{prompt}</PromptBlock>}
      {input && <KvList obj={input} skip={['prompt', 'text', 'lyrics', 'output_directory']} />}
      <OutputBlock output={tool.output} />
    </>
  )
}

export function VisionBody({ input, tool }: BodyProps) {
  const prompt = asStr(input?.prompt) || asStr(input?.question) || asStr(input?.query)
  return (
    <>
      {prompt && <PromptBlock>{prompt}</PromptBlock>}
      {input && <KvList obj={input} skip={['prompt', 'question', 'query']} />}
      <OutputBlock output={tool.output} />
    </>
  )
}

function ImageGenerationErrorBlock({ output }: { output: string | null | undefined }) {
  if (!output) return null
  const friendlyErr = userFacingError(output, '图片生成未成功，请稍后重试')
  const diagErr = diagnosticErrorText(output)
  return (
    <>
      {friendlyErr !== '生成失败' && <div className="mt-1 text-meta text-danger">{friendlyErr}</div>}
      {diagErr && diagErr !== friendlyErr && <ErrorTechDetails collapsible text={diagErr} />}
    </>
  )
}

function CodexImageGenerationBody({ input, tool }: BodyProps) {
  const prompt = asStr(input?.prompt) || asStr(input?.revisedPrompt)
  const savedPath = extractImageGenerationPath(input, tool.output)
  const failed = /^(failed|error)$/i.test(asStr(input?.status)) || !!tool.error
  const running = !tool._completed && !tool.error && !failed
  const output = stripDuplicateImageGenerationOutput(tool.output, savedPath)
  return (
    <>
      {prompt && <PromptBlock>{prompt}</PromptBlock>}
      {running && (
        <div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted">
          <Spinner size={12} className="text-accent" />
          <span>图片生成中，通常需要几十秒，请稍候…</span>
        </div>
      )}
      {failed && <StatusLine text="生成失败" error />}
      {failed && <ImageGenerationErrorBlock output={output} />}
      {!running && !failed && <StatusLine text="图片已生成" />}
      {savedPath && !failed && <FileMeta>{shortPath(savedPath)}</FileMeta>}
      {input && (
        <KvList
          obj={input}
          skip={[
            'id',
            'type',
            'status',
            'prompt',
            'revisedPrompt',
            'result',
            'savedPath',
            'path',
            'outputPath',
            'durationMs',
            'pluginId',
            '_meta',
          ]}
        />
      )}
      {!failed && <OutputBlock output={output} />}
    </>
  )
}

export function CodexBody({ type, input, tool }: BodyProps & { type: string }) {
  if (type === 'imageView') {
    const target = asStr(input?.path) || asStr(input?.url)
    const safeImg = safeArtifactSrc(target)
    return (
      <>
        {safeImg && (
          <div className="mt-1.5">
            <SignedImg
              src={safeImg}
              alt="查看的图片"
              className="max-h-56 min-h-16 min-w-16 rounded-lg border border-border/80 bg-code object-contain shadow-soft"
            />
          </div>
        )}
        {target && <FileMeta>{shortPath(target)}</FileMeta>}
        <OutputBlock output={tool.output} />
      </>
    )
  }
  if (type === 'subAgentActivity') {
    const kind = asStr(input?.kind)
    const status =
      kind === 'started'
        ? '已启动'
        : kind === 'interacted'
          ? '协作中'
          : kind === 'completed' || kind === 'finished'
            ? '已完成'
            : kind === 'failed'
              ? '失败'
              : '子代理活动'
    const agentPath = asStr(input?.agentPath)
    return (
      <>
        <StatusLine text={status} error={kind === 'failed'} />
        <div className="mt-1 text-xs text-faint">模型开启的后台协作线程,用于并行处理子任务。</div>
        {agentPath && <FileMeta>{shortPath(agentPath)}</FileMeta>}
      </>
    )
  }
  if (type === 'imageGeneration') {
    return <CodexImageGenerationBody input={input} tool={tool} />
  }
  if (type === 'contextCompaction') {
    return (
      <>
        <KvList
          obj={{
            'tokens before': input?.tokensBefore ?? input?.beforeTokens,
            'tokens after': input?.tokensAfter ?? input?.afterTokens,
            note: input?.note || input?.summary,
          }}
        />
        <OutputBlock output={tool.output} />
      </>
    )
  }
  if (type === 'enteredReviewMode' || type === 'exitedReviewMode') {
    return (
      <>
        <StatusLine text={type === 'enteredReviewMode' ? '已进入审阅模式' : '已退出审阅模式'} />
        {(input?.note || input?.summary) && (
          <PromptBlock>{asStr(input?.note) || asStr(input?.summary)}</PromptBlock>
        )}
        <OutputBlock output={tool.output} />
      </>
    )
  }
  return (
    <>
      {input && (
        <KvList
          obj={input}
          skip={[
            'id',
            'type',
            'pluginId',
            'result',
            'structuredContent',
            '_meta',
            'status',
            'durationMs',
            'appContext',
            'error',
          ]}
        />
      )}
      <OutputBlock output={tool.output} />
    </>
  )
}

function SkillWriteCard({ op, input, tool }: BodyProps & { op: string }) {
  const name = typeof input?.name === 'string' ? input.name : ''
  const description = typeof input?.description === 'string' ? input.description : ''
  const tags = Array.isArray(input?.tags)
    ? (input?.tags as unknown[]).filter((t): t is string => typeof t === 'string')
    : []
  const body = typeof input?.body === 'string' ? input.body : ''
  const rationale = typeof input?.rationale === 'string' ? input.rationale : ''
  const done = !!tool._completed && !tool.error
  return (
    <div className="flex flex-col gap-2">
      <div className="oc-surface-card flex items-start gap-2.5 rounded-lg p-3">
        <span className="oc-icon-badge oc-icon-badge-accent size-8">
          <Sparkles size={15} strokeWidth={1.75} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate font-mono text-body font-semibold text-fg">
              {name || '(未命名)'}
            </span>
            <Badge tone="accent">{op === 'skill_propose' ? '训练草稿' : '技能'}</Badge>
            {done && <Badge tone="success">{op === 'skill_propose' ? '已暂存' : '已保存'}</Badge>}
          </div>
          {description && <p className="mt-0.5 text-meta leading-snug text-muted">{description}</p>}
          {tags.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {tags.slice(0, 6).map((t) => (
                <Badge key={t} tone="neutral" size="sm">
                  {t}
                </Badge>
              ))}
            </div>
          )}
          {rationale && <p className="mt-1 text-caption text-faint">理由:{rationale}</p>}
        </div>
      </div>
      {body && (
        <details>
          <summary className={INLINE_SUMMARY_CLS}>查看技能正文</summary>
          <pre
            // biome-ignore lint/a11y/noNoninteractiveTabindex: 有 max-h 的滚动区要能聚焦,键盘才能滚(T-23)
            tabIndex={0}
            className="oc-surface-recessed mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-code px-3 py-2.5 font-mono text-caption leading-relaxed text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {body}
          </pre>
        </details>
      )}
      <OutputBlock output={tool.output} />
    </div>
  )
}

function parseAdvisorConsultData(input: BodyProps['input'], tool: BodyProps['tool']) {
  const parsed = parseJsonObjectSafe(tool.outputJson ?? tool.output)
  const advice = asStr(parsed?.advice) || asStr(parsed?.result) || ''
  const model = asStr(parsed?.model) || asStr(parsed?.advisorModel) || asStr(input?.model)
  const status = asStr(parsed?.status)
  const err = asStr(parsed?.error)
  const duration =
    typeof parsed?.durationMs === 'number'
      ? parsed.durationMs
      : typeof tool.durationMs === 'number'
        ? tool.durationMs
        : null
  const running = isToolInFlight(tool)
  const statusLabel = running ? '' : advisorConsultStatusLabel(status)
  const durationLabel = formatToolDuration(duration)
  const doneBits = [model ? `顾问 ${model}` : null, statusLabel || null, durationLabel].filter(Boolean)
  const headerText = running
    ? `顾问思考中${durationLabel ? ` · 已用时 ${durationLabel}` : ''}`
    : doneBits.length > 0
      ? doneBits.join(' · ')
      : '顾问已结束'
  return { advice, status, err, usage: parsed?.usage, running, headerText }
}

function AdvisorConsultBody({ input, tool, developerMode }: BodyProps & { developerMode: boolean }) {
  const { advice, err, usage, running, headerText } = parseAdvisorConsultData(input, tool)
  const question = asStr(input?.question)
  const concern = asStr(input?.concern)
  const friendlyErr = err ? userFacingError(err, '顾问暂时未能返回建议，请稍后重试') : ''
  const diagErr = err ? diagnosticErrorText(err) : ''
  return (
    <div className="mt-1.5 space-y-1.5 text-xs leading-relaxed text-fg">
      {question ? (
        <div>
          <div className="text-faint">问了什么</div>
          <div className="whitespace-pre-wrap text-fg">{question}</div>
        </div>
      ) : null}
      {concern ? <div className="text-muted">关注点：{concern}</div> : null}
      <div className="text-muted">{headerText}</div>
      {err ? (
        <div>
          <div className="text-danger">{friendlyErr}</div>
          {diagErr && (developerMode || diagErr !== friendlyErr) && (
            <ErrorTechDetails collapsible text={diagErr} />
          )}
        </div>
      ) : null}
      {advice ? <PromptBlock>{advice}</PromptBlock> : null}
      {!running && usage == null ? (
        <div className="text-faint">顾问用量未返回，主/顾问分项以账户用量明细为准。</div>
      ) : !running && usage != null ? (
        <KvList
          obj={typeof usage === 'object' && usage ? (usage as Record<string, unknown>) : { usage }}
        />
      ) : null}
    </div>
  )
}

function OcBashMemoryBody({ input, tool, developerMode }: BodyProps & { developerMode: boolean }) {
  const cmd = asStr(input?.command)
  const cwd = asStr(input?.cwd)
  const timeoutMs =
    typeof input?.timeout_ms === 'number' && Number.isFinite(input.timeout_ms)
      ? input.timeout_ms
      : null
  const timeoutLabel = timeoutMs
    ? `超时上限 ${formatToolDuration(timeoutMs) ?? `${Math.round(timeoutMs / 1000)} 秒`}`
    : ''
  const metaParts = [cwd ? `目录 ${shortPath(cwd)}` : '', timeoutLabel].filter(Boolean)
  if (cmd) {
    return (
      <>
        {metaParts.length > 0 && <FileMeta>{metaParts.join(' · ')}</FileMeta>}
        <BashBody input={input} tool={tool} />
      </>
    )
  }
  const actRaw = asStr(input?.action).toLowerCase() || 'wait'
  const actLabel =
    actRaw === 'kill'
      ? '终止后台命令'
      : actRaw === 'status'
        ? '查看后台命令状态'
        : '等待后台命令完成'
  if (developerMode) {
    return (
      <>
        <FileMeta>{[actLabel, ...metaParts].join(' · ')}</FileMeta>
        <TerminalBlock command="" output={tool.output ?? null} />
      </>
    )
  }
  return (
    <>
      <StatusLine
        text={tool.error ? userFacingError(tool.output ?? '', `${actLabel}未成功`) : actLabel}
        error={tool.error}
        tone={tool.error ? 'danger' : 'muted'}
      />
      {tool.output && (
        <details className="mt-2">
          <summary className={INLINE_SUMMARY_CLS}>查看终端输出</summary>
          <TerminalBlock command="" output={tool.output ?? null} />
        </details>
      )}
    </>
  )
}

export function MemoryBody({ op, input, tool }: BodyProps & { op: string }) {
  const actions = useToolCardActions();
  const [developerMode] = useDeveloperMode();
  if (op === 'skill_learn') {
    return <StatusLine text={tool.error ? '流程学习未成功' : '学习流程'} tone={tool.error ? 'danger' : 'muted'} />
  }
  if (op === 'skill_save' || op === 'skill_propose') {
    return (
      <>
        <SkillWriteCard op={op} input={input} tool={tool} />
        {actions.onOpenSkills && (
          <div className="mt-2 flex flex-wrap gap-2">
            <Button variant="ghost" size="sm" onClick={actions.onOpenSkills}>
              打开技能库
            </Button>
          </div>
        )}
      </>
    )
  }

  const btns: ReactNode[] = []
  if (['archival_add', 'archival_search', 'session_search'].includes(op) && actions.onOpenMemory) {
    btns.push(
      <Button key="mem" variant="ghost" size="sm" onClick={actions.onOpenMemory}>
        打开记忆中心
      </Button>,
    )
  }
  if (
    ['skill_list', 'skill_view', 'skill_save', 'skill_delete', 'skill_search'].includes(op) &&
    actions.onOpenSkills
  ) {
    btns.push(
      <Button key="sk" variant="ghost" size="sm" onClick={actions.onOpenSkills}>
        打开技能库
      </Button>,
    )
  }
  if (
    ['create_reminder', 'list_reminders', 'update_reminder', 'delete_reminder'].includes(op) &&
    actions.onOpenTasks
  ) {
    btns.push(
      <Button key="tk" variant="ghost" size="sm" onClick={actions.onOpenTasks}>
        查看定时任务
      </Button>,
    )
  }

  let body: ReactNode = null
  let suppressOutput = false
  if (op === 'list_reminders') {
    body = renderReminderListCard(tool.output) ?? <OutputBlock output={tool.output} />
    suppressOutput = true
  } else if (['create_reminder', 'update_reminder', 'delete_reminder'].includes(op)) {
    body = <ReminderStatusCard op={op} input={input} output={tool.output} error={!!tool.error} />
    suppressOutput = true
  } else if (op === 'skill_list') {
    const card = renderSkillListCard(tool.output)
    body = card ?? <KvList obj={input} />
    suppressOutput = !!card
  } else if (op === 'skill_search') {
    const card = renderSkillSearchCard(tool.output, asStr(input?.query))
    body = card ?? <KvList obj={input} />
    suppressOutput = !!card
  } else if (op === 'skill_view') {
    const card = renderSkillViewCard(tool.output)
    body = card ?? <KvList obj={input} />
    suppressOutput = !!card
  } else if (op === 'delegate_tasks') {
    const card = renderDelegateFanoutCard(tool.output)
    body = card ?? <KvList obj={input} />
    suppressOutput = !!card
  } else if (op === 'delegate_task' || op === 'send_to_agent') {
    const title =
      safeSubtaskDescription({ description: asStr(input?.goal) || asStr(input?.message) }) ||
      '运行子任务'
    body = <div className="mt-1.5 text-xs text-muted">{title}</div>
  } else if (op === 'present_task_approval') {
    const ticketId = asStr(input?.id) || asStr(input?.identifier)
    if (ticketId && !tool.error) {
      body = (
        <LazyBoundary fallback={<div className="mt-1.5 text-caption text-faint">加载审批卡…</div>}>
          <TaskApprovalCard id={ticketId} prompt={asStr(input?.prompt) || undefined} />
        </LazyBoundary>
      )
      suppressOutput = true
    } else {
      body = <KvList obj={input} />
    }
  } else if (op === 'consult_advisor') {
    const parsed = parseAdvisorConsultData(input, tool)
    body = <AdvisorConsultBody input={input} tool={tool} developerMode={developerMode} />
    suppressOutput = parsed.running || !!parsed.advice || !!parsed.status || !!parsed.err
  } else if (op === 'oc_bash') {
    body = <OcBashMemoryBody input={input} tool={tool} developerMode={developerMode} />
    suppressOutput = true
  } else {
    body = <KvList obj={input} />
  }

  return (
    <>
      {body}
      {!suppressOutput && <OutputBlock output={tool.output} />}
      {btns.length > 0 && <div className="mt-2 flex flex-wrap gap-2">{btns}</div>}
    </>
  )
}

const SCANSCI_SENSITIVE_OPS = new Set(['scansci_pdf_config_get', 'scansci_pdf_config_set'])

function ScanSciResults({
  results,
  onPaper,
}: {
  results: Record<string, unknown>[]
  onPaper?: (action: 'download' | 'citation', identifier: string) => void
}) {
  return (
    <div className="mt-1.5 flex flex-col gap-2">
      {results.map((r, i) => {
        const identifier = scanSciIdentifier(r)
        const authors = Array.isArray(r.authors) ? r.authors.slice(0, 3).join(', ') : asStr(r.authors)
        const parts = [
          r.year || r.publication_year,
          authors,
          r.doi || r.arxiv || r.arxiv_id,
          r.source,
        ]
          .filter(Boolean)
          .map(String)
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: static paper search result list
          <div key={i} className="oc-surface-card rounded-lg px-3 py-2.5">
            <div className="break-words text-body font-medium text-fg">
              {asStr(r.title) ||
                asStr(r.display_name) ||
                asStr(r.identifier) ||
                asStr(r.doi) ||
                '无标题论文'}
            </div>
            {parts.length > 0 && (
              <div className="mt-0.5 text-caption text-faint">{parts.join(' · ')}</div>
            )}
            {onPaper && identifier && (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button variant="ghost" size="sm" onClick={() => onPaper('download', identifier)}>
                  下载 PDF
                </Button>
                <Button variant="ghost" size="sm" onClick={() => onPaper('citation', identifier)}>
                  生成引用
                </Button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function ScanSciChecks({ checks }: { checks: Record<string, unknown> }) {
  const entries = Object.entries(checks).slice(0, 12)
  if (entries.length === 0) return null
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {entries.map(([name, info]) => {
        const status =
          info && typeof info === 'object' ? (info as Record<string, unknown>).status : info
        const ok = status === 'ok'
        return (
          <span
            key={name}
            className={cn(
              'oc-badge-craft inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption',
              ok ? 'bg-success-soft text-success' : 'bg-warning-soft text-warning',
            )}
          >
            <span className="text-faint">{name}</span>
            <strong>{status ? String(status) : '—'}</strong>
          </span>
        )
      })}
    </div>
  )
}

function PdfChip({ path }: { path: string }) {
  return (
    <div className="oc-surface-recessed mt-1.5 inline-flex items-center gap-2 rounded-md px-3 py-2 text-meta text-fg">
      <FileText size={14} strokeWidth={1.75} className="shrink-0 text-accent" />
      <span className="break-all font-mono">{shortPath(path)}</span>
    </div>
  )
}

function extractScanSciResults(data: Record<string, unknown>): Record<string, unknown>[] {
  const rawResults = data.results ?? data.items
  if (!Array.isArray(rawResults)) return []
  return rawResults
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .slice(0, 8)
}

function resolveScanSciStatus(data: Record<string, unknown>) {
  const rawError = data.success === false ? asStr(data.error) : ''
  const statusText =
    data.success === true
      ? '完成'
      : data.success === false
        ? userFacingError(rawError, '文献操作未成功')
        : asStr(data.overall) || asStr(data.status)
  const errorDiag = data.success === false && rawError ? diagnosticErrorText(rawError) : ''
  return { statusText, errorDiag }
}

export function ScanSciBody({ op, input, tool }: BodyProps & { op: string }) {
  const actions = useToolCardActions()
  if (SCANSCI_SENSITIVE_OPS.has(op)) {
    return (
      <StatusLine text="配置类工具已执行；为保护机构登录、代理、Cookie 或 Token 等敏感信息，参数与输出已隐藏。" />
    )
  }
  const promptVal = asStr(input?.identifier) || asStr(input?.query) || asStr(input?.file_path)
  const head = (
    <>
      {promptVal && <PromptBlock>{promptVal}</PromptBlock>}
      {input && <KvList obj={input} skip={['identifier', 'query', 'file_path']} />}
    </>
  )

  const data = parseToolJson(tool.output)
  if (!data) {
    return (
      <>
        {head}
        <OutputBlock output={tool.output} />
      </>
    )
  }

  const results = extractScanSciResults(data)
  if (results.length > 0 && op === 'scansci_pdf_search') {
    return (
      <>
        {head}
        <ScanSciResults results={results} onPaper={actions.onPaperAction} />
      </>
    )
  }

  const { statusText, errorDiag } = resolveScanSciStatus(data)
  const pdfPath = findPdfPath(data);
  const citation = asStr(data.citation);
  const checks =
    data.checks && typeof data.checks === "object"
      ? (data.checks as Record<string, unknown>)
      : null;

  return (
    <>
      {head}
      {results.length > 0 && <ScanSciResults results={results} onPaper={actions.onPaperAction} />}
      {statusText && <StatusLine text={statusText.slice(0, 200)} error={data.success === false} />}
      {errorDiag && errorDiag !== statusText && <ErrorTechDetails collapsible text={errorDiag} />}
      {pdfPath && <PdfChip path={pdfPath} />}
      {citation && <Pre>{citation.slice(0, 2000)}</Pre>}
      {checks ? (
        <ScanSciChecks checks={checks} />
      ) : (
        <>
          <KvList
            obj={{
              title: data.title,
              doi: data.doi,
              source: data.source,
              file: data.file || data.pdf_path || data.path,
              strategy: data.strategy,
              batch: data.batch_id,
            }}
          />
          {!pdfPath && !citation && <OutputBlock output={tool.output} max={900} />}
        </>
      )}
    </>
  )
}
