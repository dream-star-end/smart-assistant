import type { ChatMessage } from "../../lib/chat/model";
import type { Platform } from "./harmonyVideo";

export type DeviceRequest = { platform: Platform; id: string; projectDigest?: string };
export type DeviceReceipt = { platform: Platform; projectDigest?: string };
export type ManualDevicePreviewRequest = {
  platform: Platform;
  projectDigest?: string;
  id?: string;
  sessionId?: string;
};

type Watermark = { since: number; id?: string };

const DEFAULT_OPEN_STATE_KEY = "__default__";

const sessionWatermarks = new Map<string, Watermark>();
const dismissedReceipts = new Map<string, Set<string>>();
const manualOpenListeners = new Set<(req: ManualDevicePreviewRequest) => void>();
const toggleListeners = new Set<(sessionId?: string) => void>();
const openStateListeners = new Set<() => void>();
const openStateBySession = new Map<string, boolean>();
let latestOpenState = false;

export function getSessionWatermark(sessionId: string, rows?: ChatMessage[]): Watermark {
  const existing = sessionWatermarks.get(sessionId);
  if (existing) return existing;
  const created: Watermark = { since: Date.now(), id: rows?.at(-1)?.id };
  sessionWatermarks.set(sessionId, created);
  return created;
}

export function isReceiptDismissed(sessionId: string, key: string): boolean {
  return dismissedReceipts.get(sessionId)?.has(key) === true;
}

export function markReceiptDismissed(sessionId: string, key: string): void {
  let set = dismissedReceipts.get(sessionId);
  if (!set) {
    set = new Set<string>();
    dismissedReceipts.set(sessionId, set);
  }
  set.add(key);
}

export function clearReceiptDismissed(sessionId: string, key: string): void {
  dismissedReceipts.get(sessionId)?.delete(key);
}

export function openAppDevicePreview(req: ManualDevicePreviewRequest): void {
  for (const listener of manualOpenListeners) {
    listener(req);
  }
}

export function subscribeAppDevicePreviewOpen(
  listener: (req: ManualDevicePreviewRequest) => void,
): () => void {
  manualOpenListeners.add(listener);
  return () => {
    manualOpenListeners.delete(listener);
  };
}

export function toggleAppDevicePreview(sessionId?: string): void {
  for (const listener of toggleListeners) {
    listener(sessionId);
  }
}

export function subscribeAppDevicePreviewToggle(
  listener: (sessionId?: string) => void,
): () => void {
  toggleListeners.add(listener);
  return () => {
    toggleListeners.delete(listener);
  };
}

export function getAppDevicePreviewOpenState(sessionId?: string): boolean {
  if (sessionId !== undefined) {
    return openStateBySession.get(sessionId) === true;
  }
  return latestOpenState;
}

export function subscribeAppDevicePreviewState(listener: () => void): () => void {
  openStateListeners.add(listener);
  return () => {
    openStateListeners.delete(listener);
  };
}

export function setAppDevicePreviewOpenState(
  sessionId: string | undefined,
  open: boolean,
): void {
  const key = sessionId ?? DEFAULT_OPEN_STATE_KEY;
  const prev = openStateBySession.get(key) === true;
  const changed = prev !== open || latestOpenState !== open;
  openStateBySession.set(key, open);
  latestOpenState = open;
  if (!changed) return;
  for (const listener of openStateListeners) {
    listener();
  }
}

export function resetDevicePreviewStoreForTests(): void {
  sessionWatermarks.clear();
  dismissedReceipts.clear();
  manualOpenListeners.clear();
  toggleListeners.clear();
  openStateListeners.clear();
  openStateBySession.clear();
  latestOpenState = false;
}

function parseReceiptLine(line: string, allowDemo: boolean): DeviceReceipt | null {
  const project = /^【设备预览：(鸿蒙|Android)#([0-9a-f]{64})】$/.exec(line);
  if (project) {
    return {
      platform: project[1] === "鸿蒙" ? "harmony" : "android",
      projectDigest: project[2],
    };
  }
  if (allowDemo) {
    const label = /^【设备预览：(鸿蒙|Android|iOS)】$/.exec(line)?.[1];
    if (label) {
      return {
        platform: label === "鸿蒙" ? "harmony" : label === "Android" ? "android" : "ios",
      };
    }
  }
  return null;
}

/**
 * Extract standalone device preview receipts from an assistant message (ignoring fenced code blocks).
 * Used by chat cards to render one-click "打开设备预览" buttons that work across refreshes & session switches.
 */
