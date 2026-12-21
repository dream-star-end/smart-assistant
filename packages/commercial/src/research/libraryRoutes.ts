/**
 * 科研文献批量导入、原文 Span 定位、PDF 预览与 MiniCheck 单条论断核验 HTTP 路由处理器。
 *
 * 正式路由合约:
 *   - POST /api/me/research/library/import-ids
 *       body: { identifiers?: string[], bibtex?: string, rawText?: string, projectId?: string }
 *       → handleImportResearchIds
 *   - GET  /api/me/research/library/:docId/span/:spanId
 *     (亦兼容 query 形态 `?docId=...&spanId=...`)
 *       → handleGetResearchSpan
 *   - GET  /api/me/research/library/:docId/pdf
 *       → handleGetResearchDocumentPdf (租户隔离，返回原始 PDF 字节供前端 pdfjs 渲染)
 *   - POST /api/me/research/verify-claim
 *       body: { claim: string, docId?: string, spanId?: string, quotes?: string[] }
 *       → handleVerifyResearchClaim (复用 MiniCheck 蕴含传感器)
 */

import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { NormalizedDocument } from "@openclaude/protocol/research";
import { requireAuth, type AuthedUser } from "../http/auth.js";
import { HttpError, readJsonBody, sendJson } from "../http/util.js";
import {
  type BatchImportDeps,
  BatchImportValidationError,
  importResearchBatch,
  makeUserImportLimiter,
  MAX_IMPORT_BODY_BYTES,
  type UserImportLimiter,
} from "./batchImport.js";
import { WorkspaceProjectError } from "./library.js";
import { type VerifySingleClaimDeps, verifySingleClaim } from "./researchHandlers.js";
import {
  getResearchSpanForUser,
  isValidDocId,
  isValidSpanId,
  type SpanLocatorDeps,
} from "./spanLocator.js";
import { getBlob as storeGetBlob, getDocument as storeGetDocument } from "./store.js";

export const RESEARCH_IMPORT_IDS_PATH = "/api/me/research/library/import-ids";
export const RESEARCH_VERIFY_CLAIM_PATH = "/api/me/research/verify-claim";
export const RESEARCH_SPAN_PATH_RE = /^\/api\/me\/research\/library\/([^/]+)\/span\/([^/]+)\/?$/;
export const RESEARCH_PDF_PATH_RE = /^\/api\/me\/research\/library\/([^/]+)\/pdf\/?$/;

const MAX_VERIFY_CLAIM_BODY_BYTES = 32 * 1024; // limit-registered: research.verify_claim.max_body_bytes
const MAX_PDF_RESPONSE_BYTES = 30 * 1024 * 1024; // limit-registered: research.pdf_preview.max_bytes

export interface ResearchPdfRouteDeps {
  getDocument?: (userId: bigint | number | string, docId: string) => Promise<NormalizedDocument | null>;
  getBlob?: (
    userId: bigint | number | string,
    blobId: string,
  ) => Promise<{ storagePath: string; mime: string | null } | null>;
  readBlobBytes?: (storagePath: string) => Promise<Buffer>;
}

export interface ResearchLibraryRouteDeps {
  jwtSecret: string | Uint8Array;
  /** Optional authenticator (e.g. cookie+Bearer + active DB verification); defaults to `requireAuth`. */
  authenticate?: (req: IncomingMessage) => Promise<AuthedUser>;
  importDeps?: BatchImportDeps;
  spanDeps?: SpanLocatorDeps;
  pdfDeps?: ResearchPdfRouteDeps;
  verifyClaimDeps?: VerifySingleClaimDeps;
  limiter?: UserImportLimiter;
  verifyLimiter?: UserImportLimiter;
}

const defaultImportLimiter = makeUserImportLimiter();
const defaultVerifyClaimLimiter = makeUserImportLimiter(60_000, 30, 100);

