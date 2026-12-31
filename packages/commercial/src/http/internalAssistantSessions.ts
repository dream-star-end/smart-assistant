/**
 * POST /internal/v3/assistant-sessions
 *
 * Cross-workbench Master PG session bridge for OCV5-1252 Personal Assistant Mode.
 * Allows an authenticated container gateway to list, verify ownership, peek
 * recent messages, and archive/unarchive Master PG sessions belonging to the
 * container's verified user (`c:${identity.userId}`).
 *
 * Trust boundary:
 *   - Container identity verified via `verify` / `makeContainerRequestVerifier(identityRepo)`.
 *   - `userId` is ALWAYS derived from verified `identity.userId` (`c:${identity.userId}`);
 *     any body-supplied `userId` is rejected by `.strict()` Zod schemas.
 *   - Session IDs must pass `isCanonicalSessionId`; primary `web-assistant-*`
 *     sessions are filtered from `list` and blocked from `archive`.
 */

import type { ReadMediaProof } from "../db/sessions/pgMediaProof.js";
import type { ReadSessionProof } from "../db/sessions/pgMemoryProof.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLimitRegistry } from "@openclaude/kernel";
import {
  ASSISTANT_SESSIONS_INTERNAL_PATH,
  isAssistantPrimarySessionId,
  isCanonicalSessionId,
  normalizeAssistantCanonicalUid,
  type AssistantManagedSessionSummary,
  type AssistantQuotaAnomaly,
  type AssistantVisiblePendingDecision,
} from "@openclaude/protocol";
import {
  getChatProjectBindBySessionId,
  getClientSessionCollabParent,
  listClientSessions,
  patchClientSessionMeta,
  readClientTimelinePage,
  verifyClientSessionOwnership,
  type MessageLike,
} from "@openclaude/storage";
import { z } from "zod";
import {
  ContainerIdentityError,
  makeContainerRequestVerifier,
  type ContainerIdentityRepo,
} from "../auth/containerIdentity.js";
import { rootLogger, type Logger } from "../logging/logger.js";
import {
  PendingDecisionError,
  type PendingDecisionsService,
} from "../pendingDecisions/index.js";
import {
  HttpError,
  MAX_BODY_BYTES,
  REQUEST_ID_HEADER,
  ensureRequestId,
  readJsonBody,
  sendError,
  sendJson,
  setSecurityHeaders,
} from "./util.js";

export { ASSISTANT_SESSIONS_INTERNAL_PATH };

const LIST_LIMIT_MIN = 1;
const LIST_LIMIT_MAX = 50;
const PEEK_LIMIT_MIN = 1;
const PEEK_LIMIT_MAX = 30;
const _lim = createLimitRegistry();
_lim.register({
  id: "commercial.internal_assistant_sessions.peek_fetch_limit_max",
  domain: "commercial.internal_assistant_sessions",
  tier: "L2_budget",
  unit: "records",
  rationale: "Bounded oversample cap when filtering non-conversational tool/runtime events from assistant session peek",
  onHit: "truncate_with_ref",
  owner: "commercial-http",
  value: 120,
});
const PEEK_FETCH_LIMIT_MAX = _lim.resolve("commercial.internal_assistant_sessions.peek_fetch_limit_max");
const PEEK_OVERSAMPLE_FACTOR = 6;
const LAST_PREVIEW_MAX_CHARS = 200;
const PEEK_TEXT_MAX_CHARS = 800;

const ListActionSchema = z
  .object({
    action: z.literal("list"),
    includeArchived: z.boolean().optional(),
    limit: z.number().finite().optional(),
  })
  .strict();

const OwnerActionSchema = z
  .object({
    action: z.literal("owner"),
    sessionId: z.string(),
  })
  .strict();

const PeekActionSchema = z
  .object({
    action: z.literal("peek"),
    sessionId: z.string(),
    limit: z.number().finite().optional(),
  })
  .strict();

const ArchiveActionSchema = z
  .object({
    action: z.literal("archive"),
    sessionId: z.string(),
    archived: z.boolean(),
  })
  .strict();

