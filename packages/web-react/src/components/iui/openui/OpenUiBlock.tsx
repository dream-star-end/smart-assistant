import { Renderer } from "@openuidev/react-lang";
import { AlertTriangle, RefreshCw, RotateCcw } from "lucide-react";
import { memo, useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { appUpdate } from "../../../lib/appUpdate";
import { continuesProgram, OpenUiSession } from "../../../lib/chat/openUiSession";
import { useDeveloperMode } from "../../../lib/developerMode";
import { BlockBoundary } from "../BlockBoundary";
import { DeferredContext, library, ResetContext } from "./library";
import { createRetryableLazy } from "../../ui/retryableLazy";
import { LazyBoundary } from "../../ChunkErrorBoundary";
import { createMeasuredCompiler, localProgram, type LocalFrame } from "./program";
import { stateDiff } from "./designPlan";
import { StaticSnapshotCard } from "./StaticSnapshotCard";
import "../range.css";

const Tools = createRetryableLazy(() => import("./studio/StudioTools").then(m => ({ default: m.StudioTools })));

// limit-registered: web.openui.max_fallback_preview_chars
const MAX_FALLBACK_PREVIEW_CHARS = 4096;

function OpenUiPendingSkeleton() {
  return (
    <output
      aria-busy="true"
      aria-label="正在生成交互视图"
      data-openui-pending=""
      className="oc-surface-card my-3 flex min-h-[136px] flex-col justify-between gap-3 rounded-xl p-4"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="h-4 w-32 animate-pulse rounded-md bg-muted/20 motion-reduce:animate-none" />
        <span className="h-5 w-16 animate-pulse rounded-full bg-muted/15 motion-reduce:animate-none" />
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <span className="h-10 animate-pulse rounded-lg bg-muted/15 motion-reduce:animate-none" />
        <span className="h-10 animate-pulse rounded-lg bg-muted/15 motion-reduce:animate-none" />
      </div>
      <div className="text-meta text-muted">正在生成交互视图…</div>
    </output>
  );
}

function Unavailable({ code, onRetry }: { code?: string; onRetry?: () => void }) {
  const [developerMode] = useDeveloperMode();
  const outdated = useSyncExternalStore(
    appUpdate.subscribe,
    () => appUpdate.getPillVisible() || appUpdate.getBannerVisible(),
    () => false,
  );
  const [showSource, setShowSource] = useState(() => developerMode);
  const trimmed = code?.trim() ?? "";
  const preview =
    trimmed.length > MAX_FALLBACK_PREVIEW_CHARS
      ? `${trimmed.slice(0, MAX_FALLBACK_PREVIEW_CHARS)}\n…`
      : trimmed;
  return (
    <output
      className="oc-surface-card my-3 block rounded-xl border border-border px-4 py-3 text-meta text-muted"
      data-openui-fallback=""
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <AlertTriangle size={15} strokeWidth={1.75} className="shrink-0 text-warning" aria-hidden="true" />
          <span className="min-w-0">
            {outdated
              ? "当前页面有新版。请先保存输入，再刷新页面查看交互，无需重发消息。"
              : "交互视图暂不可用，请参考正文。"}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {outdated && (
            <button
              type="button"
              className="oc-btn-tactile inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-caption font-medium text-accent-strong hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              onClick={() => window.location.reload()}
            >
              <RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />
              立即刷新
            </button>
          )}
          {onRetry && !outdated && (
            <button
              type="button"
              className="oc-btn-tactile inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-caption font-medium text-accent-strong hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              onClick={onRetry}
            >
              <RotateCcw size={12} strokeWidth={1.75} aria-hidden="true" />
              重试
            </button>
          )}
          {trimmed && (
            <button
              type="button"
              className="cursor-pointer text-caption text-faint underline-offset-2 hover:text-muted hover:underline focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              aria-expanded={showSource}
              onClick={() => setShowSource((open) => !open)}
            >
              {showSource ? "收起原始代码" : "查看原始代码"}
            </button>
          )}
        </div>
      </div>
      {showSource && preview && (
        <pre className="mt-2 max-h-60 overflow-auto rounded-lg border border-border bg-surface p-2.5 font-mono text-caption whitespace-pre-wrap text-fg">
          <code>{preview}</code>
        </pre>
      )}
    </output>
  );
}

type ViewProps = { elapsed: number; source: string; frame: LocalFrame; live: boolean; blockId?: string; snapshot?: { current: Record<string, unknown> } };
const settled: string[] = [];

function hasEdits(frame: LocalFrame, values?: Record<string, unknown>) {
  return !!values && Object.keys(frame.slots).some((id) =>
    Object.hasOwn(values, id) && values[id] !== frame.slots[id]);
}

// One store per answer, remounted only on reset or a non-append replacement.
function Panel({ source, frame, live, blockId, reset, elapsed, snapshot }: ViewProps & { reset: () => void }) {
  const session = useContext(OpenUiSession);
  const [initial, setInitial] = useState(() => blockId ? session?.read(blockId, source) : undefined);
  const seed = useRef(initial);
  useLayoutEffect(() => {
    if (snapshot) snapshot.current = seed.current ?? {};
  }, [snapshot]);
  const [edited, setEdited] = useState(() => hasEdits(frame, initial));
  const [failed, setFailed] = useState(false);
  if (failed || frame.version !== 1) return <Unavailable code={source} onRetry={reset} />;
  const waiting = live && frame.missing.length > 0;
  return (
    <ResetContext.Provider value={reset}>
      <div className="oc-oui oc-surface-card @container my-3 min-w-0 max-w-full rounded-xl p-4 text-body text-fg wrap-anywhere [&_div]:min-w-0 [&_span]:min-w-0"
        data-iui="openui" data-frame-version={frame.version} data-compile-ms={elapsed} aria-busy={waiting}>
        <DeferredContext.Provider value={frame.deferred.length ? frame.deferred : settled}>
          <Renderer library={library} response={source} isStreaming={live}
            initialState={initial}
            onStateUpdate={(values) => {
              // Hydration is a seed, not a controlled value. Don't replay it over
              // the next user edit when a late declaration initializes the SDK.
              if (initial) setInitial(undefined);
              const edits = stateDiff(frame.slots, values);
              if (snapshot) snapshot.current = edits;
              const changed = Object.keys(edits).length > 0;
              setEdited(changed);
              if (blockId && session) {
                if (changed) session.save(blockId, source, edits);
                else session.reset(blockId);
              }
            }}
            toolProvider={null} publishObservability={false}
            onParseResult={(result) => { if (!live && !result?.root) setFailed(true); }}
            onError={(errors) => { if (!live && errors.some((error) => error.severity !== "warning")) setFailed(true); }} />
        </DeferredContext.Provider>
        {waiting && <div className="text-meta text-muted">正在补全视图…</div>}
        {!live && edited && !frame.capabilities.includes("ResetButton") && (
          <button type="button" className="min-h-11 cursor-pointer text-meta text-accent-strong" onClick={reset}>恢复默认值</button>
        )}
      </div>
    </ResetContext.Provider>
  );
}

// Ignore token-level updates until a complete, checked statement is available.
const LocalView = memo(function LocalView(props: ViewProps) {
  const session = useContext(OpenUiSession);
  const { source, blockId } = props;
  const [revision, setRevision] = useState({ source, id: 0 });
  if (source !== revision.source) {
    setRevision({ source, id: revision.id + Number(!continuesProgram(revision.source, source)) });
  }
  const reset = useCallback(() => {
    if (blockId) session?.reset(blockId);
    setRevision((r) => ({ ...r, id: r.id + 1 }));
  }, [session, blockId]);
  return <Panel key={revision.id} {...props} reset={reset} />;
});

function editable(source: string) {
  const result = localProgram(source, false, library.components);
  if (result.kind !== "ready" || result.frame.capabilities.includes("MediaCanvas")) return;
  return result;
}

// Keep the editor outside the replaceable renderer. Even a rejected rendering
// can be undone. Local revisions never overwrite canonical transcript state.
function StudioView(props: ViewProps & { onRetry: () => void }) {
  const [draft, apply] = useState<ReturnType<typeof editable>>();
  const snapshot = useRef<Record<string, unknown>>({});
  const source = draft?.source ?? props.source;
  return <>
    <BlockBoundary resetKey={source} fallback={<Unavailable code={source} onRetry={props.onRetry} />}>
      <LocalView key={source} {...props} source={source} frame={draft?.frame ?? props.frame}
        blockId={draft ? undefined : props.blockId} snapshot={snapshot} />
    </BlockBoundary>
    <LazyBoundary fallback={null}>
      <Tools original={props.source} source={source} values={() => snapshot.current}
        validate={text => !!editable(text)} apply={text => apply(editable(text))} />
    </LazyBoundary>
  </>;
}

function InteractiveOpenUiBlock({ code, live = false, blockId }: { code: string; live?: boolean; blockId?: string }) {
  const [compile] = useState(() => createMeasuredCompiler(library.components));
  const [retryCount, setRetryCount] = useState(0);
  const handleRetry = useCallback(() => setRetryCount((n) => n + 1), []);
  const { program, elapsed } = compile(code, live);
  if (program.kind === "pending") return <OpenUiPendingSkeleton />;
  if (program.kind !== "ready") return <Unavailable code={code} onRetry={handleRetry} />;
  if (!live && !program.frame.capabilities.includes("MediaCanvas") &&
      program.frame.capabilities.some(c => ["Cinema", "Lab", "VisualSheet", "Scene3D", "DragDiagram", "Timeline"].includes(c))) {
    return <StudioView key={JSON.stringify([blockId, program.source, retryCount])} blockId={blockId}
      elapsed={elapsed} source={program.source} frame={program.frame} live={false} onRetry={handleRetry} />;
  }
  return (
    <BlockBoundary resetKey={`${program.source}:${retryCount}`} fallback={<Unavailable code={program.source} onRetry={handleRetry} />}>
      <LocalView key={`${blockId ?? ""}:${retryCount}`} elapsed={elapsed} blockId={blockId} source={program.source} frame={program.frame} live={live} />
    </BlockBoundary>
  );
}

export default memo(function OpenUiBlock({
  code,
  live = false,
  blockId,
  readOnly = false,
}: {
  code: string;
  live?: boolean;
  blockId?: string;
  readOnly?: boolean;
}) {
  if (readOnly) return <StaticSnapshotCard code={code} />;
  return <InteractiveOpenUiBlock code={code} live={live} blockId={blockId} />;
});
