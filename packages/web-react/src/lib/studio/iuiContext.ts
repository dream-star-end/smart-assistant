// OCV5-1378 React context letting Studio Intelligent UI cards directly manipulate the live
// workflow canvas, nodes, takes, assets, and run state. Outside Studio (or in readOnly views),
// hooks return null and Studio IUI blocks cleanly degrade to preview + Markdown copy.

import { createContext, useContext } from "react";
import type { AuthSession } from "../types";
import type { ProvidersView, StudioProjectView } from "./types";
import type { DirectorTurnRecord, WorkflowEdge, WorkflowNode, WorkflowNodeKind } from "./workflowTypes";

export interface StudioWorkflowPatchPayload {
  replace?: boolean;
  /** Opaque provenance of the original proposal, before a user edits its prompts. */
  proposalKey?: string;
  nodes: Array<{
    refId?: string;
    id?: string;
    kind: WorkflowNodeKind;
    label: string;
    position?: { x: number; y: number };
    config?: Record<string, unknown>;
  }>;
  edges: Array<{
    sourceRef?: string;
    sourceNodeId?: string;
    sourcePort: string;
    targetRef?: string;
    targetNodeId?: string;
    targetPort: string;
  }>;
}

export interface StudioStoryboardExpandShot {
  no: string;
  title?: string;
  shotType?: string;
  line: string;
  prompt: string;
  duration?: number;
  imageModel?: string;
  videoModel?: string;
}

export interface StudioAssetBindPayload {
  targetNodeId?: string;
  targetPort?: string;
  kind: "image" | "audio" | "voice" | "music" | "character";
  id: string;
  name: string;
  blobSha?: string;
  voiceId?: string;
  providerId?: string;
  trackId?: string;
}

export interface StudioIuiActions {
  auth: AuthSession;
  projectId: string;
  view: StudioProjectView;
  providers?: ProvidersView;
  nodes: readonly WorkflowNode[];
  edges: readonly WorkflowEdge[];
  /** Highlight & pan the workflow canvas to a specific node. */
  focusNode: (nodeId: string) => void;
  focusNodes?: (nodeIds: string[]) => void;
  /** Only inside the director response that owns a card, never supplied by model JSON. */
  directorTurn?: DirectorTurnRecord;
  actionsPending?: boolean;
  /** Apply a proposed workflow node/edge patch directly onto the live canvas. */
  applyWorkflowPatch: (patch: StudioWorkflowPatchPayload) => Promise<{ nodeIds: string[] }>;
  /** Update a node's config parameters and optionally trigger execution immediately. */
  updateNodeParams: (nodeId: string, configPatch: Record<string, unknown>, runAfter?: boolean) => Promise<void>;
  /** Trigger node execution ('single' | 'downstream' | 'dirty'). */
  runNodes: (mode: "single" | "downstream" | "dirty", nodeIds?: string[]) => Promise<void>;
  /** Adopt a candidate take on a node and propagate downstream stale markers. */
  selectTake: (nodeId: string, takeId: string) => Promise<void>;
  /** Expand an editable storyboard shotlist directly into a wired multi-shot workflow on canvas. */
  expandStoryboardToWorkflow: (input: {
    title?: string;
    aspect?: string;
    shots: StudioStoryboardExpandShot[];
    proposalKey?: string;
  }) => Promise<{ nodeIds: string[] }>;
  /** Bind or drop an asset/voice/music item onto a target node or as a new source node. */
  bindAsset: (payload: StudioAssetBindPayload) => Promise<void>;
}

export const StudioIuiContext = createContext<StudioIuiActions | null>(null);

export function useStudioIui(): StudioIuiActions | null {
  return useContext(StudioIuiContext);
}