const SyncPrefsActionSchema = z
  .object({
    action: z.literal("sync_prefs"),
    chatAppsSyncEnabled: z.boolean(),
  })
  .strict();

const ChatAppsPushActionSchema = z
  .object({
    action: z.literal("chat_apps_push"),
    outboundId: z.string().min(1).max(128),
    kind: z.enum(["confirmation", "callback", "reminder"]),
    text: z.string().min(1).max(4000),
  })
  .strict();

const VisibleSurfaceActionSchema = z
  .object({
    action: z.literal("visible_surface"),
  })
  .strict();

const ResolvePendingDecisionActionSchema = z
  .object({
    action: z.literal("resolve_pending_decision"),
    decisionId: z.string().min(1).max(256),
    decision: z.enum(["approve", "deny"]),
    reason: z.string().min(1).max(500),
    idempotencyKey: z.string().min(1).max(160).optional(),
  })
  .strict();

const DreamScopeActionSchema = z
  .object({
    action: z.literal("dream_scope"),
    sessionIds: z.array(z.string().refine(isCanonicalSessionId)).min(1).max(128),
  })
  .strict();

const RequestBodySchema = z.discriminatedUnion("action", [
  ListActionSchema,
  z.object({
    action: z.literal("media_proof"),
    agentId: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/),
    originId: z.string().refine(isCanonicalSessionId).optional(),
    project: z.string().max(128).optional(),
    manage: z.literal(true).optional(),
    cursor: z.string().min(1).max(1024).optional(),
    ids: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(32).optional(),
    peers: z.array(z.string().refine(isCanonicalSessionId)).max(32).optional(),
    locators: z.array(z.string().min(1).max(320)).min(1).max(32).optional(),
  }).strict(),
  z.object({
    action: z.literal("memory_proof"),
    originId: z.string().refine(isCanonicalSessionId),
    peers: z.array(z.string().refine(isCanonicalSessionId)).max(96),
    project: z.string().max(128),
    agentId: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/),
  }).strict(),
  DreamScopeActionSchema,
  OwnerActionSchema,
  PeekActionSchema,
  z.object({
    action: z.literal("receipt"),
    sessionId: z.string(),
    clientMessageId: z.string().regex(/^sta-cb-as-[0-9a-f]{32}$/),
  }).strict(),
  ArchiveActionSchema,
  SyncPrefsActionSchema,
  ChatAppsPushActionSchema,
  VisibleSurfaceActionSchema,
  ResolvePendingDecisionActionSchema,
]);

type AssistantSessionsBody = z.infer<typeof RequestBodySchema>;

export interface AssistantSessionsStorage {
  readonly listClientSessions: typeof listClientSessions;
  readonly getClientSessionCollabParent: typeof getClientSessionCollabParent;
  readonly readClientTimelinePage: typeof readClientTimelinePage;
  readonly patchClientSessionMeta: typeof patchClientSessionMeta;
  readonly verifyClientSessionOwnership?: typeof verifyClientSessionOwnership;
  readonly getChatProjectBindBySessionId?: typeof getChatProjectBindBySessionId;
}

export interface InternalAssistantSessionsCtx {
  readonly hostUuid: string;
  readonly boundIp: string;
}

export type ContainerVerifyFn = (
  req: IncomingMessage,
  ctx: InternalAssistantSessionsCtx,
) => Promise<{ userId: number | bigint; containerId?: number }>;

interface CoordinationReceiptDb {
  query(sql: string, params: unknown[]): Promise<{
    rows: { client_message_id: string; status: string; outcome: string | null }[];
  }>;
}