function estimateSubmittedCount(body: Record<string, unknown>): number {
  let n = 0;
  if (Array.isArray(body.identifiers)) n += body.identifiers.length;
  if (typeof body.bibtex === "string" && body.bibtex.trim()) {
    const matches = body.bibtex.match(/@[A-Za-z]+\s*[{(]/g);
    n += Math.max(1, matches?.length ?? 1);
  }
  if (typeof body.rawText === "string" && body.rawText.trim()) {
    const lines = body.rawText.split(/[\r\n,;]+/).filter((l) => l.trim().length > 0);
    n += Math.max(1, Math.min(lines.length, 50));
  }
  return Math.max(1, n);
}

/**
 * POST /api/me/research/library/import-ids
 * 批量解析并导入 DOI / arXiv ID / BibTeX(含精确去重、用户滑窗限流、挂入 projectId)。
 */
export async function handleImportResearchIds(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: unknown,
  deps: ResearchLibraryRouteDeps,
): Promise<void> {
  if (req.method && req.method !== "POST") {
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "POST required");
  }
  const user = await (deps.authenticate ? deps.authenticate(req) : requireAuth(req, deps.jwtSecret));
  const raw = await readJsonBody(req, MAX_IMPORT_BODY_BYTES);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "INVALID_IMPORT_INPUT", "JSON object body required");
  }
  const body = raw as Record<string, unknown>;

  if (body.identifiers !== undefined && !Array.isArray(body.identifiers)) {
    throw new HttpError(400, "INVALID_IMPORT_INPUT", "identifiers must be a string array");
  }
  if (body.bibtex !== undefined && typeof body.bibtex !== "string") {
    throw new HttpError(400, "INVALID_IMPORT_INPUT", "bibtex must be a string");
  }
  if (body.rawText !== undefined && typeof body.rawText !== "string") {
    throw new HttpError(400, "INVALID_IMPORT_INPUT", "rawText must be a string");
  }
  let projectId: string | undefined;
  if (body.projectId !== undefined && body.projectId !== null) {
    if (typeof body.projectId !== "string" || !body.projectId.trim() || body.projectId.length > 128) {
      throw new HttpError(400, "INVALID_PROJECT", "projectId must be a non-empty string");
    }
    projectId = body.projectId.trim();
  }

  const limiter = deps.limiter ?? defaultImportLimiter;
  const limitRes = limiter.check(user.id, estimateSubmittedCount(body));
  if (!limitRes.allowed) {
    const retrySec = Math.max(1, Math.ceil((limitRes.retryAfterMs ?? 60_000) / 1000));
    throw new HttpError(429, "RATE_LIMITED", "too many research import requests; please retry later", {
      extraHeaders: { "Retry-After": retrySec },
    });
  }

  try {
    const outcome = await importResearchBatch(
      user.id,
      {
        identifiers: body.identifiers as string[] | undefined,
        bibtex: body.bibtex as string | undefined,
        rawText: body.rawText as string | undefined,
        projectId,
      },
      deps.importDeps,
    );
    if ("disabled" in outcome) {
      throw new HttpError(503, "RESEARCH_DISABLED", "research subsystem is disabled");
    }
    sendJson(res, 200, outcome);
  } catch (err) {
    if (err instanceof BatchImportValidationError) {
      throw new HttpError(400, err.code, err.message);
    }
    if (err instanceof WorkspaceProjectError) {
      throw new HttpError(400, "INVALID_PROJECT", err.message);
    }
    throw err;
  }
}

function parseSpanParams(reqUrl: string | undefined): {
  docId: string;
  spanId: string;
  contextWindow?: number;
  maxContextChars?: number;
} {
  const url = new URL(reqUrl ?? "/", "http://x");
  let docId = "";
  let spanId = "";

  const m = RESEARCH_SPAN_PATH_RE.exec(url.pathname);
  if (m) {
    try {
      docId = decodeURIComponent(m[1]!);
      spanId = decodeURIComponent(m[2]!);
    } catch {
      throw new HttpError(400, "INVALID_SPAN_PARAMS", "invalid URL encoding for docId or spanId");
    }
  } else {
    docId = url.searchParams.get("docId") ?? "";
    spanId = url.searchParams.get("spanId") ?? "";
  }

  const rawWin = url.searchParams.get("contextWindow");
  const rawMaxChars = url.searchParams.get("maxContextChars");
  const contextWindow = rawWin !== null && rawWin !== "" ? Number(rawWin) : undefined;
  const maxContextChars = rawMaxChars !== null && rawMaxChars !== "" ? Number(rawMaxChars) : undefined;

  if (contextWindow !== undefined && (!Number.isFinite(contextWindow) || contextWindow < 0)) {
    throw new HttpError(400, "INVALID_SPAN_PARAMS", "contextWindow must be a non-negative number");
  }
  if (maxContextChars !== undefined && (!Number.isFinite(maxContextChars) || maxContextChars < 50)) {
    throw new HttpError(400, "INVALID_SPAN_PARAMS", "maxContextChars must be >= 50");
  }

  return { docId, spanId, contextWindow, maxContextChars };
}

