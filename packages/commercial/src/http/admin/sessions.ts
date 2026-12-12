/**
 * /api/admin/sessions — admin 侧只读查看用户会话内容。
 *
 * 入口:
 *   - GET  /api/admin/sessions/:id[?user_id=:userId&offset&limit] 旧诊断分页
 *   - GET  /api/admin/sessions/:id?user_id=:userId&view=timeline  对话 UI 热尾快照
 *   - GET  /api/admin/sessions/:id/archive?user_id=:userId&before&limit
 *   - POST /api/admin/sessions/:id/media-sign?user_id=:userId     目标用户媒体短签
 *   - POST /api/admin/sessions/:id/tape/:source/recovery?user_id=:userId
 *                                                            授权一次无损 tape 恢复
 *
 * 鉴权:
 *   - requireAdminVerifyDb(每次 DB 复核 admin 角色)
 *   - 比普通 list 接口更严: 这个接口暴露用户完整对话内容,
 *     不能仅靠 JWT TTL 内还有效就放行 —— 万一 admin 已被降权,
 *     必须靠 DB 反查拦截
 *
 * 审计语义:
 *   - 读取完整用户会话也写低敏 admin_audit,但只记录谁看了哪个 session /
 *     分页范围 / requestId,不记录 message 内容。
 *
 * user_id scope:
 *   - 不带 ?user_id= → admin override,任何 session 都能拿
 *   - 带 ?user_id=N → cross-check sessionUserId === `c:N`,不匹配返回 404
 *     (避免前端从用户详情页点 row 却显示别人的会话,混淆)
 *   注意:URL 上 user_id 是裸 bigint(例如 ?user_id=1),内部转 `c:1` 再喂
 *   storage 层 —— commercial namespace 在 master SQLite 里始终带 c: 前缀
 *   (见 handlers.ts:1592 / internalServerAuthored.ts:400 的同款 inline 约定)。
 *   忘加前缀会让 session_id 即便对了 user_id 也永远 0 行 → 404。
 *
 * 返回 messages 含 tool_use / tool_result blocks:
 *   - admin = boss 本人(single-admin personal platform),诊断需要完整对话脉络
 *   - storage 层 MAX_SESSION_BYTES=4MB 已经兜底体积上限,无需后端再做 sanitize
 *   - 如果未来 admin 角色扩散到多人,再加 ?include_tools=0 默认开关
 *
 * Response-level 分页(?offset & ?limit):
 *   - 目的:大会话(数百条消息 + tool_result blob)一次性塞进前端会拖死浏览器
 *     渲染。前端在 modal 内分批拉,首屏 50 条 + "加载更多" 累加。
 *   - **这不是 storage-level pagination** —— SQLite client_sessions.messages 是
 *     单 JSON TEXT,DB 必然全行读;切片只发生在 handler return 前。省的是网络
 *     和前端 JSON parse + DOM,不是磁盘 IO。如果未来要真增量,需另立 message-level
 *     schema(本次不做)。
 *   - offset 默认 0,limit 默认 50。**越界直接 400**(不 silent clamp):
 *     offset ∉ [0, 100000] / limit ∉ [1, 200] 都按 VALIDATION 报错,
 *     避免 boss 调试时非法参数被悄悄替换成默认值反而难定位。
 *   - 返回里附 total_messages / offset / limit / has_more 供前端推 nextOffset。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve as resolvePath } from "node:path";
import { parseByteRange } from "@openclaude/gateway";
import { isPersistedClientMessageId } from "@openclaude/protocol";
import { HttpError, readJsonBody, sendJson } from "../util.js";
import { requireAdminVerifyDb } from "../../admin/requireAdmin.js";
import type { CommercialHttpDeps, RequestContext } from "../handlers.js";
import {
  getClientSession,
  readClientTimelinePage,
  encodeClientTimelineCursor,
  decodeClientTimelineCursor,
  ClientTimelineCursorStaleError,
  listTurnTapeRecords,
  readArchivedMessages,
  readTapeRecordPayloadChunk,
  readUserMessagePayload,
} from "@openclaude/storage";
import { parseBigintIdParam } from "./_shared.js";
import { getPool } from "../../db/index.js";
import { readTurnDiagnostics } from "../../admin/turnDiagnostics.js";
import { writeAdminAudit } from "../../admin/audit.js";
import {
  authorizeTurnTapeRecovery,
  TurnTapeRecoveryError,
} from "../../admin/turnTapeRecovery.js";
import {
  DEFAULT_SIGN_TTL_MS,
  buildOpaqueMediaFileUrl,
  buildOpaqueSignedUrl,
  extractApiMediaFilename,
  isContainerPathAllowed,
  normalizeSignBatchInput,
  signTtlMsForPath,
} from "../mediaSign.js";

// session id 在 client_sessions 表是 TEXT PRIMARY KEY,
// 实际格式有 UUID / web-... / nanoid 等,统一收口为字母数字 + '-_',
// 1..128 字符。bigint extractTailId 不适用。
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TAPE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const COMMERCIAL_SESSION_USER_RE = /^c:[1-9][0-9]{0,18}$/;

export type AdminSessionRoute =
  | { sessionId: string; kind: "detail" | "archive" | "timeline" | "turns" | "media-sign" }
  | { sessionId: string; kind: "tape-records"; tapeId: string }
  | { sessionId: string; kind: "tape-payload"; tapeId: string; recordOrdinal: number }
  | { sessionId: string; kind: "tape-recovery"; tapeId: string }
  | { sessionId: string; kind: "user-payload"; messageId: string };

export function parseAdminSessionRoute(url: URL): AdminSessionRoute {
  const tail = url.pathname.slice("/api/admin/sessions/".length);
  const parts = tail.split("/");
  const sessionId = parts[0] ?? "";
  const invalid = (): never => {
    throw new HttpError(400, "VALIDATION", "invalid session id in URL", {
      issues: [{ path: "id", message: tail }],
    });
  };
  if (!SESSION_ID_RE.test(sessionId)) invalid();
  if (parts.length === 1) return { sessionId, kind: "detail" };
  if (parts.length === 2 && parts[1] === "turns") return { sessionId, kind: "turns" };
  if (parts.length === 2 && parts[1] === "archive") return { sessionId, kind: "archive" };
  if (parts.length === 2 && parts[1] === "timeline") return { sessionId, kind: "timeline" };
  if (parts.length === 2 && parts[1] === "media-sign") return { sessionId, kind: "media-sign" };
  if (parts.length === 4 && parts[1] === "tape" && parts[3] === "records") {
    const tapeId = parts[2] ?? "";
    if (!TAPE_ID_RE.test(tapeId)) invalid();
    return { sessionId, kind: "tape-records", tapeId };
  }
  if (parts.length === 4 && parts[1] === "tape" && parts[3] === "recovery") {
    const tapeId = parts[2] ?? "";
    if (!TAPE_ID_RE.test(tapeId)) invalid();
    return { sessionId, kind: "tape-recovery", tapeId };
  }
  if (
    parts.length === 6 && parts[1] === "tape" && parts[3] === "records" &&
    parts[5] === "payload"
  ) {
    const tapeId = parts[2] ?? "";
    const ordinalRaw = parts[4] ?? "";
    const recordOrdinal = Number(ordinalRaw);
    if (
      !TAPE_ID_RE.test(tapeId) || !/^(0|[1-9][0-9]*)$/.test(ordinalRaw) ||
      !Number.isSafeInteger(recordOrdinal)
    ) invalid();
    return { sessionId, kind: "tape-payload", tapeId, recordOrdinal };
  }
  if (parts.length === 4 && parts[1] === "messages" && parts[3] === "payload") {
    let messageId = "";
    try {
      messageId = decodeURIComponent(parts[2] ?? "");
    } catch {
      invalid();
    }
    if (!isPersistedClientMessageId(messageId)) invalid();
    return { sessionId, kind: "user-payload", messageId };
  }
  return invalid();
}

/** offset / limit 解析,失败抛 400 VALIDATION。 */
function parsePagingParams(url: URL): { offset: number; limit: number } {
  const offRaw = url.searchParams.get("offset");
  const limRaw = url.searchParams.get("limit");
  let offset = 0;
  let limit = 50;
  if (offRaw != null) {
    const n = Number(offRaw);
    if (!Number.isInteger(n) || n < 0 || n > 100_000) {
      throw new HttpError(400, "VALIDATION", "offset must be integer in [0, 100000]", {
        issues: [{ path: "offset", message: offRaw }],
      });
    }
    offset = n;
  }
  if (limRaw != null) {
    const n = Number(limRaw);
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new HttpError(400, "VALIDATION", "limit must be integer in [1, 200]", {
        issues: [{ path: "limit", message: limRaw }],
      });
    }
    limit = n;
  }
  return { offset, limit };
}