// A send receipt confirms injection, not execution. Join only the visible user messages
// after the owning session lookup, never a session's last turn or a timestamp heuristic.
async function coordinationPeek(
  messages: MessageLike[], userId: string, sessionId: string, db?: CoordinationReceiptDb,
): Promise<Record<string, unknown>[]> {
  const result = messages.map(sanitizePeekMessage);
  if (!db) return result;
  const matches = result.filter((m): m is Record<string, unknown> & { id: string } =>
    m.role === "user" && typeof m.id === "string" && /^sta-cb-as-[0-9a-f]{32}$/.test(m.id));
  if (!matches.length) return result;
  for (const m of matches) m.coordinationDelivery = "unknown";
  try {
    const ids = matches.map(m => m.id);
    const { rows } = await db.query(
      `SELECT client_message_id, status, outcome FROM turn_dispatches
         WHERE user_id = $1 AND session_id = $2 AND client_message_id = ANY($3::text[])
           AND owner_id = 'cron-origin:' || client_message_id`,
      [userId.slice(2), sessionId, ids],
    );
    const byId = new Map(rows.map(row => [row.client_message_id, row]));
    for (const m of matches) {
      const row = byId.get(m.id);
      if (!row) continue;
      if (row.status === "terminal") {
        switch (row.outcome) {
          case "completed":
          case "interrupted":
          case "not_accepted": m.coordinationDelivery = row.outcome; break;
          case "crashed":
          case "executed_error": m.coordinationDelivery = "failed"; break;
        }
      } else if (row.status === "admitted" || row.status === "accepted" || row.status === "rejecting") {
        m.coordinationDelivery = "pending";
      }
    }
  } catch {
    // Receipt lookup is ancillary. An unavailable proof must not hide the original messages.
    rootLogger.warn("assistant_coordination_receipt_unavailable");
  }
  return result;
}

export interface InternalAssistantSessionsDeps {
  readonly readMediaProof?: ReadMediaProof;
  readonly readMemoryProof?: ReadSessionProof;
  readonly coordinationDb?: CoordinationReceiptDb;
  readonly identityRepo?: ContainerIdentityRepo;
  readonly verify?: ContainerVerifyFn;
  readonly storage?: AssistantSessionsStorage;
  readonly getPendingDecisionsService?: () => PendingDecisionsService | undefined;
  readonly checkQuotaAnomaly?: (uid: string) => Promise<AssistantQuotaAnomaly | null>;
  readonly onSyncPrefs?: (uid: string, chatAppsSyncEnabled: boolean) => void | Promise<void>;
  readonly sendAssistantPush?: (
    uid: string,
    outboundId: string,
    text: string,
    kind?: import("../chatApps/notifications.js").ChatPushKind,
  ) => Promise<number | import("../chatApps/notifications.js").ChatPushReceipt> | number;
  readonly logger?: Logger;
}

export type InternalAssistantSessionsHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: InternalAssistantSessionsCtx,
) => Promise<void>;

function clampInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  const int = Math.floor(raw);
  if (int < min) return min;
  if (int > max) return max;
  return int;
}

function isPeekConversationalRecord(msg: MessageLike): boolean {
  if (!msg || typeof msg !== "object") return false;
  if (msg._hiddenRuntimeEvent === true) return false;
  return msg.role === "user" || msg.role === "assistant" || msg.role === "system";
}

function sanitizePeekMessage(msg: MessageLike): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof msg.id === "string") out.id = msg.id;
  if (typeof msg.role === "string") out.role = msg.role;
  if (typeof msg.status === "string") out.status = msg.status;
  if (typeof msg.ts === "number" && Number.isFinite(msg.ts)) out.ts = msg.ts;
  if (typeof msg.text === "string") {
    out.text = msg.text.slice(0, PEEK_TEXT_MAX_CHARS);
  }
  if (typeof msg.content === "string") {
    out.content = msg.content.slice(0, PEEK_TEXT_MAX_CHARS);
  } else if (Array.isArray(msg.content) && typeof out.text !== "string") {
    const joined = msg.content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n");
    if (joined) out.text = joined.slice(0, PEEK_TEXT_MAX_CHARS);
  }
  return out;
}

