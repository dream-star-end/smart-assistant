import { humanizeStatusOutput, kvKeyLabel } from "@openclaude/client-core/tool/parsers";
import type { ReactNode } from "react";
import { useDeveloperMode } from "../../../lib/developerMode";
import { diagnosticErrorText, userFacingError } from "../../../lib/userErrorView";
import { cn } from "../../../lib/utils";
import { ErrorTechDetails } from "../../ErrorTechDetails";
import { ExpandablePre } from "../expandable";
import { type ToolLike, clampStr, formatValue } from "../format";

export type Input = Record<string, unknown> | null
export type BodyProps = { input: Input; tool: ToolLike }

export const PRE_CLS =
  'oc-surface-recessed mt-1.5 whitespace-pre-wrap break-words rounded-md bg-code px-3 py-2.5 font-mono text-meta leading-relaxed text-fg'

export function Pre({ children, className }: { children: ReactNode; className?: string }) {
  return <pre className={cn(PRE_CLS, className)}>{children}</pre>
}

export function FileMeta({ children }: { children: ReactNode }) {
  return <div className="mt-1.5 font-mono text-caption text-faint tabular-nums">{children}</div>
}

export type StatusTone = 'success' | 'danger' | 'muted'

export function StatusLine({
  text,
  error,
  tone,
}: {
  text: string
  error?: boolean
  tone?: StatusTone
}) {
  if (!text) return null
  const resolved: StatusTone = tone ?? (error ? 'danger' : 'success')
  return (
    <div
      className={cn(
        'mt-1.5 text-meta font-medium',
        resolved === 'danger'
          ? 'text-danger'
          : resolved === 'muted'
            ? 'text-muted'
            : 'text-success',
      )}
    >
      {text}
    </div>
  )
}

export function ResultStatusLine({
  output,
  error,
  max,
  fallback = "操作未成功",
}: {
  output: string;
  error?: boolean;
  max: number;
  fallback?: string;
}) {
  const [developerMode] = useDeveloperMode();
  if (error) {
    const friendly = userFacingError(output, fallback).slice(0, max);
    const diag = diagnosticErrorText(output);
    const showTech = Boolean(diag) && (developerMode || diag !== friendly);
    return (
      <>
        <StatusLine text={friendly} error />
        {showTech && <ErrorTechDetails collapsible text={diag} />}
      </>
    );
  }
  const { text, known } = humanizeStatusOutput(output);
  return <StatusLine text={text.slice(0, max)} tone={known ? "success" : "muted"} />;
}

function kvValueText(v: unknown): string {
  if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v)) {
    return v.toLocaleString()
  }
  return formatValue(v)
}

export function PromptBlock({ children }: { children: ReactNode }) {
  return (
    <div className="oc-surface-recessed mt-1.5 whitespace-pre-wrap break-words rounded-md px-3 py-2 text-body leading-relaxed text-fg">
      {children}
    </div>
  )
}

export function KvList({
  obj,
  skip,
  maxValueLen = 240,
}: {
  obj: Input
  skip?: string[]
  maxValueLen?: number
}) {
  if (!obj || typeof obj !== 'object') return null
  const skipSet = new Set(skip ?? [])
  const rows = Object.entries(obj).filter(([k, v]) => !skipSet.has(k) && v != null && v !== '')
  if (rows.length === 0) return null
  return (
    <div className="mt-1.5 flex flex-col gap-1.5 text-meta">
      {rows.map(([k, v]) => (
        <div key={k} className="flex items-baseline gap-2.5">
          <span className="min-w-14 shrink-0 text-caption font-medium text-faint">
            {kvKeyLabel(k)}
          </span>
          <span className="min-w-0 break-words font-mono text-muted">
            {clampStr(kvValueText(v), maxValueLen)}
          </span>
        </div>
      ))}
    </div>
  )
}

export function OutputBlock({ output, max = 1500 }: { output?: string | null; max?: number }) {
  if (!output) return null
  let text = String(output)
  let language: string | null = null
  if (text.length < 4000 && /^\s*[[{]/.test(text)) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2)
      language = 'json'
    } catch {
      /* keep raw */
    }
  }
  return <ExpandablePre text={text} max={max} language={language} />
}
