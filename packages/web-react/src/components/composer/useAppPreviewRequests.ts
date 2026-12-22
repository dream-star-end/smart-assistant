import { useRef, useSyncExternalStore } from "react";
import { useChatLiveContext } from "../../hooks/chatLiveContext";
import type { ChatMessage } from "../../lib/chat/model";
import type { PhoneModelId } from "./PhoneDeviceFrame";
import { type DeviceRequest, deviceRequests, getSessionWatermark } from "./appDeviceRequests";
import type { Platform } from "./harmonyVideo";

export const PHONE_MODEL_STORAGE_KEY = "oc:app-preview-phone-models:v1";
export const RAIL_WIDTH_STORAGE_KEY = "oc:app-preview-width:v1";
export const RAIL_WIDTH_BOUNDS = { min: 320, max: 560 } as const;
export const DEFAULT_RAIL_WIDTH = 376;
export const MINIMIZE_KEEPALIVE_MS = 180_000;

export function buildBrief(platform: "harmony" | "android") {
  const name = platform === "harmony" ? "鸿蒙" : "Android";
  return `请识别本会话的 ${name} 项目，目标不明确时先询问我。用平台原生预览工具隔离构建，校验后在右侧提供本次构建的安装预览；不要用演示包或网页替代。`;
}

export function clampRailWidth(width: number): number {
  return Math.max(RAIL_WIDTH_BOUNDS.min, Math.min(RAIL_WIDTH_BOUNDS.max, Math.round(width)));
}

export function loadRailWidth(): number {
  try {
    const raw = localStorage.getItem(RAIL_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_RAIL_WIDTH;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? clampRailWidth(parsed) : DEFAULT_RAIL_WIDTH;
  } catch {
    return DEFAULT_RAIL_WIDTH;
  }
}

export function saveRailWidth(width: number): void {
  try {
    localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, String(clampRailWidth(width)));
  } catch {
    // Ignore private-mode storage quota errors.
  }
}