async function authenticateContainerUser(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: InternalAssistantSessionsCtx,
  requestId: string,
  verifyFn: ContainerVerifyFn | null,
  hasInjectedVerify: boolean,
  log: Logger,
): Promise<string | null> {
  if (!verifyFn) {
    sendError(res, 401, "UNAUTHORIZED", "container identity verification unavailable", requestId);
    return null;
  }
  try {
    const identity = await verifyFn(req, ctx);
    return `c:${identity.userId.toString()}`;
  } catch (err) {
    if (err instanceof ContainerIdentityError || hasInjectedVerify) {
      sendError(res, 401, "UNAUTHORIZED", "container identity verification failed", requestId);
      return null;
    }
    log.warn("assistant_sessions_identity_error", { err });
    sendError(res, 503, "IDENTITY_UNAVAILABLE", "container identity lookup failed", requestId);
    return null;
  }
}

async function parseAssistantSessionsBody(
  req: IncomingMessage,
  res: ServerResponse,
  requestId: string,
): Promise<AssistantSessionsBody | null> {
  try {
    const raw = await readJsonBody(req, MAX_BODY_BYTES);
    const parsed = RequestBodySchema.safeParse(raw);
    if (!parsed.success) {
      sendError(res, 400, "INVALID_BODY", "body schema rejected", requestId);
      return null;
    }
    return parsed.data;
  } catch (err) {
    if (err instanceof HttpError) {
      sendError(res, err.status, err.code, err.message, requestId);
      return null;
    }
    throw err;
  }
}

