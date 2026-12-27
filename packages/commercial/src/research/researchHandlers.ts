/**
 * 科研重 op 编排(master 侧):桥接 store(DB/blob)与纯逻辑(ingest/litrag/checkManifest)。
 *
 * 全部 deps 注入 → 可不依赖 PG/fs 单测;researchProxy(inline)与 research scheduler
 * (async durable job)共用这些函数,保证两条路径行为一致。
 *
 * 证据权威(§0.5):ingest 从 master 持有的 blob 字节铸造权威 NormalizedDocument;
 * litrag 从权威 spans 铸造 quote handle;check 回查权威 span 铸造 verified。
 */

import type {
  CitationVerdict,
  ClaimEntailmentVerdict,
  DocumentOutline,
  EvidenceManifest,
  LitragQueryMode,
  LitragTreeResult,
  LitragTreeTraceEntry,
  NormalizedDocument,
  QuoteHandle,
  VerifyClaimResponse,
} from "@openclaude/protocol/research";
import { resolveEvidenceGrade } from "@openclaude/protocol/research";
import { getResearchConfigPublic, type ResearchConfigPublic } from "../db/researchConfigRead.js";
import {
  CLAIM_MAX_CHARS,
  type EntailDetailedFn,
  type ResolveMinicheckDeps,
  resolveMinicheckEntailDetailed,
} from "./minicheck.js";
import { locateDocumentSpan } from "./spanLocator.js";
import {
  type ExtractDeps,
  type ExtractResult,
  type IngestEngine,
  MAX_DOC_CHARS,
  extractLocal,
  isNeedsOcr,
  mintDocument,
} from "./ingest.js";
import { isPdfLike } from "./externalExtract.js";
import {
  type QueryOpts,
  type SemanticQueryDeps,
  queryDocuments,
  queryDocumentsSemantic,
} from "./litrag.js";
import {
  type TreeFlashDeps,
  buildDocumentTreeIndex,
  queryDocumentsTree,
  shouldUseTreeAuto,
} from "./litragTree.js";
import { type CheckManifestDeps, checkManifest } from "./checkManifest.js";
import { type CiteFixChange, realignUnsupportedClaims } from "./citeFix.js";
import {
  type FetchAttempt,
  type FetchFulltextConfig,
  type FetchFulltextHttpDeps,
  type FetchRecordInput,
  downloadFulltext,
} from "./fetchFulltext.js";
import { type FetchAttemptRowInput, recordFetchAttempt } from "./store.js";
import { createHash, randomUUID } from "node:crypto";

// ── ingest ───────────────────────────────────────────────────────────

export interface IngestDeps {
  /** 读 master-owned blob 元数据(tenant 隔离)。 */
  getBlob: (userId: number, blobId: string) => Promise<{ storagePath: string; mime: string | null } | null>;
  /** 读 blob 字节(master-owned 路径)。 */
  readBlobBytes: (storagePath: string) => Promise<Buffer>;
  /** 落权威文档(research_documents)。 */
  putDocument: (userId: number, doc: NormalizedDocument) => Promise<void>;
  /** 本地抽取注入(测试用 pdfImpl)。 */
  extract?: ExtractDeps;
  /** 外部引擎(mineru/mistral)抽取;config engine != local 时调用。返回 ExtractResult。 */
  externalExtract?: (
    bytes: Buffer,
    mime: string,
    engine: "mineru" | "mistral",
    filename?: string,
  ) => Promise<ExtractResult>;
}

export interface IngestInput {
  userId: number;
  blobId: string;
  filename?: string;
  engine: "auto" | "local" | "mineru" | "mistral";
}

export type IngestOutcome =
  | { ok: true; outline: DocumentOutline }
  | { ok: false; needsOcr: true; reason: string }
  | { ok: false; needsOcr: false; reason: string };

