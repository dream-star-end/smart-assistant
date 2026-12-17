import type { BrowserHandoffResumeWhen, LiveBrowserStatePayload } from "@openclaude/protocol/browser";
import type { Ref } from "react";
import { apiErrorMessage } from "../api";
import type { LiveBrowserState } from "../liveBrowserApi";
import type { AuthSession } from "../types";
import type { LiveBrowserHandoffRequest } from "./inspectorState";

export type Handback = { kind: "only" | "continue" | "auto" | "point"; message?: string };
export const sensitiveStep = (url?: string) =>
  /(?:^|[./_?#&=-])(?:auth|oauth2?|login|log-in|signin|sign-in|password|sso|otp|mfa|2fa|verify|captcha|authorize|consent|checkout|payment|pay|billing|accounts?|challenge)(?:[./_?#&=-]|$)/i.test(url ?? "");

/** Convert native key + CDP modifier bitmask to Playwright `press` expression for HTTP fallback. */
export function formatPlaywrightKey(key: string, modifiers = 0): string {
  const baseKey = key === " " ? "Space" : key;
  const mods: string[] = [];
  if (modifiers & 2 || modifiers & 4) mods.push("Control");
  if (modifiers & 1) mods.push("Alt");
  if (
    (modifiers & 8) &&
    (baseKey === "Tab" || baseKey.startsWith("Arrow") || baseKey === "Home" || baseKey === "End")
  ) {
    mods.push("Shift");
  }
  return mods.length > 0 ? `${mods.join("+")}+${baseKey}` : baseKey;
}

export interface LiveBrowserStageProps {
  /** Embedded service account verification: release this exact stage, never send a chat turn. */
  releaseOnlyRef?: Ref<() => Promise<boolean>>;
  agentId: string;
  auth: AuthSession;
  /** Whether the assistant is currently executing a browser tool step (speeds up idle→active detection). */
  running?: boolean;
  /** Whether this view is currently hidden behind another sub-mode (e.g. 步骤记录 keep-alive). */
  hidden?: boolean;
  suggestedUrl?: string;
  /** Optional one-click handoff request emitted by a chat `browser_handoff` card. */
  handoffRequest?: (LiveBrowserHandoffRequest & { nonce: number }) | null;
  /** Notifies parent once a handoff request has been settled so remounting never replays it. */
  onHandoffSettled?: (nonce: number) => void;
  /** Prefill a continuation prompt into Composer when the user hands control back. */
  onHandBackToComposer?: (draft: string) => void;
  /** Stop the currently running assistant turn so the user can take over immediately. */
  onStopTurn?: () => void;
  /** Reports active status upward so BrowserView can render a live status indicator. */
  onActiveStateChange?: (active: boolean) => void;
}

export interface HandoffOriginMismatch {
  expectedOrigin: string;
  expectedHost: string;
  actualOrigin: string;
  actualHost: string;
  continuePrompt: string | null;
  handoffId?: string | null;
  nonce?: number | null;
  resumeWhen?: BrowserHandoffResumeWhen;
}

export interface LiveBrowserErrorState {
  message: string;
  kind: "connection" | "business";
}

export function parseOriginAndHost(url?: string): { origin: string; host: string } | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return { origin: u.origin, host: u.host };
  } catch {
    return null;
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export function errorMessageOf(err: unknown): string {
  return apiErrorMessage(err, "云端浏览器连接失败，请稍后重试");
}

export function isTakeoverRequiredError(err: unknown): boolean {
  const code = (err as { code?: string })?.code ?? "";
  const msg = errorMessageOf(err);
  return code === "TAKEOVER_REQUIRED" || /TAKEOVER_REQUIRED|请先点击「接管」/.test(msg);
}

export function isTakeoverConflictError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const code = (err as { code?: string })?.code ?? "";
  const msg = errorMessageOf(err);
  return (
    code === "TAKEOVER_ALREADY_HELD" ||
    code === "TAKEOVER_TOKEN_MISMATCH" ||
    /TAKEOVER_ALREADY_HELD|TAKEOVER_TOKEN_MISMATCH|独占接管|租约/.test(msg) ||
    (status === 409 && !/助手正在操作浏览器|AGENT_RUNNING|TAKEOVER_REQUIRED|请先点击「接管」/.test(msg))
  );
}

const BUSINESS_ERROR_CODES = new Set([
  "AGENT_RUNNING", "TAKEOVER_REQUIRED", "TAKEOVER_ALREADY_HELD",
  "TAKEOVER_TOKEN_MISMATCH", "INVALID_URL", "BAD_REQUEST", "ORIGIN_MISMATCH", "TARGET_MISMATCH",
]);

export function isBusinessError(err: unknown, msg: string, code?: string): boolean {
  const status = (err as { status?: number })?.status;
  const errCode = code ?? (err as { code?: string })?.code ?? "";
  if (BUSINESS_ERROR_CODES.has(errCode)) return true;
  if (status === 400 || status === 403 || status === 404 || status === 409 || status === 422) return true;
  return /助手正在操作浏览器|AGENT_RUNNING|TAKEOVER_REQUIRED|请先点击「接管」|独占接管|租约/.test(msg);
}

export function mergeStreamState(prev: LiveBrowserState | null, next: LiveBrowserStatePayload): LiveBrowserState {
  // If old container lacks CDP while an active HTTP screenshot is already displayed, preserve it.
  if (next.cdpAvailable === false && prev?.active) {
    return {
      ...prev,
      cdpAvailable: false,
      agentBusy: next.agentBusy ?? prev.agentBusy,
    };
  }
  return {
    available: true,
    active: next.active,
    agentBusy: next.agentBusy,
    humanTakeover: next.humanTakeover,
    takeoverToken: next.takeoverToken ?? prev?.takeoverToken,
    loading: next.loading,
    url: next.url,
    origin: next.origin ?? parseOriginAndHost(next.url)?.origin,
    targetId: next.targetId ?? prev?.targetId,
    navGen: next.navGen ?? prev?.navGen,
    cdpAvailable: next.cdpAvailable,
    title: next.title,
    viewport: next.viewport ?? prev?.viewport,
    tabs: next.tabs ? [...next.tabs] : prev?.tabs,
    dialog: next.dialog ?? null,
    capturedAt: next.capturedAt ?? Date.now(),
    imageBase64: next.active ? prev?.imageBase64 : undefined,
    mimeType: prev?.mimeType,
  };
}

