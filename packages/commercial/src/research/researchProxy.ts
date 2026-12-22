/**
 * /v3/research/* — 容器 → master 科研能力 proxy(Phase 1:oc-lit + oc-cite)。
 *
 * 拓扑同 literatureProxy:container CLI → master 18791/18443 → dispatchInternal
 * → verifyContainerIdentity 双因子 → 配额闸 → master 侧执行(查 OpenAlex/Crossref/
 * arXiv/PubMed/S2;读 research_config 的 mailto/secrets)→ JSON 回容器。
 *
 * 路由:
 *   POST /v3/research/lit/search   {query, sources?, size?, yearMin?, lang?} → {sources, warnings}
 *   POST /v3/research/cite/verify  {identifiers: string[]} → {verdicts}
 *   POST /v3/research/cite/format  {identifier, style} → {verdict}
 *
 * 不变量:平台 secret(S2/Unpaywall 等)留 master,不进容器;enabled=false → 503;
 * 免费源无 key,降级时单源失败进 warnings(见 litSearch)。
 */

import { MAX_BODY as COMPUTE_BODY } from "./compute/validate.js";
import { runCommand } from "./compute/service.js";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Dispatcher } from "undici";
import {
  readBoundedJson as kernelReadBoundedJson,
  sendJson as kernelSendJson,
} from "@openclaude/kernel";
import type {
  CitationStyle,
  EvidenceManifest,
  LitragQueryMode,
  NormalizedDocument,
} from "@openclaude/protocol/research";
import { resolveEvidenceGrade } from "@openclaude/protocol/research";
import {
  getSkillEmbeddingProvider,
  skillEmbeddingBackendId,
} from "@openclaude/storage";
import { resolvePlatformSkillEmbeddingConfig } from "../openai/platformSkillEmbedding.js";
import { directEgressDispatcher } from "../account-pool/egressDispatcher.js";
import { getLiteratureConfig } from "../admin/literatureConfig.js";
import {
  type ResearchConfigPublic,
  type ResearchSecrets,
  getResearchConfigPublic,
  getResearchSecrets,
} from "../admin/researchConfig.js";
import {
  ContainerIdentityError,
  type ContainerIdentityRepo,
  verifyContainerIdentity,
} from "../auth/containerIdentity.js";
import { makePgSkillEmbedCache } from "../http/skillEmbedCachePg.js";
import { REQUEST_ID_HEADER, ensureRequestId, setSecurityHeaders } from "../http/util.js";
import { formatRecord, verifyIdentifier, verifyIdentifiers } from "./cite.js";
import { buildExternalPdfExtractor } from "./externalExtract.js";
import type { FetchFulltextConfig, FetchRecordInput } from "./fetchFulltext.js";
import { type LitSourceName, searchMultiSource } from "./litSearch.js";
import { type SemanticQueryDeps, queryDocuments } from "./litrag.js";
import type { TreeFlashDeps } from "./litragTree.js";
import { type PlatformFlashFetch, type ResolveMinicheckDeps, resolveMinicheckEntail } from "./minicheck.js";
import {
  type FetchRecordOutcome,
  fetchRecordIntoLibrary,
  getDocumentTree,
  ingestBlob,
  litragQuery,
  runCheck,
  runCiteFix,
} from "./researchHandlers.js";
import { type SnowballDirection, snowball } from "./snowball.js";
import type { FetchLike } from "./sources.js";
import {
  type FetchAttemptRowInput,
  createJob,
  getJob,
  listCheckpoints,
  recordFetchAttempt,
  requeueInterruptedJob,
  getBlob as storeGetBlob,
  getDocument as storeGetDocument,
  putBlob as storePutBlob,
  putDocument as storePutDocument,
} from "./store.js";
import { defaultBlobDir, writeBlobBytesDefault } from "./blobStore.js";
import { isResearchWorkspaceEnabled } from "./workspaceFlag.js";

export { defaultBlobDir, writeBlobBytesDefault } from "./blobStore.js";

const MAX_BLOB_BYTES = 25 * 1024 * 1024; // 25 MiB ingest 输入上限

export const RESEARCH_PREFIX = "/v3/research/";

const MAX_BODY_BYTES = 16 * 1024;
/** fetch-batch 单独放宽(≤200 条紧凑记录;其余路由维持 16KB,R5 设计 §4.1)。 */
const MAX_FETCH_BATCH_BYTES = 256 * 1024;

/** 最小 redis 接口(只用 EVAL),同 literatureProxy。 */
export interface ResearchRedis {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

// ─── per-container 限流(进程内滑窗;辅助闸,重启清零) ──────────────────
const PER_CONTAINER_WINDOW_MS = 60_000;
const PER_CONTAINER_MAX = 30; // 30 req/min/容器
const LRU_SIZE = 10_000;

interface Bucket {
  ts: number[];
  lastSeen: number;
}

export interface PerContainerLimiter {
  check(containerId: number, now: number): boolean;
}

export function makePerContainerLimiter(
  windowMs = PER_CONTAINER_WINDOW_MS,
  max = PER_CONTAINER_MAX,
): PerContainerLimiter {
  const buckets = new Map<number, Bucket>();
  return {
    check(containerId, now) {
      let b = buckets.get(containerId);
      if (!b) {
        b = { ts: [], lastSeen: now };
        buckets.set(containerId, b);
        if (buckets.size > LRU_SIZE) {
          // 淘汰最久未用
          let oldestK = -1;
          let oldestT = Number.POSITIVE_INFINITY;
          for (const [k, v] of buckets) {
            if (v.lastSeen < oldestT) {
              oldestT = v.lastSeen;
              oldestK = k;
            }
          }
          if (oldestK >= 0) buckets.delete(oldestK);
        }
      }
      b.lastSeen = now;
      const cutoff = now - windowMs;
      b.ts = b.ts.filter((t) => t > cutoff);
      if (b.ts.length >= max) return false;
      b.ts.push(now);
      return true;
    },
  };
}

const DAILY_CAP_SCRIPT = `
local v = tonumber(redis.call('GET', KEYS[1]) or '0')
local cap = tonumber(ARGV[1])
if v >= cap then return -1 end
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])) end
return n
`;
const DAILY_KEY_TTL_SEC = 48 * 3600;

function utcDayKey(now: Date): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `research:daily:${y}${m}${d}`;
}

// ─── handler ─────────────────────────────────────────────────────────

/** store/fs 注入点(ingest/litrag/check 用;默认真实实现,测试注入内存版)。 */
export interface ResearchStoreDeps {
  putBlob: (input: import("./store.js").PutBlobInput) => Promise<void>;
  getBlob: (
    userId: number,
    blobId: string,
  ) => Promise<{ storagePath: string; mime: string | null } | null>;
  putDocument: (input: import("./store.js").PutDocumentInput) => Promise<void>;
  getDocument: typeof storeGetDocument;
  readBlobBytes: (storagePath: string) => Promise<Buffer>;
  writeBlobBytes: (storagePath: string, bytes: Buffer) => Promise<void>;
  blobDir: string;
  /** 下载指标行(research_fetch_attempts,0261);测试注入内存版。 */
  recordFetchAttempt: (row: FetchAttemptRowInput) => Promise<void>;
}

