import { AlertTriangle, BookOpen, Check, ChevronDown, Copy, Download, Eye, EyeOff, Globe, Loader2, Lock, Maximize2, PanelRight, Play, RotateCcw } from "lucide-react";
import { type Dispatch, type MutableRefObject, type SetStateAction, useId, useRef, useState, useSyncExternalStore } from "react";
import { nativeDownload } from "../../lib/chat/download";
import { cn } from "../../lib/utils";
import { dispatchOpenInWorkbench } from "../../lib/workbenchOpen";
import { LazyBoundary } from "../ChunkErrorBoundary";
import {
  getLiveBrowserHandbackFor,
  getLiveBrowserHandbackVersion,
  getLiveBrowserHandoffPhaseFor,
  hasLiveBrowserHandbackHandler,
  notifyLiveBrowserHandoffPhase,
  requestLiveBrowserHandback,
  subscribeLiveBrowserHandback,
} from "../../lib/chat/inspectorState";
import { useMediaSigner } from "../../hooks/useSignedMedia";
import { chatInteractionUnavailableText, useArtifactInspect, useChatInteraction } from "../../lib/chat/tool/context";
import { useConfirm, useToast } from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
import { BodyMarkdown, Frame, Inline, Skeleton, useCopiedFlag } from "./shell";
import { interpolateRunbookCommand, v2ToMarkdown } from "./v2Markdown";
import type { BrowserHandoffSpec, CitationsSpec, DeliverablesSpec, GovernanceApprovalSpec, RunbookSpec } from "./v2Schema";
import "./browserHandoff.css";

type BlockProps<S> = { spec: S; notes: string[]; streaming: boolean; readOnly?: boolean; nested?: boolean };