/** 从 blob 字节铸造权威文档,落库,返回 outline(权威 span 文本留 master)。 */
export async function ingestBlob(input: IngestInput, deps: IngestDeps): Promise<IngestOutcome> {
  const blob = await deps.getBlob(input.userId, input.blobId);
  if (!blob) return { ok: false, needsOcr: false, reason: "blob not found" };
  const bytes = await deps.readBlobBytes(blob.storagePath);
  const mime = blob.mime ?? "";

  let extracted: ExtractResult;
  const shouldTryExternal =
    Boolean(deps.externalExtract) &&
    input.engine !== "local" &&
    isPdfLike(bytes, mime, input.filename);

  if (shouldTryExternal && deps.externalExtract) {
    const extEngine: "mineru" | "mistral" = input.engine === "mistral" ? "mistral" : "mineru";
    let externalFailure: string | undefined;
    try {
      const extResult = await deps.externalExtract(bytes, mime, extEngine, input.filename);
      if (!isNeedsOcr(extResult) && extResult.text.trim().length > 0) {
        extracted = extResult;
      } else {
        externalFailure = isNeedsOcr(extResult)
          ? extResult.reason
          : `external ${extEngine} returned empty text`;
        extracted = await extractLocal(bytes, mime, input.filename, deps.extract ?? {});
      }
    } catch (err) {
      externalFailure = `external ${extEngine} error: ${err instanceof Error ? err.message : String(err)}`;
      extracted = await extractLocal(bytes, mime, input.filename, deps.extract ?? {});
    }
    if (isNeedsOcr(extracted) && externalFailure) {
      extracted = {
        needsOcr: true,
        reason: `${externalFailure}; local fallback: ${extracted.reason}`,
      };
    }
  } else {
    extracted = await extractLocal(bytes, mime, input.filename, deps.extract ?? {});
  }
  if (isNeedsOcr(extracted)) {
    return { ok: false, needsOcr: true, reason: extracted.reason };
  }
  // fail-closed:抽取文本超上限 → 拒(防 master 内存/CPU DoS)。
  if (extracted.text.length > MAX_DOC_CHARS) {
    return { ok: false, needsOcr: false, reason: `document too large (>${MAX_DOC_CHARS} chars)` };
  }

  const doc = mintDocument({
    text: extracted.text,
    title: extracted.title,
    sourceBlobId: input.blobId,
    layoutBlocks: extracted.layoutBlocks,
  });
  await deps.putDocument(input.userId, doc);

  // outline:章节大纲(去重 sectionPath 顶层)+ spanCount,权威 span 文本不外泄
  const sections = buildOutline(doc);
  return {
    ok: true,
    outline: { docId: doc.docId, lang: doc.lang, title: doc.title, sections, spanCount: doc.spans.length },
  };
}

function buildOutline(doc: NormalizedDocument): DocumentOutline["sections"] {
  const seen = new Set<string>();
  const out: DocumentOutline["sections"] = [];
  for (const s of doc.spans) {
    const key = s.sectionPath.join(" / ");
    if (s.sectionPath.length > 0 && !seen.has(key)) {
      seen.add(key);
      out.push({ path: s.sectionPath, heading: s.sectionPath[s.sectionPath.length - 1] });
    }
  }
  return out;
}

// ── litrag query & tree ──────────────────────────────────────────────

export interface LitragQueryOpts extends QueryOpts {
  /** 检索模式：auto（自适应）、hybrid（词面+向量）、tree（PageIndex 无向量树推理）。 */
  mode?: LitragQueryMode;
  /** 树推理最多选中的节点数。 */
  maxNodes?: number;
}

export interface LitragDeps {
  getDocument: (userId: number, docId: string) => Promise<NormalizedDocument | null>;
  /** 可选写回 normalized_json.treeIndex 缓存（零 DDL，best-effort）。 */
  putDocument?: (userId: number, doc: NormalizedDocument) => Promise<void>;
  /**
   * 可选语义召回(master 侧 embedding + 内容 hash 缓存)。存在则先走语义 RRF,
   * 任何 embedding 失败 → **fail-soft 回落纯 TF `queryDocuments`**(字节一致,铁律①)。
   * 不存在(未开通/无平台 key)→ 直接纯 TF,行为完全不变。
   */
  semantic?: SemanticQueryDeps;
  /**
   * 可选无向量树状推理依赖（Master fetchPlatformFlash）。
   * 异常/不可用时 100% 平滑回落 `queryDocumentsSemantic` / `queryDocuments`。
   */
  tree?: TreeFlashDeps;
}

export interface LitragQueryOutcome {
  quotes: QuoteHandle[];
  missing: string[];
  modeUsed?: "tree" | "hybrid" | "lexical";
  treeTrace?: LitragTreeTraceEntry[];
}