export function parseArchivePagingParams(url: URL): { before: number; limit: number } {
  const beforeRaw = url.searchParams.get("before");
  const limitRaw = url.searchParams.get("limit");
  let before = 0;
  let limit = 100;
  if (beforeRaw != null && beforeRaw !== "") {
    const n = Number(beforeRaw);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new HttpError(400, "VALIDATION", "before must be a non-negative safe integer", {
        issues: [{ path: "before", message: beforeRaw }],
      });
    }
    before = n;
  }
  if (limitRaw != null && limitRaw !== "") {
    const n = Number(limitRaw);
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new HttpError(400, "VALIDATION", "limit must be integer in [1, 200]", {
        issues: [{ path: "limit", message: limitRaw }],
      });
    }
    limit = n;
  }
  return { before, limit };
}

export function parseTapePagingParams(url: URL): {
  cursor: number;
  limit: number;
  before?: number | null;
} {
  const cursorRaw = url.searchParams.get("cursor");
  const beforeRaw = url.searchParams.get("before");
  const limitRaw = url.searchParams.get("limit");
  let cursor = 0;
  let limit = 200;
  if (cursorRaw != null && cursorRaw !== "") {
    const parsed = Number(cursorRaw);
    if (!/^(0|[1-9][0-9]*)$/.test(cursorRaw) || !Number.isSafeInteger(parsed)) {
      throw new HttpError(400, "VALIDATION", "cursor must be a non-negative safe integer", {
        issues: [{ path: "cursor", message: cursorRaw }],
      });
    }
    cursor = parsed;
  }
  if (limitRaw != null && limitRaw !== "") {
    const parsed = Number(limitRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
      throw new HttpError(400, "VALIDATION", "limit must be integer in [1, 200]", {
        issues: [{ path: "limit", message: limitRaw }],
      });
    }
    limit = parsed;
  }
  let before: number | null | undefined;
  if (beforeRaw !== null) {
    if (beforeRaw === "tail") before = null;
    else {
      const parsed = Number(beforeRaw);
      if (!/^[1-9][0-9]*$/.test(beforeRaw) || !Number.isSafeInteger(parsed)) {
        throw new HttpError(400, "VALIDATION", "before must be tail or a positive safe integer", {
          issues: [{ path: "before", message: beforeRaw }],
        });
      }
      before = parsed;
    }
  }
  return { cursor, limit, ...(beforeRaw !== null ? { before } : {}) };
}