function SmallCopy({ getText, label, idle }: { getText: () => string; label: string; idle: string }) {
  const [done, flash] = useCopiedFlag();
  const toast = useToast();
  return (
    <button
      type="button"
      className="oc-iui-text-btn"
      aria-label={done ? `已复制${label}` : `复制${label}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(getText());
          flash();
        } catch {
          toast("复制失败，请手动选中文本复制", "error");
        }
      }}
    >
      {done ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
      {done ? "已复制" : idle}
    </button>
  );
}

const BATCH_DOWNLOAD_DELAY_MS = 250;

// ── 10. Deliverables 工作台 ──────────────────────────────────────────────

function DeliverableItemRow({
  item: it,
  open,
  streaming,
  onTogglePreview,
  onDownload,
}: {
  item: DeliverablesSpec["items"][number];
  open: boolean;
  streaming: boolean;
  onTogglePreview: () => void;
  onDownload: () => void;
}) {
  const info = [it.size, it.meta, it.desc].filter(Boolean).join(" · ");
  return (
    <li className="oc-iui-deliv-item">
      <span className={cn("oc-iui-file-ext", `is-${it.ext}`)}>{it.ext.toUpperCase()}</span>
      <div className="min-w-0 flex-1">
        <div className="oc-iui-deliv-name" title={it.name}>
          {it.name}
        </div>
        {info && <div className="oc-iui-deliv-meta">{info}</div>}
      </div>
      <div className="oc-iui-deliv-actions">
        {it.path && !streaming && (
          <button
            type="button"
            className="oc-iui-text-btn"
            data-testid="deliverable-open-workbench"
            onClick={() =>
              dispatchOpenInWorkbench({
                path: it.path,
                title: it.name,
                tab: "outputs",
              })
            }
          >
            <PanelRight size={13} aria-hidden />
            工作台预览
          </button>
        )}
        {it.preview && (
          <button
            type="button"
            className="oc-iui-text-btn"
            aria-expanded={open}
            disabled={streaming}
            onClick={onTogglePreview}
          >
            {open ? <EyeOff size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
            {open ? "收起速览" : "速览"}
          </button>
        )}
        {it.path && <SmallCopy getText={() => it.path!} label={`路径 ${it.name}`} idle="路径" />}
        {it.path && (
          <button type="button" className="oc-iui-text-btn" disabled={streaming} onClick={onDownload}>
            <Download size={13} aria-hidden />
            下载
          </button>
        )}
      </div>
    </li>
  );
}

export function DeliverablesBlock({ spec, notes, streaming, readOnly, nested }: BlockProps<DeliverablesSpec>) {
  const { resolve, authKey } = useMediaSigner();
  const [previewIdx, setPreviewIdx] = useState<number | null>(() => {
    const first = spec.items.findIndex((x) => !!x.preview);
    return first >= 0 && spec.items.length <= 4 ? first : null;
  });
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [downloadingAll, setDownloadingAll] = useState(false);
  const downloadable = spec.items.filter((x) => !!x.path);

  const downloadItem = async (item: DeliverablesSpec["items"][number]) => {
    if (!item.path) return;
    setStatusMsg(null);
    if (/^https:\/\//i.test(item.path)) {
      nativeDownload(item.path, item.name);
      return;
    }
    const url = await resolve(item.path);
    if (url) nativeDownload(url, item.name);
    else {
      setStatusMsg(
        readOnly || authKey == null
          ? "当前预览或只读模式暂不支持下载该文件，请登录后在正式会话中下载"
          : "文件下载链接暂不可用或已过期，请刷新页面或重新生成后再试",
      );
    }
  };

  const downloadAll = async () => {
    if (downloadingAll) return;
    setDownloadingAll(true);
    try {
      for (let i = 0; i < downloadable.length; i += 1) {
        if (i > 0) await new Promise((r) => window.setTimeout(r, BATCH_DOWNLOAD_DELAY_MS));
        await downloadItem(downloadable[i]!);
      }
    } finally {
      setDownloadingAll(false);
    }
  };

  const activePreview = previewIdx !== null ? spec.items[previewIdx] : undefined;
  return (
    <Frame
      kind="deliverables"
      title={spec.title ?? "交付物工作台"}
      subtitle={spec.subtitle ?? `共 ${spec.items.length} 个文件`}
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() => v2ToMarkdown(spec)}
      actions={
        downloadable.length >= 2 && !streaming ? (
          <button
            type="button"
            className="oc-iui-btn is-primary"
            disabled={downloadingAll}
            onClick={() => void downloadAll()}
          >
            {downloadingAll ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Download size={14} aria-hidden />}
            {downloadingAll ? "正在下载…" : `下载全部 (${downloadable.length})`}
          </button>
        ) : undefined
      }
    >
      <ul className="oc-iui-deliv-list" aria-label="交付文件列表">
        {spec.items.map((it, i) => {
          const open = previewIdx === i && !!it.preview;
          return (
            <DeliverableItemRow
              key={`${i}:${it.name}`}
              item={it}
              open={open}
              streaming={streaming}
              onTogglePreview={() => setPreviewIdx(open ? null : i)}
              onDownload={() => void downloadItem(it)}
            />
          );
        })}
      </ul>
      {activePreview?.preview && (
        <div className="oc-iui-deliv-preview">
          <div className="oc-iui-deliv-preview-head">
            <span>页内速览：{activePreview.name}</span>
            <SmallCopy getText={() => activePreview.preview ?? ""} label="预览内容" idle="复制" />
          </div>
          {activePreview.ext === "md" ? (
            <BodyMarkdown text={activePreview.preview} />
          ) : (
            <pre className="oc-iui-deliv-pre">{activePreview.preview}</pre>
          )}
        </div>
      )}
      {statusMsg && <p className="oc-iui-deliv-status">{statusMsg}</p>}
    </Frame>
  );
}

// ── 11. Citations 科研文献卡 ─────────────────────────────────────────────

function defaultGbt(it: CitationsSpec["items"][number]): string {
  return `[${it.id}] ${it.title}${it.meta ? `. ${it.meta}` : ""}${it.url ? `. ${it.url}` : ""}.`;
}

function defaultBibtex(it: CitationsSpec["items"][number]): string {
  const key = `ref${it.id.replace(/[^A-Za-z0-9]/g, "") || "1"}`;
  return `@article{${key},\n  title={${it.title}}${it.meta ? `,\n  note={${it.meta}}` : ""}${it.url ? `,\n  url={${it.url}}` : ""}\n}`;
}

export function CitationsBlock({ spec, notes, streaming, readOnly, nested }: BlockProps<CitationsSpec>) {
  const { sendUserText, busy } = useChatInteraction();
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set(spec.items.length <= 3 ? [0] : []));
  const canAsk = !readOnly && !streaming && !!sendUserText;

  const toggle = (i: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  return (
    <Frame kind="citations" title={spec.title ?? "文献精读卡"} subtitle={spec.subtitle} notes={notes} streaming={streaming} nested={nested} copyText={() => v2ToMarkdown(spec)}>
      <ul className="oc-iui-cite-list" aria-label="文献列表">
        {spec.items.map((it, i) => {
          const open = expanded.has(i);
          return (
            <li key={`${it.id}:${i}`} className="oc-iui-cite-item">
              <div className="oc-iui-cite-head">
                <div className="min-w-0 flex-1">
                  <div className="oc-iui-cite-title">
                    <span className="oc-iui-cite-num">[{it.id}]</span>
                    {it.url ? (
                      <a href={it.url} target="_blank" rel="noreferrer">
                        <Inline text={it.title} />
                      </a>
                    ) : (
                      <Inline text={it.title} />
                    )}
                  </div>
                  {it.meta && <div className="oc-iui-cite-meta">{it.meta}</div>}
                </div>
                {it.tags.length > 0 && (
                  <div className="oc-iui-cite-tags">
                    {it.tags.map((t) => (
                      <span key={t} className="oc-iui-chip">
                        {t}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              {it.conclusion && (
                <p className="oc-iui-cite-conclusion">
                  <strong>核心结论</strong> <Inline text={it.conclusion} />
                </p>
              )}
              {open && it.abstract && <p className="oc-iui-cite-abstract">{it.abstract}</p>}
              <div className="oc-iui-cite-actions">
                {it.abstract && (
                  <button type="button" className="oc-iui-text-btn" aria-expanded={open} onClick={() => toggle(i)}>
                    <ChevronDown size={13} aria-hidden className={cn("transition-transform", open && "rotate-180")} />
                    {open ? "收起摘要" : "展开摘要"}
                  </button>
                )}
                <SmallCopy getText={() => it.gbt ?? defaultGbt(it)} label={`[${it.id}] GB/T 7714`} idle="复制 GB/T 7714" />
                <SmallCopy getText={() => it.bibtex ?? defaultBibtex(it)} label={`[${it.id}] BibTeX`} idle="复制 BibTeX" />
                {canAsk && (
                  <button
                    type="button"
                    className="oc-iui-text-btn"
                    disabled={!!busy}
                    onClick={() => sendUserText(`请帮我精读文献 [${it.id}]《${it.title}》，梳理核心方法、实验结论与局限。`)}
                  >
                    <BookOpen size={13} aria-hidden />
                    让助手精读
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </Frame>
  );
}

// ── 12. Runbook 参数化命令流卡 ──────────────────────────────────────────

const RUNBOOK_VAR_RE = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function extractRunbookVarKeys(command: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of command.matchAll(RUNBOOK_VAR_RE)) {
    const k = m[1] ?? m[2];
    if (k && !seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

function renderRunbookCommand(cmd: string, values: Record<string, string>) {
  const parts = cmd.split(/(\{\{[A-Za-z_][A-Za-z0-9_]*\}\}|\$\{[A-Za-z_][A-Za-z0-9_]*\})/g);
  return parts.map((p, idx) => {
    const m = /^\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}$|^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(p);
    if (!m) return p;
    const k = (m[1] ?? m[2])!;
    return (
      <mark key={`${idx}:${k}`} className="oc-iui-var-hl">
        {values[k] ? values[k] : p}
      </mark>
    );
  });
}

function RunbookVarsGroup({
  vars,
  values,
  missingVars,
  streaming,
  varInputRefs,
  onChangeVar,
}: {
  vars: RunbookSpec["vars"];
  values: Record<string, string>;
  missingVars: Set<string>;
  streaming: boolean;
  varInputRefs: MutableRefObject<Record<string, HTMLInputElement | null>>;
  onChangeVar: (id: string, nextVal: string) => void;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: div avoids fieldset default UA border and min-content layout
    <div className="oc-iui-runbook-vars" role="group" aria-label="参数变量">
      {vars.map((v) => {
        const isMissing = missingVars.has(v.id);
        return (
          <label key={v.id} className="oc-iui-runbook-var">
            <span>{v.label}</span>
            <input
              ref={(el) => {
                varInputRefs.current[v.id] = el;
              }}
              type="text"
              value={values[v.id] ?? ""}
              placeholder={v.placeholder ?? v.id}
              disabled={streaming}
              aria-invalid={isMissing || undefined}
              className={cn(isMissing && "!border-danger ring-1 ring-danger/40")}
              onChange={(e) => onChangeVar(v.id, e.target.value)}
            />
          </label>
        );
      })}
    </div>
  );
}

function RunbookStepItem({
  step: st,
  index: i,
  stState,
  values,
  streaming,
  canRun,
  busy,
  onRun,
}: {
  step: RunbookSpec["steps"][number];
  index: number;
  stState: "running" | "sent" | undefined;
  values: Record<string, string>;
  streaming: boolean;
  canRun: boolean;
  busy: boolean;
  onRun: () => void;
}) {
  const isStepBusy = stState === "running";
  const isStepSent = stState === "sent";
  return (
    <li className={cn("oc-iui-runbook-step", st.danger && "is-danger")}>
      <div className="oc-iui-runbook-step-head">
        <span className="oc-iui-step-num" aria-hidden>
          {i + 1}
        </span>
        <span className="oc-iui-runbook-step-title">{st.title}</span>
        {st.danger && (
          <span className="oc-iui-runbook-danger">
            <AlertTriangle size={12} aria-hidden />
            变更操作
          </span>
        )}
        {!streaming && <SmallCopy getText={() => interpolateRunbookCommand(st.command, values)} label={`第 ${i + 1} 步命令`} idle="复制" />}
        {canRun && (
          <button
            type="button"
            className="oc-iui-text-btn"
            data-testid={`runbook-run-step-${i}`}
            disabled={busy || isStepBusy || isStepSent}
            onClick={onRun}
          >
            {isStepBusy ? (
              <Loader2 size={12} className="animate-spin" aria-hidden />
            ) : isStepSent ? (
              <Check size={12} aria-hidden />
            ) : (
              <Play size={12} aria-hidden />
            )}
            {isStepBusy ? "发送中…" : isStepSent ? "已发送" : "执行"}
          </button>
        )}
      </div>
      {st.detail && <p className="oc-iui-runbook-detail">{st.detail}</p>}
      <pre className="oc-iui-cmd-pre">
        <code>{renderRunbookCommand(st.command, values)}</code>
      </pre>
    </li>
  );
}

function RunbookFrameActions({
  dirty,
  steps,
  values,
  onReset,
}: {
  dirty: boolean;
  steps: RunbookSpec["steps"];
  values: Record<string, string>;
  onReset: () => void;
}) {
  return (
    <>
      {dirty && (
        <button type="button" className="oc-iui-text-btn" onClick={onReset}>
          <RotateCcw size={13} aria-hidden />
          还原变量
        </button>
      )}
      {steps.length >= 2 && (
        <SmallCopy
          getText={() => steps.map((s) => `# ${s.title}\n${interpolateRunbookCommand(s.command, values)}`).join("\n\n")}
          label="全部命令"
          idle="复制全部"
        />
      )}
    </>
  );
}

