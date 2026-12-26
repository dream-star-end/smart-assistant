import { Crosshair } from "lucide-react";
import { createContext, memo, useContext, useMemo, type ReactNode } from "react";
import { MessageList } from "../../hooks/sharedRenderers";
import type { ChatMessage } from "../../lib/chat/model";
import { ReadOnlySystemActionsBoundary } from "../../lib/chat/ReadOnlySystemActionsBoundary";
import { projectDirectorTurns } from "../../lib/studio/directorMessages";
import { StudioIuiContext, useStudioIui } from "../../lib/studio/iuiContext";
import { directorNodeIds } from "../../lib/studio/workflowProposal";
import type { DirectorReference, DirectorTurnRecord } from "../../lib/studio/workflowTypes";
import { DirectorFileLabel } from "./StudioDirectorAttachments";
import { domainViews, viewSlot } from "../../hooks/domainViews";

const StudioProposalControls = viewSlot(async () => (await domainViews().studioCards()).StudioProposalControls);

type ReuseFile = (file: DirectorReference, sha?: string) => void;
const Attachments = createContext<(ReturnType<typeof projectDirectorTurns> & { onReuseFile?: ReuseFile }) | null>(null);
const noPermissionPrompts = () => {};

// This is the only addition to the shared timeline: verified canvas references
// and the originating turn for Studio cards. Never parse node ids out of prose.
function DirectorFrame({ message, children }: { message: ChatMessage; children: ReactNode }) {
  const data = useContext(Attachments);
  const studio = useStudioIui();
  const turn = data?.owners.get(message.id);
  const scoped = useMemo(() => studio && turn ? {
    ...studio,
    directorTurn: turn,
    actionsPending: studio.actionsPending || turn.status !== "done",
  } : studio, [studio, turn]);
  if (!studio || !data) return children;
  if (turn) {
    const ids = message.id === turn.id && turn.status === "done" && !/^~~~ui\b|^\x60{3}ui\b/m.test(message.text)
      ? directorNodeIds(turn) : [];
    return (
      <StudioIuiContext.Provider value={scoped}>
        {children}
        {ids.length > 0 && (
          <div className="oc-iui">
            <StudioProposalControls studio={studio} binding={{ ids, director: true }} />
          </div>
        )}
      </StudioIuiContext.Provider>
    );
  }
  const ids = data.targets.get(message.id);
  const files = data.files.get(message.id) ?? [];
  if (!ids?.length && !files.length) return children;
  const targets = new Set(ids);
  const nodes = studio.nodes.filter(n => targets.has(n.id));
  if (!nodes.length && !files.length) return children;
  return (
    <>
      {children}
      <div className={"mt-1 flex min-w-0 flex-wrap gap-1 " + (message.role === "user" ? "justify-end" : "")}>
        {files.map(file => {
          const sha = studio.view.assets.find(a => a.id === file.assetId)?.blobSha ?? undefined;
          return (
            <button key={file.key} type="button" title="再次引用此附件" aria-label={"再次引用 " + file.label}
              disabled={!data.onReuseFile} onClick={() => data.onReuseFile?.(file, sha)}
              className="inline-flex min-w-0 max-w-full items-center rounded-md border border-border px-1.5 py-1 text-caption hover:enabled:border-accent hover:enabled:bg-hover">
              <DirectorFileLabel auth={studio.auth} file={file} sha={sha} />
            </button>
          );
        })}
        {nodes.slice(0, 3).map(n => (
          <button
            type="button"
            key={n.id}
            className="inline-flex max-w-full items-center gap-1 rounded-full border border-border px-2 py-1 text-caption text-muted hover:bg-hover hover:text-fg"
            onClick={() => studio.focusNode(n.id)}
            title={"定位到 " + n.label}
          >
            <Crosshair size={12} className="shrink-0" /><span className="truncate">{n.label}</span>
          </button>
        ))}
        {nodes.length > 3 && studio.focusNodes && (
          <button type="button" className="text-caption text-accent" onClick={() => studio.focusNodes?.(nodes.map(n => n.id))}>
            定位全部 {nodes.length} 个
          </button>
        )}
      </div>
    </>
  );
}

export const StudioDirectorMessages = memo(function StudioDirectorMessages({ turns, streaming, scroller, follow, edit, quote, onReuseFile }: {
  onReuseFile?: ReuseFile;
  turns: readonly DirectorTurnRecord[];
  streaming: boolean;
  scroller: HTMLDivElement | null;
  follow: { current: boolean };
  edit: (message: ChatMessage) => void;
  quote: (message: ChatMessage) => void;
}) {
  const studio = useStudioIui();
  const data = useMemo(() => ({ ...projectDirectorTurns(turns), onReuseFile }), [turns, onReuseFile]);
  const cb = useMemo(() => ({ onEditResend: edit, onQuote: quote }), [edit, quote]);
  const last = turns.at(-1);
  const activity = useMemo(() => streaming && last ? {
    agentName: "导演", startedAt: Date.parse(last.createdAt) || null,
    lastFrameAt: Date.now(), hasPlated: !!last.text.trim(), hasVisibleProcess: last.steps.length > 0,
  } : null, [streaming, last]);
  return (
    <ReadOnlySystemActionsBoundary readOnly>
      <Attachments.Provider value={data}>
        <MessageList
          processDisclosure
          messageFrame={DirectorFrame}
          sessionId={"studio:" + studio?.projectId}
          messages={data.messages}
          sending={streaming}
          turnActivity={activity}
          scrollParent={scroller}
          followBottomRef={follow}
          cb={cb}
          onRespondPermission={noPermissionPrompts}
        />
      </Attachments.Provider>
    </ReadOnlySystemActionsBoundary>
  );
});
