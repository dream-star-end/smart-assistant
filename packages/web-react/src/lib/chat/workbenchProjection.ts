import type { ChatMessage } from "./model";

export type WorkbenchCodeProjection = {
  kind: "code";
  title?: string;
  language?: string;
  code: string;
  lineCount: number;
};

export type WorkbenchTableProjection = {
  kind: "table";
  title?: string;
  headers: string[];
  rows: string[][];
  /** Tab-separated representation of all rows (independent of inline collapse). */
  copyText?: string;
};

export type WorkbenchProjectionInput = WorkbenchCodeProjection | WorkbenchTableProjection;

export type WorkbenchProjection = WorkbenchProjectionInput & {
  nonce: number;
  sessionId?: string | null;
};

const WORKBENCH_PROJECT_EVENT = "oc:project-workbench";

export function dispatchWorkbenchProjection(input: WorkbenchProjectionInput): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<WorkbenchProjectionInput>(WORKBENCH_PROJECT_EVENT, { detail: input }));
}

export function subscribeWorkbenchProjection(
  handler: (input: WorkbenchProjectionInput) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<WorkbenchProjectionInput>).detail;
    if (detail && typeof detail === "object" && (detail.kind === "code" || detail.kind === "table")) {
      handler(detail);
    }
  };
  window.addEventListener(WORKBENCH_PROJECT_EVENT, listener);
  return () => window.removeEventListener(WORKBENCH_PROJECT_EVENT, listener);
}

/** Format full table headers + rows as TSV for clipboard paste into spreadsheets/docs. */
export function formatTableAsTsv(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const cleanCell = (cell: string) => cell.replace(/\r?\n/g, " ").replace(/\t/g, " ").trim();
  const lines: string[] = [];
  if (headers.length > 0) {
    lines.push(headers.map(cleanCell).join("\t"));
  }
  for (const row of rows) {
    lines.push(row.map(cleanCell).join("\t"));
  }
  return lines.join("\n");
}

// ── Session workbench content summary store (zero white-wall awareness) ──────

export type SessionWorkbenchSummary = {
  hasOutputs: boolean;
  hasBrowserSteps: boolean;
  hasPlan: boolean;
  hasAnyContent: boolean;
};

const CONTAINER_ARTIFACT_PATH_RE =
  /(?:\/(?:home\/agent|root)\/\.openclaude\/(?:generated|uploads|workspace))\/[^\s"'`<>]+\.[A-Za-z0-9]{1,10}/;
const LOCAL_PREVIEW_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(?:\/|\b)/i;
const BROWSER_TOOL_RE = /browser|playwright/i;

function hasAssistantOutput(m: ChatMessage): boolean {
  if (Array.isArray(m._media) && m._media.length > 0) return true;
  const text = m.text;
  return typeof text === "string" && text.length > 0 &&
    (CONTAINER_ARTIFACT_PATH_RE.test(text) || LOCAL_PREVIEW_URL_RE.test(text));
}

function hasPlanSteps(m: ChatMessage): boolean {
  return Array.isArray(m.steps) && m.steps.length > 0;
}

/** Presence-only consumers do not need to rescan every answer for URLs on each delta. */
export function hasSessionWorkbenchContent(messages: readonly ChatMessage[]): boolean {
  for (const m of messages) {
    if (!m) continue;
    if (m.role === "tool" || (m.role === "plan" && hasPlanSteps(m)) ||
      (m.role === "assistant" && hasAssistantOutput(m))) return true;
  }
  return false;
}

/**
 * Lightweight, synchronous summary of whether a session's messages contain real
 * workbench content (files / terminal / tools / media / local preview links / browser / plan).
 * Plain text Q&A without tool steps, media, artifacts, or plans returns `hasAnyContent: false`.
 */
export function summarizeSessionWorkbenchContent(
  messages: readonly ChatMessage[],
): SessionWorkbenchSummary {
  let hasOutputs = false;
  let hasBrowserSteps = false;
  let hasPlan = false;

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "tool") {
      hasOutputs = true;
      const name = typeof m.toolName === "string" ? m.toolName : "";
      if (name === "TodoWrite") {
        hasPlan = true;
      }
      if (BROWSER_TOOL_RE.test(name)) {
        hasBrowserSteps = true;
      } else if (name === "Bash") {
        const cmd =
          m.inputJson && typeof m.inputJson === "object"
            ? (m.inputJson as { command?: unknown }).command
            : undefined;
        if (typeof cmd === "string" && /\boc-browser\b/.test(cmd)) {
          hasBrowserSteps = true;
        }
      }
      continue;
    }
    if (m.role === "plan" && hasPlanSteps(m)) hasPlan = true;
    if (!hasOutputs && m.role === "assistant" && hasAssistantOutput(m)) hasOutputs = true;
  }

  return {
    hasOutputs,
    hasBrowserSteps,
    hasPlan,
    hasAnyContent: hasOutputs || hasBrowserSteps || hasPlan,
  };
}

