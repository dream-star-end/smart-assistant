#!/usr/bin/env python3
"""OpenClaude web-context extraction helper.

JSON stdin → JSON stdout. Remote network fetching is intentionally owned by the
TypeScript MCP server; normal operations here parse local temp/user files only.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

# 单次调用版本自钉(设计 §1.2 R2-M5):resolve() 穿透 current symlink → rev-pinned bundle 根。
# 本 CLI 无 sibling 引用,SELF_ROOT 仅立"工具单文件独立、禁相对 sibling 裸调用"不变量(测试固化)。
SELF_ROOT = Path(__file__).resolve().parent.parent

ROOT = Path(os.environ.get("OPENCLAUDE_WEB_CONTEXT_ROOT", "/opt/openclaude-webctx"))
TRAF_PY = ROOT / "trafenv" / "bin" / "python"
MARK_PY = ROOT / "markenv" / "bin" / "python"
CRAWL_PY = ROOT / "crawlenv" / "bin" / "python"
DOCLING_PY = Path(os.environ.get("OPENCLAUDE_DOCLING_PYTHON", str(ROOT / "doclingenv" / "bin" / "python")))
DEFAULT_MAX_CHARS = 80_000
HARD_MAX_CHARS = 500_000


def bounded_int(v: Any, fallback: int, minimum: int, maximum: int) -> int:
    try:
        n = int(v)
    except Exception:
        return fallback
    if n < minimum:
        return fallback
    return min(n, maximum)


def run_py(py: Path, code: str, payload: dict[str, Any], timeout: int = 90) -> dict[str, Any]:
    if not py.exists():
        return {"ok": False, "error": f"python env missing: {py}"}
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": os.environ.get("HOME", "/home/agent"),
        "LANG": os.environ.get("LANG", "C.UTF-8"),
        "LC_ALL": os.environ.get("LC_ALL", "C.UTF-8"),
        "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
    }
    proc = subprocess.run(
        [str(py), "-c", code],
        input=json.dumps(payload),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
        env=env,
        check=False,
    )
    if proc.returncode != 0:
        return {"ok": False, "error": proc.stderr.strip()[:4000] or f"python exited {proc.returncode}"}
    try:
        return json.loads(proc.stdout)
    except Exception as exc:
        return {"ok": False, "error": f"invalid helper JSON: {exc}", "stdout": proc.stdout[:1000]}


def truncate(text: str, max_chars: int) -> tuple[str, bool]:
    if len(text) <= max_chars:
        return text, False
    return text[:max_chars], True


TRAF_CODE = r'''
import json, sys
payload=json.loads(sys.stdin.read())
path=payload["file_path"]
kind=payload.get("kind")
max_chars=int(payload.get("max_chars") or 80000)
if kind == "text":
    text=open(path,"rb").read().decode("utf-8", "replace")
else:
    import trafilatura
    html=open(path,"rb").read().decode("utf-8", "replace")
    text=trafilatura.extract(
        html,
        url=payload.get("source_url"),
        output_format="markdown",
        include_comments=False,
        include_tables=True,
        include_links=True,
        favor_recall=True,
    ) or ""
truncated=len(text)>max_chars
print(json.dumps({"ok": bool(text.strip()), "extractor":"trafilatura", "markdown": text[:max_chars], "chars": len(text), "truncated": truncated}, ensure_ascii=False))
'''

MARK_CODE = r'''
import json, sys
payload=json.loads(sys.stdin.read())
from markitdown import MarkItDown
md=MarkItDown()
result=md.convert(payload["file_path"])
text=result.text_content or ""
max_chars=int(payload.get("max_chars") or 80000)
truncated=len(text)>max_chars
print(json.dumps({"ok": bool(text.strip()), "extractor":"markitdown", "markdown": text[:max_chars], "chars": len(text), "truncated": truncated}, ensure_ascii=False))
'''

CRAWL_CODE = r'''
import json, sys
payload=json.loads(sys.stdin.read())
print(json.dumps({"ok": False, "extractor": "crawl4ai", "error": "browser extraction unavailable: remote rendering is not exposed until it can reuse the TypeScript SSRF guard"}))
'''

CRAWL_HTML_CODE = r'''
import json, sys
payload=json.loads(sys.stdin.read())
from crawl4ai import DefaultMarkdownGenerator
path=payload["file_path"]
html=open(path,"rb").read().decode("utf-8", "replace")
result=DefaultMarkdownGenerator().generate_markdown(html, base_url=payload.get("source_url") or "")
text=result.fit_markdown or result.raw_markdown or str(result)
max_chars=int(payload.get("max_chars") or 80000)
truncated=len(text)>max_chars
print(json.dumps({"ok": bool(text.strip()), "extractor":"crawl4ai", "markdown": text[:max_chars], "chars": len(text), "truncated": truncated}, ensure_ascii=False))
'''


def summarize_result(out: dict[str, Any]) -> dict[str, Any]:
    return {
        "ok": out.get("ok") is not False and bool(str(out.get("markdown") or "").strip()),
        "chars": out.get("chars") if isinstance(out.get("chars"), int) else len(str(out.get("markdown") or "")),
        "error": out.get("error"),
    }


def extract_html_file(payload: dict[str, Any]) -> dict[str, Any]:
    traf = run_py(TRAF_PY, TRAF_CODE, payload, timeout=90)
    crawl = run_py(CRAWL_PY, CRAWL_HTML_CODE, payload, timeout=90)
    traf_summary = summarize_result(traf)
    crawl_summary = summarize_result(crawl)

    chosen = traf if traf_summary["ok"] else crawl
    primary = "trafilatura" if traf_summary["ok"] else "crawl4ai"
    if traf_summary["ok"] and crawl_summary["ok"]:
        # Trafilatura is usually cleaner, but Crawl4AI's markdown generator is
        # a useful fallback for table/link-heavy pages where extraction became
        # too small to be useful.
        if int(traf_summary["chars"]) < 120 and int(crawl_summary["chars"]) >= int(traf_summary["chars"]) * 2:
            chosen = crawl
            primary = "crawl4ai"

    out = dict(chosen)
    out["extractor"] = "hybrid_trafilatura_crawl4ai"
    out["primary_extractor"] = primary
    out["extractor_results"] = {
        "trafilatura": traf_summary,
        "crawl4ai": crawl_summary,
    }
    return out


def health() -> dict[str, Any]:
    checks: dict[str, Any] = {}
    for name, py, pkg in [
        ("trafilatura", TRAF_PY, "trafilatura"),
        ("markitdown", MARK_PY, "markitdown"),
        ("crawl4ai", CRAWL_PY, "crawl4ai"),
    ]:
        code = f"import importlib.metadata as m, json; print(json.dumps({{'version': m.version('{pkg}')}}))"
        checks[name] = run_py(py, code, {}, timeout=10)
    return {"ok": all(v.get("ok", True) is not False for v in checks.values()), "checks": checks}


def _load_paper_qa() -> Any | None:
    try:
        for candidate_dir in (SELF_ROOT / "entrypoint", Path("/usr/local/lib/openclaude")):
            if (candidate_dir / "oc_docx_paper_qa.py").is_file():
                dir_str = str(candidate_dir)
                if dir_str not in sys.path:
                    sys.path.insert(0, dir_str)
                break
        import oc_docx_paper_qa

        return oc_docx_paper_qa
    except Exception:
        return None


def parse_docx_smart(payload: dict[str, Any], max_chars: int) -> dict[str, Any]:
    """Use oc_docx_omml for OMML-bearing DOCX (fail-closed on resource limits); keep MarkItDown for plain DOCX."""
    file_path = str(payload.get("file_path", ""))
    qa = _load_paper_qa()
    if qa is None:
        return run_py(MARK_PY, MARK_CODE, payload, timeout=120)

    try:
        has_omml = qa.docx_has_omml(file_path)
    except qa.DocxResourceLimitError as exc:
        return {"ok": False, "extractor": "oc_docx_omml", "error": str(exc)}
    except Exception:
        return run_py(MARK_PY, MARK_CODE, payload, timeout=120)

    def _run_omml() -> dict[str, Any] | None:
        try:
            res = qa.extract_docx(file_path, latex=True, max_chars=max_chars)
            markdown = str(res.get("markdown") or "")
            if not markdown.strip():
                return None
            return {
                "ok": True,
                "extractor": "oc_docx_omml",
                "markdown": markdown,
                "chars": int(res.get("chars") or len(markdown)),
                "truncated": bool(res.get("truncated")),
                "formulas": int(res.get("total_formulas") or 0),
            }
        except qa.DocxResourceLimitError as exc:
            return {"ok": False, "extractor": "oc_docx_omml", "error": str(exc)}
        except Exception:
            return None

    if has_omml:
        omml_out = _run_omml()
        if omml_out is not None:
            return omml_out
        return run_py(MARK_PY, MARK_CODE, payload, timeout=120)

    # No OMML formulas: preserve legacy MarkItDown path; fallback to oc_docx_omml only if MarkItDown env is absent.
    if MARK_PY.exists():
        return run_py(MARK_PY, MARK_CODE, payload, timeout=120)
    omml_out = _run_omml()
    return omml_out if omml_out is not None else run_py(MARK_PY, MARK_CODE, payload, timeout=120)


PDF_LAYOUT_CODE = r'''
import json, re, sys

payload = json.loads(sys.stdin.read() or "{}")
path = payload["file_path"]
max_chars = int(payload.get("max_chars") or 80000)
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

def extract_pdfplumber(pdf_path):
    import pdfplumber
    blocks = []
    with pdfplumber.open(pdf_path) as pdf:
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
        return "pdfplumber", page_count, blocks

def extract_pypdfium2(pdf_path):
    import pypdfium2 as pdfium
    doc = pdfium.PdfDocument(pdf_path)
    try:
        page_count = len(doc)
        blocks = []
        for p_idx in range(1, min(page_count, max_pages) + 1):
            page = doc[p_idx - 1]
            try:
                w, h = page.get_size()
                tp = page.get_textpage()
                try:
                    raw = (tp.get_text_range() or "").strip()
                    n_rects = tp.count_rects()
                    added = False
                    for r_idx in range(n_rects):
                        left, bottom, right, top = tp.get_rect(r_idx)
                        r_txt = (tp.get_text_bounded(left, bottom, right, top) or "").strip()
                        if r_txt:
                            bb = norm_bbox(left, h - top, right, h - bottom, w, h)
                            item = {"page": p_idx, "text": r_txt}
                            if bb:
                                item["bbox"] = bb
                            blocks.append(item)
                            added = True
                    if not added and raw:
                        for para in re.split(r"(?:\r?\n){2,}", raw):
                            pt = para.strip()
                            if pt:
                                blocks.append({"page": p_idx, "text": pt, "bbox": [0.05, 0.05, 0.95, 0.95]})
                finally:
                    tp.close()
            finally:
                page.close()
        return "pypdfium2", page_count, blocks
    finally:
        doc.close()

engine = None
page_count = 0
blocks = []
try:
    engine, page_count, blocks = extract_pdfplumber(path)
except Exception:
    try:
        engine, page_count, blocks = extract_pypdfium2(path)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)[:400]}))
        raise SystemExit(0)

md_parts = []
last_page = None
for b in blocks:
    if b["page"] != last_page:
        md_parts.append(f"<!-- page: {b['page']} -->")
        last_page = b["page"]
    md_parts.append(b["text"])
full_md = "\n\n".join(md_parts).strip()
truncated = len(full_md) > max_chars
print(json.dumps({
    "ok": bool(full_md),
    "extractor": engine,
    "markdown": full_md[:max_chars],
    "chars": len(full_md),
    "truncated": truncated,
    "pages": page_count,
    "blocks": blocks[:2000],
}, ensure_ascii=False))
'''

DOCLING_CODE = r'''
import fcntl, json, os, sys
os.environ.setdefault("OMP_NUM_THREADS", "4")
os.environ.setdefault("DOCLING_NUM_WORKERS", "0")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

payload = json.loads(sys.stdin.read() or "{}")
path = payload["file_path"]
max_chars = int(payload.get("max_chars") or 80000)

lock_path = os.path.join(os.environ.get("TMPDIR", "/tmp"), "oc-docling-cpu.lock")
with open(lock_path, "w") as lf:
    fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
    try:
        from docling.document_converter import DocumentConverter
        conv = DocumentConverter().convert(path)
        doc = conv.document
        md = doc.export_to_markdown() or ""
        truncated = len(md) > max_chars
        print(json.dumps({
            "ok": bool(md.strip()),
            "extractor": "docling",
            "markdown": md[:max_chars],
            "chars": len(md),
            "truncated": truncated,
        }, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"ok": False, "extractor": "docling", "error": str(exc)[:400]}))
    finally:
        fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
'''


def parse_pdf_smart(payload: dict[str, Any], max_chars: int) -> dict[str, Any]:
    """PDF smart path: optional Docling CPU-only hook → pdfplumber/pypdfium2 layout fast track → MarkItDown fallback."""
    engine = str(payload.get("engine") or "").lower().strip()
    if engine == "docling" and DOCLING_PY.exists():
        docling_out = run_py(DOCLING_PY, DOCLING_CODE, payload, timeout=120)
        if docling_out.get("ok"):
            return docling_out

    # Fast track: container system python (pdfplumber / pypdfium2) with page + normalized bbox blocks.
    fast_out = run_py(Path(sys.executable), PDF_LAYOUT_CODE, payload, timeout=60)
    if fast_out.get("ok") and str(fast_out.get("markdown") or "").strip():
        return fast_out

    # Graceful fallback to MarkItDown (legacy path).
    return run_py(MARK_PY, MARK_CODE, payload, timeout=120)


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] in ("-h", "--help", "help"):
        sys.stdout.write(
            "usage: oc-web-context  # JSON stdin → JSON stdout\n"
            "ops: health_check | extract_file | parse_document_file | browser_extract_url\n"
        )
        return
    payload = json.loads(sys.stdin.read() or "{}")
    op = payload.get("op")
    max_chars = bounded_int(payload.get("max_chars"), DEFAULT_MAX_CHARS, 1_000, HARD_MAX_CHARS)
    payload["max_chars"] = max_chars
    if op == "health_check":
        out = health()
    elif op == "extract_file":
        kind = str(payload.get("kind") or "").lower()
        suffix = Path(str(payload.get("file_path", ""))).suffix.lower().lstrip(".")
        if kind in {"html", "htm"} or suffix in {"html", "htm"}:
            out = extract_html_file(payload)
        else:
            out = run_py(TRAF_PY, TRAF_CODE, payload, timeout=90)
    elif op == "parse_document_file":
        # Text/HTML can still be routed here by direct parse_file; prefer trafilatura/raw text.
        kind = str(payload.get("kind") or "").lower()
        suffix = Path(str(payload.get("file_path", ""))).suffix.lower().lstrip(".")
        if kind in {"html", "htm"} or suffix in {"html", "htm"}:
            out = extract_html_file(payload)
        elif kind in {"text", "txt", "md", "markdown", "json", "csv", "xml"} or suffix in {"txt", "md", "markdown", "json", "csv", "xml"}:
            payload["kind"] = "text" if suffix not in {"html", "htm"} else "html"
            out = run_py(TRAF_PY, TRAF_CODE, payload, timeout=90)
        elif (kind == "docx" or suffix == "docx") and Path(str(payload.get("file_path", ""))).is_file():
            out = parse_docx_smart(payload, max_chars)
        elif (kind == "pdf" or suffix == "pdf") and Path(str(payload.get("file_path", ""))).is_file():
            out = parse_pdf_smart(payload, max_chars)
        else:
            out = run_py(MARK_PY, MARK_CODE, payload, timeout=120)
    elif op == "browser_extract_url":
        out = run_py(CRAWL_PY, CRAWL_CODE, payload, timeout=120)
    else:
        out = {"ok": False, "error": f"unknown op: {op}"}
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except subprocess.TimeoutExpired:
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": (
                        "parser timed out(页面可能重 JS/反爬。正文页可加大 --timeout-ms 重试;"
                        "要做搜索请改用内置 WebSearch,不要抓搜索引擎结果页)"
                    ),
                },
                ensure_ascii=False,
            )
        )
        raise SystemExit(1)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        raise SystemExit(1)