/**
 * GET /api/me/research/library/:docId/span/:spanId
 * 按 uid + docId + spanId 严格校验归属,返回页码、权威 quote 正文与前后文片段。
 */
export async function handleGetResearchSpan(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: unknown,
  deps: ResearchLibraryRouteDeps,
): Promise<void> {
  if (req.method && req.method !== "GET") {
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "GET required");
  }
  const user = await (deps.authenticate ? deps.authenticate(req) : requireAuth(req, deps.jwtSecret));
  const { docId, spanId, contextWindow, maxContextChars } = parseSpanParams(req.url);

  if (!docId || !isValidDocId(docId)) {
    throw new HttpError(400, "INVALID_DOC_ID", "valid docId is required");
  }
  if (!spanId || !isValidSpanId(spanId)) {
    throw new HttpError(400, "INVALID_SPAN_ID", "valid spanId is required");
  }

  const located = await getResearchSpanForUser(
    user.id,
    docId,
    spanId,
    { contextWindow, maxContextChars },
    deps.spanDeps,
  );
  if (!located) {
    throw new HttpError(404, "SPAN_NOT_FOUND", "document or span not found");
  }
  sendJson(res, 200, located);
}

function isPdfMagic(bytes: Buffer): boolean {
  if (bytes.length < 5) return false;
  return bytes.subarray(0, 16).includes("%PDF-");
}

/**
 * GET /api/me/research/library/:docId/pdf
 * 按 uid + docId 严格校验租户归属，返回原始 PDF 字节供前端 PDF.js 高亮预览。
 */
export async function handleGetResearchDocumentPdf(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: unknown,
  deps: ResearchLibraryRouteDeps,
): Promise<void> {
  if (req.method && req.method !== "GET") {
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "GET required");
  }
  const user = await (deps.authenticate ? deps.authenticate(req) : requireAuth(req, deps.jwtSecret));
  const pathname = new URL(req.url ?? "/", "http://x").pathname;
  const m = RESEARCH_PDF_PATH_RE.exec(pathname);
  let docId = "";
  if (m) {
    try {
      docId = decodeURIComponent(m[1]!);
    } catch {
      throw new HttpError(400, "INVALID_DOC_ID", "invalid URL encoding for docId");
    }
  }
  if (!docId || !isValidDocId(docId)) {
    throw new HttpError(400, "INVALID_DOC_ID", "valid docId is required");
  }

  const getDoc = deps.pdfDeps?.getDocument ?? deps.spanDeps?.getDocument ?? storeGetDocument;
  const getBlobFn = deps.pdfDeps?.getBlob ?? deps.spanDeps?.getBlob ?? storeGetBlob;
  const readBytes = deps.pdfDeps?.readBlobBytes ?? ((p: string) => readFile(p));

  const doc = await getDoc(user.id, docId);
  if (!doc?.sourceBlobId) {
    throw new HttpError(404, "PDF_NOT_FOUND", "source PDF not available for document");
  }
  const blob = await getBlobFn(user.id, doc.sourceBlobId);
  if (!blob) {
    throw new HttpError(404, "PDF_NOT_FOUND", "source PDF blob not found");
  }

  let bytes: Buffer;
  try {
    bytes = await readBytes(blob.storagePath);
  } catch {
    throw new HttpError(404, "PDF_NOT_FOUND", "source PDF file unavailable");
  }
  if (bytes.length === 0 || bytes.length > MAX_PDF_RESPONSE_BYTES || !isPdfMagic(bytes)) {
    throw new HttpError(404, "PDF_NOT_FOUND", "document source is not a valid PDF");
  }

  res.writeHead(200, {
    "Content-Type": "application/pdf",
    "Content-Disposition": "inline",
    "Content-Length": String(bytes.length),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=300",
  });
  res.end(bytes);
}

