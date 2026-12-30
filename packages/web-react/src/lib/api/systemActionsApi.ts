import {
  SYSTEM_ACTION_REFRESH_CATEGORIES,
  SYSTEM_ACTION_RISK_TIERS,
  isSystemActionRefreshCategory,
  type SystemActionDetail,
  type SystemActionRefreshCategory,
  type SystemActionSummary,
} from "@openclaude/protocol/systemActions";
import type { Theme } from "../../hooks/useTheme";
import { applyIntelligentUiSnapshot } from "../intelligentUi";
import { extractPrefs, type PrefsView } from "../modelPreferences";
import type { AuthSession, Preferences } from "../types";
import { fetchWithExecutionGuard } from "./browserTransport";
import { ApiError, AuthEpochStaleError, bearerHeaders, jsonOrThrow } from "./http";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const STATES = new Set([
  "prepared",
  "approved_waiting_browser",
  "executing",
  "succeeded",
  "failed",
  "denied",
  "expired",
  "unknown",
]);
const EXECUTORS = new Set(["master", "control", "browser"]);
const RISK_TIERS = new Set<string>(SYSTEM_ACTION_RISK_TIERS);
export { SYSTEM_ACTION_REFRESH_CATEGORIES, type SystemActionRefreshCategory };
const PREFERENCE_OPERATIONS = new Set(["preferences.update", "plugins.toggle"]);
const NOTIFICATION_OPERATIONS = new Set(["notifications.mark-read", "notifications.read-all"]);
const SESSION_METADATA_OPERATIONS = new Set(["sessions.metadata.update"]);
const SESSION_LIST_OPERATIONS = new Set([
  "sessions.archive.update",
  "sessions.project.move",
  "sessions.model.update",
  "sessions.delete",
]);
const PROJECT_OPERATIONS = new Set([
  "projects.create",
  "projects.update",
  "projects.restore",
  "projects.delete",
]);
const PROJECT_SESSION_SYNC_OPERATIONS = new Set(["projects.restore", "projects.delete"]);
const PLUGIN_OPERATIONS = new Set([
  "plugins.toggle",
  "mcp.remote.create",
  "mcp.remote.update",
  "mcp.remote.toggle",
  "mcp.remote.delete",
]);
const DEVAPI_OPERATIONS = new Set([
  "devapi.keys.create",
  "devapi.keys.revoke",
  "devapi.keys.rotate",
  "devapi.keys.update",
]);
export type ReceiptObserver = (
  receipt: SystemActionSummary,
  context: { assertCurrent: () => void },
) => void | Promise<void>;
export interface SessionMetadataSnapshot {
  id: string;
  title: string;
  pinned: boolean;
  updatedAt: number;
}
export interface SystemReceiptSessionEvent {
  operationId: string;
  sessionId?: string;
  projectId?: string;
}
export interface SystemReceiptProjectEvent {
  operationId: string;
  projectId?: string;
}
export type SystemActionsClient = {
  getSessionMetadataSnapshot(id: string): Promise<SessionMetadataSnapshot>;
  getPreferencesSnapshot(): Promise<Preferences>;
  getInboxUnreadCountSnapshot(): Promise<number>;
  getDetail(id: string): Promise<SystemActionDetail>;
  getResult(id: string): Promise<SystemActionSummary>;
  getConfirmation(id: string): Promise<{ detail: SystemActionDetail; nonce: string }>;
  confirm(id: string, proof: { nonce: string; previewHash: string }): Promise<SystemActionSummary>;
  deny(id: string): Promise<SystemActionSummary>;
  reconcile(id: string): Promise<SystemActionSummary>;
};
function invalidResponse(): never {
  throw new ApiError({
    status: 502,
    code: "SYSTEM_ACTION_INVALID_RESPONSE",
    message: "这项操作无法核验，请刷新状态。",
  });
}
function staleConfirmation(): never {
  throw new ApiError({
    status: 409,
    code: "SYSTEM_ACTION_CONFIRMATION_STALE",
    message: "请重新打开确认。",
  });
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function fields(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((v) => object(v) && typeof v.label === "string" && typeof v.value === "string")
  );
}
function receiptChanges(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= 16 &&
      value.every(
        (v) =>
          object(v) &&
          typeof v.label === "string" &&
          typeof v.after === "string" &&
          (v.before === undefined || typeof v.before === "string"),
      ))
  );
}
function receiptRefreshCategories(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= 16 &&
      value.every((v) => isSystemActionRefreshCategory(v)))
  );
}
function optionalRiskTier(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && RISK_TIERS.has(value));
}
function parsePrefixedReference(reference: unknown, prefix: string): string | undefined {
  if (reference === undefined) return undefined;
  if (typeof reference !== "string" || !reference.startsWith(prefix)) invalidResponse();
  const target = reference.slice(prefix.length);
  if (!target || target.length > 160 || target.includes("\0")) invalidResponse();
  return target;
}
function summary(value: unknown, id: string): SystemActionSummary {
  if (
    !object(value) ||
    value.id !== id ||
    typeof value.operationId !== "string" ||
    typeof value.title !== "string" ||
    typeof value.state !== "string" ||
    !STATES.has(value.state) ||
    typeof value.executor !== "string" ||
    !EXECUTORS.has(value.executor) ||
    !Number.isSafeInteger(value.createdAt) ||
    !Number.isSafeInteger(value.updatedAt) ||
    !Number.isSafeInteger(value.expiresAt) ||
    !optionalRiskTier(value.riskTier)
  )
    invalidResponse();
  const result = value.result;
  if (
    result !== null &&
    (!object(result) ||
      typeof result.summary !== "string" ||
      !["done", "accepted", "awaiting_user"].includes(String(result.completion)) ||
      (result.effectReference !== undefined && typeof result.effectReference !== "string") ||
      (result.code !== undefined && typeof result.code !== "string") ||
      !receiptChanges(result.changes) ||
      !receiptRefreshCategories(result.refreshCategories))
  )
    invalidResponse();
  return value as unknown as SystemActionSummary;
}
function detail(value: unknown, id: string): SystemActionDetail {
  summary(value, id);
  if (!object(value) || typeof value.previewHash !== "string" || !HASH.test(value.previewHash))
    invalidResponse();
  for (const field of [value.replySessionId, value.replyAgentId]) {
    if (field !== undefined && (typeof field !== "string" || !field || field.length > 512)) invalidResponse();
  }
  const p = value.preview;
  if (
    p !== null &&
    (!object(p) ||
      typeof p.title !== "string" ||
      typeof p.description !== "string" ||
      typeof p.scope !== "string" ||
      !fields(p.before) ||
      !fields(p.after) ||
      !Array.isArray(p.consequences) ||
      !p.consequences.every((v) => typeof v === "string") ||
      typeof p.destructive !== "boolean" ||
      !optionalRiskTier(p.riskTier) ||
      !object(p.price) ||
      !["none", "fixed", "usage"].includes(String(p.price.kind)) ||
      typeof p.price.label !== "string" ||
      (p.price.rates !== undefined && !fields(p.price.rates)))
  )
    invalidResponse();
  return value as unknown as SystemActionDetail;
}

