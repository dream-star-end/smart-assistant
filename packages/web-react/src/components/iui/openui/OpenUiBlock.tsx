import { Renderer } from "@openuidev/react-lang";
import { OpenUiSession } from "../../../lib/chat/openUiSession";
import { memo, useCallback, useContext, useState } from "react";
import { BlockBoundary } from "../BlockBoundary";
import { library, ResetContext } from "./library";
import { localProgram } from "./program";
import "../range.css";

function Unavailable() {
  return <div className="text-meta text-muted" data-openui-fallback="">交互视图暂不可用，请参考正文。</div>;
}

// OpenUI owns one reactive store per mounted block. Preserve it on appends only;
// a replacement answer or explicit reset must get a fresh store.
function LocalView({ source, live, blockId }: { source: string; live: boolean; blockId?: string }) {
  const session = useContext(OpenUiSession);
  const [revision, setRevision] = useState({ source, id: 0 });
  const [failed, setFailed] = useState(false);
  if (source !== revision.source) {
    setRevision({ source, id: revision.id + Number(!source.startsWith(revision.source)) });
    if (failed) setFailed(false);
  }
  const reset = useCallback(() => {
    if (blockId) session?.reset(blockId);
    setRevision((r) => ({ ...r, id: r.id + 1 }));
  }, [session, blockId]);
  const [initial] = useState(() => blockId ? session?.read(blockId, source) : undefined);
  if (failed) return <Unavailable />;
  return (
    <ResetContext.Provider value={reset}>
      <div className="oc-oui oc-surface-card @container my-3 min-w-0 max-w-full rounded-xl p-4 text-body text-fg wrap-anywhere [&_div]:min-w-0 [&_span]:min-w-0" data-iui="openui">
        <Renderer library={library} key={revision.id} response={source} isStreaming={live}
          initialState={revision.id === 0 ? initial : undefined}
          onStateUpdate={(values) => { if (blockId) session?.save(blockId, source, values); }}
          toolProvider={null} publishObservability={false}
          onParseResult={(result) => { if (!live && !result?.root) setFailed(true); }}
          onError={(errors) => { if (!live && errors.some((error) => error.severity !== "warning")) setFailed(true); }} />
      </div>
    </ResetContext.Provider>
  );
}

export default memo(function OpenUiBlock({ code, live = false, blockId }: { code: string; live?: boolean; blockId?: string }) {
  const program = localProgram(code, live, library.components);
  if (program.kind === "pending") return <div aria-busy="true" className="text-meta text-muted">正在生成交互视图…</div>;
  if (program.kind !== "ready") return <Unavailable />;
  return (
    <BlockBoundary resetKey={program.source} fallback={<Unavailable />}>
      <LocalView key={blockId} blockId={blockId} source={program.source} live={live} />
    </BlockBoundary>
  );
});