function scopedSessionUserId(url: URL): { rawUserId?: string; scopedUserId?: string } {
  const rawUserId = parseBigintIdParam(url.searchParams.get("user_id"), "user_id");
  return { rawUserId, scopedUserId: rawUserId ? `c:${rawUserId}` : undefined };
}

type AdminPayloadPart = {
  bytes: Buffer;
  offset: number;
  totalBytes: number;
  msgId: string;
  role: string;
  contentSha256: string;
};

async function serveAdminExactPayload(
  req: IncomingMessage,
  res: ServerResponse,
  head: AdminPayloadPart,
  readPart: (offset: number, length: number) => Promise<AdminPayloadPart | null>,
): Promise<void> {
  const rawRange = req.headers.range;
  const rangeHeader = Array.isArray(rawRange) ? rawRange[0] : rawRange;
  const range = parseByteRange(rangeHeader, head.totalBytes);
  const start = range?.start ?? 0;
  const endExclusive = range ? range.end + 1 : head.totalBytes;
  const contentLength = Math.max(0, endExclusive - start);
  res.writeHead(range ? 206 : 200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": contentLength,
    "Accept-Ranges": "bytes",
    ETag: `"${head.contentSha256}"`,
    "X-OpenClaude-Record-Id": head.msgId,
    "X-OpenClaude-Record-Role": head.role,
    "X-OpenClaude-Content-Sha256": head.contentSha256,
    ...(range ? { "Content-Range": `bytes ${start}-${endExclusive - 1}/${head.totalBytes}` } : {}),
  });
  if (req.method === "HEAD" || contentLength === 0) {
    res.end();
    return;
  }
  let offset = start;
  while (offset < endExclusive && !res.destroyed) {
    const part = await readPart(offset, Math.min(1024 * 1024, endExclusive - offset));
    if (
      !part || part.offset !== offset || part.bytes.length === 0 ||
      part.offset + part.bytes.length > endExclusive ||
      part.msgId !== head.msgId || part.role !== head.role ||
      part.contentSha256 !== head.contentSha256 || part.totalBytes !== head.totalBytes
    ) {
      res.destroy(new Error("immutable admin payload changed during stream"));
      return;
    }
    offset += part.bytes.length;
    if (!res.write(part.bytes)) {
      if (res.destroyed) return;
      const drained = await new Promise<boolean>((resolve) => {
        const finish = (value: boolean) => {
          res.off("drain", onDrain);
          res.off("close", onClose);
          res.off("error", onClose);
          resolve(value);
        };
        const onDrain = () => finish(true);
        const onClose = () => finish(false);
        res.once("drain", onDrain);
        res.once("close", onClose);
        res.once("error", onClose);
      });
      if (!drained) return;
    }
  }
  if (!res.destroyed) res.end();
}