function useRunbookExecution(
  spec: RunbookSpec,
  values: Record<string, string>,
  varInputRefs: MutableRefObject<Record<string, HTMLInputElement | null>>,
  setMissingVars: Dispatch<SetStateAction<Set<string>>>,
  setValidationError: Dispatch<SetStateAction<string | null>>,
) {
  const { sendUserText } = useChatInteraction();
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const [stepStates, setStepStates] = useState<Record<number, "running" | "sent">>({});
  const inFlightStepsRef = useRef<Set<number>>(new Set());
  const varLabelMap = new Map(spec.vars.map((v) => [v.id, v.label]));

  const clearStepState = (index: number) =>
    setStepStates((prev) => {
      const next = { ...prev };
      delete next[index];
      return next;
    });

  const handleRunStep = async (index: number, st: RunbookSpec["steps"][number]) => {
    if (!sendUserText || inFlightStepsRef.current.has(index)) return;
    const missing = extractRunbookVarKeys(st.command).filter((k) => !(values[k] ?? "").trim());
    if (missing.length > 0) {
      setMissingVars(new Set(missing));
      setValidationError(`请先填写变量「${missing.map((k) => varLabelMap.get(k) ?? k).join("、")}」后再执行`);
      missing.map((k) => varInputRefs.current[k]).find(Boolean)?.focus();
      return;
    }
    setMissingVars(new Set());
    setValidationError(null);

    const cmd = interpolateRunbookCommand(st.command, values);
    if (st.danger) {
      const choice = await confirm({
        title: `确认执行变更操作「${st.title}」？`,
        danger: true,
        confirmText: "确认执行",
        cancelText: "取消",
        body: (
          <div>
            <p>该步骤标记为变更操作，确认后将发送以下命令给助手执行：</p>
            <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-code p-2.5 font-mono text-caption text-fg whitespace-pre-wrap break-all">
              {cmd}
            </pre>
          </div>
        ),
      });
      if (choice !== true) return;
    }

    if (inFlightStepsRef.current.has(index)) return;
    inFlightStepsRef.current.add(index);
    setStepStates((prev) => ({ ...prev, [index]: "running" }));
    try {
      const result = await Promise.resolve(sendUserText(`请执行操作步骤「${st.title}」：\n\`\`\`bash\n${cmd}\n\`\`\``));
      if (result === false) {
        toast("发送执行指令失败，请重试", "error");
        clearStepState(index);
        return;
      }
      setStepStates((prev) => ({ ...prev, [index]: "sent" }));
    } catch {
      toast("发送执行指令失败，请重试", "error");
      clearStepState(index);
    } finally {
      inFlightStepsRef.current.delete(index);
    }
  };

  return { stepStates, setStepStates, handleRunStep, confirmEl };
}