export interface ResearchProxyDeps {
  scienceEnabled?: boolean;
  identityRepo: ContainerIdentityRepo;
  redis?: ResearchRedis | null;
  // 测试 hooks
  readConfig?: () => Promise<ResearchConfigPublic>;
  readSecrets?: () => Promise<ResearchSecrets>;
  fetchImpl?: FetchLike;
  limiter?: PerContainerLimiter;
  now?: () => number;
  log?: (level: "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
  /** ingest/litrag/check 的 store/fs;默认真实实现。 */
  store?: Partial<ResearchStoreDeps>;
  /** durable job store(fetch-batch/job-status);默认真实实现,测试注入内存版。 */
  jobStore?: Partial<ResearchJobStoreDeps>;
  /** lit/fetch 的 ingest 抽取注入(测试;同 researchHandlers.IngestDeps.extract)。 */
  fetchExtract?: Parameters<typeof ingestBlob>[1]["extract"];
  /** ingest/parse 的本地抽取注入(测试;同 researchHandlers.IngestDeps.extract)。 */
  ingestExtract?: Parameters<typeof ingestBlob>[1]["extract"];
  /** 外部 PDF 解析 HTTP 超时覆盖(ms, 测试用)。 */
  externalExtractTimeoutMs?: number;
  /** 外部 PDF 解析响应字节上限覆盖(测试用)。 */
  externalExtractMaxResponseBytes?: number;
  /** 平台 flash API key（MiniCheck backend=llm 注入，由调用方传入）。 */
  platformFlashApiKey?: string;
  /** 平台 flash 执行器（L6 bootstrap 注入 fetchPlatformFlash）。 */
  platformFlashFetch?: PlatformFlashFetch;
  /** MiniCheck LLM 出口 dispatcher 工厂覆写（L6 bootstrap 注入 directEgressDispatcher）。 */
  minicheckDispatcher?: () => Dispatcher | undefined;
}

/** fetch-batch / job-status 用的 durable job store 面(注入 seam)。 */
export interface ResearchJobStoreDeps {
  createJob: (input: {
    userId: bigint | number | string;
    requestId: string;
    kind: import("@openclaude/protocol/research").ResearchJobKind;
    payload?: Record<string, unknown>;
  }) => Promise<import("./store.js").ResearchJobRow>;
  getJob: (
    userId: number,
    requestId: string,
  ) => Promise<import("./store.js").ResearchJobRow | null>;
  listCheckpoints: (
    jobId: bigint | number | string,
  ) => Promise<import("./store.js").CheckpointRow[]>;
  requeueInterruptedJob: (
    userId: number,
    requestId: string,
  ) => Promise<import("./store.js").ResearchJobRow | null>;
}

function resolveJobStore(s?: Partial<ResearchJobStoreDeps>): ResearchJobStoreDeps {
  return {
    createJob: s?.createJob ?? createJob,
    getJob: s?.getJob ?? getJob,
    listCheckpoints: s?.listCheckpoints ?? listCheckpoints,
    requeueInterruptedJob: s?.requeueInterruptedJob ?? requeueInterruptedJob,
  };
}

function resolveStore(s?: Partial<ResearchStoreDeps>): ResearchStoreDeps {
  const blobDir = s?.blobDir ?? defaultBlobDir();
  return {
    putBlob: s?.putBlob ?? storePutBlob,
    getBlob: s?.getBlob ?? storeGetBlob,
    putDocument: s?.putDocument ?? storePutDocument,
    getDocument: s?.getDocument ?? storeGetDocument,
    readBlobBytes: s?.readBlobBytes ?? ((p: string) => readFile(p)),
    writeBlobBytes: s?.writeBlobBytes ?? writeBlobBytesDefault,
    blobDir,
    recordFetchAttempt: s?.recordFetchAttempt ?? recordFetchAttempt,
  };
}

export interface ResearchProxyHandlerCtx {
  hostUuid: string;
  boundIp: string;
}

export type ResearchProxyHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ResearchProxyHandlerCtx,
) => Promise<void>;

async function readBoundedJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  try {
    return await kernelReadBoundedJson(req, maxBytes, { emptyValue: null });
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "PAYLOAD_TOO_LARGE") {
      throw new Error("body_too_large");
    }
    throw err;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, requestId: string): void {
  kernelSendJson(res, status, body, {
    "cache-control": "no-store",
    [REQUEST_ID_HEADER]: requestId,
  });
}

function sendErr(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  requestId: string,
): void {
  sendJson(res, status, { error: { code, message }, request_id: requestId }, requestId);
}