export async function handleAdminGetSession(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await requireAdminVerifyDb(req, deps.jwtSecret);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const route = parseAdminSessionRoute(url);
  if (route.kind === "media-sign") {
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "media-sign requires POST");
  }
  const sessionId = route.sessionId;
  // 可选 user_id scope —— 带就走 cross-check 路径(避免点 A 用户行看到 B 用户 session)。
  // 注意 namespace:URL 接收裸 bigint,内部拼 `c:${id}` 喂 storage(避免 `c:undefined`,
  // 不带 user_id 仍走 admin override = getClientSession 的 userId 形参 undefined 分支)。
  const { scopedUserId } = scopedSessionUserId(url);
  if (route.kind !== "tape-payload" && route.kind !== "user-payload" && req.method !== "GET") {
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "admin session reads require GET");
  }

  if (route.kind === "turns") {
    if (!scopedUserId) throw new HttpError(400, "VALIDATION", "user_id required");
    const session = await getClientSession(sessionId, scopedUserId, { view: "timeline" });
    if (!session || session.userId !== scopedUserId || session.id !== sessionId) {
      throw new HttpError(404, "NOT_FOUND", "session not found");
    }
    const report = await readTurnDiagnostics(getPool(), session.userId, sessionId);
    await writeAdminAudit(getPool(), {
      adminId: admin.id, action: "sessions.read", target: `session:${sessionId}`, before: null,
      after: {
        mode: "turns", session_id: sessionId, target_user_id: session.userId,
        returned_turns: report.turns.length, unknown: report.unknown, request_id: ctx.requestId,
      },
      ip: ctx.clientIp, userAgent: ctx.userAgent,
    });
    res.setHeader("Cache-Control", "private, no-store");
    sendJson(res, 200, report);
    return;
  }

  if (route.kind === "tape-records") {
    const session = await getClientSession(sessionId, scopedUserId, { view: "timeline" });
    if (!session) throw new HttpError(404, "NOT_FOUND", "session not found");
    const { cursor, limit, before } = parseTapePagingParams(url);
    const page = await listTurnTapeRecords(sessionId, session.userId, route.tapeId, cursor, limit, before);
    if (!page) throw new HttpError(404, "NOT_FOUND", "turn tape not found");
    await writeAdminAudit(getPool(), {
      adminId: admin.id,
      action: "sessions.read",
      target: `session:${sessionId}`,
      before: null,
      after: {
        mode: "tape-records",
        session_id: sessionId,
        target_user_id: session.userId,
        scoped_user_id: scopedUserId ?? null,
        tape_id: route.tapeId,
        cursor,
        limit,
        returned_records: page.records.length,
        next_cursor: page.nextCursor,
        request_id: ctx.requestId,
      },
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
    });
    sendJson(res, 200, page);
    return;
  }

  if (route.kind === "tape-payload" || route.kind === "user-payload") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      throw new HttpError(405, "METHOD_NOT_ALLOWED", "payload reads require GET or HEAD");
    }
    const session = await getClientSession(sessionId, scopedUserId, { view: "timeline" });
    if (!session) throw new HttpError(404, "NOT_FOUND", "session not found");
    const readPart = route.kind === "tape-payload"
      ? async (offset: number, length: number): Promise<AdminPayloadPart | null> => {
          const part = await readTapeRecordPayloadChunk(
            sessionId,
            session.userId,
            route.tapeId,
            route.recordOrdinal,
            offset,
            length,
          );
          return part
            ? {
                bytes: part.chunk,
                offset: part.start,
                totalBytes: part.totalBytes,
                msgId: part.msgId,
                role: part.role,
                contentSha256: part.contentSha256,
              }
            : null;
        }
      : async (offset: number, length: number): Promise<AdminPayloadPart | null> => {
          const part = await readUserMessagePayload(
            sessionId,
            session.userId,
            route.messageId,
            offset,
            length,
          );
          return part
            ? {
                bytes: part.payload,
                offset: part.offset,
                totalBytes: part.totalBytes,
                msgId: part.msgId,
                role: part.role,
                contentSha256: part.contentSha256,
              }
            : null;
        };
    const head = await readPart(0, 1);
    if (!head) throw new HttpError(404, "NOT_FOUND", "payload not found");
    // Audit every HTTP read. A browser normally probes with HEAD before Range,
    // but that client convention is not a security boundary: a direct Range
    // GET must leave its own metadata-only audit row as well.
    await writeAdminAudit(getPool(), {
      adminId: admin.id,
      action: "sessions.read",
      target: `session:${sessionId}`,
      before: null,
      after: {
        mode: route.kind,
        session_id: sessionId,
        target_user_id: session.userId,
        scoped_user_id: scopedUserId ?? null,
        ...(route.kind === "tape-payload"
          ? { tape_id: route.tapeId, record_ordinal: route.recordOrdinal }
          : { message_id: route.messageId }),
        payload_bytes: head.totalBytes,
        request_id: ctx.requestId,
      },
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
    });
    await serveAdminExactPayload(req, res, head, readPart);
    return;
  }

  if (route.kind === "timeline") {
    const session = await getClientSession(sessionId, scopedUserId, { view: "timeline" });
    if (!session) throw new HttpError(404, "NOT_FOUND", "session not found");
    const rawCursor = url.searchParams.get("cursor");
    const cursor = rawCursor === null ? null : decodeClientTimelineCursor(rawCursor);
    if (rawCursor !== null && cursor === null) {
      throw new HttpError(400, "VALIDATION", "invalid timeline cursor");
    }
    const rawLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(200, Math.floor(rawLimit))
      : 100;
    let page;
    try {
      page = await readClientTimelinePage(sessionId, session.userId, cursor, limit);
    } catch (error) {
      if (error instanceof ClientTimelineCursorStaleError) {
        throw new HttpError(409, "CONFLICT", "timeline cursor stale");
      }
      throw error;
    }
    if (!page) throw new HttpError(404, "NOT_FOUND", "session not found");
    await writeAdminAudit(getPool(), {
      adminId: admin.id,
      action: "sessions.read",
      target: `session:${sessionId}`,
      before: null,
      after: {
        mode: "timeline-page",
        session_id: sessionId,
        target_user_id: session.userId,
        scoped_user_id: scopedUserId ?? null,
        limit,
        returned_messages: page.messages.length,
        has_more: page.hasMore,
        timeline_generation: page.timelineGeneration,
        request_id: ctx.requestId,
      },
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
    });
    sendJson(res, 200, {
      session_id: sessionId,
      messages: page.messages,
      next_cursor: page.nextCursor ? encodeClientTimelineCursor(page.nextCursor) : null,
      has_more: page.hasMore,
      timeline_generation: page.timelineGeneration,
      history_revision: page.historyRevision,
      snapshot_max_seq: page.snapshotMaxSeq,
    });
    return;
  }

  if (route.kind === "archive") {
    const { before, limit } = parseArchivePagingParams(url);
    // owner 必须经 storage backend 从权威会话行派生，不能信任前端 user_id；同时避免
    // HTTP 层直连 client_sessions，保持 SQLite/PG backend 的单一抽象边界。
    const session = await getClientSession(sessionId, scopedUserId, { view: "timeline" });
    if (!session) throw new HttpError(404, "NOT_FOUND", "session not found");
    const page = await readArchivedMessages(
      sessionId,
      session.userId,
      before,
      limit,
      { view: "timeline" },
    );
    await writeAdminAudit(getPool(), {
      adminId: admin.id,
      action: "sessions.read",
      target: `session:${sessionId}`,
      before: null,
      after: {
        mode: "archive",
        session_id: sessionId,
        target_user_id: session.userId,
        scoped_user_id: scopedUserId ?? null,
        before_seq: before,
        limit,
        returned_messages: page.messages.length,
        oldest_seq: page.oldestSeq,
        has_more: page.hasMore,
        request_id: ctx.requestId,
      },
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
    });
    sendJson(res, 200, {
      session_id: sessionId,
      messages: page.messages,
      oldest_seq: page.oldestSeq,
      has_more: page.hasMore,
    });
    return;
  }

  const view = url.searchParams.get("view");
  if (view !== null && view !== "timeline") {
    throw new HttpError(400, "VALIDATION", "view must be timeline", {
      issues: [{ path: "view", message: view }],
    });
  }
  const { offset, limit } = parsePagingParams(url);
  const s = await getClientSession(
    sessionId,
    scopedUserId,
    view === "timeline" ? { view: "timeline" } : undefined,
  );
  if (!s) throw new HttpError(404, "NOT_FOUND", "session not found");

  // Timeline mode is the same exact latest page as the user surface. Thinking,
  // tools, agent groups and final output are peers in this one stream.
  if (view === "timeline") {
    const messages = Array.isArray(s.messages) ? s.messages : [];
    await writeAdminAudit(getPool(), {
      adminId: admin.id,
      action: "sessions.read",
      target: `session:${sessionId}`,
      before: null,
      after: {
        mode: "timeline",
        session_id: sessionId,
        target_user_id: s.userId,
        scoped_user_id: scopedUserId ?? null,
        returned_messages: messages.length,
        archived_count: s.archivedCount ?? 0,
        request_id: ctx.requestId,
      },
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
    });
    sendJson(res, 200, {
      session: {
        id: s.id,
        user_id: s.userId,
        agent_id: s.agentId,
        title: s.title,
        pinned: s.pinned,
        created_at: s.createdAt,
        last_at: s.lastAt,
        updated_at: s.updatedAt,
        messages,
        timeline_generation: s.timelineGeneration ?? 1,
        timeline_cursor: s.timelineCursor ? encodeClientTimelineCursor(s.timelineCursor) : null,
        timeline_has_more: s.timelineHasMore === true,
        timeline_snapshot_max_seq: s.timelineSnapshotMaxSeq ?? 0,
        archived_count: s.archivedCount ?? 0,
        archived_through_seq: s.archivedThroughSeq ?? 0,
      },
    });
    return;
  }
  // 长会话热尾巴+归档:getClientSession 返回的 s.messages 只是**尾巴**(spill 后老消息
  // 搬去归档表),完整会话 = 归档(更老)+ 尾巴。admin 诊断需要看到全部。
  //   - 虚拟全量数组 = [尾巴(时序 old→new)] ++ [归档(newest-first)],offset 越过
  //     尾巴范围就用 readArchivedMessages 补齐(§2.4,"不重构现有分页":尾巴切片逻辑不动,
  //     仅在窗口越界时追加归档)。
  //   - 归档用真实 owner(s.userId)分租读:admin override(scopedUserId=undefined)也能读,
  //     且 scoped 时 getClientSession 已校验 s.userId===scopedUserId,一致。
  const tail = Array.isArray(s.messages) ? s.messages : [];
  const tailLen = tail.length;
  const archivedCount = s.archivedCount ?? 0;
  const total = tailLen + archivedCount;
  // 尾巴切片(维持原有 offset/limit 语义):窗口落在 [0, tailLen) 的部分。
  const tailSlice =
    offset < tailLen ? tail.slice(offset, Math.min(offset + limit, tailLen)) : [];
  // 归档切片:窗口越过尾巴的部分。虚拟索引 tailLen+j = 第 j 新的归档消息。
  const aStart = Math.max(offset, tailLen);
  const aEnd = Math.min(offset + limit, total);
  let archivedSlice: unknown[] = [];
  if (aStart < aEnd) {
    archivedSlice = await readAdminArchivedWindow(
      sessionId,
      s.userId,
      aStart - tailLen, // skip:跳过多少条最新归档
      aEnd - aStart, // need:取多少条
    );
  }
  const slice = [...tailSlice, ...archivedSlice];
  const has_more = offset + slice.length < total;
  await writeAdminAudit(getPool(), {
    adminId: admin.id,
    action: "sessions.read",
    target: `session:${sessionId}`,
    before: null,
    after: {
      session_id: sessionId,
      target_user_id: s.userId,
      scoped_user_id: scopedUserId ?? null,
      offset,
      limit,
      returned_messages: slice.length,
      total_messages: total,
      request_id: ctx.requestId,
    },
    ip: ctx.clientIp,
    userAgent: ctx.userAgent,
  });
  sendJson(res, 200, {
    session: {
      id: s.id,
      user_id: s.userId,
      agent_id: s.agentId,
      title: s.title,
      pinned: s.pinned,
      created_at: s.createdAt,
      last_at: s.lastAt,
      updated_at: s.updatedAt,
      messages: slice,
      total_messages: total,
      // 热尾巴+归档诊断字段:归档条数 + 水位,便于 admin 知道尾巴之外还有多少历史。
      archived_count: archivedCount,
      archived_through_seq: s.archivedThroughSeq ?? 0,
      offset,
      limit,
      has_more,
    },
  });
}

