/**
 * PDF 版面与坐标提取器（OCV5-1401 · 零 AGPL/GPL，纯 MIT/Apache-2.0/BSD 链路）：
 *   1. 快轨（容器/宿主 Python）：`pdfplumber` / `pypdfium2` 提取带 1-based `page` + 归一化
 *      `bbox: [x0, y0, x1, y1]`（0..1，左上角原点）+ 标题层级 `sectionPath` 的段落块。
 *   2. 节点快轨（Node 原位兜底）：当宿主机未装 Python `pdfplumber`/`pypdfium2` 时，复用仓内已装
 *      `pdfjs-dist`（Apache-2.0）提取每页文字层坐标与归一化 `bbox`。
 *   3. 可选复杂版面短进程钩子（`Docling` CPU-only）：仅当显式启用且隔离 venv 存在时拉起一次性
 *      短进程（串行锁 `concurrency=1`、`DOCLING_NUM_WORKERS=0`、`OMP_NUM_THREADS=4`防 64MB `/dev/shm`
 *      溢出与内存踩踏）；无 venv 时零报错跳过。
 *   4. 任何环节不可用或失败一律返回 `null`，由 `ingest.ts` 平滑回落既有 `pdf-parse`，绝不破坏 CI。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NormalizedBbox } from "@openclaude/protocol/research";

// The subprocess scripts and their receipt decoder share the wire identifiers.
// pdfjs is produced in-process only; historical, unlabeled Python output is pdfplumber.
const PYTHON_LAYOUT_ENGINES = {
  primary: "pdfplumber",
  fallback: "pypdfium2",
  isolated: "docling",
} as const;
type PythonLayoutEngine = (typeof PYTHON_LAYOUT_ENGINES)[keyof typeof PYTHON_LAYOUT_ENGINES];
export type PdfLayoutEngine = PythonLayoutEngine | "pdfjs";

function pythonLayoutEngine(value: unknown): PythonLayoutEngine {
  return Object.values(PYTHON_LAYOUT_ENGINES).find((name) => name === value)
    ?? PYTHON_LAYOUT_ENGINES.primary;
}

export interface PdfLayoutBlock {
  text: string;
  page: number;
  bbox?: NormalizedBbox;
  sectionPath?: string[];
  headingLevel?: number;
}

export interface PdfLayoutResult {
  engine: PdfLayoutEngine;
  text: string;
  title?: string;
  pageCount: number;
  blocks: PdfLayoutBlock[];
}

export interface SubprocessRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type SubprocessRunner = (
  command: string,
  args: string[],
  opts: {
    input?: string;
    timeoutMs: number;
    env?: Record<string, string>;
  },
) => Promise<SubprocessRunResult>;

export interface PdfLayoutDeps {
  /** 指定 Python 解释器路径（默认 "python3"）。 */
  pythonPath?: string;
  /** 可选 Docling CPU-only 隔离 venv Python 路径（默认 "/opt/openclaude-webctx/doclingenv/bin/python"）。 */
  doclingPythonPath?: string;
  /** 是否尝试 Docling 复杂版面短进程钩子（需 venv 存在，否则零报错跳过）。 */
  enableDocling?: boolean;
  /** 子进程超时（ms，默认快轨 25s / Docling 90s）。 */
  timeoutMs?: number;
  /** 单文档最大解析页数上限（默认 250，防内存 DoS）。 */
  maxPages?: number;
  /** 是否禁用 Node `pdfjs-dist` 坐标兜底（测试用）。 */
  disablePdfjsFallback?: boolean;
  /** 注入子进程执行器（单测用）。 */
  runner?: SubprocessRunner;
  /** 注入文件存在检查（单测用）。 */
  pathExists?: (p: string) => boolean;
}