/**
 * POST /api/me/research/verify-claim
 * 面向用户的单条声明 MiniCheck 蕴含核验。
 */
export async function handleVerifyResearchClaim(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: unknown,
  deps: ResearchLibraryRouteDeps,
): Promise<void> {
  if (req.method && req.method !== "POST") {
    throw new HttpError(405, "METHOD_NOT_ALLOWED", "POST required");
  }
  const user = await (deps.authenticate ? deps.authenticate(req) : requireAuth(req, deps.jwtSecret));
  const raw = await readJsonBody(req, MAX_VERIFY_CLAIM_BODY_BYTES);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "INVALID_CLAIM_INPUT", "JSON object body required");
  }
  const body = raw as Record<string, unknown>;
  if (typeof body.claim !== "string" || !body.claim.trim()) {
    throw new HttpError(400, "INVALID_CLAIM_INPUT", "claim must be a non-empty string");
  }

  const docId = typeof body.docId === "string" ? body.docId.trim() : undefined;
  const spanId = typeof body.spanId === "string" ? body.spanId.trim() : undefined;
  if ((docId && !spanId) || (!docId && spanId)) {
    throw new HttpError(400, "INVALID_CLAIM_INPUT", "docId and spanId must be provided together");
  }
  if (docId && !isValidDocId(docId)) {
    throw new HttpError(400, "INVALID_DOC_ID", "valid docId is required");
  }
  if (spanId && !isValidSpanId(spanId)) {
    throw new HttpError(400, "INVALID_SPAN_ID", "valid spanId is required");
  }
  if (body.quotes !== undefined && !Array.isArray(body.quotes)) {
    throw new HttpError(400, "INVALID_CLAIM_INPUT", "quotes must be a string array");
  }

  const limiter = deps.verifyLimiter ?? defaultVerifyClaimLimiter;
  const limitRes = limiter.check(user.id, 1);
  if (!limitRes.allowed) {
    const retrySec = Math.max(1, Math.ceil((limitRes.retryAfterMs ?? 60_000) / 1000));
    throw new HttpError(429, "RATE_LIMITED", "too many claim verification requests; please retry later", {
      extraHeaders: { "Retry-After": retrySec },
    });
  }

  const outcome = await verifySingleClaim(
    {
      userId: user.id,
      claim: body.claim,
      docId,
      spanId,
      quotes: body.quotes as string[] | undefined,
    },
    {
      getDocument: deps.verifyClaimDeps?.getDocument ?? deps.spanDeps?.getDocument ?? storeGetDocument,
      readConfig: deps.verifyClaimDeps?.readConfig,
      minicheckDeps: deps.verifyClaimDeps?.minicheckDeps,
      entailDetailed: deps.verifyClaimDeps?.entailDetailed,
    },
  );
  if (!outcome.ok) {
    throw new HttpError(outcome.code === "SPAN_NOT_FOUND" ? 404 : 400, outcome.code, outcome.message);
  }
  sendJson(res, 200, outcome.result);
}

/** 独立分发器(供 Wave 3B 主 router 挂载)。 */
export async function dispatchResearchLibraryRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ResearchLibraryRouteDeps,
): Promise<void> {
  const pathname = new URL(req.url ?? "/", "http://x").pathname;
  if (pathname === RESEARCH_IMPORT_IDS_PATH) {
    await handleImportResearchIds(req, res, undefined, deps);
    return;
  }
  if (pathname === RESEARCH_VERIFY_CLAIM_PATH) {
    await handleVerifyResearchClaim(req, res, undefined, deps);
    return;
  }
  if (RESEARCH_PDF_PATH_RE.test(pathname)) {
    await handleGetResearchDocumentPdf(req, res, undefined, deps);
    return;
  }
  if (RESEARCH_SPAN_PATH_RE.test(pathname)) {
    await handleGetResearchSpan(req, res, undefined, deps);
    return;
  }
  throw new HttpError(404, "NOT_FOUND", "research library route not found");
}