export async function handleAdminSignSessionMedia(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await requireAdminVerifyDb(req, deps.jwtSecret);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const route = parseAdminSessionRoute(url);
  if (route.kind === "tape-recovery") {
    const { rawUserId, scopedUserId } = scopedSessionUserId(url);
    if (!rawUserId || !scopedUserId) {
      throw new HttpError(400, "VALIDATION", "user_id is required for tape recovery");
    }
    const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "VALIDATION", "body must be a JSON object");
    }
    if (body.reason !== "held_retry_conflict") {
      throw new HttpError(400, "VALIDATION", "invalid recovery reason");
    }
    try {
      const result = await authorizeTurnTapeRecovery({
        sessionId: route.sessionId,
        userId: scopedUserId,
        sourceTapeId: route.tapeId,
        recoveryTapeId: String(body.recovery_tape_id ?? ""),
        sourceTapeSha256: String(body.source_tape_sha256 ?? ""),
        recoveryTapeSha256: String(body.recovery_tape_sha256 ?? ""),
        reason: body.reason,
      }, {
        adminId: admin.id,
        ip: ctx.clientIp,
        userAgent: ctx.userAgent,
      });
      sendJson(res, 200, { result });
      return;
    } catch (error) {
      if (!(error instanceof TurnTapeRecoveryError)) throw error;
      if (error.code === "not_found") throw new HttpError(404, "NOT_FOUND", error.message);
      if (error.code === "invalid") throw new HttpError(400, "VALIDATION", error.message);
      throw new HttpError(409, "CONFLICT", error.message);
    }
  }
  if (route.kind !== "media-sign") {
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "admin session detail and archive require GET");
  }
  if (!deps.mediaSignKey) {
    throw new HttpError(503, "SIGN_DISABLED", "media signed URL not configured");
  }
  const { scopedUserId } = scopedSessionUserId(url);
  // 与 archive 相同：签名主体只取权威 session owner，URL user_id 仅用于 fail-closed scope。
  const session = await getClientSession(route.sessionId, scopedUserId, { view: "timeline" });
  if (!session || !COMMERCIAL_SESSION_USER_RE.test(session.userId)) {
    throw new HttpError(404, "NOT_FOUND", "session not found");
  }

  const body = (await readJsonBody(req)) as { paths?: unknown } | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "VALIDATION", "body must be a JSON object");
  }
  const norm = normalizeSignBatchInput(body.paths);
  if (!norm.ok) throw new HttpError(400, "VALIDATION", norm.message);

  const urls: Record<string, string> = {};
  const fallbackExpMs = Date.now() + DEFAULT_SIGN_TTL_MS;
  let minExpMs = Number.POSITIVE_INFINITY;
  for (const path of norm.paths) {
    const mediaFile = extractApiMediaFilename(path);
    if (mediaFile) {
      const signed = buildOpaqueMediaFileUrl(
        deps.mediaSignKey,
        mediaFile,
        session.userId,
        signTtlMsForPath(mediaFile),
      );
      urls[path] = signed.url;
      minExpMs = Math.min(minExpMs, signed.expMs);
      continue;
    }
    let resolved: string;
    try {
      resolved = resolvePath(path);
    } catch {
      continue;
    }
    if (!isContainerPathAllowed(resolved)) continue;
    const signed = buildOpaqueSignedUrl(
      deps.mediaSignKey,
      path,
      session.userId,
      signTtlMsForPath(resolved),
    );
    urls[path] = signed.url;
    minExpMs = Math.min(minExpMs, signed.expMs);
  }
  const expMs = Number.isFinite(minExpMs) ? minExpMs : fallbackExpMs;

  await writeAdminAudit(getPool(), {
    adminId: admin.id,
    action: "sessions.read",
    target: `session:${route.sessionId}`,
    before: null,
    after: {
      mode: "media-sign",
      session_id: route.sessionId,
      target_user_id: session.userId,
      scoped_user_id: scopedUserId ?? null,
      requested_paths: norm.paths.length,
      signed_paths: Object.keys(urls).length,
      request_id: ctx.requestId,
    },
    ip: ctx.clientIp,
    userAgent: ctx.userAgent,
  });
  sendJson(res, 200, { urls, expMs });
}