/** 在用户的权威文档集上检索 → quote handles(master 铸造 canonical 文本)。 */
export async function litragQuery(
  userId: number,
  docIds: string[],
  query: string,
  opts: LitragQueryOpts,
  deps: LitragDeps,
): Promise<LitragQueryOutcome> {
  const docs: NormalizedDocument[] = [];
  const missing: string[] = [];
  for (const id of docIds) {
    const d = await deps.getDocument(userId, id);
    if (d) docs.push(d);
    else missing.push(id);
  }

  const requestedMode: LitragQueryMode = opts.mode ?? "auto";
  const shouldTryTree =
    Boolean(deps.tree?.flashFetch) &&
    docs.length > 0 &&
    (requestedMode === "tree" || (requestedMode === "auto" && shouldUseTreeAuto(docs)));

  if (shouldTryTree && deps.tree) {
    try {
      const treeRes = await queryDocumentsTree(
        docs,
        query,
        { topK: opts.topK, minScore: opts.minScore, maxNodes: opts.maxNodes },
        deps.tree,
      );
      if (deps.putDocument && treeRes.updatedDocs.length > 0) {
        for (const updated of treeRes.updatedDocs) {
          await deps.putDocument(userId, updated).catch(() => {});
        }
      }
      if (treeRes.quotes.length > 0) {
        return {
          quotes: treeRes.quotes,
          missing,
          modeUsed: "tree",
          treeTrace: treeRes.trace,
        };
      }
    } catch {
      // 树推理异常/不可用 → 100% 平滑回落 semantic / lexical。
    }
  }

  // 语义路径 fail-soft:embedding 抖动/不可用绝不让检索变差 —— 回落确定性纯 TF。
  if (deps.semantic) {
    try {
      const quotes = await queryDocumentsSemantic(docs, query, opts, deps.semantic);
      return { quotes, missing, modeUsed: "hybrid" };
    } catch {
      // 落回纯 TF(下方),保证与未开通语义时完全一致的兜底行为。
    }
  }
  return { quotes: queryDocuments(docs, query, opts), missing, modeUsed: "lexical" };
}

export interface DocumentTreeDeps {
  getDocument: (userId: number, docId: string) => Promise<NormalizedDocument | null>;
  putDocument?: (userId: number, doc: NormalizedDocument) => Promise<void>;
  tree?: TreeFlashDeps;
}

/** 获取或按需构建文档无向量树状目录索引（缓存于 normalized_json.treeIndex，零 DDL）。 */
export async function getDocumentTree(
  userId: number,
  docId: string,
  opts: { rebuild?: boolean },
  deps: DocumentTreeDeps,
): Promise<LitragTreeResult | null> {
  const doc = await deps.getDocument(userId, docId);
  if (!doc) return null;

  let treeIndex = doc.treeIndex;
  if (opts.rebuild || !treeIndex || treeIndex.version !== 1) {
    treeIndex = await buildDocumentTreeIndex(doc, deps.tree);
    if (deps.putDocument) {
      await deps.putDocument(userId, { ...doc, treeIndex }).catch(() => {});
    }
  }

  return {
    docId: doc.docId,
    ...(doc.title ? { title: doc.title } : {}),
    lang: doc.lang,
    spanCount: doc.spans.length,
    treeIndex,
  };
}

// ── cite check ───────────────────────────────────────────────────────

export interface CheckDeps {
  /** 读 master 权威文档(证据权威源);master 自建 source 绑定,不信提交。 */
  getDocument: (userId: number, docId: string) => Promise<NormalizedDocument | null>;
  verifyIdentifier: (identifier: string) => Promise<CitationVerdict>;
  strictDomains?: string[];
  /** 闸⑤ MiniCheck 蕴含(config-gated,见 checkManifest)。 */
  entail?: (claimText: string, quoteTexts: string[]) => Promise<number | null>;
  entailThreshold?: number;
  strictEntail?: boolean;
}

/** oc-cite check:用 userId 绑定权威文档回查,master 铸造 verified。 */
export async function runCheck(
  userId: number,
  manifest: EvidenceManifest,
  deps: CheckDeps,
): Promise<{ manifest: EvidenceManifest; gates: EvidenceManifest["gates"] }> {
  const checkDeps: CheckManifestDeps = {
    getDocument: (docId) => deps.getDocument(userId, docId),
    verifyIdentifier: deps.verifyIdentifier,
    strictDomains: deps.strictDomains,
    entail: deps.entail,
    entailThreshold: deps.entailThreshold,
    strictEntail: deps.strictEntail,
  };
  return checkManifest(manifest, checkDeps);
}

/**
 * CiteFix:对未接地 claim 在权威文档集重检索重绑(realign),再 recheck 铸造 status。
 * query 由 proxy 用 litragQuery 注入(master 从权威 span 铸造 quote,红线不破)。
 */
