import type { QqBindingStatus } from "../api";
import type { AuthSession } from "../types";
import { fetchAuthenticatedJson } from "./http";

export type ChatPlatform = "wechat" | "qq" | "wecom" | "feishu" | "dingtalk";
export type ChatAbility = "text" | "receive" | "send" | "stream" | "push";
export type ChatAbilityState = "ok" | "failed" | "limited" | "unsupported";
export type ChatNotificationPrefs = {
  primary?: ChatPlatform;
  backup?: ChatPlatform;
  quiet?: { start: string; end: string; zone: string };
};
export interface AppBinding {
  healthAt?: number;
  pendingFiles?: number;
  recovering?: boolean;
  health?: Partial<Record<ChatAbility, ChatAbilityState>>;
  platform: ChatPlatform;
  revision: string;
  agent: string;
  model: string;
  verified: boolean;
  state: "connecting" | "online" | "retrying" | "failed" | "paused";
  group: boolean;
  notify: boolean;
  qqReminders?: boolean;
  lastReply?: string;
  error?: string;
  code?: string;
  expires?: number;
}
export type ChatAppList = {
  items: AppBinding[];
  assistantSync?: boolean;
  /** Omitted by older servers; null means loading failed, not a reset. */
  preferences?: ChatNotificationPrefs | null;
  qqShared?: (QqBindingStatus & { push?: boolean }) | null;
};
export interface Step {
  status: "scan" | "wait" | "expired" | "pending" | "ok" | "cancelled";
  url?: string;
  id?: string;
  interval?: number;
  expires?: number;
}
export type ChatDelivery = {
  sessionPath?: string;
  files: { path: string; filename: string; unavailable?: "changed" | "missing" }[];
  expiresInMs: number;
};
const endpoint = "/api/me/chat-apps";
export const chatAppsApi = {
  delivery: (auth: AuthSession, id: string, signal: AbortSignal) =>
    fetchAuthenticatedJson<ChatDelivery>(auth, endpoint + "?delivery=" + encodeURIComponent(id), {
      cache: "no-store",
      signal,
    }),
  list: (auth: AuthSession) =>
    fetchAuthenticatedJson<ChatAppList>(auth, endpoint, { cache: "no-store" }),
  change: (
    auth: AuthSession,
    platform: ChatPlatform,
    action: string,
    data: Record<string, unknown>,
    signal?: AbortSignal,
  ) =>
    fetchAuthenticatedJson<Step>(auth, endpoint, {
      method: "POST",
      signal,
      body: JSON.stringify({ ...data, platform, action }),
    }),
};