export function extractDeviceReceipts(text: string): DeviceReceipt[] {
  if (!text || !text.includes("【设备预览：")) return [];
  const lines = text.split(/\r?\n/);
  const seen = new Set<string>();
  const result: DeviceReceipt[] = [];
  let fence = "";
  for (const [index, line] of lines.entries()) {
    const delimiter = /^ {0,3}(```+|~~~+)/.exec(line)?.[1];
    if (delimiter && !fence) {
      fence = delimiter;
      continue;
    }
    if (fence) {
      if (delimiter?.startsWith(fence) && line.trim() === delimiter) fence = "";
      continue;
    }
    const receipt = parseReceiptLine(line, index === 0);
    if (!receipt) continue;
    const key = `${receipt.platform}:${receipt.projectDigest ?? "demo"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(receipt);
  }
  return result;
}

/**
 * Strip standalone device preview marker lines from rendered Markdown when replaced by an interactive card.
 */
export function stripDeviceReceiptLines(text: string): string {
  if (!text || !text.includes("【设备预览：")) return text;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let fence = "";
  let strippedAny = false;
  for (const [index, line] of lines.entries()) {
    const delimiter = /^ {0,3}(```+|~~~+)/.exec(line)?.[1];
    if (delimiter && !fence) {
      fence = delimiter;
      kept.push(line);
      continue;
    }
    if (fence) {
      if (delimiter?.startsWith(fence) && line.trim() === delimiter) fence = "";
      kept.push(line);
      continue;
    }
    if (parseReceiptLine(line, index === 0)) {
      strippedAny = true;
      continue;
    }
    kept.push(line);
  }
  if (!strippedAny) return text;
  while (kept.length > 0 && kept[0]?.trim() === "") kept.shift();
  return kept.join("\n");
}

function buildOutput(row: ChatMessage) {
  if (
    row.role !== "tool" ||
    !row._completed ||
    row.error !== false ||
    row.cancelled ||
    row._source === "server" ||
    !/^(?:Bash|oc_bash|mcp__openclaude[-_]memory__oc_bash|run_command|shell|exec_command)$/i.test(
      row.toolName ?? "",
    )
  ) {
    return;
  }
  const input = row.inputJson as Record<string, unknown> | null;
  const command = input?.command ?? input?.cmd ?? input?.CommandLine;
  // Accept the dedicated CLI's *suggestion*, never a command from its output.
  // The node still has to match the digest, and only the owner can approve it.
  if (typeof command !== "string") return;
  // Only the dedicated build invocation can have an artifact. In particular,
  // never interpret capability output, tail logs, or another platform's line.
  const launch =
    /(?:^|[;&\n])\s*python3(?:\s+-[IB]+)*\s+["']?(?:\$K|\$\{K\}|\/run\/oc\/platform\/appkit-skills\/(?:[a-f0-9]{64}|current)\/coding-suite\/scripts\/appkit)\/native_preview\.py["']?\s+--platform\s+(android|harmony)\s+--root\s+\S/.exec(
      command,
    );
  if (!launch) return;
  return row.output
    ?.split(/\r?\n/)
    .find((line) => line.startsWith("CLARVY_PREVIEW_V1 " + launch[1] + " "));
}

export function deviceRequests(
  rows: ChatMessage[],
  initial: { since: number; id?: string },
  streamingId?: string,
  options?: { includeTimeline?: boolean },
): DeviceRequest[] {
  const builds = new Map<Platform, DeviceRequest>();
  let demo: DeviceRequest | undefined;
  let latestAssistant = true;
  const includeTimeline = options?.includeTimeline === true;
  for (let i = rows.length - 1; i >= 0 && i >= rows.length - 32; i -= 1) {
    const row = rows[i];
    if (!row || row.ts < initial.since || row.id === initial.id || row.role === "user") break;
    if (row._timelineRecord && !includeTimeline) continue;
    const assistant = row.role === "assistant";
    const value = assistant ? row.text : buildOutput(row);
    if (!value) continue;
    const first = assistant && latestAssistant;
    if (assistant) latestAssistant = false;
    if (!value.includes(assistant ? "【设备预览：" : "CLARVY_PREVIEW_V1 ")) continue;
    const lines = value.split(/\r?\n/);
    if (assistant && streamingId === row.id) lines.pop();
    let fence = "";
    for (const [n, line] of lines.entries()) {
      const delimiter = assistant ? /^ {0,3}(```+|~~~+)/.exec(line)?.[1] : undefined;
      if (delimiter && !fence) {
        fence = delimiter;
        continue;
      }
      if (fence) {
        if (delimiter?.startsWith(fence) && line.trim() === delimiter) fence = "";
        continue;
      }
      if (first && n === 0) {
        const label = /^【设备预览：(鸿蒙|Android|iOS)】$/.exec(line)?.[1];
        if (label) {
          demo = {
            id: row.id,
            platform: label === "鸿蒙" ? "harmony" : label === "Android" ? "android" : "ios",
          };
        }
      }
      const receipt = assistant
        ? /^【设备预览：(鸿蒙|Android)#([0-9a-f]{64})】$/.exec(line)
        : /^CLARVY_PREVIEW_V1 (harmony|android) ([0-9a-f]{64})$/.exec(line);
      if (!receipt) continue;
      const platform = receipt[1] === "鸿蒙" || receipt[1] === "harmony" ? "harmony" : "android";
      if (!builds.has(platform)) {
        builds.set(platform, { id: row.id, platform, projectDigest: receipt[2] });
      }
    }
    if (builds.size === 2) break;
  }
  return builds.size ? [...builds.values()] : demo ? [demo] : [];
}