export function RunbookBlock({ spec, notes, streaming, readOnly, nested }: BlockProps<RunbookSpec>) {
  const { sendUserText, busy } = useChatInteraction();
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(spec.vars.map((v) => [v.id, v.value])));
  const [missingVars, setMissingVars] = useState<Set<string>>(() => new Set());
  const [validationError, setValidationError] = useState<string | null>(null);
  const varInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const { stepStates, setStepStates, handleRunStep, confirmEl } = useRunbookExecution(
    spec,
    values,
    varInputRefs,
    setMissingVars,
    setValidationError,
  );

  const dirty = spec.vars.some((v) => values[v.id] !== v.value);
  const canRun = !readOnly && !streaming && !!sendUserText;

  const handleChangeVar = (id: string, nextVal: string) => {
    setValues((s) => ({ ...s, [id]: nextVal }));
    setStepStates({});
    if (nextVal.trim() && missingVars.has(id)) {
      setMissingVars((prev) => {
        const next = new Set(prev);
        next.delete(id);
        if (next.size === 0) setValidationError(null);
        return next;
      });
    }
  };

  return (
    <>
      <Frame
        kind="runbook"
        title={spec.title ?? "操作命令流"}
        subtitle={spec.subtitle ?? (spec.vars.length ? "修改变量后下方命令实时同步替换" : undefined)}
        notes={notes}
        streaming={streaming}
        nested={nested}
        copyText={() => v2ToMarkdown(spec, values)}
        actions={
          !streaming ? (
            <RunbookFrameActions
              dirty={dirty}
              steps={spec.steps}
              values={values}
              onReset={() => {
                setValues(Object.fromEntries(spec.vars.map((v) => [v.id, v.value])));
                setMissingVars(new Set());
                setValidationError(null);
                setStepStates({});
              }}
            />
          ) : undefined
        }
      >
        {spec.vars.length > 0 && (
          <RunbookVarsGroup
            vars={spec.vars}
            values={values}
            missingVars={missingVars}
            streaming={streaming}
            varInputRefs={varInputRefs}
            onChangeVar={handleChangeVar}
          />
        )}
        {validationError && (
          <p role="alert" className="mx-4 mb-2 rounded-md border oc-callout-danger px-2.5 py-1.5 text-caption text-danger">
            {validationError}
          </p>
        )}
        <ol className="oc-iui-runbook-steps">
          {spec.steps.map((st, i) => (
            <RunbookStepItem
              key={`${i}:${st.title}`}
              step={st}
              index={i}
              stState={stepStates[i]}
              values={values}
              streaming={streaming}
              canRun={canRun}
              busy={!!busy}
              onRun={() => void handleRunStep(i, st)}
            />
          ))}
        </ol>
      </Frame>
      {confirmEl}
    </>
  );
}