type SessionContentRecord = {
  messagesReported: boolean;
  messagesHasContent: boolean;
  hasProjection: boolean;
};

// limit-registered: web-workbench-session-content-entries
const MAX_SESSION_CONTENT_ENTRIES = 32;
const sessionContentMap = new Map<string, SessionContentRecord>();
const sessionContentListeners = new Set<() => void>();

function scopeKey(sessionId: string | null | undefined): string {
  return sessionId ? `s:${sessionId}` : "s:__none__";
}

function notifySessionContentListeners(): void {
  for (const listener of sessionContentListeners) {
    listener();
  }
}

function setSessionRecord(key: string, next: SessionContentRecord): void {
  const prev = sessionContentMap.get(key);
  if (
    prev &&
    prev.messagesReported === next.messagesReported &&
    prev.messagesHasContent === next.messagesHasContent &&
    prev.hasProjection === next.hasProjection
  ) {
    return;
  }
  sessionContentMap.delete(key);
  sessionContentMap.set(key, next);
  while (sessionContentMap.size > MAX_SESSION_CONTENT_ENTRIES) {
    const oldest = sessionContentMap.keys().next().value;
    if (oldest === undefined) break;
    sessionContentMap.delete(oldest);
  }
  notifySessionContentListeners();
}

export function publishSessionWorkbenchMessages(
  sessionId: string | null | undefined,
  messages: readonly ChatMessage[],
): void {
  const key = scopeKey(sessionId);
  const hasContent = hasSessionWorkbenchContent(messages);
  const prev = sessionContentMap.get(key);
  setSessionRecord(key, {
    messagesReported: true,
    messagesHasContent: hasContent,
    hasProjection: prev?.hasProjection ?? false,
  });
}

export function publishSessionWorkbenchEmpty(sessionId: string | null | undefined): void {
  const key = scopeKey(sessionId);
  const prev = sessionContentMap.get(key);
  setSessionRecord(key, {
    messagesReported: true,
    messagesHasContent: false,
    hasProjection: prev?.hasProjection ?? false,
  });
}

export function publishSessionWorkbenchProjection(
  sessionId: string | null | undefined,
  hasProjection: boolean,
): void {
  const key = scopeKey(sessionId);
  const prev = sessionContentMap.get(key);
  setSessionRecord(key, {
    messagesReported: prev?.messagesReported ?? false,
    messagesHasContent: prev?.messagesHasContent ?? false,
    hasProjection,
  });
}

/**
 * Returns:
 * - `true`: session has real workbench outputs or an active docked projection
 * - `false`: session has been inspected and has neither outputs nor projection
 * - `undefined`: not yet reported for this session
 */
export function getSessionWorkbenchContentState(
  sessionId: string | null | undefined,
): boolean | undefined {
  const rec = sessionContentMap.get(scopeKey(sessionId));
  if (!rec) return undefined;
  if (rec.hasProjection) return true;
  if (!rec.messagesReported) return undefined;
  return rec.messagesHasContent;
}

export function subscribeSessionWorkbenchContent(listener: () => void): () => void {
  sessionContentListeners.add(listener);
  return () => {
    sessionContentListeners.delete(listener);
  };
}

export function resetSessionWorkbenchContentStore(): void {
  sessionContentMap.clear();
  notifySessionContentListeners();
}