/** Each client is bound to one access generation. No approval request is refreshed or replayed. */
export function createSystemActionsApi(options: {
  auth: AuthSession;
  currentAuth: () => AuthSession | null;
  deviceId: string;
  onReceipt?: ReceiptObserver;
  onReceiptError?: () => void;
}): SystemActionsClient {
  const { auth, currentAuth, deviceId, onReceipt, onReceiptError } = options;
  if (!UUID.test(deviceId)) staleConfirmation();
  const captured = auth.snapshot();
  const generation = auth.getAccessGeneration();
  function assertCurrent(): void {
    const now = auth.snapshot();
    if (
      currentAuth() !== auth ||
      !captured.token ||
      now.epoch !== captured.epoch ||
      now.token !== captured.token ||
      auth.getAccessGeneration() !== generation
    )
      throw new AuthEpochStaleError();
  }
  assertCurrent();
  function actionPath(id: string, suffix = ""): string {
    if (!UUID.test(id)) staleConfirmation();
    return `/api/me/system-actions/${encodeURIComponent(id)}${suffix}`;
  }
  function approvalPath(
    id: string,
    action: "challenge" | "confirm" | "deny" | "reconcile",
  ): string {
    if (!UUID.test(id)) staleConfirmation();
    return `/api/auth/system-actions/${encodeURIComponent(id)}/${action}`;
  }
  async function request<T>(
    path: string,
    decode: (value: unknown) => T,
    body?: Record<string, unknown>,
  ): Promise<T> {
    assertCurrent();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetchWithExecutionGuard(path, {
        method: body === undefined ? "GET" : "POST",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        headers: bearerHeaders(captured.token, body !== undefined),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      assertCurrent();
      const value = await jsonOrThrow<unknown>(response);
      assertCurrent();
      return decode(value);
    } catch (error) {
      assertCurrent();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  function reportObserverError(): void {
    try {
      assertCurrent();
      onReceiptError?.();
    } catch {
      /* A stale receipt cannot update another identity. */
    }
  }
  function observe<T extends SystemActionSummary>(receipt: T): T {
    assertCurrent();
    if (onReceipt) {
      try {
        void Promise.resolve(onReceipt(receipt, { assertCurrent })).catch(reportObserverError);
      } catch {
        reportObserverError();
      }
    }
    return receipt;
  }
  const issued = new Map<string, { nonce: string; previewHash: string; expiresAt: number }>();
  const getDetail = async (id: string) =>
    observe(await request(actionPath(id), (value) => detail(value, id)));
  const getResult = async (id: string) =>
    observe(await request(actionPath(id, "/result"), (value) => summary(value, id)));
  return {
    getDetail,
    getResult,
    getSessionMetadataSnapshot: (id) => {
      if (!id || id.length > 160 || id.includes("\0")) invalidResponse();
      return request(`/api/me/sessions/${encodeURIComponent(id)}/metadata`, (value) => {
        if (
          !object(value) ||
          value.id !== id ||
          typeof value.title !== "string" ||
          typeof value.pinned !== "boolean" ||
          !Number.isSafeInteger(value.updatedAt) ||
          (value.updatedAt as number) < 0
        )
          invalidResponse();
        return {
          id,
          title: value.title,
          pinned: value.pinned,
          updatedAt: value.updatedAt as number,
        };
      });
    },
    getPreferencesSnapshot: () =>
      request("/api/me/preferences", (value) => {
        if (!object(value)) invalidResponse();
        return value;
      }),
    getInboxUnreadCountSnapshot: () =>
      request("/api/me/messages/unread_count", (value) => {
        if (
          !object(value) ||
          !Number.isSafeInteger(value.unread_count) ||
          (value.unread_count as number) < 0
        )
          invalidResponse();
        return value.unread_count as number;
      }),
    async getConfirmation(id) {
      issued.delete(id);
      const fresh = await getDetail(id);
      assertCurrent();
      if (
        fresh.state !== "prepared" ||
        fresh.executor !== "master" ||
        !fresh.preview ||
        fresh.expiresAt <= Date.now()
      )
        staleConfirmation();
      const challenge = await request(
        approvalPath(id, "challenge"),
        (value) => {
          if (!object(value) || typeof value.nonce !== "string" || !NONCE.test(value.nonce))
            invalidResponse();
          const next = detail(value.detail, id);
          if (
            next.state !== "prepared" ||
            next.executor !== "master" ||
            !next.preview ||
            next.previewHash !== fresh.previewHash ||
            next.expiresAt <= Date.now()
          )
            staleConfirmation();
          return { detail: next, nonce: value.nonce };
        },
        { deviceId, previewHash: fresh.previewHash },
      );
      issued.set(id, {
        nonce: challenge.nonce,
        previewHash: challenge.detail.previewHash,
        expiresAt: challenge.detail.expiresAt,
      });
      if (issued.size > 64) {
        const oldest = issued.keys().next().value;
        if (oldest !== undefined) issued.delete(oldest);
      }
      return challenge;
    },
    async confirm(id, proof) {
      assertCurrent();
      const expected = issued.get(id);
      issued.delete(id);
      if (
        !expected ||
        expected.nonce !== proof.nonce ||
        expected.previewHash !== proof.previewHash ||
        expected.expiresAt <= Date.now()
      )
        staleConfirmation();
      return observe(
        await request(approvalPath(id, "confirm"), (value) => summary(value, id), {
          deviceId,
          nonce: proof.nonce,
          previewHash: proof.previewHash,
        }),
      );
    },
    async reconcile(id) {
      assertCurrent();
      issued.delete(id);
      return observe(
        await request(approvalPath(id, "reconcile"), (value) => summary(value, id), {}),
      );
    },
    async deny(id) {
      assertCurrent();
      issued.delete(id);
      return observe(await request(approvalPath(id, "deny"), (value) => summary(value, id), {}));
    },
  };
}

export interface SystemReceiptUiBindings {
  applyPreferences: (prefs: PrefsView) => void;
  setTheme: (theme: Theme) => void;
  syncThemeFromServer?: (serverTheme: unknown, fetchedAtMs?: number) => boolean;
  applyInboxUnreadCount?: (count: number) => void;
  applySessionMetadata?: (metadata: SessionMetadataSnapshot) => void;
  refreshSessions?: (event: SystemReceiptSessionEvent) => void | Promise<void>;
  refreshProjects?: (event: SystemReceiptProjectEvent) => void | Promise<void>;
  notifyPluginsChanged?: () => void;
  notifyDevApiChanged?: () => void;
  notifyAdminChanged?: () => void;
  notifyOrgChanged?: () => void;
  notifySkillsChanged?: () => void;
  notifyProjectAssetsChanged?: (event: SystemReceiptProjectEvent) => void | Promise<void>;
}
export type SystemReceiptRefreshCategory =
  | "session_metadata"
  | "session_list"
  | "project"
  | "preferences"
  | "notifications"
  | "plugin"
  | "devapi"
  | "admin";

export function classifySystemReceiptOperation(
  operationId: string,
): SystemReceiptRefreshCategory | null {
  if (SESSION_METADATA_OPERATIONS.has(operationId)) return "session_metadata";
  if (SESSION_LIST_OPERATIONS.has(operationId)) return "session_list";
  if (PROJECT_OPERATIONS.has(operationId)) return "project";
  if (PREFERENCE_OPERATIONS.has(operationId)) return "preferences";
  if (NOTIFICATION_OPERATIONS.has(operationId)) return "notifications";
  if (PLUGIN_OPERATIONS.has(operationId)) return "plugin";
  if (DEVAPI_OPERATIONS.has(operationId) || operationId.startsWith("devapi.keys.")) return "devapi";
  if (operationId.startsWith("admin.")) return "admin";
  return null;
}

export function resolveSystemReceiptRefreshCategories(
  receipt: Pick<SystemActionSummary, "operationId" | "result">,
): SystemActionRefreshCategory[] {
  const protocolCategories = receipt.result?.refreshCategories;
  if (Array.isArray(protocolCategories)) {
    const deduped: SystemActionRefreshCategory[] = [];
    for (const cat of protocolCategories) {
      if (isSystemActionRefreshCategory(cat) && !deduped.includes(cat)) {
        deduped.push(cat);
      }
    }
    return deduped;
  }
  const legacy = classifySystemReceiptOperation(receipt.operationId);
  if (!legacy) return [];
  switch (legacy) {
    case "session_metadata":
      return ["session_metadata"];
    case "session_list":
      return ["session_list"];
    case "project":
      return PROJECT_SESSION_SYNC_OPERATIONS.has(receipt.operationId)
        ? ["projects", "session_list"]
        : ["projects"];
    case "preferences":
      return PLUGIN_OPERATIONS.has(receipt.operationId)
        ? ["preferences", "plugins"]
        : ["preferences"];
    case "notifications":
      return ["notifications"];
    case "plugin":
      return ["plugins"];
    case "devapi":
      return ["devapi"];
    case "admin":
      return ["admin"];
  }
}

/**
 * W4 §6.4.4 completion predicate: only `state === "succeeded"` with `result.completion === "done"`
 * qualifies as completed; `accepted`, `awaiting_user`, `unknown`, and non-terminal states never
 * trigger completion view refreshes.
 */
export function isCompletedSystemActionReceipt(
  receipt: Pick<SystemActionSummary, "state" | "result">,
): boolean {
  return receipt.state === "succeeded" && receipt.result?.completion === "done";
}

/** Loaded with the approval transport, outside the first-screen preload graph. */
export function createSystemReceiptObserver(input: {
  getClient: () => Promise<
    Pick<
      SystemActionsClient,
      "getInboxUnreadCountSnapshot" | "getPreferencesSnapshot" | "getSessionMetadataSnapshot"
    >
  >;
  currentUi: () => SystemReceiptUiBindings;
  preferencesChanged: (update: (revision: number) => number) => void;
  inboxChanged: (update: (revision: number) => number) => void;
  sessionsChanged?: (update: (revision: number) => number) => void;
  projectsChanged?: (update: (revision: number) => number) => void;
  pluginsChanged?: (update: (revision: number) => number) => void;
  devApiChanged?: (update: (revision: number) => number) => void;
  adminChanged?: (update: (revision: number) => number) => void;
  orgChanged?: (update: (revision: number) => number) => void;
  skillsChanged?: (update: (revision: number) => number) => void;
  projectAssetsChanged?: (update: (revision: number) => number) => void;
}): ReceiptObserver {
  const completed = new Set<string>();
  const pending = new Map<string, Promise<void>>();
  let tail = Promise.resolve();
  return (receipt, context) => {
    const categories = resolveSystemReceiptRefreshCategories(receipt);
    if (!categories.length || !isCompletedSystemActionReceipt(receipt)) return;
    try {
      context.assertCurrent();
    } catch (error) {
      return Promise.reject(error);
    }
    if (completed.has(receipt.id)) return;
    const existing = pending.get(receipt.id);
    if (existing) return existing;
    const work = tail.then(async () => {
      context.assertCurrent();
      if (completed.has(receipt.id)) return;
      const ran = new Set<SystemActionRefreshCategory>();
      let notifiedPlugins = false;
      for (const category of categories) {
        if (ran.has(category)) continue;
        ran.add(category);
        if (category === "session_metadata") {
          const reference = receipt.result?.effectReference;
          if (
            typeof reference !== "string" ||
            !reference.startsWith("session:") ||
            !input.currentUi().applySessionMetadata
          )
            invalidResponse();
          const metadata = await (await input.getClient()).getSessionMetadataSnapshot(
            reference.slice(8),
          );
          context.assertCurrent();
          const apply = input.currentUi().applySessionMetadata;
          if (!apply) invalidResponse();
          apply(metadata);
          context.assertCurrent();
          input.sessionsChanged?.((revision) => revision + 1);
        } else if (category === "notifications") {
          const count = await (await input.getClient()).getInboxUnreadCountSnapshot();
          context.assertCurrent();
          input.currentUi().applyInboxUnreadCount?.(count);
          context.assertCurrent();
          input.inboxChanged((revision) => revision + 1);
        } else if (category === "preferences") {
          if (receipt.operationId === "plugins.toggle") {
            parsePrefixedReference(receipt.result?.effectReference, "plugin:");
          }
          const fetchedAtMs = Date.now();
          const snap = await (await input.getClient()).getPreferencesSnapshot();
          context.assertCurrent();
          const prefs = extractPrefs(snap);
          applyIntelligentUiSnapshot(snap);
          context.assertCurrent();
          input.currentUi().applyPreferences(prefs);
          context.assertCurrent();
          const ui = input.currentUi();
          if (ui.syncThemeFromServer) {
            ui.syncThemeFromServer(prefs.theme, fetchedAtMs);
          } else if (prefs.theme !== undefined) {
            ui.setTheme(prefs.theme === "auto" ? "system" : prefs.theme);
          }
          context.assertCurrent();
          ui.notifyPluginsChanged?.();
          notifiedPlugins = true;
          context.assertCurrent();
          input.preferencesChanged((revision) => revision + 1);
        } else if (category === "session_list") {
          const ref = receipt.result?.effectReference;
          const isProjectSync =
            categories.includes("projects") ||
            PROJECT_SESSION_SYNC_OPERATIONS.has(receipt.operationId);
          const sessionId = isProjectSync
            ? undefined
            : parsePrefixedReference(ref, "session:");
          const projectId = isProjectSync
            ? parsePrefixedReference(ref, "project:")
            : undefined;
          await input.currentUi().refreshSessions?.({
            operationId: receipt.operationId,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(projectId !== undefined ? { projectId } : {}),
          });
          context.assertCurrent();
          input.sessionsChanged?.((revision) => revision + 1);
        } else if (category === "projects") {
          const projectId = parsePrefixedReference(receipt.result?.effectReference, "project:");
          await input.currentUi().refreshProjects?.({
            operationId: receipt.operationId,
            projectId,
          });
          context.assertCurrent();
          input.projectsChanged?.((revision) => revision + 1);
        } else if (category === "project_assets") {
          const ref = receipt.result?.effectReference;
          const projectId =
            typeof ref === "string" && ref.startsWith("project:")
              ? parsePrefixedReference(ref, "project:")
              : undefined;
          await input.currentUi().notifyProjectAssetsChanged?.({
            operationId: receipt.operationId,
            projectId,
          });
          context.assertCurrent();
          input.projectAssetsChanged?.((revision) => revision + 1);
        } else if (category === "plugins") {
          if (
            receipt.operationId.startsWith("mcp.remote.") &&
            receipt.result?.effectReference !== undefined
          ) {
            parsePrefixedReference(receipt.result.effectReference, "remote-mcp:");
          }
          if (!notifiedPlugins) {
            input.currentUi().notifyPluginsChanged?.();
            notifiedPlugins = true;
            context.assertCurrent();
          }
          input.pluginsChanged?.((revision) => revision + 1);
        } else if (category === "devapi") {
          input.currentUi().notifyDevApiChanged?.();
          context.assertCurrent();
          input.devApiChanged?.((revision) => revision + 1);
        } else if (category === "admin") {
          input.currentUi().notifyAdminChanged?.();
          context.assertCurrent();
          input.adminChanged?.((revision) => revision + 1);
        } else if (category === "org") {
          input.currentUi().notifyOrgChanged?.();
          context.assertCurrent();
          input.orgChanged?.((revision) => revision + 1);
        } else if (category === "skills") {
          input.currentUi().notifySkillsChanged?.();
          context.assertCurrent();
          input.skillsChanged?.((revision) => revision + 1);
        }
      }
      completed.add(receipt.id);
    });
    pending.set(receipt.id, work);
    work.then(
      () => pending.delete(receipt.id),
      () => pending.delete(receipt.id),
    );
    tail = work.catch(() => {});
    return work;
  };
}