// ── 13. BrowserHandoff 云端浏览器人工接管卡（OCV5-816） ────────────────────────

function parseHandoffUrl(url: string): { isHttps: boolean; host: string; path: string } {
  try {
    const u = new URL(url);
    return {
      isHttps: u.protocol === "https:",
      host: u.host,
      path: u.pathname === "/" ? "" : u.pathname,
    };
  } catch {
    return { isHttps: url.startsWith("https://"), host: url, path: "" };
  }
}

export function BrowserHandoffBlock({ spec, notes, streaming, readOnly, nested }: BlockProps<BrowserHandoffSpec>) {
  const { openLiveBrowser } = useArtifactInspect();
  const { sendUserText, busy, reason, sessionId } = useChatInteraction();
  const toast = useToast();
  const [sent, setSent] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const instanceId = useId();
  const handoffId = spec.decisionId || `bh:${instanceId}`;
  useSyncExternalStore(
    subscribeLiveBrowserHandback,
    getLiveBrowserHandbackVersion,
    getLiveBrowserHandbackVersion,
  );
  const matchedHandback = getLiveBrowserHandbackFor(sessionId ?? null, handoffId);
  const matchedPhase = getLiveBrowserHandoffPhaseFor(sessionId ?? null, handoffId);

  const parsedUrl = spec.url ? parseHandoffUrl(spec.url) : null;
  const handedBack = Boolean(matchedHandback && matchedHandback.completed !== false);
  const effectiveSent = sent || Boolean(matchedHandback?.autoSent);

  // Secondary button auto-sends immediately: strictly send transparent user-visible copy,
  // never an unshown model-authored prompt. Custom `continue_prompt` is only prefilled into
  // Composer on browser handback so the user can review/edit before sending.
  const visibleContinueMessage = parsedUrl
    ? `我已完成 ${parsedUrl.host} 的浏览器操作，请继续。`
    : "我已完成云端浏览器操作，请继续。";
  const handbackDraft = spec.continue_prompt ?? visibleContinueMessage;
  const activePhase = matchedPhase?.phase;
  const canTakeover = !readOnly && !streaming && Boolean(openLiveBrowser) && !continuing;
  const canContinue = !readOnly && !streaming && Boolean(sendUserText) && !busy && !effectiveSent && !continuing &&
    (!activePhase || (activePhase === "active" && hasLiveBrowserHandbackHandler()));
  const handleContinue = async () => {
    if (!canContinue || !sendUserText) return;
    setContinuing(true);
    try {
      const result = await requestLiveBrowserHandback({
        sessionId: sessionId ?? null, handoffId, continueMessage: visibleContinueMessage,
      });
      if (result.handled || result.failed || result.blocked) return;
      // Never bypass a pending or orphaned lease. Only an untouched/released card can send directly.
      if (activePhase || getLiveBrowserHandoffPhaseFor(sessionId, handoffId)) {
        toast("请在浏览器中核对接管状态", "info");
        return;
      }
      if (await sendUserText(visibleContinueMessage) !== false) setSent(true);
      else toast("消息未受理，请重试", "error");
    } catch {
      toast("未确认消息是否送达，请查看对话。", "error");
    } finally {
      setContinuing(false);
    }
  };

  return (
    <Frame
      kind="browser_handoff"
      title={spec.title ?? "需要你接管云端浏览器"}
      subtitle={spec.subtitle ?? "云端浏览器与助手共享同一会话与登录态，完成验证后即可无缝交还"}
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() => v2ToMarkdown(spec)}
    >
      <div className="oc-iui-bh" data-testid="iui-browser-handoff" data-completed={handedBack ? "true" : "false"}>
        {handedBack && (
          <div
            className="inline-flex w-fit items-center gap-1.5 rounded-full bg-success-soft px-2.5 py-0.5 text-caption font-medium text-success"
            data-testid="iui-browser-handoff-completed"
          >
            <Check size={12} aria-hidden />
            已完成接管
          </div>
        )}
        {parsedUrl && (
          <div className="oc-iui-bh-url" title={parsedUrl.host + parsedUrl.path}>
            <span className="oc-iui-bh-url-icon" aria-hidden>
              {parsedUrl.isHttps ? <Lock size={13} /> : <Globe size={13} />}
            </span>
            <span className="oc-iui-bh-url-text">
              <span className="oc-iui-bh-url-host">{parsedUrl.host}</span>
              {parsedUrl.path}
            </span>
          </div>
        )}
        <p className="oc-iui-bh-reason">
          <Inline text={spec.reason ?? "当前页面需要人工完成登录、二次验证或确认操作。点击下方按钮将为你放大云端浏览器并开启直接操控。"} />
        </p>
        <div className="oc-iui-bh-actions">
          <button
            type="button"
            className="oc-iui-btn is-primary"
            disabled={!canTakeover}
            data-testid="iui-browser-handoff-open"
            onClick={() => {
              if (!canTakeover) return;
              setSent(false);
              notifyLiveBrowserHandoffPhase({
                sessionId: sessionId ?? null,
                handoffId,
                phase: "opening",
              });
              openLiveBrowser?.({
                takeover: true,
                expand: true,
                url: spec.url,
                continuePrompt: handbackDraft,
                handoffId,
                ...(spec.resume_when ? { resumeWhen: spec.resume_when } : {}),
              });
            }}
          >
            <Maximize2 size={14} aria-hidden />
            {handedBack ? "再次接管浏览器" : (spec.action_label ?? "放大并接管浏览器")}
          </button>
          <button
            type="button"
            className="oc-iui-btn"
            disabled={!canContinue}
            data-testid="iui-browser-handoff-continue"
            onClick={() => void handleContinue()}
          >
            <Check size={14} aria-hidden />
            {effectiveSent ? "已通知助手继续" : continuing ? "正在交还并继续…" : (spec.continue_label ?? "交还并继续")}
          </button>
        </div>
        {handedBack ? (
          <output className="oc-iui-bh-note block">
            {effectiveSent
              ? "已完成接管并已通知助手继续任务。"
              : "已完成接管并交还浏览器控制权；如需继续任务请点击上方按钮。"}
          </output>
        ) : matchedHandback?.completed === false && !effectiveSent ? (
          <output className="oc-iui-bh-note block">已交还浏览器，未通知助手继续。</output>
        ) : activePhase && !effectiveSent ? (
          <output className="oc-iui-bh-note block" data-phase={activePhase}>
            {activePhase === "active"
              ? "实时浏览器已就绪，完成操作后可在此处或浏览器顶栏点击「交还并继续」。"
              : activePhase === "blocked"
                ? matchedPhase?.reason || "助手正在执行浏览器步骤，稍候即可在右侧接管操作。"
                : activePhase === "error"
                  ? `${matchedPhase?.reason ? `${matchedPhase.reason}，` : "打开实时浏览器失败，"}请在浏览器中核对状态后重试。`
                  : "正在为你打开实时浏览器…"}
          </output>
        ) : null}
        {!readOnly && !streaming && !openLiveBrowser && (
          <p className="oc-iui-bh-note">{chatInteractionUnavailableText(reason)}</p>
        )}
      </div>
    </Frame>
  );
}

const LazyGovernanceApprovalBlock = createRetryableLazy(() => import("./GovernanceApprovalBlock"));

export function GovernanceApprovalSlot({ spec, notes, streaming, readOnly, nested }: BlockProps<GovernanceApprovalSpec>) {
  const { sendUserText, busy } = useChatInteraction();
  return (
    <LazyBoundary fallback={<Skeleton kind="governance_approval" />}>
      <LazyGovernanceApprovalBlock
        spec={spec}
        notes={notes}
        streaming={streaming}
        readOnly={readOnly}
        nested={nested}
        sendUserText={sendUserText}
        chatBusy={busy}
      />
    </LazyBoundary>
  );
}