export const DEFAULT_DOCLING_PYTHON_PATH = "/opt/openclaude-webctx/doclingenv/bin/python";
const DEFAULT_PYTHON_TIMEOUT_MS = 25_000; // limit-registered: research.pdf_layout.python_timeout_ms
const DEFAULT_DOCLING_TIMEOUT_MS = 90_000; // limit-registered: research.pdf_layout.docling_timeout_ms
const DEFAULT_MAX_PAGES = 250; // limit-registered: research.pdf_layout.max_pages
const MAX_BLOCKS = 10_000; // limit-registered: research.pdf_layout.max_blocks

/** 归一化包围盒到 [0, 1]（左上角原点 [x0, y0, x1, y1]），非法输入返 undefined。 */
export function normalizeBbox(
  rawX0: number,
  rawY0: number,
  rawX1: number,
  rawY1: number,
  pageWidth: number,
  pageHeight: number,
  opts: { bottomLeftOrigin?: boolean } = {},
): NormalizedBbox | undefined {
  if (
    !Number.isFinite(rawX0) ||
    !Number.isFinite(rawY0) ||
    !Number.isFinite(rawX1) ||
    !Number.isFinite(rawY1) ||
    !Number.isFinite(pageWidth) ||
    !Number.isFinite(pageHeight) ||
    pageWidth <= 0 ||
    pageHeight <= 0
  ) {
    return undefined;
  }

  const nx0 = rawX0 / pageWidth;
  const nx1 = rawX1 / pageWidth;
  let ny0: number;
  let ny1: number;
  if (opts.bottomLeftOrigin) {
    // PDF 坐标系原点在左下：rawY0/rawY1 越大越靠页顶 → 转换为左上原点
    const topPdf = Math.max(rawY0, rawY1);
    const bottomPdf = Math.min(rawY0, rawY1);
    ny0 = 1 - topPdf / pageHeight;
    ny1 = 1 - bottomPdf / pageHeight;
  } else {
    ny0 = Math.min(rawY0, rawY1) / pageHeight;
    ny1 = Math.max(rawY0, rawY1) / pageHeight;
  }

  const clamp = (v: number): number => {
    const c = Math.min(1, Math.max(0, v));
    return Math.round(c * 10_000) / 10_000;
  };
  const x0 = clamp(Math.min(nx0, nx1));
  const x1 = clamp(Math.max(nx0, nx1));
  const y0 = clamp(Math.min(ny0, ny1));
  const y1 = clamp(Math.max(ny0, ny1));
  if (x1 <= x0 && y1 <= y0) return undefined;
  return [x0, y0, x1, y1];
}

/** 校验并清洗外部返回的 NormalizedBbox。 */
export function sanitizeNormalizedBbox(raw: unknown): NormalizedBbox | undefined {
  if (!Array.isArray(raw) || raw.length !== 4) return undefined;
  const nums = raw.map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return undefined;
  return normalizeBbox(nums[0]!, nums[1]!, nums[2]!, nums[3]!, 1, 1);
}

const HEADING_MD_RE = /^(#{1,6})\s+(.+)$/;
const HEADING_NUM_RE = /^(\d{1,2}(?:\.\d{1,2}){0,2})\.?\s+(.+)$/;
const HEADING_CN_RE = /^(?:第[一二三四五六七八九十百0-9]+[章节条款]|[一二三四五六七八九十]+[、.．])\s*(.+)$/;
const HEADING_STANDALONE_RE =
  /^(?:abstract|summary|introduction|background|related\s+work|methods?|methodology|results?(?:\s+and\s+discussion)?|discussion|conclusions?|references|bibliography|appendix(?:\s+[A-Z0-9]+)?|摘要|引言|绪论|研究方法|方法|实验|结果|讨论|结论|参考文献|附录)\s*[:：]?$/i;

function detectSimpleHeading(line: string): { level: number; title: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 120) return null;
  const md = trimmed.match(HEADING_MD_RE);
  if (md) return { level: md[1]!.length, title: md[2]!.trim() };
  if (HEADING_STANDALONE_RE.test(trimmed)) {
    return { level: 1, title: trimmed.replace(/[:：]$/, "").trim() };
  }
  const num = trimmed.match(HEADING_NUM_RE);
  if (num) {
    const depth = num[1]!.split(".").length;
    const title = num[2]!.trim();
    if (title.length >= 2 && title.length <= 90 && !/[。；;]$/.test(title)) {
      return { level: Math.min(depth, 4), title: `${num[1]} ${title}` };
    }
  }
  const cn = trimmed.match(HEADING_CN_RE);
  if (cn && trimmed.length <= 60 && !/[。；;]$/.test(trimmed)) {
    const level = trimmed.startsWith("第") ? 1 : 2;
    return { level, title: trimmed };
  }
  return null;
}