export function makeResearchProxyHandler(deps: ResearchProxyDeps): ResearchProxyHandler {
  const limiter = deps.limiter ?? makePerContainerLimiter();
  const readConfig = deps.readConfig ?? getResearchConfigPublic;
  const readSecrets = deps.readSecrets ?? getResearchSecrets;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const store = resolveStore(deps.store);
  const jobStore = resolveJobStore(deps.jobStore);

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res);
    const requestId = ensureRequestId(req);
    res.setHeader(REQUEST_ID_HEADER, requestId);

    if (req.method !== "POST") {
      sendErr(res, 405, "METHOD_NOT_ALLOWED", "POST required", requestId);
      return;
    }

    // 1) 身份双因子
    let identity: { containerId: number; userId: number };
    try {
      identity = await verifyContainerIdentity(deps.identityRepo, ctx, req.headers.authorization);
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        sendErr(res, 401, "UNAUTHORIZED", "container identity verification failed", requestId);
        return;
      }
      throw err;
    }

    // This is a separate local resource pool, not a literature query. It
    // shares the verified identity and per-container throttle, not search keys.
    const computePrefix = RESEARCH_PREFIX + "compute/";
    const route = (req.url ?? "/").split("?")[0];
    if (route.startsWith(computePrefix)) {
      if (!deps.scienceEnabled) return sendErr(res, 404, "NOT_FOUND", "未开放计算池", requestId);
      if (!limiter.check(identity.containerId, now())) {
        return sendErr(res, 429, "RATE_LIMITED", "请求过于频繁", requestId);
      }
      const action = route.slice(computePrefix.length);
      let payload: unknown;
      try {
        payload = await readBoundedJson(req, action === "submit" ? COMPUTE_BODY : 4096);
      } catch (err) {
        const oversized = err instanceof Error && err.message === "body_too_large";
        return sendErr(res, oversized ? 413 : 400, "INVALID_INPUT", "请求过大或格式无效", requestId);
      }
      const result = await runCommand(identity.userId, action, payload);
      sendJson(res, result.status, result.body, requestId);
      return;
    }

    // 2) 配置闸
    let cfg: ResearchConfigPublic;
    try {
      cfg = await readConfig();
    } catch (err) {
      log("error", "config_read_failed", { err: String(err) });
      sendErr(res, 500, "INTERNAL", "config read failed", requestId);
      return;
    }
    if (!cfg.enabled) {
      sendErr(res, 503, "SERVICE_DISABLED", "research capability disabled", requestId);
      return;
    }

    // 3) per-container 限流
    if (!limiter.check(identity.containerId, now())) {
      res.setHeader("Retry-After", "10");
      sendErr(res, 429, "RATE_LIMITED", "too many requests for this container", requestId);
      return;
    }

    // 4) daily cap(可选:redis + config.limits.dailyCap)
    const dailyCap = cfg.config.limits.dailyCap;
    if (deps.redis && typeof dailyCap === "number" && dailyCap > 0) {
      try {
        const n = (await deps.redis.eval(
          DAILY_CAP_SCRIPT,
          1,
          utcDayKey(new Date(now())),
          dailyCap,
          DAILY_KEY_TTL_SEC,
        )) as number;
        if (n === -1) {
          sendErr(res, 429, "DAILY_CAP_EXCEEDED", "platform daily research cap reached", requestId);
          return;
        }
      } catch (err) {
        // redis 抖动不阻断(daily cap 是软上限),记日志放行
        log("warn", "daily_cap_redis_error", { err: String(err) });
      }
    }

    // 5) 路由
    const reqPath = (req.url ?? "/").split("?")[0];

    // blob 上传走原始字节(非 JSON);其余路由读 JSON。
    if (reqPath === `${RESEARCH_PREFIX}blob`) {
      try {
        await handleBlobUpload(res, req, identity.userId, store, requestId);
      } catch (err) {
        log("error", "blob_upload_failed", { err: String(err) });
        sendErr(res, 500, "INTERNAL", "blob upload failed", requestId);
      }
      return;
    }

    let body: Record<string, unknown>;
    try {
      const maxBody =
        reqPath === `${RESEARCH_PREFIX}lit/fetch-batch` ? MAX_FETCH_BATCH_BYTES : MAX_BODY_BYTES;
      const parsed = await readBoundedJson(req, maxBody);
      body = (parsed ?? {}) as Record<string, unknown>;
    } catch (err) {
      const tooBig = err instanceof Error && err.message === "body_too_large";
      sendErr(
        res,
        tooBig ? 413 : 400,
        tooBig ? "BODY_TOO_LARGE" : "BAD_REQUEST",
        "invalid request body",
        requestId,
      );
      return;
    }

    const citeDeps = { mailto: cfg.config.litSources.crossrefMailto, fetchImpl: deps.fetchImpl };
    try {
      if (reqPath === `${RESEARCH_PREFIX}lit/search`) {
        await handleLitSearch(res, body, cfg, readSecrets, deps.fetchImpl, requestId);
        return;
      }
      if (reqPath === `${RESEARCH_PREFIX}lit/snowball`) {
        await handleLitSnowball(res, body, cfg, deps.fetchImpl, requestId);
        return;
      }
      if (reqPath === `${RESEARCH_PREFIX}cite/verify`) {
        await handleCiteVerify(res, body, cfg, readSecrets, deps.fetchImpl, requestId);
        return;
      }
      if (reqPath === `${RESEARCH_PREFIX}cite/format`) {
        await handleCiteFormat(res, body, cfg, identity.userId, store, readSecrets, deps.fetchImpl, requestId);
        return;
      }
      if (reqPath === `${RESEARCH_PREFIX}ingest/parse`) {
        await handleIngest(res, body, cfg, identity.userId, store, readSecrets, deps, log, requestId);
        return;
      }
      if (reqPath === `${RESEARCH_PREFIX}litrag/query`) {
        await handleLitragQuery(res, body, cfg, identity.userId, store, deps, log, requestId);
        return;
      }
      if (reqPath === `${RESEARCH_PREFIX}litrag/tree`) {
        await handleLitragTree(res, body, identity.userId, store, deps, log, requestId);
        return;
      }
      if (isResearchWorkspaceEnabled()) {
        if (reqPath === `${RESEARCH_PREFIX}library/list`) {
          await handleLibraryList(res, body, identity.userId, requestId);
          return;
        }
        if (reqPath === `${RESEARCH_PREFIX}library/add`) {
          await handleLibraryAdd(res, body, identity.userId, requestId);
          return;
        }
      }
      // ── R5 Phase A:全文下载(默认关;off → 404 FETCH_DISABLED,行为字节不变) ──
      const fetchRoute =
        reqPath === `${RESEARCH_PREFIX}lit/fetch` ||
        reqPath === `${RESEARCH_PREFIX}lit/fetch-batch` ||
        reqPath === `${RESEARCH_PREFIX}job/status`;
      if (fetchRoute) {
        if (cfg.config.fetch?.enabled !== true) {
          sendErr(
            res,
            404,
            "FETCH_DISABLED",
            "fulltext fetch disabled (research_config fetch.enabled)",
            requestId,
          );
          return;
        }
        if (reqPath === `${RESEARCH_PREFIX}lit/fetch`) {
          await handleLitFetch(res, body, cfg, identity.userId, deps, store, readSecrets, log, requestId);
          return;
        }
        if (reqPath === `${RESEARCH_PREFIX}lit/fetch-batch`) {
          await handleLitFetchBatch(res, body, identity.userId, jobStore, requestId);
          return;
        }
        await handleJobStatus(res, body, identity.userId, jobStore, requestId);
        return;
      }
      if (reqPath === `${RESEARCH_PREFIX}cite/check`) {
        await handleCiteCheck(res, body, cfg, identity.userId, store, citeDeps, { fetchImpl: deps.fetchImpl, platformFlashApiKey: deps.platformFlashApiKey, platformFlashFetch: deps.platformFlashFetch, makeDispatcher: deps.minicheckDispatcher, log }, requestId);
        return;
      }
      if (reqPath === `${RESEARCH_PREFIX}cite/fix`) {
        await handleCiteFix(res, body, cfg, identity.userId, store, citeDeps, { fetchImpl: deps.fetchImpl, platformFlashApiKey: deps.platformFlashApiKey, platformFlashFetch: deps.platformFlashFetch, makeDispatcher: deps.minicheckDispatcher, log }, requestId);
        return;
      }
      sendErr(res, 404, "NOT_FOUND", `unknown research route ${reqPath}`, requestId);
    } catch (err) {
      log("error", "research_handler_failed", { path: reqPath, err: String(err) });
      sendErr(res, 500, "INTERNAL", "research op failed", requestId);
    }
  };
}

