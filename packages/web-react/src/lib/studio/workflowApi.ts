// OCV5-1378 Typed HTTP + real-time SSE client for Media Studio DAG workflow & live director stream.

import { fetchWithExecutionGuard } from '../api/browserTransport'
import { assertAuthResponseCurrent, bearerHeaders, callWithRefresh } from "../api";
import type { AuthSession } from "../types";
import type { StudioTake } from "./types";
import { STUDIO_API, StudioApiError } from "./api";
import type {
  DirectorReference,
  DirectorSseEvent,
  DirectorTurnRecord,
  WorkflowEdge,
  WorkflowGraphPatch,
  WorkflowGraphView,
  WorkflowNode,
  WorkflowTemplate,
  WorkflowTimeline,
} from "./workflowTypes";

async function wfCall<T>(auth: AuthSession, path: string, init?: RequestInit): Promise<T> {
  const response = await callWithRefresh(auth, (token) =>
    fetchWithExecutionGuard(`${STUDIO_API}${path}`, {
      ...init,
      credentials: "include",
      headers: { ...bearerHeaders(token, init?.body !== undefined), ...init?.headers },
    }),
  );
  assertAuthResponseCurrent(response);
  const value = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  assertAuthResponseCurrent(response);
  if (!response.ok) {
    const err = (value.error ?? {}) as { code?: string; message?: string };
    throw new StudioApiError(
      response.status,
      typeof err.code === "string" ? err.code : `HTTP_${response.status}`,
      typeof err.message === "string" ? err.message : `HTTP ${response.status}`,
    );
  }
  return value as T;
}

export const studioWorkflowApi = {
  getWorkflow: (auth: AuthSession, projectId: string) =>
    wfCall<WorkflowGraphView>(auth, `/projects/${encodeURIComponent(projectId)}/workflow`),

  patchWorkflow: (auth: AuthSession, projectId: string, patch: WorkflowGraphPatch) =>
    wfCall<{
      nodes: WorkflowNode[];
      edges: WorkflowEdge[];
      timeline: WorkflowTimeline;
      staleNodeIds: string[];
    }>(auth, `/projects/${encodeURIComponent(projectId)}/workflow`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  runWorkflow: (
    auth: AuthSession,
    projectId: string,
    input: { mode: "single" | "downstream" | "dirty"; nodeId?: string; nodeIds?: string[]; restrictToNodeIds?: boolean },
  ) =>
    wfCall<{ runId: string; queuedNodeIds: string[]; waitingNodeIds?: string[]; immediateNodeIds: string[] }>(
      auth,
      `/projects/${encodeURIComponent(projectId)}/workflow/run`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    ),

  nodeTakes: (auth: AuthSession, projectId: string, nodeId: string, before?: string, signal?: AbortSignal) =>
    wfCall<{ takes: StudioTake[]; next: string | null }>(
      auth,
      `/projects/${encodeURIComponent(projectId)}/workflow/nodes/${encodeURIComponent(nodeId)}/takes` +
        (before ? "?before=" + encodeURIComponent(before) : ""),
      { signal },
    ),

  selectNodeTake: (auth: AuthSession, projectId: string, nodeId: string, takeId: string) =>
    wfCall<{ node: WorkflowNode; staleNodeIds: string[] }>(
      auth,
      `/projects/${encodeURIComponent(projectId)}/workflow/nodes/${encodeURIComponent(nodeId)}/select-take`,
      {
        method: "POST",
        body: JSON.stringify({ takeId }),
      },
    ),

  applyTemplate: (auth: AuthSession, projectId: string, templateId: string, replace = true) =>
    wfCall<{ nodes: WorkflowNode[]; edges: WorkflowEdge[] }>(
      auth,
      `/projects/${encodeURIComponent(projectId)}/workflow/apply-template`,
      {
        method: "POST",
        body: JSON.stringify({ templateId, replace }),
      },
    ),

  listTemplates: (auth: AuthSession) =>
    wfCall<{ builtins: WorkflowTemplate[]; mine: WorkflowTemplate[] }>(auth, "/workflow-templates"),

  saveTemplate: (
    auth: AuthSession,
    input: { name: string; description?: string; category?: string; projectId?: string; graph?: WorkflowTemplate["graph"] },
  ) =>
    wfCall<{ template: WorkflowTemplate }>(auth, "/workflow-templates", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  deleteTemplate: (auth: AuthSession, templateId: string) =>
    wfCall<{ ok: true }>(auth, `/workflow-templates/${encodeURIComponent(templateId)}`, {
      method: "DELETE",
    }),

  listDirectorTurns: (auth: AuthSession, projectId: string) =>
    wfCall<{ turns: DirectorTurnRecord[] }>(auth, `/projects/${encodeURIComponent(projectId)}/director/turns`),

  /**
   * Real-time SSE stream for the live Director Copilot. Parses server-sent events incrementally
   * and invokes `onEvent` on every thinking delta, tool start/result, graph update, and text delta.
   */
  async streamDirector(
    auth: AuthSession,
    projectId: string,
    payload: {
      text: string;
      selectedNodeIds?: string[];
      references?: DirectorReference[];
      autoExecute?: boolean;
    },
    onEvent: (event: DirectorSseEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await callWithRefresh(auth, (token) =>
      fetchWithExecutionGuard(`${STUDIO_API}/projects/${encodeURIComponent(projectId)}/director/stream`, {
        method: "POST",
        credentials: "include",
        headers: {
          ...bearerHeaders(token, true),
          Accept: "text/event-stream",
        },
        body: JSON.stringify(payload),
        signal,
      }),
    );
    assertAuthResponseCurrent(response);
    if (!response.ok) {
      const value = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      throw new StudioApiError(
        response.status,
        typeof value.error?.code === "string" ? value.error.code : `HTTP_${response.status}`,
        typeof value.error?.message === "string" ? value.error.message : `HTTP ${response.status}`,
      );
    }
    if (!response.body) throw new Error("导演连接中断，请检查画布后再试。");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const emitBlock = (raw: string) => {
      let eventName = "";
      const dataLines: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length === 0) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
      } catch {
        return; // Ignore malformed heartbeat frames, not exceptions in application code.
      }
      const type = typeof parsed?.type === "string" ? parsed.type : eventName;
      if (type) onEvent({ ...parsed, type } as DirectorSseEvent);
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const split = /\r?\n\r?\n/.exec(buffer);
          if (!split) break;
          const chunk = buffer.slice(0, split.index);
          buffer = buffer.slice(split.index + split[0].length);
          if (chunk.trim()) emitBlock(chunk);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) emitBlock(buffer);
    } finally {
      reader.releaseLock();
    }
  },
};