function defaultRunSubprocess(
  command: string,
  args: string[],
  opts: { input?: string; timeoutMs: number; env?: Record<string, string> },
): Promise<SubprocessRunResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const finish = (res: SubprocessRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({ code: 124, stdout: "", stderr: "subprocess timed out" });
    }, opts.timeoutMs);
    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));
    child.on("error", (err) => {
      finish({ code: -1, stdout: "", stderr: err.message });
    });
    child.on("close", (code) => {
      finish({
        code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
    if (opts.input !== undefined) {
      child.stdin?.write(opts.input);
    }
    child.stdin?.end();
  });
}

// ── Python 快轨（pdfplumber / pypdfium2） ──────────────────────────────

const PYTHON_PDF_LAYOUT_SCRIPT = String.raw`
import json, re, sys

payload = json.loads(sys.stdin.read() or "{}")
pdf_path = payload["pdf_path"]
max_pages = int(payload.get("max_pages") or 250)

def clamp(v):
    return round(min(1.0, max(0.0, float(v))), 4)

def norm_bbox(x0, y0, x1, y1, w, h):
    if w <= 0 or h <= 0:
        return None
    nx0, nx1 = clamp(min(x0, x1) / w), clamp(max(x0, x1) / w)
    ny0, ny1 = clamp(min(y0, y1) / h), clamp(max(y0, y1) / h)
    if nx1 <= nx0 and ny1 <= ny0:
        return None
    return [nx0, ny0, nx1, ny1]

def extract_with_pdfplumber(path):
    import pdfplumber
    blocks = []
    title = None
    with pdfplumber.open(path) as pdf:
        if pdf.metadata and isinstance(pdf.metadata.get("Title"), str):
            t = pdf.metadata.get("Title").strip()
            if t:
                title = t
        page_count = len(pdf.pages)
        for p_idx, page in enumerate(pdf.pages[:max_pages], start=1):
            w = float(page.width or 0)
            h = float(page.height or 0)
            if w <= 0 or h <= 0:
                continue
            words = page.extract_words(use_text_flow=True, keep_blank_chars=False) or []
            if not words:
                txt = (page.extract_text() or "").strip()
                if txt:
                    blocks.append({"page": p_idx, "text": txt, "bbox": [0.05, 0.05, 0.95, 0.95]})
                continue
            # 按行聚类（top 接近）
            lines = []
            for wd in words:
                wt = str(wd.get("text") or "").strip()
                if not wt:
                    continue
                x0, top, x1, bottom = float(wd["x0"]), float(wd["top"]), float(wd["x1"]), float(wd["bottom"])
                lh = max(bottom - top, 6.0)
                if lines and abs(top - lines[-1]["top"]) <= max(lh * 0.55, 4.0):
                    ln = lines[-1]
                    ln["words"].append(wt)
                    ln["x0"] = min(ln["x0"], x0)
                    ln["top"] = min(ln["top"], top)
                    ln["x1"] = max(ln["x1"], x1)
                    ln["bottom"] = max(ln["bottom"], bottom)
                else:
                    lines.append({"words": [wt], "x0": x0, "top": top, "x1": x1, "bottom": bottom})
            # 按段合并行（垂直间距 > 0.75 * 行高 或 明显标题行切段）
            paras = []
            for ln in lines:
                line_text = " ".join(ln["words"]).strip()
                if not line_text:
                    continue
                lh = max(ln["bottom"] - ln["top"], 8.0)
                if paras:
                    prev = paras[-1]
                    gap = ln["top"] - prev["bottom"]
                    prev_lh = max(prev["last_lh"], 8.0)
                    if gap <= max(prev_lh * 0.85, 6.0) and gap >= -prev_lh * 0.5 and len(prev["lines"]) < 18:
                        prev["lines"].append(line_text)
                        prev["x0"] = min(prev["x0"], ln["x0"])
                        prev["top"] = min(prev["top"], ln["top"])
                        prev["x1"] = max(prev["x1"], ln["x1"])
                        prev["bottom"] = max(prev["bottom"], ln["bottom"])
                        prev["last_lh"] = lh
                        continue
                paras.append({
                    "lines": [line_text],
                    "x0": ln["x0"], "top": ln["top"],
                    "x1": ln["x1"], "bottom": ln["bottom"],
                    "last_lh": lh,
                })
            for pr in paras:
                text = "\n".join(pr["lines"]).strip()
                if not text:
                    continue
                bb = norm_bbox(pr["x0"], pr["top"], pr["x1"], pr["bottom"], w, h)
                item = {"page": p_idx, "text": text}
                if bb:
                    item["bbox"] = bb
                blocks.append(item)
        return {"ok": True, "engine": "${PYTHON_LAYOUT_ENGINES.primary}", "title": title, "pageCount": page_count, "blocks": blocks}

def extract_with_pypdfium2(path):
    import pypdfium2 as pdfium
    doc = pdfium.PdfDocument(path)
    try:
        page_count = len(doc)
        blocks = []
        for p_idx in range(1, min(page_count, max_pages) + 1):
            page = doc[p_idx - 1]
            try:
                w, h = page.get_size()
                tp = page.get_textpage()
                try:
                    raw_text = tp.get_text_range() or ""
                    n_rects = tp.count_rects()
                    rect_items = []
                    for r_idx in range(n_rects):
                        left, bottom, right, top = tp.get_rect(r_idx)
                        r_txt = (tp.get_text_bounded(left, bottom, right, top) or "").strip()
                        if r_txt:
                            bb = norm_bbox(left, h - top, right, h - bottom, w, h)
                            rect_items.append((r_txt, bb))
                    if rect_items:
                        for r_txt, bb in rect_items:
                            item = {"page": p_idx, "text": r_txt}
                            if bb:
                                item["bbox"] = bb
                            blocks.append(item)
                    else:
                        cleaned = raw_text.strip()
                        if cleaned:
                            for para in re.split(r"(?:\r?\n){2,}", cleaned):
                                pt = para.strip()
                                if pt:
                                    blocks.append({"page": p_idx, "text": pt, "bbox": [0.05, 0.05, 0.95, 0.95]})
                finally:
                    tp.close()
            finally:
                page.close()
        return {"ok": True, "engine": "${PYTHON_LAYOUT_ENGINES.fallback}", "pageCount": page_count, "blocks": blocks}
    finally:
        doc.close()

try:
    res = extract_with_pdfplumber(pdf_path)
    print(json.dumps(res, ensure_ascii=False))
except ImportError:
    try:
        res = extract_with_pypdfium2(pdf_path)
        print(json.dumps(res, ensure_ascii=False))
    except ImportError:
        print(json.dumps({"ok": False, "reason": "missing_deps"}))
except Exception as exc:
    try:
        res = extract_with_pypdfium2(pdf_path)
        print(json.dumps(res, ensure_ascii=False))
    except Exception:
        print(json.dumps({"ok": False, "reason": str(exc)[:400]}))
`;

// ── Docling CPU-only 隔离短进程钩子（concurrency=1, num_workers=0） ────

const DOCLING_LAYOUT_SCRIPT = String.raw`
import json, os, sys

os.environ.setdefault("OMP_NUM_THREADS", "4")
os.environ.setdefault("DOCLING_NUM_WORKERS", "0")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

payload = json.loads(sys.stdin.read() or "{}")
pdf_path = payload["pdf_path"]
max_pages = int(payload.get("max_pages") or 250)

def clamp(v):
    return round(min(1.0, max(0.0, float(v))), 4)

try:
    from docling.document_converter import DocumentConverter
    converter = DocumentConverter()
    conv = converter.convert(pdf_path)
    doc = conv.document
    blocks = []
    pages = getattr(doc, "pages", {}) or {}
    for item, level in doc.iterate_items():
        text = (getattr(item, "text", None) or "").strip()
        if not text:
            continue
        prov_list = getattr(item, "prov", None) or []
        page_no = 1
        bbox = None
        if prov_list:
            prov = prov_list[0]
            page_no = int(getattr(prov, "page_no", 1) or 1)
            if page_no > max_pages:
                continue
            raw_bbox = getattr(prov, "bbox", None)
            page_info = pages.get(page_no)
            p_size = getattr(page_info, "size", None) if page_info else None
            pw = float(getattr(p_size, "width", 0) or 0)
            ph = float(getattr(p_size, "height", 0) or 0)
            if raw_bbox is not None and pw > 0 and ph > 0:
                l = float(getattr(raw_bbox, "l", 0))
                t = float(getattr(raw_bbox, "t", 0))
                r = float(getattr(raw_bbox, "r", 0))
                b = float(getattr(raw_bbox, "b", 0))
                origin = str(getattr(raw_bbox, "coord_origin", "")).upper()
                if "BOTTOMLEFT" in origin:
                    ny0, ny1 = clamp(1.0 - max(t, b) / ph), clamp(1.0 - min(t, b) / ph)
                else:
                    ny0, ny1 = clamp(min(t, b) / ph), clamp(max(t, b) / ph)
                nx0, nx1 = clamp(min(l, r) / pw), clamp(max(l, r) / pw)
                if nx1 > nx0 or ny1 > ny0:
                    bbox = [nx0, ny0, nx1, ny1]
        entry = {"page": max(1, page_no), "text": text}
        if bbox:
            entry["bbox"] = bbox
        label = str(getattr(item, "label", "")).lower()
        if "heading" in label or "title" in label:
            entry["headingLevel"] = max(1, min(6, int(level or 1)))
        blocks.append(entry)
    print(json.dumps({
        "ok": True,
        "engine": "${PYTHON_LAYOUT_ENGINES.isolated}",
        "pageCount": max(len(pages), max((b["page"] for b in blocks), default=0)),
        "blocks": blocks,
    }, ensure_ascii=False))
except Exception as exc:
    print(json.dumps({"ok": False, "reason": str(exc)[:400]}))
`;

/** 进程内串行门闩（保证 Docling CPU-only 并发严格等于 1，避免峰值 RSS 踩踏）。 */
let doclingQueueTail: Promise<void> = Promise.resolve();

async function withDoclingConcurrencyOne<T>(fn: () => Promise<T>): Promise<T> {
  const prev = doclingQueueTail;
  let release!: () => void;
  doclingQueueTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function finalizeLayoutBlocks(
  rawBlocks: Array<{
    text: string;
    page: number;
    bbox?: unknown;
    sectionPath?: unknown;
    headingLevel?: unknown;
  }>,
  engine: PdfLayoutEngine,
  pageCount: number,
  title?: string,
): PdfLayoutResult | null {
  const blocks: PdfLayoutBlock[] = [];
  let currentSection: string[] = [];

  for (const raw of rawBlocks) {
    if (blocks.length >= MAX_BLOCKS) break;
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    if (!text) continue;
    const page =
      typeof raw.page === "number" && Number.isInteger(raw.page) && raw.page >= 1 ? raw.page : 1;
    const bbox = sanitizeNormalizedBbox(raw.bbox);

    let sectionPath: string[] | undefined;
    if (Array.isArray(raw.sectionPath)) {
      const cleaned = raw.sectionPath
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim());
      if (cleaned.length > 0) {
        currentSection = cleaned;
        sectionPath = [...cleaned];
      }
    }

    const firstLine = text.split(/\r?\n/, 1)[0]!.trim();
    const explicitLevel =
      typeof raw.headingLevel === "number" &&
      Number.isInteger(raw.headingLevel) &&
      raw.headingLevel >= 1 &&
      raw.headingLevel <= 6
        ? raw.headingLevel
        : undefined;
    const detected = explicitLevel
      ? { level: explicitLevel, title: firstLine.slice(0, 120) }
      : detectSimpleHeading(firstLine);

    if (!sectionPath && detected) {
      currentSection = currentSection.slice(0, detected.level - 1);
      currentSection[detected.level - 1] = detected.title;
      currentSection = currentSection.filter((s) => s !== undefined);
      sectionPath = [...currentSection];
    } else if (!sectionPath && currentSection.length > 0) {
      sectionPath = [...currentSection];
    }

    blocks.push({
      text,
      page,
      ...(bbox ? { bbox } : {}),
      ...(sectionPath && sectionPath.length > 0 ? { sectionPath } : {}),
      ...(detected ? { headingLevel: detected.level } : {}),
    });
  }

  if (blocks.length === 0) return null;
  const fullText = blocks.map((b) => b.text).join("\n\n");
  if (fullText.replace(/\s/g, "").length < 40) return null;

  return {
    engine,
    text: fullText,
    ...(title?.trim() ? { title: title.trim() } : {}),
    pageCount: Math.max(pageCount, blocks[blocks.length - 1]!.page),
    blocks,
  };
}

async function runPythonLayoutHelper(
  pythonBin: string,
  script: string,
  bytes: Buffer,
  timeoutMs: number,
  maxPages: number,
  runner: SubprocessRunner,
  extraEnv?: Record<string, string>,
): Promise<PdfLayoutResult | null> {
  let tmpDir: string | null = null;
  try {
    tmpDir = await mkdtemp(path.join(tmpdir(), "oc-pdflayout-"));
    const pdfPath = path.join(tmpDir, "input.pdf");
    await writeFile(pdfPath, bytes);
    const res = await runner(pythonBin, ["-c", script], {
      input: JSON.stringify({ pdf_path: pdfPath, max_pages: maxPages }),
      timeoutMs,
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        ...extraEnv,
      },
    });
    if (res.code !== 0 || !res.stdout.trim()) return null;
    const parsed = JSON.parse(res.stdout) as {
      ok?: boolean;
      engine?: unknown;
      title?: string;
      pageCount?: number;
      blocks?: Array<{
        text: string;
        page: number;
        bbox?: unknown;
        sectionPath?: unknown;
        headingLevel?: unknown;
      }>;
    };
    if (!parsed.ok || !Array.isArray(parsed.blocks) || parsed.blocks.length === 0) {
      return null;
    }
    return finalizeLayoutBlocks(
      parsed.blocks,
      pythonLayoutEngine(parsed.engine),
      typeof parsed.pageCount === "number" ? parsed.pageCount : 1,
      parsed.title,
    );
  } catch {
    return null;
  } finally {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * 可选 Docling CPU-only 隔离短进程提取口。
 * 严格受 venv 存在性门控（无 venv 零报错跳过），并发锁死 concurrency=1，num_workers=0。
 */
export async function extractPdfLayoutWithDocling(
  bytes: Buffer,
  deps: PdfLayoutDeps = {},
): Promise<PdfLayoutResult | null> {
  const doclingPython = deps.doclingPythonPath ?? DEFAULT_DOCLING_PYTHON_PATH;
  const checkExists = deps.pathExists ?? existsSync;
  if (!doclingPython || !checkExists(doclingPython)) {
    return null;
  }
  const runner = deps.runner ?? defaultRunSubprocess;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_DOCLING_TIMEOUT_MS;
  const maxPages = Math.min(Math.max(deps.maxPages ?? DEFAULT_MAX_PAGES, 1), 1000);

  return withDoclingConcurrencyOne(() =>
    runPythonLayoutHelper(doclingPython, DOCLING_LAYOUT_SCRIPT, bytes, timeoutMs, maxPages, runner, {
      OMP_NUM_THREADS: "4",
      OPENBLAS_NUM_THREADS: "4",
      MKL_NUM_THREADS: "4",
      DOCLING_NUM_WORKERS: "0",
      TOKENIZERS_PARALLELISM: "false",
    }),
  );
}

/** 快轨：调用 Python `pdfplumber` / `pypdfium2` 提取带 `page + bbox` 的版面段落。 */
export async function extractPdfLayoutWithPython(
  bytes: Buffer,
  deps: PdfLayoutDeps = {},
): Promise<PdfLayoutResult | null> {
  const pythonBin = deps.pythonPath ?? "python3";
  const runner = deps.runner ?? defaultRunSubprocess;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PYTHON_TIMEOUT_MS;
  const maxPages = Math.min(Math.max(deps.maxPages ?? DEFAULT_MAX_PAGES, 1), 1000);
  return runPythonLayoutHelper(
    pythonBin,
    PYTHON_PDF_LAYOUT_SCRIPT,
    bytes,
    timeoutMs,
    maxPages,
    runner,
  );
}

/**
 * Node 原位兜底：利用仓内已装 `pdfjs-dist`（Apache-2.0）从 PDF 文字层抽 `page + 归一化 bbox`。
 * 当宿主机无 Python `pdfplumber`/`pypdfium2` 时仍可稳定产出带精确页码与包围盒的 Span。
 */
export async function extractPdfLayoutWithPdfjs(
  bytes: Buffer,
  deps: PdfLayoutDeps = {},
): Promise<PdfLayoutResult | null> {
  if (deps.disablePdfjsFallback) return null;
  const maxPages = Math.min(Math.max(deps.maxPages ?? DEFAULT_MAX_PAGES, 1), 1000);

  let pdfjs: {
    getDocument: (params: {
      data: Uint8Array;
      useSystemFonts?: boolean;
      disableFontFace?: boolean;
      isEvalSupported?: boolean;
      verbosity?: number;
    }) => { promise: Promise<PdfJsDoc> };
  };
  type PdfJsTextItem = {
    str?: string;
    transform?: number[];
    width?: number;
    height?: number;
    hasEOL?: boolean;
  };
  type PdfJsPage = {
    getViewport: (opts: { scale: number }) => { width: number; height: number };
    getTextContent: () => Promise<{ items: PdfJsTextItem[] }>;
    cleanup?: () => void;
  };
  type PdfJsDoc = {
    numPages: number;
    getPage: (n: number) => Promise<PdfJsPage>;
    getMetadata?: () => Promise<{ info?: { Title?: string } }>;
    destroy?: () => Promise<void> | void;
  };

  try {
    pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as typeof pdfjs;
  } catch {
    return null;
  }

  let doc: PdfJsDoc | null = null;
  try {
    const loading = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: true,
      disableFontFace: true,
      isEvalSupported: false,
      verbosity: 0,
    });
    doc = await loading.promise;
    const meta = doc.getMetadata ? await doc.getMetadata().catch(() => null) : null;
    const title = typeof meta?.info?.Title === "string" ? meta.info.Title : undefined;
    const rawBlocks: Array<{ text: string; page: number; bbox?: NormalizedBbox }> = [];

    const limit = Math.min(doc.numPages, maxPages);
    for (let pageNo = 1; pageNo <= limit; pageNo++) {
      const page = await doc.getPage(pageNo);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const pw = viewport.width;
        const ph = viewport.height;
        const content = await page.getTextContent();

        type LineAcc = {
          parts: string[];
          x0: number;
          x1: number;
          yBottom: number;
          yTop: number;
          height: number;
        };
        const lines: LineAcc[] = [];

        for (const item of content.items) {
          const s = typeof item.str === "string" ? item.str : "";
          const trimmed = s.trim();
          const tr = Array.isArray(item.transform) ? item.transform : null;
          if (!trimmed || !tr || tr.length < 6) continue;
          const tx = Number(tr[4]) || 0;
          const ty = Number(tr[5]) || 0;
          const fontH = Math.max(
            Math.abs(Number(item.height) || 0),
            Math.hypot(Number(tr[2]) || 0, Number(tr[3]) || 0),
            8,
          );
          const itemW = Math.max(Number(item.width) || 0, trimmed.length * fontH * 0.45);
          const yBottom = ty;
          const yTop = ty + fontH;
          const prev = lines[lines.length - 1];
          if (prev && Math.abs(ty - prev.yBottom) <= Math.max(fontH * 0.55, 4)) {
            prev.parts.push(s);
            prev.x0 = Math.min(prev.x0, tx);
            prev.x1 = Math.max(prev.x1, tx + itemW);
            prev.yBottom = Math.min(prev.yBottom, yBottom);
            prev.yTop = Math.max(prev.yTop, yTop);
            prev.height = Math.max(prev.height, fontH);
          } else {
            lines.push({
              parts: [s],
              x0: tx,
              x1: tx + itemW,
              yBottom,
              yTop,
              height: fontH,
            });
          }
        }

        type ParaAcc = {
          lines: string[];
          x0: number;
          x1: number;
          yBottom: number;
          yTop: number;
          lastBottom: number;
          lastHeight: number;
        };
        const paras: ParaAcc[] = [];
        for (const ln of lines) {
          const lineText = ln.parts.join(" ").replace(/\s+/g, " ").trim();
          if (!lineText) continue;
          const prev = paras[paras.length - 1];
          // PDF 坐标系 y 向下递减，相邻行垂直间距 = prev.lastBottom - ln.yTop
          const gap = prev ? prev.lastBottom - ln.yTop : Number.POSITIVE_INFINITY;
          if (
            prev &&
            gap >= -ln.height * 0.6 &&
            gap <= Math.max(prev.lastHeight * 0.85, 6) &&
            prev.lines.length < 18
          ) {
            prev.lines.push(lineText);
            prev.x0 = Math.min(prev.x0, ln.x0);
            prev.x1 = Math.max(prev.x1, ln.x1);
            prev.yBottom = Math.min(prev.yBottom, ln.yBottom);
            prev.yTop = Math.max(prev.yTop, ln.yTop);
            prev.lastBottom = ln.yBottom;
            prev.lastHeight = ln.height;
          } else {
            paras.push({
              lines: [lineText],
              x0: ln.x0,
              x1: ln.x1,
              yBottom: ln.yBottom,
              yTop: ln.yTop,
              lastBottom: ln.yBottom,
              lastHeight: ln.height,
            });
          }
        }

        for (const p of paras) {
          const text = p.lines.join("\n").trim();
          if (!text) continue;
          const bbox = normalizeBbox(p.x0, p.yBottom, p.x1, p.yTop, pw, ph, {
            bottomLeftOrigin: true,
          });
          rawBlocks.push({ page: pageNo, text, ...(bbox ? { bbox } : {}) });
        }
      } finally {
        page.cleanup?.();
      }
    }

    return finalizeLayoutBlocks(rawBlocks, "pdfjs", doc.numPages, title);
  } catch {
    return null;
  } finally {
    if (doc?.destroy) {
      try {
        await doc.destroy();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * 统一 PDF 版面与坐标抽取入口（fail-soft，任何不可用返回 null 交由 pdf-parse 兜底）。
 */
export async function extractPdfLayout(
  bytes: Buffer,
  deps: PdfLayoutDeps = {},
): Promise<PdfLayoutResult | null> {
  if (deps.enableDocling) {
    const doclingRes = await extractPdfLayoutWithDocling(bytes, deps);
    if (doclingRes) return doclingRes;
  }
  const pyRes = await extractPdfLayoutWithPython(bytes, deps);
  if (pyRes) return pyRes;
  return extractPdfLayoutWithPdfjs(bytes, deps);
}