// ── blob 上传(原始字节) ─────────────────────────────────────────────

async function readBoundedBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function handleBlobUpload(
  res: ServerResponse,
  req: IncomingMessage,
  userId: number,
  store: ResearchStoreDeps,
  requestId: string,
): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = await readBoundedBytes(req, MAX_BLOB_BYTES);
  } catch (err) {
    const tooBig = err instanceof Error && err.message === "body_too_large";
    sendErr(
      res,
      tooBig ? 413 : 400,
      tooBig ? "BLOB_TOO_LARGE" : "BAD_REQUEST",
      "invalid blob body",
      requestId,
    );
    return;
  }
  if (bytes.length === 0) {
    sendErr(res, 400, "BAD_REQUEST", "empty blob", requestId);
    return;
  }
  const blobId = randomUUID();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const mime = (req.headers["content-type"] ?? "application/octet-stream").split(";")[0].trim();
  const storagePath = path.join(store.blobDir, `${userId}-${blobId}`);
  await store.writeBlobBytes(storagePath, bytes);
  await store.putBlob({ blobId, userId, sha256, sizeBytes: bytes.length, storagePath, mime });
  sendJson(res, 200, { blobId, sha256, sizeBytes: bytes.length }, requestId);
}

const VALID_SOURCES: LitSourceName[] = ["openalex", "crossref", "arxiv", "pubmed", "s2"];

async function handleLitSearch(
  res: ServerResponse,
  body: Record<string, unknown>,
  cfg: ResearchConfigPublic,
  readSecrets: () => Promise<ResearchSecrets>,
  fetchImpl: FetchLike | undefined,
  requestId: string,
): Promise<void> {
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) {
    sendErr(res, 400, "BAD_REQUEST", "query required", requestId);
    return;
  }
  const sources = Array.isArray(body.sources)
    ? (body.sources.filter((s) => VALID_SOURCES.includes(s as LitSourceName)) as LitSourceName[])
    : undefined;
  const size = typeof body.size === "number" && Number.isFinite(body.size) ? body.size : undefined;
  const yearMin =
    typeof body.yearMin === "number" && Number.isFinite(body.yearMin) ? body.yearMin : undefined;
  const lang = body.lang === "zh" || body.lang === "en" ? body.lang : undefined;

  // secrets 仅在需要时解密(最小权限):只有 s2Enabled 才可能用到 s2ApiKey。
  // 解密失败 fail-soft(S2 无 key 也可用,只是共享限速池)。
  const secrets: ResearchSecrets = cfg.config.litSources.s2Enabled
    ? await readSecrets().catch(() => ({}))
    : {};

  // DeepXiv arXiv 兜底源(域内 RAG):读旧 literature_deepxiv_config(外部服务凭据,token 留 master)。
  // enabled+base+token 才启用;读不到/未配 → 不传(searchMultiSource 主源全空时才会用到)。
  let deepxiv: { base: string; token: string } | undefined;
  try {
    const dx = await getLiteratureConfig(false);
    if (dx.enabled && dx.base_url && dx.token) deepxiv = { base: dx.base_url, token: dx.token };
  } catch {
    /* 配置读不到 → 不启用兜底,主源照常 */
  }

  const result = await searchMultiSource(
    { query, sources, size, yearMin, lang },
    {
      mailto: cfg.config.litSources.crossrefMailto ?? cfg.config.litSources.openalexMailto,
      unpaywallEmail: cfg.config.litSources.unpaywallEmail,
      pubmedEnabled: cfg.config.litSources.pubmedEnabled,
      pubmedEmail: cfg.config.litSources.pubmedEmail,
      s2Enabled: cfg.config.litSources.s2Enabled,
      s2ApiKey: secrets.s2ApiKey,
      fetchImpl,
      deepxiv,
    },
  );
  sendJson(res, 200, result, requestId);
}

async function handleLitSnowball(
  res: ServerResponse,
  body: Record<string, unknown>,
  cfg: ResearchConfigPublic,
  fetchImpl: FetchLike | undefined,
  requestId: string,
): Promise<void> {
  const seed = typeof body.seed === "string" ? body.seed.trim() : "";
  if (!seed) {
    sendErr(res, 400, "BAD_REQUEST", "seed required (DOI/arXiv/OpenAlex id)", requestId);
    return;
  }
  const direction: SnowballDirection =
    body.direction === "backward" || body.direction === "forward" || body.direction === "both"
      ? body.direction
      : "both";
  const size = typeof body.size === "number" && Number.isFinite(body.size) ? body.size : undefined;
  const result = await snowball(
    { seed, direction, size },
    {
      mailto: cfg.config.litSources.openalexMailto ?? cfg.config.litSources.crossrefMailto,
      fetchImpl,
    },
  );
  sendJson(res, 200, result, requestId);
}

async function handleCiteVerify(
  res: ServerResponse,
  body: Record<string, unknown>,
  cfg: ResearchConfigPublic,
  readSecrets: () => Promise<ResearchSecrets>,
  fetchImpl: FetchLike | undefined,
  requestId: string,
): Promise<void> {
  const ids = Array.isArray(body.identifiers)
    ? body.identifiers.filter((x): x is string => typeof x === "string").slice(0, 50)
    : [];
  if (ids.length === 0) {
    sendErr(res, 400, "BAD_REQUEST", "identifiers[] required", requestId);
    return;
  }
  const verdicts = await verifyIdentifiers(ids, {
    mailto: cfg.config.litSources.crossrefMailto,
    fetchImpl,
    ...(await adsTokenFor(ids, readSecrets)),
  });
  sendJson(res, 200, { verdicts }, requestId);
}

const VALID_CITATION_STYLES = new Set<CitationStyle>([
  "bibtex",
  "apa",
  "gb-t-7714-2015",
  "gb-t-7714",
  "ieee",
  "nature",
]);

function normalizeEvidenceMatchText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, "");
}