async function dispatchAssistantSessionsAction(
  body: AssistantSessionsBody,
  userId: string,
  storage: AssistantSessionsStorage,
  deps: Pick<
    InternalAssistantSessionsDeps,
    | "onSyncPrefs"
    | "sendAssistantPush"
    | "coordinationDb"
    | "readMediaProof"
    | "readMemoryProof"
    | "getPendingDecisionsService"
    | "checkQuotaAnomaly"
  >,
  res: ServerResponse,
  requestId: string,
): Promise<void> {
  if (body.action === "media_proof") {
    const proof = await deps.readMediaProof?.(userId, body);
    if (!proof) return sendError(res, 404, "NOT_FOUND", "media proof unavailable", requestId);
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, { ok: true, ...proof });
    return;
  }
  if (body.action === "memory_proof") {
    const proof = await deps.readMemoryProof?.(userId, body);
    if (!proof) return sendError(res, 404, "NOT_FOUND", "memory proof unavailable", requestId);
    sendJson(res, 200, { ok: true, ...proof });
    return;
  }
  if (body.action === "dream_scope") {
    const verifyOwnership = storage.verifyClientSessionOwnership ?? verifyClientSessionOwnership;
    const getProjectBind = storage.getChatProjectBindBySessionId ?? getChatProjectBindBySessionId;
    const scopes: Record<string, { bound: boolean; boardProjectId: string | null }> = {};
    // Outside the grant map: older readers and authorization checks must
    // continue to deny chat projects without a backing work project.
    const unsupported: string[] = [];
    for (const sessionId of new Set(body.sessionIds)) {
      const owner = await verifyOwnership(sessionId, userId);
      if (owner !== "owner") continue;
      const bind = await getProjectBind(sessionId);
      if (!bind) {
        scopes[sessionId] = { bound: false, boardProjectId: null };
      } else if (bind.userId === userId && bind.boardProjectId) {
        scopes[sessionId] = { bound: true, boardProjectId: bind.boardProjectId };
      } else if (bind.userId === userId) {
        unsupported.push(sessionId);
      }
    }
    sendJson(res, 200, { ok: true, scopes, ...(unsupported.length ? { unsupported } : {}) });
    return;
  }
  if (body.action === "visible_surface") {
    const canonicalUid = normalizeAssistantCanonicalUid(userId);
    const service = deps.getPendingDecisionsService?.();
    // Never turn a failed sync into an authoritative "nothing pending".
    // The aggregator caps counts at the requested page size. Fetch one extra
    // so an exact 12 and a truncated view can be distinguished.
    const unavailable = { pendingStatus: "unavailable", pendingDecisions: [] } as const;
    const [surface, quotaAnomaly] = await Promise.all([
      service
        ? service
            .list(canonicalUid, {
              sources: ["turn_permission", "connector_write", "browser_handoff"],
              limit: 13,
            })
            .then((listed) => ({
              pendingStatus: listed.warnings?.length ? "partial" : "ok",
              pendingTruncated: listed.items.length > 12,
              pendingDecisions: listed.items.slice(0, 12).map((item): AssistantVisiblePendingDecision => ({
                id: item.id,
                source: item.source,
                title: item.title.slice(0, 140),
                summary: item.summary.slice(0, 200),
                riskLevel: item.riskLevel,
                createdAt: item.createdAt,
                ...(item.metadata?.requiresInteractiveAnswer === true
                  ? { requiresInteractiveAnswer: true }
                  : {}),
              })),
            }))
            .catch(() => unavailable)
        : Promise.resolve(unavailable),
      deps.checkQuotaAnomaly
        ? deps.checkQuotaAnomaly(canonicalUid).catch(() => null)
        : Promise.resolve(null),
    ]);
    sendJson(res, 200, { ok: true, ...surface, quotaAnomaly });
    return;
  }

  if (body.action === "resolve_pending_decision") {
    const canonicalUid = normalizeAssistantCanonicalUid(userId);
    const service = deps.getPendingDecisionsService?.();
    if (!service) {
      sendError(res, 503, "PENDING_DECISIONS_UNAVAILABLE", "pending decisions service unavailable", requestId);
      return;
    }
    if (body.decisionId.startsWith("browser_handoff:")) {
      sendError(
        res,
        422,
        "INTERACTIVE_BROWSER_HANDOFF_REQUIRED",
        "browser handoff requires direct interactive takeover in the browser UI",
        requestId,
      );
      return;
    }
    if (
      !body.decisionId.startsWith("turn_permission:") &&
      !body.decisionId.startsWith("connector_write:")
    ) {
      sendError(res, 400, "UNSUPPORTED_DECISION_SOURCE", "unsupported platform decision id", requestId);
      return;
    }
    try {
      const result = await service.resolve(canonicalUid, body.decisionId, {
        decision: body.decision,
        reason: `个人助理落实用户口头决定：${body.reason.trim().slice(0, 300)}`,
        originChannel: "web",
        idempotencyKey: body.idempotencyKey,
      });
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      if (err instanceof PendingDecisionError) {
        sendError(res, err.httpStatus, err.code, err.message, requestId);
        return;
      }
      throw err;
    }
    return;
  }

  if (body.action === "sync_prefs") {
    const canonicalUid = normalizeAssistantCanonicalUid(userId);
    await deps.onSyncPrefs?.(canonicalUid, body.chatAppsSyncEnabled);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (body.action === "chat_apps_push") {
    const canonicalUid = normalizeAssistantCanonicalUid(userId);
    const rawDelivered = deps.sendAssistantPush
      ? await deps.sendAssistantPush(canonicalUid, body.outboundId, body.text, body.kind)
      : 0;
    const count = typeof rawDelivered === "number" ? rawDelivered : rawDelivered.delivered;
    const delivered = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    sendJson(res, 200, {
      ok: true,
      delivered,
      ...(typeof rawDelivered === "object" ? { outcome: rawDelivered.outcome } : {}),
    });
    return;
  }

  if (body.action === "list") {
    const limit = clampInt(body.limit, LIST_LIMIT_MAX, LIST_LIMIT_MIN, LIST_LIMIT_MAX);
    const result = await storage.listClientSessions(userId, {
      includeArchived: Boolean(body.includeArchived),
      limit: limit + 1,
    });
    const sessions: AssistantManagedSessionSummary[] = result.sessions
      .filter((s) => !isAssistantPrimarySessionId(s.id))
      .slice(0, limit)
      .map((s) => ({
        sessionId: s.id,
        title: s.title,
        agentId: s.agentId,
        archived: Boolean(s.archived),
        pinned: Boolean(s.pinned),
        messageCount: s.messageCount,
        ...(typeof s.lastMessagePreview === "string"
          ? { lastMessagePreview: s.lastMessagePreview.slice(0, LAST_PREVIEW_MAX_CHARS) }
          : {}),
        updatedAt: s.updatedAt,
      }));
    sendJson(res, 200, { ok: true, sessions });
    return;
  }

  if (!isCanonicalSessionId(body.sessionId)) {
    sendError(res, 400, "INVALID_SESSION_ID", "invalid sessionId", requestId);
    return;
  }

  if (body.action === "receipt") {
    // Exact, owner-scoped proof. No history, transcript or synthetic new turn.
    const row = await storage.getClientSessionCollabParent(body.sessionId, userId);
    const evidence = row && deps.coordinationDb
      ? await coordinationPeek([{ role: "user", id: body.clientMessageId }], userId, body.sessionId, deps.coordinationDb)
      : [];
    sendJson(res, 200, {
      ok: true, sessionId: body.sessionId, clientMessageId: body.clientMessageId,
      delivery: evidence[0]?.coordinationDelivery ?? "unknown",
    });
    return;
  }
  if (body.action === "owner") {
    const row = await storage.getClientSessionCollabParent(body.sessionId, userId);
    sendJson(res, 200, {
      ok: true,
      session: row ? { sessionId: body.sessionId, agentId: row.agentId } : null,
    });
    return;
  }

  if (body.action === "peek") {
    const limit = clampInt(body.limit, PEEK_LIMIT_MAX, PEEK_LIMIT_MIN, PEEK_LIMIT_MAX);
    const fetchLimit = Math.min(
      PEEK_FETCH_LIMIT_MAX,
      Math.max(limit * PEEK_OVERSAMPLE_FACTOR, PEEK_LIMIT_MAX),
    );
    const page = await storage.readClientTimelinePage(body.sessionId, userId, null, fetchLimit);
    if (!page) {
      sendError(res, 404, "SESSION_NOT_FOUND", "session not found", requestId);
      return;
    }
    const conversational = page.messages.filter(isPeekConversationalRecord).slice(-limit);
    const messages = await coordinationPeek(conversational, userId, body.sessionId, deps.coordinationDb);
    sendJson(res, 200, { ok: true, messages });
    return;
  }

  if (isAssistantPrimarySessionId(body.sessionId)) {
    sendError(
      res,
      403,
      "PRIMARY_SESSION_PROTECTED",
      "cannot archive primary assistant session",
      requestId,
    );
    return;
  }

  const patched = await storage.patchClientSessionMeta(body.sessionId, userId, {
    archived: Boolean(body.archived),
  });
  if (!patched.ok) {
    sendError(res, 404, "SESSION_NOT_FOUND", "session not found", requestId);
    return;
  }
  sendJson(res, 200, { ok: true });
}