export async function runCiteFix(
  userId: number,
  manifest: EvidenceManifest,
  hasDocs: boolean,
  deps: CheckDeps & {
    /** 在(调用方预加载的)权威文档集上检索;返回 master 铸造的 quote handles。 */
    query: (claimText: string) => Promise<import("@openclaude/protocol/research").QuoteHandle[]>;
    fixMinScore?: number;
  },
): Promise<{ manifest: EvidenceManifest; gates: EvidenceManifest["gates"]; changes: CiteFixChange[] }> {
  const realigned = await realignUnsupportedClaims(manifest, hasDocs, {
    query: deps.query,
    minScore: deps.fixMinScore,
  });
  const checked = await runCheck(userId, realigned.manifest, deps);
  return { manifest: checked.manifest, gates: checked.gates, changes: realigned.changes };
}

// ── fetch fulltext(R5 Phase A:下载 → blob → ingest → membership) ──

/** 单条记录下载+入库结果(status: fetched | needs_ocr | failed)。 */
export interface FetchRecordOutcome {
  id: string;
  status: "fetched" | "needs_ocr" | "failed";
  /** failed/needs_ocr 的结构化原因(FETCH_FAIL_REASONS 或 "needs_ocr")。 */
  reason?: string;
  /** 获胜策略(known_oa/unpaywall_pdf/arxiv/pmc_oa/publisher_oa[":proxy"])。 */
  strategy?: string;
  blobId?: string;
  docId?: string;
  bytes?: number;
  /** membership 是否已挂到课题(fail-soft:挂载失败不影响下载成功)。 */
  projectAdded?: boolean;
  attempts: FetchAttempt[];
}

export interface FetchIntoLibraryDeps {
  http: FetchFulltextHttpDeps;
  putBlob: (input: {
    blobId: string;
    userId: number;
    sha256: string;
    sizeBytes: number;
    storagePath: string;
    mime?: string;
  }) => Promise<void>;
  getBlob: (userId: number, blobId: string) => Promise<{ storagePath: string; mime: string | null } | null>;
  readBlobBytes: (storagePath: string) => Promise<Buffer>;
  putDocument: (userId: number, doc: NormalizedDocument) => Promise<void>;
  writeBlobBytes: (storagePath: string, bytes: Buffer) => Promise<void>;
  blobDir: string;
  /** 指标行写入(research_fetch_attempts);失败 best-effort 不阻断下载。 */
  recordAttempt?: (row: FetchAttemptRowInput) => Promise<void>;
  /** 课题 membership(R3.0 addMembership,flag 开时由调用方注入)。 */
  addMembership?: (userId: string, docId: string, projectId: string) => Promise<void>;
  /** 透传 ingest 抽取注入(测试)。 */
  extract?: ExtractDeps;
  /** 外部 PDF 抽取器(MinerU / Mistral / HTTP)。 */
  externalExtract?: IngestDeps["externalExtract"];
}

async function recordAttempts(
  deps: FetchIntoLibraryDeps,
  userId: number,
  record: FetchRecordInput,
  attempts: FetchAttempt[],
  won: { docId?: string; bytes?: number } | null,
): Promise<void> {
  const rec = deps.recordAttempt ?? recordFetchAttempt;
  for (const a of attempts) {
    try {
      await rec({
        userId,
        recordId: record.id,
        doi: record.doi,
        arxivId: record.arxivId,
        strategy: a.source,
        ok: a.code === "ok",
        reason: a.code === "ok" ? undefined : a.code,
        httpStatus: a.httpStatus,
        docId: a.code === "ok" ? won?.docId : undefined,
        bytes: a.code === "ok" ? won?.bytes : undefined,
        ms: a.ms,
      });
    } catch {
      // 指标写入失败不阻断下载/入库(best-effort)。
    }
  }
}

/**
 * 下载一条 OA 全文并走与用户上传完全相同的铸造链:落 blob → ingestBlob 铸权威
 * 文档 →(可选)挂课题 membership。下载与入库同一条链,不另起解析;
 * needs_ocr 是合法成功态(下载成功、无文字层)。
 * blob/ingest 的 DB/IO 异常上抛(系统性,由调用方决定 fail 语义);下载侧失败
 * 全部结构化,不上抛。
 */