function documentMatchesSourceRecord(
  doc: NormalizedDocument,
  record: NonNullable<Awaited<ReturnType<typeof verifyIdentifier>>["record"]>,
): boolean {
  // 仅比对文档自身标题与前部头信息(前 3 段 / 1500 字符),绝不扫描全文或参考文献表,
  // 防止综述类文档因参考文献表列出某篇论文 DOI 就被误判为该论文的本地全文(Grade A)。
  const doi = record.doi?.trim().toLowerCase();
  const arxivId = record.arxivId?.trim().toLowerCase();
  const headerParts: string[] = [];
  if (doc.title) headerParts.push(doc.title);
  let headerChars = 0;
  for (let i = 0; i < Math.min(doc.spans.length, 3) && headerChars < 1500; i++) {
    const s = doc.spans[i]!;
    if (/^(references|bibliography|参考文献)\b/i.test(s.text.trim())) break;
    const slice = s.text.slice(0, 1500 - headerChars);
    headerParts.push(slice);
    headerChars += slice.length;
  }
  const rawHeader = headerParts.join("\n").toLowerCase();
  const normRecordTitle = normalizeEvidenceMatchText(record.title);
  const normDocTitle = normalizeEvidenceMatchText(doc.title ?? "");
  if (normRecordTitle && normDocTitle && normDocTitle === normRecordTitle) return true;
  if (normRecordTitle && normRecordTitle.length >= 12 && normDocTitle.includes(normRecordTitle)) {
    return true;
  }
  if (doi && rawHeader.includes(doi)) return true;
  if (arxivId && rawHeader.includes(arxivId)) return true;
  if (normRecordTitle && normRecordTitle.length >= 12) {
    const normHeader = normalizeEvidenceMatchText(rawHeader);
    if (normHeader.includes(normRecordTitle)) return true;
  }
  return false;
}

async function handleCiteFormat(
  res: ServerResponse,
  body: Record<string, unknown>,
  cfg: ResearchConfigPublic,
  userId: number,
  store: ResearchStoreDeps,
  readSecrets: () => Promise<ResearchSecrets>,
  fetchImpl: FetchLike | undefined,
  requestId: string,
): Promise<void> {
  const identifier = typeof body.identifier === "string" ? body.identifier : "";
  const style: CitationStyle =
    typeof body.style === "string" && VALID_CITATION_STYLES.has(body.style as CitationStyle)
      ? (body.style as CitationStyle)
      : "gb-t-7714-2015";
  if (!identifier) {
    sendErr(res, 400, "BAD_REQUEST", "identifier required", requestId);
    return;
  }
  const verdict = await verifyIdentifier(identifier, {
    mailto: cfg.config.litSources.crossrefMailto,
    fetchImpl,
    ...(await adsTokenFor([identifier], readSecrets)),
  });
  if (!verdict.resolved || !verdict.record) {
    sendJson(res, 200, { verdict }, requestId);
    return;
  }
  const docId = typeof body.docId === "string" ? body.docId.trim() : "";
  const spanId = typeof body.spanId === "string" ? body.spanId.trim() : "";
  let localEvidenceVerified = false;
  if (docId && spanId) {
    const doc = await store.getDocument(userId, docId).catch(() => null);
    if (
      doc &&
      doc.spans.some((s) => s.spanId === spanId) &&
      documentMatchesSourceRecord(doc, verdict.record)
    ) {
      localEvidenceVerified = true;
    }
  }
  // 权威 A 级只能来自已核验且归属该用户并关联本条引文的本地全文 span;调用方自报仅可降级为 'B'。
  const evidenceGrade = resolveEvidenceGrade({
    evidenceGrade: body.evidenceGrade === "B" ? "B" : undefined,
    localEvidenceVerified,
  });
  sendJson(
    res,
    200,
    { verdict: { ...verdict, evidenceGrade, formatted: formatRecord(verdict.record, style) } },
    requestId,
  );
}

/**
 * ADS token 按需解密:仅当 identifiers 里有 ads scheme 才读 secrets(最小权限,
 * 同 lit/search 对 s2ApiKey 的惰性解密纪律)。解密失败 fail-soft(无 token →
 * verifyIdentifier 走结构化指引路径)。
 */
async function adsTokenFor(
  identifiers: string[],
  readSecrets: () => Promise<ResearchSecrets>,
): Promise<{ adsApiToken?: string }> {
  const needsAds = identifiers.some(
    (id) => /^\s*ads:/i.test(id) || /ui\.adsabs\.harvard\.edu\/abs\//i.test(id),
  );
  if (!needsAds) return {};
  try {
    const secrets = await readSecrets();
    return secrets.adsApiToken ? { adsApiToken: secrets.adsApiToken } : {};
  } catch {
    return {};
  }
}

async function handleIngest(
  res: ServerResponse,
  body: Record<string, unknown>,
  cfg: ResearchConfigPublic,
  userId: number,
  store: ResearchStoreDeps,
  readSecrets: () => Promise<ResearchSecrets>,
  deps: ResearchProxyDeps,
  log: (level: "warn" | "error", msg: string, fields?: Record<string, unknown>) => void,
  requestId: string,
): Promise<void> {
  const blobId = typeof body.blobId === "string" ? body.blobId : "";
  if (!blobId) {
    sendErr(res, 400, "BAD_REQUEST", "blobId required", requestId);
    return;
  }
  const filename = typeof body.filename === "string" ? body.filename : undefined;
  let membershipProjectId: string | undefined;
  if (isResearchWorkspaceEnabled()) {
    const lib = await import("./library.js");
    const raw = typeof body.projectId === "string" ? body.projectId.trim() : "";
    try {
      await lib.ensureDefaultResearchProject(String(userId));
      membershipProjectId = await lib.resolveWorkspaceProjectId(String(userId), raw || undefined);
    } catch (err) {
      if (err instanceof lib.WorkspaceProjectError) {
        sendErr(res, 400, "BAD_REQUEST", err.message, requestId);
        return;
      }
      throw err;
    }
  }
  const externalExtract = buildExternalPdfExtractor(cfg, readSecrets, {
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.externalExtractTimeoutMs,
    maxResponseBytes: deps.externalExtractMaxResponseBytes,
    log,
  });
  const outcome = await ingestBlob(
    { userId, blobId, filename, engine: cfg.config.ingest.engine },
    {
      getBlob: async (uid, bid) => {
        const b = await store.getBlob(uid, bid);
        return b ? { storagePath: b.storagePath, mime: b.mime } : null;
      },
      readBlobBytes: store.readBlobBytes,
      putDocument: (uid, doc) => store.putDocument({ userId: uid, doc }),
      extract: deps.ingestExtract,
      externalExtract,
    },
  );
  if (!outcome.ok) {
    if (outcome.needsOcr) {
      sendJson(res, 200, { needsOcr: true, reason: outcome.reason }, requestId);
      return;
    }
    sendErr(res, 400, "INGEST_FAILED", outcome.reason, requestId);
    return;
  }
  if (membershipProjectId) {
    const lib = await import("./library.js");
    await lib.addMembership(String(userId), outcome.outline.docId, membershipProjectId);
    sendJson(res, 200, { ...outcome.outline, projectId: membershipProjectId }, requestId);
    return;
  }
  sendJson(res, 200, outcome.outline, requestId);
}

