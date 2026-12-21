import { Renderer } from "@openuidev/react-lang";
import { memo, useCallback, useContext, useState, useSyncExternalStore } from "react";
import { appUpdate } from "../../../lib/appUpdate";
import { continuesProgram, OpenUiSession } from "../../../lib/chat/openUiSession";
import { BlockBoundary } from "../BlockBoundary";
import { DeferredContext, library, ResetContext } from "./library";
import { createMeasuredCompiler, type LocalFrame } from "./program";
import { stateDiff } from "./designPlan";
import "../range.css";

function Unavailable() {
  const outdated = useSyncExternalStore(appUpdate.subscribe, () => appUpdate.getPillVisible() || appUpdate.getBannerVisible(), () => false);
  return (
    <div className="text-meta text-muted" data-openui-fallback="">
      {outdated ? "当前页面有新版。请先保存输入，再刷新页面查看交互，无需重发消息。" : "交互视图暂不可用，请参考正文。"}
    </div>
  );
}

type ViewProps = { elapsed: number; source: string; frame: LocalFrame; live: boolean; blockId?: string };
const settled: string[] = [];

function hasEdits(frame: LocalFrame, values?: Record<string, unknown>) {
  return !!values && Object.keys(frame.slots).some((id) =>
    Object.hasOwn(values, id) && values[id] !== frame.slots[id]);
}

// One store per answer, remounted only on reset or a non-append replacement.
function Panel({ source, frame, live, blockId, reset, elapsed }: ViewProps & { reset: () => void }) {
  const session = useContext(OpenUiSession);
  const [initial, setInitial] = useState(() => blockId ? session?.read(blockId, source) : undefined);
  const [edited, setEdited] = useState(() => hasEdits(frame, initial));
  const [failed, setFailed] = useState(false);
  if (failed || frame.version !== 1) return <Unavailable />;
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

export default memo(function OpenUiBlock({ code, live = false, blockId }: { code: string; live?: boolean; blockId?: string }) {
  const [compile] = useState(() => createMeasuredCompiler(library.components));
  const { program, elapsed } = compile(code, live);
  if (program.kind === "pending") return <div aria-busy="true" className="text-meta text-muted">正在生成交互视图…</div>;
  if (program.kind !== "ready") return <Unavailable />;
  return (
    <BlockBoundary resetKey={program.source} fallback={<Unavailable />}>
      <LocalView key={blockId} elapsed={elapsed} blockId={blockId} source={program.source} frame={program.frame} live={live} />
    </BlockBoundary>
  );
});