export async function fetchRecordIntoLibrary(
  input: {
    userId: number;
    record: FetchRecordInput;
    projectId?: string;
    ingest: boolean;
    engine: IngestEngine;
  },
  cfg: FetchFulltextConfig,
  deps: FetchIntoLibraryDeps,
): Promise<FetchRecordOutcome> {
  const dl = await downloadFulltext(input.record, cfg, deps.http);

  if (!dl.ok) {
    await recordAttempts(deps, input.userId, input.record, dl.attempts, null);
    return { id: input.record.id, status: "failed", reason: dl.reason, attempts: dl.attempts };
  }

  const bytes = dl.bytes;
  const blobId = randomUUID();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const storagePath = `${deps.blobDir}/${input.userId}-${blobId}`;
  await deps.writeBlobBytes(storagePath, bytes);
  await deps.putBlob({ blobId, userId: input.userId, sha256, sizeBytes: bytes.length, storagePath, mime: dl.mime });

  // ingest 与用户上传同链(researchHandlers.ingestBlob);ingest=false 仅落 blob
  const outcome = input.ingest
    ? await ingestBlob(
        { userId: input.userId, blobId, engine: input.engine },
        {
          getBlob: deps.getBlob,
          readBlobBytes: deps.readBlobBytes,
          putDocument: deps.putDocument,
          extract: deps.extract,
          externalExtract: deps.externalExtract,
        },
      )
    : null;

  if (outcome && !outcome.ok) {
    if (outcome.needsOcr) {
      // needs_ocr = 下载成功、无文字层:合法成功态(进结果不进失败)
      await recordAttempts(deps, input.userId, input.record, dl.attempts, { bytes: bytes.length });
      return {
        id: input.record.id,
        status: "needs_ocr",
        reason: "needs_ocr",
        strategy: dl.strategy,
        blobId,
        bytes: bytes.length,
        attempts: dl.attempts,
      };
    }
    await recordAttempts(deps, input.userId, input.record, dl.attempts, null);
    return { id: input.record.id, status: "failed", reason: `ingest_failed: ${outcome.reason}`, attempts: dl.attempts };
  }

  const docId = outcome ? outcome.outline.docId : undefined;
  await recordAttempts(deps, input.userId, input.record, dl.attempts, { docId, bytes: bytes.length });

  let projectAdded: boolean | undefined;
  if (input.projectId && deps.addMembership && docId) {
    try {
      await deps.addMembership(String(input.userId), docId, input.projectId);
      projectAdded = true;
    } catch {
      projectAdded = false; // fail-soft:membership 失败不影响下载/入库成功
    }
  }

  return {
    id: input.record.id,
    status: "fetched",
    strategy: dl.strategy,
    blobId,
    docId,
    bytes: bytes.length,
    projectAdded,
    attempts: dl.attempts,
  };
}

// ── verify-claim (MiniCheck 单条论断交互式核验传感器) ───────────────────

export interface VerifySingleClaimInput {
  userId: bigint | number | string;
  claim: string;
  docId?: string;
  spanId?: string;
  quotes?: string[];
}

export interface VerifySingleClaimDeps {
  getDocument?: (userId: bigint | number | string, docId: string) => Promise<NormalizedDocument | null>;
  readConfig?: () => Promise<ResearchConfigPublic>;
  minicheckDeps?: ResolveMinicheckDeps;
  entailDetailed?: EntailDetailedFn;
}

export type VerifySingleClaimOutcome =
  | { ok: true; result: VerifyClaimResponse }
  | { ok: false; code: "SPAN_NOT_FOUND" | "INVALID_CLAIM_INPUT"; message: string };

/**
 * 将 MiniCheck 蕴含分映射为三段语义结论 + 人类可读中文解释。
 */
export function classifyEntailmentScore(
  score: number,
  threshold: number,
  llmReason?: string,
): { verdict: Exclude<ClaimEntailmentVerdict, "unavailable">; explanation: string } {
  const high = Math.max(threshold, 0.7);
  const weakFloor = Math.max(0.3, threshold - 0.2);
  const pct = Math.round(score * 100);
  const suffix = llmReason ? `：${llmReason}` : "";
  if (score >= high) {
    return {
      verdict: "supported",
      explanation: `原文证据直接支持该论断（MiniCheck ${pct}%）${suffix}`,
    };
  }
  if (score >= weakFloor) {
    return {
      verdict: "weak",
      explanation: `原文仅部分或弱支持该论断，建议核对限定条件与数值（MiniCheck ${pct}%）${suffix}`,
    };
  }
  return {
    verdict: "unsupported",
    explanation: `原文证据不足以支持该论断或存在出入（MiniCheck ${pct}%）${suffix}`,
  };
}