/**
 * 构造 litrag 语义召回依赖(master 侧)。接线既有 config 桩 `litrag.embedBackend`:
 *   - "local"(默认)→ undefined → 纯 TF(确定性,行为字节不变),语义 OFF。
 *   - "http" → 复用平台 skill-embedding 栈(DashScope provider + skill_embedding_cache 通用
 *     content-hash 缓存 + directEgress 直连,平台 key 不进容器)做语义召回。若平台 key 缺失
 *     (isSkillEmbeddingAvailable=false)→ 同样 undefined → fail-soft 纯 TF(不报错)。
 * 复用 skill_embedding_cache 免新迁移:该表键 (content_hash, backend_id, dimensions) 是
 * "per (内容, 模型)" 的通用向量缓存;span 向量按 span 文本内容 hash 缓存,与 skill 条目
 * (hash 的是 skill 规范 JSON)天然不冲突(sha256 不同前像)。研究 ops 不按 token 计费,
 * embedding 走平台 key + 缓存摊薄 → 不增用户成本(铁律②)。
 */
async function buildLitragSemanticDeps(cfg: ResearchConfigPublic): Promise<SemanticQueryDeps | undefined> {
  if (cfg.config.litrag.embedBackend !== "http") return undefined;
  const embedCfg = await resolvePlatformSkillEmbeddingConfig();
  if (!(embedCfg.apiKey ?? "").trim()) return undefined;
  // 复用共享 singleton provider(与 marketplaceSearch/internalSkillEmbed 同一权威),
  // dispatcher 首次初始化时锁定直连(DashScope 国内端点须绕过全局海外代理)。
  const provider = getSkillEmbeddingProvider({
    ...embedCfg,
    dispatcher: directEgressDispatcher(),
  });
  const backendId = `${skillEmbeddingBackendId(embedCfg.baseUrl)}/${provider.modelId}`;
  const dim = provider.dimensions;
  const cache = makePgSkillEmbedCache();
  return {
    embed: (texts, kind) => provider.embed(texts, kind),
    getCached: (hashes) => cache.getMany(hashes, backendId, dim),
    putCached: (entries) => cache.putMany(entries, backendId, dim),
  };
}

function buildLitragTreeDeps(
  deps: ResearchProxyDeps,
  log: (level: "warn" | "error", msg: string, fields?: Record<string, unknown>) => void,
): TreeFlashDeps | undefined {
  if (!deps.platformFlashFetch) return undefined;
  return {
    apiKey: deps.platformFlashApiKey,
    flashFetch: deps.platformFlashFetch,
    fetchImpl: deps.fetchImpl,
    makeDispatcher: deps.minicheckDispatcher,
    log,
  };
}

function parseLitragMode(raw: unknown): LitragQueryMode | undefined {
  if (raw === "auto" || raw === "hybrid" || raw === "tree") return raw;
  return undefined;
}

async function handleLitragQuery(
  res: ServerResponse,
  body: Record<string, unknown>,
  cfg: ResearchConfigPublic,
  userId: number,
  store: ResearchStoreDeps,
  deps: ResearchProxyDeps,
  log: (level: "warn" | "error", msg: string, fields?: Record<string, unknown>) => void,
  requestId: string,
): Promise<void> {
  const explicitIds = Array.isArray(body.docIds)
    ? body.docIds.filter((x): x is string => typeof x === "string")
    : [];
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) {
    sendErr(res, 400, "BAD_REQUEST", "query and docIds[] required", requestId);
    return;
  }

  let docIds = explicitIds.slice(0, 50);
  let truncated = false;
  let projectId: string | undefined;
  if (docIds.length === 0) {
    if (!isResearchWorkspaceEnabled()) {
      sendErr(res, 400, "BAD_REQUEST", "query and docIds[] required", requestId);
      return;
    }
    const lib = await import("./library.js");
    const raw = typeof body.projectId === "string" ? body.projectId.trim() : "";
    try {
      await lib.ensureDefaultResearchProject(String(userId));
      projectId = await lib.resolveWorkspaceProjectId(String(userId), raw || undefined);
    } catch (err) {
      if (err instanceof lib.WorkspaceProjectError) {
        sendErr(res, 400, "BAD_REQUEST", err.message, requestId);
        return;
      }
      throw err;
    }
    const listed = await lib.listProjectDocIds(String(userId), projectId, 51);
    truncated = listed.length > 50;
    docIds = listed.slice(0, 50);
    if (docIds.length === 0) {
      sendJson(
        res,
        200,
        { quotes: [], missing: [], truncated: false, docCount: 0, projectId },
        requestId,
      );
      return;
    }
  }

  const topK = typeof body.topK === "number" && Number.isFinite(body.topK) ? body.topK : undefined;
  const mode = parseLitragMode(body.mode);
  if (body.mode !== undefined && mode === undefined) {
    sendErr(res, 400, "BAD_REQUEST", "mode must be auto | hybrid | tree", requestId);
    return;
  }
  const result = await litragQuery(
    userId,
    docIds,
    query,
    { topK, mode },
    {
      getDocument: store.getDocument,
      putDocument: (uid, doc) => store.putDocument({ userId: uid, doc }),
      semantic: await buildLitragSemanticDeps(cfg),
      tree: buildLitragTreeDeps(deps, log),
    },
  );
  if (projectId) {
    sendJson(res, 200, { ...result, truncated, docCount: docIds.length, projectId }, requestId);
    return;
  }
  sendJson(res, 200, result, requestId);
}

async function handleLitragTree(
  res: ServerResponse,
  body: Record<string, unknown>,
  userId: number,
  store: ResearchStoreDeps,
  deps: ResearchProxyDeps,
  log: (level: "warn" | "error", msg: string, fields?: Record<string, unknown>) => void,
  requestId: string,
): Promise<void> {
  const docId = typeof body.docId === "string" ? body.docId.trim() : "";
  if (!docId) {
    sendErr(res, 400, "BAD_REQUEST", "docId required", requestId);
    return;
  }
  const rebuild = body.rebuild === true;
  const treeResult = await getDocumentTree(
    userId,
    docId,
    { rebuild },
    {
      getDocument: store.getDocument,
      putDocument: (uid, doc) => store.putDocument({ userId: uid, doc }),
      tree: buildLitragTreeDeps(deps, log),
    },
  );
  if (!treeResult) {
    sendErr(res, 404, "NOT_FOUND", `document not found: ${docId}`, requestId);
    return;
  }
  sendJson(res, 200, treeResult, requestId);
}

async function handleLibraryList(
  res: ServerResponse,
  body: Record<string, unknown>,
  userId: number,
  requestId: string,
): Promise<void> {
  const lib = await import("./library.js");
  const raw = typeof body.projectId === "string" ? body.projectId.trim() : "";
  try {
    await lib.ensureDefaultResearchProject(String(userId));
    const projectId = await lib.resolveWorkspaceProjectId(String(userId), raw || undefined);
    const documents = await lib.listLibraryDocuments(String(userId), projectId);
    sendJson(res, 200, { documents, projectId }, requestId);
  } catch (err) {
    if (err instanceof lib.WorkspaceProjectError) {
      sendErr(res, 400, "BAD_REQUEST", err.message, requestId);
      return;
    }
    throw err;
  }
}

