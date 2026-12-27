import {
  APP_MODE_MARKER,
  WEBSITE_MODE_MARKER,
  parseBuildMode,
  type BuildMode,
} from "@openclaude/protocol/browser";

/** Editing a sent/queued message restores the mode independently of the draft.
 * Keep hand-written same-line text and other explicit context lines verbatim. */
export function appEditContent(text: string): { text: string; appMode?: boolean; websiteMode?: boolean } {
  const build = parseBuildMode(text);
  if (!build) return { text };
  return build.mode === "app" ? { appMode: true, text: build.text } : { websiteMode: true, text: build.text };
}

export type PersistedBuildMode = BuildMode | "off";

export type BuildModeMessageLike = {
  role?: string;
  text?: string | null;
  content?: string | null;
  output?: string | null;
  _completed?: boolean;
  error?: boolean;
  cancelled?: boolean;
  _source?: string;
};

export const SESSION_BUILD_MODE_STORAGE_KEY = "oc:session-build-mode:v1";
const SESSION_BUILD_MODE_LRU_SIZE = 128;

const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function isPersistedBuildMode(value: unknown): value is PersistedBuildMode {
  return value === "app" || value === "website" || value === "off";
}

function loadEntries(): Array<[string, PersistedBuildMode]> {
  try {
    const raw = localStorage.getItem(SESSION_BUILD_MODE_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    const out: Array<[string, PersistedBuildMode]> = [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (
          Array.isArray(item) &&
          typeof item[0] === "string" &&
          item[0].length > 0 &&
          isPersistedBuildMode(item[1])
        ) {
          out.push([item[0], item[1]]);
        }
      }
      return out;
    }
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (k.length > 0 && isPersistedBuildMode(v)) {
          out.push([k, v]);
        }
      }
    }
    return out;
  } catch {
    /* ignore storage unavailability or corrupt payload */
    return [];
  }
}

function saveEntries(entries: Array<[string, PersistedBuildMode]>): void {
  try {
    const trimmed =
      entries.length > SESSION_BUILD_MODE_LRU_SIZE
        ? entries.slice(entries.length - SESSION_BUILD_MODE_LRU_SIZE)
        : entries;
    localStorage.setItem(SESSION_BUILD_MODE_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    /* ignore storage quota or private-mode errors */
  }
}

export function subscribeSessionBuildMode(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      listeners.delete(listener);
    };
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === SESSION_BUILD_MODE_STORAGE_KEY) {
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function readSessionBuildMode(owner: string | undefined): PersistedBuildMode | undefined {
  if (!owner) return undefined;
  const entries = loadEntries();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.[0] === owner) return entries[i]![1];
  }
  return undefined;
}

export function writeSessionBuildMode(
  owner: string | undefined,
  mode: PersistedBuildMode | null | undefined,
): void {
  if (!owner) return;
  const entries = loadEntries().filter(([key]) => key !== owner);
  if (mode === "app" || mode === "website" || mode === "off") {
    entries.push([owner, mode]);
  }
  saveEntries(entries);
  emitChange();
}

export function migrateSessionBuildMode(
  fromOwner: string | undefined,
  toOwner: string | undefined,
): void {
  if (!fromOwner || !toOwner || fromOwner === toOwner) return;
  const entries = loadEntries();
  const fromIdx = entries.findIndex(([key]) => key === fromOwner);
  if (fromIdx < 0) return;
  const [, value] = entries.splice(fromIdx, 1)[0]!;
  const hasTarget = entries.some(([key]) => key === toOwner);
  if (!hasTarget) {
    entries.push([toOwner, value]);
  }
  saveEntries(entries);
  emitChange();
}

export function inferBuildModeFromMessages(
  messages: readonly BuildModeMessageLike[] | undefined | null,
): BuildMode | undefined {
  if (!messages?.length) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    const raw =
      typeof msg.text === "string"
        ? msg.text
        : typeof msg.content === "string"
          ? msg.content
          : "";
    return parseBuildMode(raw)?.mode;
  }
  return undefined;
}

export function resolveSessionBuildMode(
  owner: string | undefined,
  messages?: readonly BuildModeMessageLike[] | null,
): BuildMode | null {
  const stored = readSessionBuildMode(owner);
  if (stored === "app" || stored === "website") return stored;
  if (stored === "off") return null;
  return inferBuildModeFromMessages(messages) ?? null;
}

export function sessionHasDevicePreviewReceipt(
  messages?: readonly BuildModeMessageLike[] | null,
): boolean {
  if (!messages?.length) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const row = messages[i];
    if (!row) continue;
    if (row.role === "assistant" && typeof row.text === "string" && row.text.includes("【设备预览：")) {
      return true;
    }
    if (
      row.role === "tool" &&
      row._completed === true &&
      row.error === false &&
      !row.cancelled &&
      row._source !== "server" &&
      typeof row.output === "string" &&
      row.output.includes("CLARVY_PREVIEW_V1 ")
    ) {
      return true;
    }
  }
  return false;
}

export function splitBuildModePrefix(text: string): {
  mode: BuildMode;
  marker: string;
  body: string;
} | null {
  const parsed = parseBuildMode(text);
  if (!parsed) return null;
  return {
    mode: parsed.mode,
    marker: parsed.mode === "app" ? APP_MODE_MARKER : WEBSITE_MODE_MARKER,
    body: parsed.text,
  };
}

export function joinBuildModePrefix(marker: string | null | undefined, body: string): string {
  if (!marker) return body;
  return body ? `${marker}\n\n${body}` : marker;
}