/**
 * admin 归档窗口读取(§2.4)。虚拟全量数组把归档区排在尾巴之后、以 newest-first 呈现;
 * readArchivedMessages 游标只能 newest→older 翻页,故按需从最新归档页 walk:跳过
 * `skip` 条最新归档,再取 `need` 条。admin 低频诊断,O(skip/pageSize) 次读可接受。
 *
 * 注:offset 分页与 storage 的 cursor 语义存在阻抗失配(offset 深翻会重走前缀页);
 * 未来 admin 前端可改用与用户面 /api/sessions/:id/archive 一致的 cursor 翻页消除重走。
 */
async function readAdminArchivedWindow(
  sessionId: string,
  ownerUserId: string,
  skip: number,
  need: number,
): Promise<unknown[]> {
  const out: unknown[] = [];
  let before = 0; // 0 = 最新归档页(archived_through_seq+1 起)
  let toSkip = Math.max(0, skip);
  let remaining = Math.max(0, need);
  // 防御:归档条数有界,但仍加硬上限防 storage 返回异常时死循环。
  for (let guard = 0; guard < 10_000 && remaining > 0; guard++) {
    const page = await readArchivedMessages(
      sessionId,
      ownerUserId,
      before,
      200,
      { view: "timeline" },
    );
    const msgs = Array.isArray(page.messages) ? page.messages : [];
    if (msgs.length === 0) break;
    // 本页升序(old→new)→ reverse 成 newest→oldest 拼进虚拟顺序。
    const newestFirst = msgs.slice().reverse();
    if (toSkip >= newestFirst.length) {
      toSkip -= newestFirst.length;
    } else {
      for (let i = toSkip; i < newestFirst.length && remaining > 0; i++) {
        out.push(newestFirst[i]);
        remaining--;
      }
      toSkip = 0;
    }
    if (!page.hasMore) break;
    // 游标向更老翻:下一页读 _seq < 本页 oldestSeq。oldestSeq 应严格递减;
    // 非正 / 未递减(before>0 且未变小)则停,防 storage 异常时死循环。
    const next = page.oldestSeq ?? 0;
    if (next <= 0 || (before > 0 && next >= before)) break;
    before = next;
  }
  return out;
}