/**
 * 面向用户的单条声明 MiniCheck 蕴含核验。
 * 传入 `docId + spanId` 时严格回查 master 权威文档（A 级证据，忽略外部篡改文本）；
 * 仅传 `quotes` 时记为 B 级证据。MiniCheck 未开启或上游不可用时诚实返回 `unavailable`。
 */
export async function verifySingleClaim(
  input: VerifySingleClaimInput,
  deps: VerifySingleClaimDeps = {},
): Promise<VerifySingleClaimOutcome> {
  const claim = input.claim.trim();
  if (!claim || claim.length > CLAIM_MAX_CHARS) {
    return {
      ok: false,
      code: "INVALID_CLAIM_INPUT",
      message: `claim must be a non-empty string within ${CLAIM_MAX_CHARS} chars`,
    };
  }

  let quoteTexts: string[] = [];
  let evidenceGrade: "A" | "B" = "B";
  let page: number | undefined;
  let retracted: boolean | null | undefined;
  let boundDocId: string | undefined;
  let boundSpanId: string | undefined;

  if (input.docId && input.spanId) {
    const getDoc = deps.getDocument;
    if (!getDoc) {
      return { ok: false, code: "SPAN_NOT_FOUND", message: "document store unavailable" };
    }
    const doc = await getDoc(input.userId, input.docId);
    if (!doc) {
      return { ok: false, code: "SPAN_NOT_FOUND", message: "document or span not found" };
    }
    const located = locateDocumentSpan(doc, input.spanId, { contextWindow: 0 });
    if (!located) {
      return { ok: false, code: "SPAN_NOT_FOUND", message: "document or span not found" };
    }
    quoteTexts = [located.quote];
    evidenceGrade = resolveEvidenceGrade({
      docId: located.docId,
      spanId: located.spanId,
      localEvidenceVerified: true,
    });
    page = located.page;
    retracted = doc.verifiedSource?.retracted ?? null;
    boundDocId = located.docId;
    boundSpanId = located.spanId;
  } else if (Array.isArray(input.quotes)) {
    quoteTexts = input.quotes
      .filter((q): q is string => typeof q === "string")
      .map((q) => q.trim())
      .filter(Boolean)
      .slice(0, 5);
  }

  if (quoteTexts.length === 0) {
    return {
      ok: false,
      code: "INVALID_CLAIM_INPUT",
      message: "either (docId + spanId) or non-empty quotes[] is required",
    };
  }

  const cfg = await (deps.readConfig ? deps.readConfig() : getResearchConfigPublic());
  const mc = cfg.config.minicheck;
  const threshold = typeof mc?.threshold === "number" ? mc.threshold : 0.5;
  const backend: "http" | "llm" | "off" =
    deps.entailDetailed
      ? mc?.backend === "http"
        ? "http"
        : "llm"
      : (mc?.backend ?? "off");

  const entailFn =
    deps.entailDetailed ?? resolveMinicheckEntailDetailed(mc, deps.minicheckDeps);

  if (!entailFn) {
    return {
      ok: true,
      result: {
        verdict: "unavailable",
        score: null,
        threshold,
        explanation: "MiniCheck 语义蕴含核验未启用，当前仅完成原文坐标与逐字摘录锚定。",
        evidenceGrade,
        backend: "off",
        ...(boundDocId ? { docId: boundDocId } : {}),
        ...(boundSpanId ? { spanId: boundSpanId } : {}),
        ...(page !== undefined ? { page } : {}),
        ...(retracted !== undefined ? { retracted } : {}),
      },
    };
  }

  const detail = await entailFn(claim, quoteTexts);
  if (!detail) {
    return {
      ok: true,
      result: {
        verdict: "unavailable",
        score: null,
        threshold,
        explanation: "MiniCheck 核验服务暂时不可用，请稍后重试。",
        evidenceGrade,
        backend,
        ...(boundDocId ? { docId: boundDocId } : {}),
        ...(boundSpanId ? { spanId: boundSpanId } : {}),
        ...(page !== undefined ? { page } : {}),
        ...(retracted !== undefined ? { retracted } : {}),
      },
    };
  }

  const { verdict, explanation } = classifyEntailmentScore(detail.score, threshold, detail.reason);
  return {
    ok: true,
    result: {
      verdict,
      score: Math.round(detail.score * 1000) / 1000,
      threshold,
      explanation,
      evidenceGrade,
      backend,
      ...(boundDocId ? { docId: boundDocId } : {}),
      ...(boundSpanId ? { spanId: boundSpanId } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(retracted !== undefined ? { retracted } : {}),
    },
  };
}