export function makeInternalAssistantSessionsHandler(
  deps: InternalAssistantSessionsDeps,
): InternalAssistantSessionsHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: "internalAssistantSessions" });
  const verifyFn =
    deps.verify ?? (deps.identityRepo ? makeContainerRequestVerifier(deps.identityRepo) : null);
  const storage: AssistantSessionsStorage = deps.storage ?? {
    listClientSessions,
    getClientSessionCollabParent,
    readClientTimelinePage,
    patchClientSessionMeta,
    verifyClientSessionOwnership,
    getChatProjectBindBySessionId,
  };

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res);
    const requestId = ensureRequestId(req);
    res.setHeader(REQUEST_ID_HEADER, requestId);

    if (req.method !== "POST") {
      sendError(res, 405, "METHOD_NOT_ALLOWED", "POST required", requestId);
      return;
    }

    const userId = await authenticateContainerUser(
      req,
      res,
      ctx,
      requestId,
      verifyFn,
      deps.verify !== undefined,
      log,
    );
    if (!userId) return;

    const body = await parseAssistantSessionsBody(req, res, requestId);
    if (!body) return;

    try {
      await dispatchAssistantSessionsAction(body, userId, storage, deps, res, requestId);
    } catch (err) {
      log.warn("assistant_sessions_action_failed", { action: body.action, userId, err });
      sendError(
        res,
        503,
        "ASSISTANT_SESSIONS_UNAVAILABLE",
        "assistant sessions bridge failed",
        requestId,
      );
    }
  };
}
