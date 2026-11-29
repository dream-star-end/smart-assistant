/**
 * Stop-fence turn admission & physical forward guards + frame extraction helpers
 * for `userChatBridge.ts` (OCV5-944).
 *
 * Extracted as pure/stateless top-level helpers so `userChatBridge.ts` stays
 * strictly below its file-size and cyclomatic-complexity ratchet baselines.
 */
import type { WebSocket, RawData } from "ws";
import {
  CROSS_POOL_CHECKPOINT_FIELD,
} from "./userChatBridgeRemotePoolSeal.js";
import { SYSTEM_HELP_BOOTSTRAP_FIELD, takeSystemHelpBootstrap } from "@openclaude/protocol";
import {
  isContainerStopFenced,
  markContainerStopTainted,
} from "../dispatch/containerStopFence.js";
import { sendErrorFrame } from "./userErrorFrames.js";

const MAPPED_ADMISSION_ERRORS: Readonly<Record<string, [string, string]>> = {
  previously_failed: ["TURN_PREVIOUSLY_FAILED", "this message previously failed; resend to retry"],
  manual_hold: ["TURN_MANUAL_HOLD", "正在人工核对，请稍后"],
  immutable_conflict: ["TURN_IMMUTABLE_CONFLICT", "message content changed for the same id"],
};

export function sendMappedNonAdmittedError(
  ws: WebSocket,
  kind: "previously_failed" | "manual_hold" | "immutable_conflict",
  peerId: string,
  clientMessageId: string,
): void {
  const pair = MAPPED_ADMISSION_ERRORS[kind]!;
  sendErrorFrame(ws, pair[0], pair[1], { peerId, clientMessageId });
}

export function handleRetiringContainerBridgeAdmit(args: {
  containerId: number;
  userWs: WebSocket;
  serverRestartCode: number;
  onReject?: (code: string) => void;
  cleanupContainerClose: () => void;
}): void {
  markContainerStopTainted(args.containerId);
  args.onReject?.("SERVER_RESTART");
  closeWsWithCodeSafely(args.userWs, args.serverRestartCode, "runtime_recycle");
  args.cleanupContainerClose();
}

export function closeWsWithCodeSafely(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch (err) {
    void err;
  }
}

export function tryPeekInboundMessageFrame(
  data: RawData,
  isBinary: boolean,
): Record<string, unknown> | null {
  if (isBinary) return null;
  try {
    const raw = Array.isArray(data)
      ? Buffer.concat(data)
      : data instanceof ArrayBuffer
        ? Buffer.from(data)
        : data;
    const parsed: unknown = JSON.parse(raw.toString());
    if (parsed && typeof parsed === "object" && (parsed as { type?: unknown }).type === "inbound.message") {
      return parsed as Record<string, unknown>;
    }
  } catch (err) {
    void err;
  }
  return null;
}

export function stripBinaryServerSidecars(
  data: RawData,
  isBinary: boolean,
  len: number,
): { data: RawData; len: number } {
  if (!isBinary) return { data, len };
  try {
    const bytes =
      typeof data === "string"
        ? Buffer.from(data)
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(data);
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const p = parsed as Record<string, unknown>;
      const sH = Object.prototype.hasOwnProperty.call(p, SYSTEM_HELP_BOOTSTRAP_FIELD);
      const sM = Object.prototype.hasOwnProperty.call(p, "_masterHistoricalMessages");
      const sC = Object.prototype.hasOwnProperty.call(p, CROSS_POOL_CHECKPOINT_FIELD);
      if (sH || sM || sC) {
        if (sH) takeSystemHelpBootstrap(p);
        if (sM) Reflect.deleteProperty(p, "_masterHistoricalMessages");
        if (sC) Reflect.deleteProperty(p, CROSS_POOL_CHECKPOINT_FIELD);
        const rewritten = Buffer.from(JSON.stringify(p), "utf8");
        return { data: rewritten, len: rewritten.byteLength };
      }
    }
  } catch (err) {
    void err;
  }
  return { data, len };
}

export function extractMasterFrameContentFields(frameObj: Record<string, unknown>): {
  rawMedia: unknown[];
  persistedMedia: unknown[];
  modelText: string;
  displayText: string;
  rawImageEdit: Record<string, unknown> | undefined;
} {
  const content =
    frameObj.content && typeof frameObj.content === "object"
      ? (frameObj.content as {
          text?: unknown;
          displayText?: unknown;
          media?: unknown;
          imageEdit?: unknown;
        })
      : {};
  const rawMedia = Array.isArray(content.media) ? content.media : [];
  const persistedMedia = rawMedia.filter(
    (item) => !item || typeof item !== "object" || (item as { hidden?: unknown }).hidden !== true,
  );
  const modelText =
    typeof frameObj.content === "string"
      ? frameObj.content
      : typeof content.text === "string"
        ? content.text
        : "";
  const displayText = typeof content.displayText === "string" ? content.displayText : modelText;
  const rawImageEdit =
    content.imageEdit && typeof content.imageEdit === "object" && !Array.isArray(content.imageEdit)
      ? (content.imageEdit as Record<string, unknown>)
      : undefined;
  return { rawMedia, persistedMedia, modelText, displayText, rawImageEdit };
}

export function abortStopFencedBridgeTurn(args: {
  containerId: number | undefined;
  desktop: unknown;
  isTurnFrame: boolean;
  isBrowserIngress: boolean;
  userWs: WebSocket;
  serverRestartCode: number;
  rejectPromptQueue: () => void;
  terminalizePretracked: () => void;
  cleanupContainerClose: () => void;
}): boolean {
  if (
    !args.isTurnFrame ||
    args.containerId === undefined ||
    args.desktop !== undefined ||
    !isContainerStopFenced(args.containerId)
  ) {
    return false;
  }
  if (!args.isBrowserIngress) {
    args.rejectPromptQueue();
  }
  args.terminalizePretracked();
  closeWsWithCodeSafely(args.userWs, args.serverRestartCode, "runtime_recycle");
  args.cleanupContainerClose();
  return true;
}

export function shouldBlockStopFencedInboundForward(
  containerId: number | undefined,
  desktop: unknown,
  dispatchRecord: unknown,
  data: RawData,
  isBinary: boolean,
): boolean {
  return (
    containerId !== undefined &&
    desktop === undefined &&
    isContainerStopFenced(containerId) &&
    (dispatchRecord !== undefined || tryPeekInboundMessageFrame(data, isBinary) !== null)
  );
}