async function handleLibraryAdd(
  res: ServerResponse,
  body: Record<string, unknown>,
  userId: number,
  requestId: string,
): Promise<void> {
  const docId = typeof body.docId === "string" ? body.docId.trim() : "";
  if (!docId) {
    sendErr(res, 400, "BAD_REQUEST", "docId required", requestId);
    return;
  }
  const lib = await import("./library.js");
  const raw = typeof body.projectId === "string" ? body.projectId.trim() : "";
  try {
    await lib.ensureDefaultResearchProject(String(userId));
    const projectId = await lib.resolveWorkspaceProjectId(String(userId), raw || undefined);
    await lib.addMembership(String(userId), docId, projectId);
    sendJson(res, 200, { ok: true, docId, projectId }, requestId);
  } catch (err) {
    if (err instanceof lib.WorkspaceProjectError) {
      sendErr(res, 400, "BAD_REQUEST", err.message, requestId);
      return;
    }
    throw err;
  }
}

// ── R5 Phase A:全文下载路由(lit/fetch、lit/fetch-batch、job/status) ──

/** 容器提交的紧凑记录解析(裁剪 + 上限;防滥用字段长度)。 */
function parseFetchRecords(raw: unknown, max: number): FetchRecordInput[] {
  if (!Array.isArray(raw)) return [];
  const out: FetchRecordInput[] = [];
  for (const item of raw.slice(0, max)) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    if (!id || id.length > 300) continue;
    const rec: FetchRecordInput = { id };
    if (typeof o.title === "string" && o.title.trim()) rec.title = o.title.trim().slice(0, 1000);
    if (typeof o.doi === "string" && o.doi.trim()) {
      // 形态校验:DOI 进 Europe PMC 查询语法(DOI:"…"),含引号/空白可改写查询取回
      // 他篇文献并以本记录 id 入库(auditor W1);不合形态直接丢弃该字段(走 title/arxiv)。
      const doi = o.doi.trim().toLowerCase().slice(0, 512);
      if (/^10\.\d{4,}\/[^\s"]+$/.test(doi)) rec.doi = doi;
    }
    if (typeof o.arxivId === "string" && o.arxivId.trim())
      rec.arxivId = o.arxivId.trim().slice(0, 64);
    if (o.oa && typeof o.oa === "object") {
      const url = (o.oa as Record<string, unknown>).url;
      if (typeof url === "string" && url.trim()) rec.oa = { url: url.trim().slice(0, 2048) };
    }
    out.push(rec);
  }
  return out;
}

function fetchChainConfig(cfg: ResearchConfigPublic): FetchFulltextConfig {
  return {
    unpaywallEmail: cfg.config.fetch?.unpaywallEmail ?? cfg.config.litSources.unpaywallEmail,
    proxyUrl: cfg.config.fetch?.proxyUrl,
  };
}

/** 课题解析(workspace flag 关时忽略 projectId;同 handleIngest 语义)。 */
async function resolveFetchProjectId(
  res: ServerResponse,
  body: Record<string, unknown>,
  userId: number,
  requestId: string,
): Promise<string | undefined | "error"> {
  if (!isResearchWorkspaceEnabled()) return undefined;
  const lib = await import("./library.js");
  const raw = typeof body.projectId === "string" ? body.projectId.trim() : "";
  try {
    await lib.ensureDefaultResearchProject(String(userId));
    return await lib.resolveWorkspaceProjectId(String(userId), raw || undefined);
  } catch (err) {
    if (err instanceof lib.WorkspaceProjectError) {
      sendErr(res, 400, "BAD_REQUEST", err.message, requestId);
      return "error";
    }
    throw err;
  }
}

async function handleLitFetch(
  res: ServerResponse,
  body: Record<string, unknown>,
  cfg: ResearchConfigPublic,
  userId: number,
  deps: ResearchProxyDeps,
  store: ResearchStoreDeps,
  readSecrets: () => Promise<ResearchSecrets>,
  log: (level: "warn" | "error", msg: string, fields?: Record<string, unknown>) => void,
  requestId: string,
): Promise<void> {
  const records = parseFetchRecords(body.records, 5);
  if (records.length === 0) {
    sendErr(
      res,
      400,
      "BAD_REQUEST",
      "records[] required (compact {id,doi?,arxivId?,title?,oa?}, max 5)",
      requestId,
    );
    return;
  }
  const ingest = body.ingest !== false;
  const projectId = await resolveFetchProjectId(res, body, userId, requestId);
  if (projectId === "error") return;

  let addMembership:
    | ((userId: string, docId: string, projectId: string) => Promise<void>)
    | undefined;
  if (projectId) {
    const lib = await import("./library.js");
    addMembership = (uid, docId, pid) => lib.addMembership(uid, docId, pid);
  }

  const externalExtract = buildExternalPdfExtractor(cfg, readSecrets, {
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.externalExtractTimeoutMs,
    maxResponseBytes: deps.externalExtractMaxResponseBytes,
    log,
  });

  const results: FetchRecordOutcome[] = [];
  for (const record of records) {
    results.push(
      await fetchRecordIntoLibrary(
        { userId, record, projectId, ingest, engine: cfg.config.ingest.engine },
        fetchChainConfig(cfg),
        {
          http: { fetchImpl: deps.fetchImpl ?? fetch },
          putBlob: store.putBlob,
          getBlob: async (uid, bid) => {
            const b = await store.getBlob(uid, bid);
            return b ? { storagePath: b.storagePath, mime: b.mime } : null;
          },
          readBlobBytes: store.readBlobBytes,
          putDocument: (uid, doc) => store.putDocument({ userId: uid, doc }),
          writeBlobBytes: store.writeBlobBytes,
          blobDir: store.blobDir,
          recordAttempt: store.recordFetchAttempt,
          addMembership,
          extract: deps.fetchExtract,
          externalExtract,
        },
      ),
    );
  }
  sendJson(res, 200, projectId ? { results, projectId } : { results }, requestId);
}

async function handleLitFetchBatch(
  res: ServerResponse,
  body: Record<string, unknown>,
  userId: number,
  jobStore: ResearchJobStoreDeps,
  requestId: string,
): Promise<void> {
  const records = parseFetchRecords(body.records, 200);
  if (records.length === 0) {
    sendErr(
      res,
      400,
      "BAD_REQUEST",
      "records[] required (compact {id,doi?,arxivId?,title?,oa?}, max 200)",
      requestId,
    );
    return;
  }
  const rid = typeof body.requestId === "string" ? body.requestId.trim() : "";
  if (!rid || rid.length > 128 || !/^[\w.-]+$/.test(rid)) {
    sendErr(res, 400, "BAD_REQUEST", "requestId required (1-128 chars, [A-Za-z0-9_.-])", requestId);
    return;
  }
  const projectId = await resolveFetchProjectId(res, body, userId, requestId);
  if (projectId === "error") return;

  // 幂等:同 requestId 已存在 → 返回既有;interrupted → 重新入队(handler 从
  // 相位 checkpoint 续跑,跳过已完成记录)。
  const job = await jobStore.createJob({
    userId,
    requestId: rid,
    kind: "research_task",
    payload: { mode: "fetch", records, ...(projectId ? { projectId } : {}) },
  });
  const current =
    job.status === "interrupted"
      ? ((await jobStore.requeueInterruptedJob(userId, rid)) ?? job)
      : job;
  sendJson(
    res,
    200,
    { job: { requestId: current.requestId, kind: current.kind, status: current.status } },
    requestId,
  );
}

async function handleJobStatus(
  res: ServerResponse,
  body: Record<string, unknown>,
  userId: number,
  jobStore: ResearchJobStoreDeps,
  requestId: string,
): Promise<void> {
  const rid = typeof body.requestId === "string" ? body.requestId.trim() : "";
  if (!rid || rid.length > 128) {
    sendErr(res, 400, "BAD_REQUEST", "requestId required", requestId);
    return;
  }
  const job = await jobStore.getJob(userId, rid);
  if (!job) {
    sendErr(res, 404, "NOT_FOUND", "job not found", requestId);
    return;
  }
  const checkpoints = await jobStore.listCheckpoints(job.id);
  const completedPhases = [
    ...new Set(checkpoints.filter((c) => c.status === "completed").map((c) => c.phase)),
  ];
  sendJson(
    res,
    200,
    {
      requestId: job.requestId,
      kind: job.kind,
      status: job.status,
      ...(job.phase ? { phase: job.phase } : {}),
      completedPhases,
      ...(job.result !== null && job.result !== undefined ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    },
    requestId,
  );
}

async function handleCiteCheck(
  res: ServerResponse,
  body: Record<string, unknown>,
  cfg: ResearchConfigPublic,
  userId: number,
  store: ResearchStoreDeps,
  citeDeps: { mailto?: string; fetchImpl?: FetchLike },
  minicheckDeps: ResolveMinicheckDeps,
  requestId: string,
): Promise<void> {
  const raw = (body.manifest ?? body) as Partial<EvidenceManifest>;
  // 只要 quotes/claims 是数组即可受理;sources 一律忽略(master 自建)。coverage/gates 重算。
  if (!Array.isArray(raw.claims) || !Array.isArray(raw.quotes)) {
    sendErr(res, 400, "BAD_REQUEST", "manifest{quotes,claims} arrays required", requestId);
    return;
  }
  if (raw.quotes.length > 2000 || raw.claims.length > 2000) {
    sendErr(res, 413, "MANIFEST_TOO_LARGE", "too many quotes/claims", requestId);
    return;
  }
  // 容器/LLM 提交的 sources/coverage/gates 不可信:sources 由 master 从权威文档自建,
  // coverage/gates 由 checkManifest 重算铸造。这里只透传 quotes/claims(仍逐条权威校验)。
  const manifest: EvidenceManifest = {
    sources: [],
    quotes: raw.quotes,
    claims: raw.claims,
    coverage: { verifiedClaims: 0, totalClaims: 0 },
    gates: {
      quoteFirst: { passed: true, checked: 0, failed: 0 },
      claimBound: { passed: true, checked: 0, failed: 0 },
      identifier: { passed: true, checked: 0, failed: 0 },
      retraction: { passed: true, checked: 0, failed: 0 },
    },
  };
  const mc = cfg.config.minicheck;
  const entail = resolveMinicheckEntail(mc, minicheckDeps);
  const result = await runCheck(userId, manifest, {
    getDocument: store.getDocument,
    verifyIdentifier: (id) => verifyIdentifier(id, citeDeps),
    strictDomains: cfg.config.cite.strictDomains,
    entail,
    entailThreshold: mc?.threshold,
    strictEntail: mc?.strict,
  });
  sendJson(res, 200, result, requestId);
}

async function handleCiteFix(
  res: ServerResponse,
  body: Record<string, unknown>,
  cfg: ResearchConfigPublic,
  userId: number,
  store: ResearchStoreDeps,
  citeDeps: { mailto?: string; fetchImpl?: FetchLike },
  minicheckDeps: ResolveMinicheckDeps,
  requestId: string,
): Promise<void> {
  const raw = (body.manifest ?? body) as Partial<EvidenceManifest>;
  if (!Array.isArray(raw.claims) || !Array.isArray(raw.quotes)) {
    sendErr(res, 400, "BAD_REQUEST", "manifest{quotes,claims} arrays required", requestId);
    return;
  }
  const docIds = Array.isArray(body.docIds)
    ? body.docIds.filter((x): x is string => typeof x === "string").slice(0, 50)
    : [];
  if (docIds.length === 0) {
    sendErr(res, 400, "BAD_REQUEST", "docIds[] required (用于重检索的权威文档)", requestId);
    return;
  }
  if (raw.quotes.length > 2000 || raw.claims.length > 2000) {
    sendErr(res, 413, "MANIFEST_TOO_LARGE", "too many quotes/claims", requestId);
    return;
  }
  const manifest: EvidenceManifest = {
    sources: Array.isArray(raw.sources) ? raw.sources : [],
    quotes: raw.quotes,
    claims: raw.claims,
    coverage: { verifiedClaims: 0, totalClaims: 0 },
    gates: {
      quoteFirst: { passed: true, checked: 0, failed: 0 },
      claimBound: { passed: true, checked: 0, failed: 0 },
      identifier: { passed: true, checked: 0, failed: 0 },
      retraction: { passed: true, checked: 0, failed: 0 },
    },
  };
  const mc = cfg.config.minicheck;
  const entail = resolveMinicheckEntail(mc, minicheckDeps);
  // docs 预加载一次(避免每 claim 重读 DB);query 在内存权威 docs 上跑 master litrag。
  const docs = (await Promise.all(docIds.map((id) => store.getDocument(userId, id)))).filter(
    (d): d is NonNullable<typeof d> => d != null,
  );
  const result = await runCiteFix(userId, manifest, docs.length > 0, {
    getDocument: store.getDocument,
    verifyIdentifier: (id) => verifyIdentifier(id, citeDeps),
    strictDomains: cfg.config.cite.strictDomains,
    entail,
    entailThreshold: mc?.threshold,
    strictEntail: mc?.strict,
    // 逐字取权威 span 铸造 quote;要求一定召回分,避免硬塞弱来源
    query: async (claimText) => queryDocuments(docs, claimText, { topK: 3 }),
    fixMinScore: 0.5,
  });
  sendJson(res, 200, result, requestId);
}