export function loadPhoneModelMap(): Partial<Record<Platform, PhoneModelId>> {
  try {
    const raw = localStorage.getItem(PHONE_MODEL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<Record<Platform, PhoneModelId>>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function savePhoneModelMap(next: Partial<Record<Platform, PhoneModelId>>): void {
  try {
    localStorage.setItem(PHONE_MODEL_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore private-mode storage quota errors.
  }
}

export function receiptKey(hint: DeviceRequest): string {
  return `${hint.id}:${hint.platform}:${hint.projectDigest ?? ""}`;
}

const EMPTY_HINTS: DeviceRequest[] = [];
const NOOP_SUBSCRIBE = () => () => {};
const ASSISTANT_PREVIEW_MARKER = "【设备预览：";
const TOOL_PREVIEW_MARKER = "CLARVY_PREVIEW_V1 ";
const PREVIEW_SCAN_WINDOW = 32;

function hasRowPreviewMarker(row: ChatMessage): boolean {
  if (row.role === "assistant") {
    return typeof row.text === "string" && row.text.includes(ASSISTANT_PREVIEW_MARKER);
  }
  return (
    row.role === "tool" &&
    row._completed === true &&
    row.error === false &&
    !row.cancelled &&
    row._source !== "server" &&
    typeof row.output === "string" &&
    row.output.includes(TOOL_PREVIEW_MARKER)
  );
}

function tailHasPreviewMarker(
  rows: ChatMessage[],
  initial: { since: number; id?: string },
): boolean {
  for (let i = rows.length - 1; i >= 0 && i >= rows.length - PREVIEW_SCAN_WINDOW; i -= 1) {
    const row = rows[i];
    if (!row || row.ts < initial.since || row.id === initial.id || row.role === "user") break;
    if (hasRowPreviewMarker(row)) return true;
  }
  return false;
}

type DeviceRequestsCache = {
  sid: string;
  rowsRef: ChatMessage[];
  rowsLen: number;
  tailRef: ChatMessage | undefined;
  tailId: string | undefined;
  tailTextLen: number;
  tailOutputLen: number;
  tailCompleted: boolean;
  streamingId: string | undefined;
  hasCandidate: boolean;
  sig: string;
  hints: DeviceRequest[];
};

export function useDeviceRequests() {
  const live = useChatLiveContext();
  const sid = live?.activeId;
  const enabled = Boolean(sid && live && !live.demo);
  const watermarkRef = useRef<{ sid: string; initial: { since: number; id?: string } } | null>(
    null,
  );
  const cacheRef = useRef<DeviceRequestsCache | null>(null);

  const subscribe =
    enabled && live?.source.subscribeLive ? live.source.subscribeLive : NOOP_SUBSCRIBE;

  const getSnapshot = (): DeviceRequest[] => {
    if (!enabled || !sid || !live) return EMPTY_HINTS;
    const rows = live.source.getMessages(sid);
    if (!rows) return EMPTY_HINTS;
    if (!watermarkRef.current || watermarkRef.current.sid !== sid) {
      watermarkRef.current = { sid, initial: getSessionWatermark(sid, rows) };
    }
    if (rows.length === 0) return EMPTY_HINTS;
    const initial = watermarkRef.current.initial;
    const tail = rows[rows.length - 1];
    const streamingId = live.source.getSession?.(sid)?._streamingAssistant?.id;
    const tailTextLen = typeof tail?.text === "string" ? tail.text.length : 0;
    const tailOutputLen = typeof tail?.output === "string" ? tail.output.length : 0;
    const tailCompleted = Boolean(tail?._completed);
    const cache = cacheRef.current;

    if (
      cache &&
      cache.sid === sid &&
      cache.rowsRef === rows &&
      cache.rowsLen === rows.length &&
      cache.tailRef === tail &&
      cache.tailId === tail?.id &&
      cache.tailTextLen === tailTextLen &&
      cache.tailOutputLen === tailOutputLen &&
      cache.tailCompleted === tailCompleted &&
      cache.streamingId === streamingId
    ) {
      return cache.hints;
    }

    if (!tail || tail.ts < initial.since || tail.id === initial.id || tail.role === "user") {
      cacheRef.current = {
        sid,
        rowsRef: rows,
        rowsLen: rows.length,
        tailRef: tail,
        tailId: tail?.id,
        tailTextLen,
        tailOutputLen,
        tailCompleted,
        streamingId,
        hasCandidate: false,
        sig: "",
        hints: EMPTY_HINTS,
      };
      return EMPTY_HINTS;
    }

    if (cache && cache.sid === sid && !cache.hasCandidate) {
      if (rows.length === cache.rowsLen && tail.id === cache.tailId) {
        const tailChanged =
          tail !== cache.tailRef ||
          tailTextLen !== cache.tailTextLen ||
          tailOutputLen !== cache.tailOutputLen;
        if (tailChanged && (tail.role === "thinking" || (tail.role === "tool" && !tailCompleted))) {
          cache.rowsRef = rows;
          cache.tailRef = tail;
          cache.tailTextLen = tailTextLen;
          cache.tailOutputLen = tailOutputLen;
          cache.tailCompleted = tailCompleted;
          cache.streamingId = streamingId;
          return EMPTY_HINTS;
        }
        if (tail.role === "assistant" && tailTextLen !== cache.tailTextLen) {
          const text = typeof tail.text === "string" ? tail.text : "";
          const searchFrom =
            text.length >= cache.tailTextLen ? Math.max(0, cache.tailTextLen - 8) : 0;
          if (text.indexOf(ASSISTANT_PREVIEW_MARKER, searchFrom) === -1) {
            cache.rowsRef = rows;
            cache.tailRef = tail;
            cache.tailTextLen = tailTextLen;
            cache.tailOutputLen = tailOutputLen;
            cache.tailCompleted = tailCompleted;
            cache.streamingId = streamingId;
            return EMPTY_HINTS;
          }
        }
      } else if (
        rows.length === cache.rowsLen + 1 &&
        rows[rows.length - 2]?.id === cache.tailId &&
        !hasRowPreviewMarker(tail)
      ) {
        cache.rowsRef = rows;
        cache.rowsLen = rows.length;
        cache.tailRef = tail;
        cache.tailId = tail.id;
        cache.tailTextLen = tailTextLen;
        cache.tailOutputLen = tailOutputLen;
        cache.tailCompleted = tailCompleted;
        cache.streamingId = streamingId;
        return EMPTY_HINTS;
      }
    }

    if (!tailHasPreviewMarker(rows, initial)) {
      cacheRef.current = {
        sid,
        rowsRef: rows,
        rowsLen: rows.length,
        tailRef: tail,
        tailId: tail.id,
        tailTextLen,
        tailOutputLen,
        tailCompleted,
        streamingId,
        hasCandidate: false,
        sig: "",
        hints: EMPTY_HINTS,
      };
      return EMPTY_HINTS;
    }

    const nextHints = deviceRequests(rows, initial, streamingId, {
      includeTimeline: true,
    });
    const sig = nextHints.map(receiptKey).join("|");
    const stableHints =
      nextHints.length === 0
        ? EMPTY_HINTS
        : cache && cache.sid === sid && cache.sig === sig
          ? cache.hints
          : nextHints;

    cacheRef.current = {
      sid,
      rowsRef: rows,
      rowsLen: rows.length,
      tailRef: tail,
      tailId: tail.id,
      tailTextLen,
      tailOutputLen,
      tailCompleted,
      streamingId,
      hasCandidate: true,
      sig,
      hints: stableHints,
    };
    return stableHints;
  };

  const hints = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { sid: enabled ? sid : undefined, hints };
}
