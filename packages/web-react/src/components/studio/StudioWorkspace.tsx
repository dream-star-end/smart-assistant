// Surface switcher between the unified DAG StudioWorkflowShell and the lazy-loaded
// LegacyStudioWorkspace so workflow users do not download the full legacy storyboard bundle.

import { type MouseEvent, useEffect, useRef, useState } from "react";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { createRetryableLazy } from "../ui/retryableLazy";
import type { StudioPage, StudioRoute } from "../../lib/studio/path";
import type { ProvidersView, StudioProject, StudioProjectView } from "../../lib/studio/types";
import type { WorkflowGraphView } from "../../lib/studio/workflowTypes";
import type { AuthSession, User } from "../../lib/types";
import { StateView } from "./StateViews";
import { StudioWorkflowShell } from "./StudioWorkflowShell";
import "./StudioWorkspace.css";

const LegacyStudioWorkspace = createRetryableLazy(() =>
  import("./LegacyStudioWorkspace").then((m) => ({ default: m.LegacyStudioWorkspace })),
);

export interface StudioWorkspaceProps {
  auth: AuthSession;
  user?: User | null;
  laneReady?: boolean;
  onRefreshBalance?: () => void;
  onOpenChatSession?: (sessionId: string) => void;
  projectId: string;
  view: StudioProjectView;
  page: StudioPage;
  shot?: string;
  film?: boolean;
  providers: ProvidersView;
  navigate: (route: StudioRoute, replace?: boolean) => void;
  onBackToChat?: (event?: MouseEvent<HTMLAnchorElement>) => void;
  onEdit: () => void;
  onProject: (project: StudioProject) => void;
  onWorkflowSync?: (patch: Partial<WorkflowGraphView>) => void;
  pollDegraded?: boolean;
  pollError?: unknown;
  onRetryPoll?: () => void;
  onCycleTheme: () => void;
  dark: boolean;
  reload: () => Promise<void>;
  refresh: () => void;
}

export function StudioWorkspace(props: StudioWorkspaceProps) {
  const [surface, setSurface] = useState<"workflow" | "legacy">(() =>
    props.view.workflow !== undefined ? "workflow" : "legacy",
  );
  const userForcedLegacy = useRef(false);
  useEffect(() => {
    if (props.view.workflow !== undefined && !userForcedLegacy.current && surface === "legacy") {
      setSurface("workflow");
    }
  }, [props.view.workflow, surface]);

  if (surface === "workflow") {
    return (
      <StudioWorkflowShell
        key={props.projectId}
        auth={props.auth}
        user={props.user}
        laneReady={props.laneReady}
        onRefreshBalance={props.onRefreshBalance}
        onOpenChatSession={props.onOpenChatSession}
        projectId={props.projectId}
        view={props.view}
        page={props.page}
        film={props.film}
        providers={props.providers}
        dark={props.dark}
        onCycleTheme={props.onCycleTheme}
        navigate={props.navigate}
        onBackToChat={props.onBackToChat}
        onEdit={props.onEdit}
        onProject={props.onProject}
        onWorkflowSync={props.onWorkflowSync}
        pollDegraded={props.pollDegraded}
        pollError={props.pollError}
        onRetryPoll={props.onRetryPoll}
        reload={props.reload}
        refresh={props.refresh}
        onSwitchLegacy={() => {
          userForcedLegacy.current = true;
          setSurface("legacy");
        }}
      />
    );
  }

  return (
    <LazyBoundary fallback={<StateView kind="loading" />}>
      <LegacyStudioWorkspace
        {...props}
        onSwitchWorkflow={
          props.view.workflow !== undefined
            ? () => {
                userForcedLegacy.current = false;
                setSurface("workflow");
              }
            : undefined
        }
      />
    </LazyBoundary>
  );
}
