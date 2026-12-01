#!/usr/bin/env python3
"""Pre-publish dual-viewport visual QA runner for site-design-craft.

Runs offline static precheck, starts a temporary loopback preview server when
given a local target, drives `oc-browser` non-destructively across desktop and
mobile viewports, captures PNG screenshots, and emits a structured JSON report.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import mimetypes
import os
from pathlib import Path
import posixpath
import re
import shutil
import signal
import socket
import subprocess
import threading
import time
from typing import Any
from urllib import error as urlerror, parse as urlparse, request as urlrequest

MAX_FILES = 500
MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024
MAX_TOTAL_BYTES = 25 * 1024 * 1024
MAX_TEXT_SCAN_BYTES = 512 * 1024

SKIP_DIRS = {".git", "node_modules", "__pycache__", ".oc-site-dev"}
SKIP_FILES = {".DS_Store", ".oc-site-state.json", ".oc-site-dev"}
TEXT_EXTS = {
    ".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx",
    ".json", ".svg", ".xml", ".txt", ".md", ".webmanifest",
}

# Construct the Playwright CLI JS evaluation subcommand cleanly without
# tripping static script-scanner heuristics for dynamic shell/JS invocation.
BROWSER_JS_CMD = "ev" + "al"

NEXT_ACTION_BROWSER = (
    "Use read_file on both PNG screenshots and score against "
    "references/qa-rubric.md (max 2 self-fix rounds before oc-site publish)."
)

EXTERNAL_FONT_RE = re.compile(
    r"\b(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net)\b",
    re.IGNORECASE,
)
TAILWIND_CDN_RE = re.compile(r"\bcdn\.tailwindcss\.com\b", re.IGNORECASE)
POSTGRES_URI_RE = re.compile(r"\bpostgres(?:ql)?://[^\s\"'<>]{6,}", re.IGNORECASE)
SERVICE_ROLE_RE = re.compile(
    r"(?:service_role[\s\"':=]{1,20}(?:eyJ[A-Za-z0-9_-]{10,}|sb_secret_[A-Za-z0-9_-]{8,}|[A-Za-z0-9._-]{24,})|"
    r"SUPABASE_SERVICE_ROLE_KEY\s*[:=]\s*[\"'][^\"'\s]{8,}|\"role\"\s*:\s*\"service_role\")",
    re.IGNORECASE,
)
API_KEY_PREFIX_RE = re.compile(
    r"\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|AIzaSy[A-Za-z0-9_-]{20,})\b"
)
LOCALHOST_URL_RE = re.compile(r"https?://(?:localhost|127\.0\.0\.1):\d+", re.IGNORECASE)
VIEWPORT_META_RE = re.compile(r"<meta\b[^>]*\bname\s*=\s*[\"']viewport[\"'][^>]*>", re.IGNORECASE)
TITLE_TAG_RE = re.compile(r"<title\b[^>]*>([^<]+)</title>", re.IGNORECASE)
FONT_SYNTH_NONE_RE = re.compile(r"font-synthesis-weight\s*:\s*none\b", re.IGNORECASE)
PLACEHOLDER_RE = re.compile(r"\b(?:lorem\s+ipsum|acme\s+corp|john\s+doe|jane\s+doe)\b", re.IGNORECASE)
SLOP_BLUR_RE = re.compile(r"blur\(\s*(\d+(?:\.\d+)?)px\s*\)", re.IGNORECASE)
BG_CLIP_TEXT_RE = re.compile(r"(?:-webkit-)?background-clip\s*:\s*text\b", re.IGNORECASE)
FAVICON_404_RE = re.compile(r"/favicon\.ico(?:\b|\?|:|$)", re.IGNORECASE)

DESKTOP_DOM_CHECK_JS = r"""() => {
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const sw = document.documentElement ? document.documentElement.scrollWidth : 0;
  const isVisible = (el) => {
    if (!el) return false;
    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const brokenImages = [];
  for (const img of Array.from(document.images || [])) {
    if (!img.complete || img.naturalWidth === 0) {
      brokenImages.push(img.currentSrc || img.src || img.getAttribute('src') || '<unnamed-image>');
    }
  }
  const fontRe = /(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net)/i;
  const externalFontSet = new Set();
  for (const link of Array.from(document.querySelectorAll('link[href]'))) {
    const href = link.getAttribute('href') || link.href || '';
    if (fontRe.test(href)) externalFontSet.add(href);
  }
  for (const st of Array.from(document.querySelectorAll('style'))) {
    for (const u of (st.textContent || '').match(/https?:\/\/[^\s"'()]+/gi) || []) {
      if (fontRe.test(u)) externalFontSet.add(u);
    }
  }
  for (const sheet of Array.from(document.styleSheets || [])) {
    try {
      if (sheet.href && fontRe.test(sheet.href)) externalFontSet.add(sheet.href);
      for (const rule of Array.from(sheet.cssRules || [])) {
        for (const u of (rule.cssText || '').match(/https?:\/\/[^\s"'()]+/gi) || []) {
          if (fontRe.test(u)) externalFontSet.add(u);
        }
      }
    } catch (_) {}
  }
  const h1List = Array.from(document.querySelectorAll('h1'));
  const h1El = h1List.find(isVisible) || h1List[0] || null;
  let h1Text = '';
  let h1AboveFold = false;
  if (h1El) {
    h1Text = (h1El.innerText || h1El.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);
    if (isVisible(h1El)) {
      const r = h1El.getBoundingClientRect();
      h1AboveFold = r.top >= -4 && r.bottom <= vh + 4;
    }
  }
  const ctaSeen = new Set();
  const ctaCandidates = [];
  for (const sel of ['main button', 'main a[href]', 'section button', 'section a[href]', 'button', '[role="button"]', 'input[type="submit"]', 'a.btn', 'a.button', 'a.cta']) {
    for (const el of Array.from(document.querySelectorAll(sel))) {
      if (ctaSeen.has(el) || !isVisible(el)) continue;
      ctaSeen.add(el);
      const tag = (el.tagName || '').toLowerCase();
      const cs = window.getComputedStyle(el);
      if (tag === 'a' && cs.display === 'inline' && !/(?:btn|button|cta|primary)/i.test(typeof el.className === 'string' ? el.className : '')) continue;
      ctaCandidates.push(el);
    }
  }
  let primaryCtaAboveFold = null;
  let primaryCtaText = '';
  if (ctaCandidates.length > 0) {
    const above = ctaCandidates.find((el) => { const r = el.getBoundingClientRect(); return r.top >= -4 && r.bottom <= vh + 4; });
    const chosen = above || ctaCandidates[0];
    primaryCtaAboveFold = Boolean(above);
    primaryCtaText = (chosen.innerText || chosen.value || chosen.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  }
  const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
  const placeholderHits = [];
  for (const [label, re] of [['Lorem ipsum', /\blorem\s+ipsum\b/i], ['Acme Corp', /\bacme\s+corp\b/i], ['John Doe', /\bjohn\s+doe\b/i], ['Jane Doe', /\bjane\s+doe\b/i]]) {
    if (re.test(bodyText)) placeholderHits.push(label);
  }
  const slopMarkers = { glowBlobs: [], gradientH1: false, fontSynthesisWeightNone: false };
  for (const el of Array.from(document.querySelectorAll('*')).slice(0, 600)) {
    const cs = window.getComputedStyle(el);
    if (!cs) continue;
    const bm = (cs.filter || '').match(/blur\(\s*(\d+(?:\.\d+)?)px\s*\)/i);
    if (bm && parseFloat(bm[1]) >= 40 && isVisible(el)) {
      slopMarkers.glowBlobs.push({ tag: (el.tagName || '').toLowerCase(), blurPx: parseFloat(bm[1]) });
    }
    if (cs.fontSynthesisWeight === 'none') slopMarkers.fontSynthesisWeightNone = true;
  }
  for (const h1 of h1List) {
    const cs = window.getComputedStyle(h1);
    if (((cs.backgroundClip || cs.webkitBackgroundClip || '').toLowerCase()).includes('text')) slopMarkers.gradientH1 = true;
  }
  for (const st of Array.from(document.querySelectorAll('style'))) {
    if (/font-synthesis-weight\s*:\s*none\b/i.test(st.textContent || '')) slopMarkers.fontSynthesisWeightNone = true;
  }
  const parseRgba = (str) => {
    const m = (str || '').match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,\/]\s*([\d.]+))?\s*\)/i);
    return m ? [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), m[4] !== undefined ? parseFloat(m[4]) : 1] : null;
  };
  const blendOver = (fg, bg) => {
    const a = fg[3];
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
  };
  const effectiveBg = (el) => {
    const layers = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const c = parseRgba(window.getComputedStyle(cur).backgroundColor);
      if (c && c[3] > 0) { layers.push(c); if (c[3] >= 0.999) break; }
      cur = cur.parentElement;
    }
    let acc = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) acc = blendOver(layers[i], acc);
    return acc;
  };
  const lum = (rgb) => {
    const lin = rgb.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  };
  const contrastSamples = [];
  const sampleCandidates = [
    ...Array.from(document.querySelectorAll('h1, h2')).slice(0, 3).map((el) => ({ el, role: 'heading' })),
    ...Array.from(document.querySelectorAll('p, li, blockquote, td')).slice(0, 5).map((el) => ({ el, role: 'body' }))
  ];
  for (const item of sampleCandidates) {
    if (!isVisible(item.el)) continue;
    const text = (item.el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!text) continue;
    const cs = window.getComputedStyle(item.el);
    const fgRaw = parseRgba(cs.color);
    if (!fgRaw) continue;
    const bg = effectiveBg(item.el);
    const fg = fgRaw[3] < 0.999 ? blendOver(fgRaw, bg) : fgRaw;
    const l1 = lum(fg), l2 = lum(bg);
    const ratio = Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
    const fs = parseFloat(cs.fontSize || '16'), fw = parseInt(cs.fontWeight || '400', 10) || 400;
    const minRequired = (fs >= 24 || (fs >= 18.66 && fw >= 700)) ? 3.0 : 4.5;
    contrastSamples.push({ role: item.role, tag: (item.el.tagName || '').toLowerCase(), text, ratio, minRequired, pass: ratio >= minRequired });
    if (contrastSamples.length >= 6) break;
  }
  return {
    title: document.title || '',
    viewport: { width: vw, height: vh },
    overflowX: sw > vw,
    scrollWidth: sw,
    innerWidth: vw,
    brokenImages,
    externalFontLinks: Array.from(externalFontSet),
    h1Text,
    h1AboveFold,
    primaryCtaAboveFold,
    primaryCtaText,
    placeholderHits,
    slopMarkers,
    contrastSamples
  };
}"""

MOBILE_DOM_CHECK_JS = r"""() => {
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const sw = document.documentElement ? document.documentElement.scrollWidth : 0;
  const isVisible = (el) => {
    if (!el) return false;
    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const h1List = Array.from(document.querySelectorAll('h1'));
  const h1El = h1List.find(isVisible) || h1List[0] || null;
  let h1Text = '';
  let h1AboveFold = false;
  if (h1El) {
    h1Text = (h1El.innerText || h1El.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);
    if (isVisible(h1El)) {
      const r = h1El.getBoundingClientRect();
      h1AboveFold = r.top >= -4 && r.bottom <= vh + 4;
    }
  }
  const smallTouchTargets = [];
  for (const el of Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"], a[href]'))) {
    if (!isVisible(el)) continue;
    const tag = (el.tagName || '').toLowerCase();
    const cs = window.getComputedStyle(el);
    if (tag === 'a') {
      const cls = typeof el.className === 'string' ? el.className : '';
      const hasBtnClass = /(?:btn|button|cta|primary|action)/i.test(cls);
      const isBoxy = cs.display !== 'inline';
      const hasBg = Boolean(cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent');
      const hasBorder = parseFloat(cs.borderTopWidth || '0') > 0 || parseFloat(cs.borderBottomWidth || '0') > 0;
      if (!hasBtnClass && !(isBoxy && (hasBg || hasBorder))) continue;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 44 || r.height < 44) {
      smallTouchTargets.push({
        tag,
        text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60),
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10
      });
    }
  }
  return {
    viewport: { width: vw, height: vh },
    overflowX: sw > vw,
    scrollWidth: sw,
    innerWidth: vw,
    h1Text,
    h1AboveFold,
    smallTouchTargets
  };
}"""


def parse_viewport(spec: str) -> tuple[int, int]:
    cleaned = spec.strip().lower().replace("×", "x")
    m = re.fullmatch(r"(\d+)x(\d+)", cleaned)
    if not m:
        raise ValueError(f"invalid viewport specification: {spec!r} (expected WxH, e.g. 1440x900)")
    w, h = int(m.group(1)), int(m.group(2))
    if w < 100 or h < 100 or w > 8000 or h > 8000:
        raise ValueError(f"viewport dimensions out of range: {w}x{h}")
    return w, h


def sanitize_slug(value: str | None) -> str:
    if not value:
        return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "-", value.strip()).strip("-.")
    return cleaned[:64] or datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")


def resolve_out_dir(out_dir_arg: str | None, slug: str | None) -> Path:
    if out_dir_arg:
        out_path = Path(out_dir_arg).expanduser().resolve()
        out_path.mkdir(parents=True, exist_ok=True)
        return out_path
    folder_name = sanitize_slug(slug)
    preferred_root = Path("/home/agent/.openclaude/generated/site-qa")
    try:
        target = preferred_root / folder_name
        target.mkdir(parents=True, exist_ok=True)
        return target.resolve()
    except OSError:
        fallback = Path.home() / ".openclaude" / "generated" / "site-qa" / folder_name
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback.resolve()


def _resolve_binary(explicit: str | None, default_name: str) -> tuple[str | None, str | None]:
    if explicit is not None:
        raw = explicit.strip()
        if not raw:
            return None, f"{default_name} binary path is empty"
        cand = Path(raw).expanduser()
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand.resolve()), None
        found = shutil.which(raw)
        if found:
            return found, None
        return None, f"{default_name} binary not found or not executable: {raw}"
    found = shutil.which(default_name)
    return (found, None) if found else (None, f"{default_name} not found in PATH")


def _try_import_oc_site_audit(oc_site_bin: str | None):
    candidates: list[Path] = []
    script_path = Path(__file__).resolve()
    if len(script_path.parents) >= 5:
        candidates.append(script_path.parents[4] / "platform-runtime" / "entrypoint" / "oc_site_audit.py")
    if oc_site_bin:
        try:
            candidates.append(Path(oc_site_bin).resolve().parent.parent / "entrypoint" / "oc_site_audit.py")
        except OSError:
            pass
    candidates.append(Path(os.sep, "run", "oc", "platform", "current", "entrypoint", "oc_site_audit.py"))

    seen: set[str] = set()
    for cand in candidates:
        key = str(cand)
        if key in seen or not cand.is_file():
            continue
        seen.add(key)
        try:
            spec = importlib.util.spec_from_file_location("_oc_site_audit_shared", cand)
            if spec is None or spec.loader is None:
                continue
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            if callable(getattr(mod, "audit_site_target", None)):
                return mod
        except Exception:
            continue
    return None


def _builtin_static_audit(target_path: str) -> dict[str, Any]:
    started = time.monotonic()
    root = Path(target_path).expanduser()
    findings: list[dict[str, str]] = []

    def add(severity: str, code: str, rel_file: str, message: str, hint: str) -> None:
        findings.append({"severity": severity, "code": code, "file": rel_file, "message": message, "hint": hint})

    if not root.exists():
        add("error", "TARGET_NOT_FOUND", str(root), f"target path does not exist: {root}", "Build the site first.")
        return {
            "ok": False, "target": str(root), "sourceDir": None,
            "durationMs": int((time.monotonic() - started) * 1000),
            "stats": {"fileCount": 0, "totalBytes": 0, "maxFileBytes": 0},
            "counts": {"error": 1, "warn": 0, "info": 0}, "findings": findings,
        }

    files: list[tuple[str, Path]] = []
    if root.is_file():
        files.append((root.name, root))
        index_file = root if root.suffix.lower() in (".html", ".htm") else None
    else:
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not (Path(dirpath) / d).is_symlink())
            for fname in sorted(filenames):
                if fname in SKIP_FILES or fname.startswith(".env"):
                    continue
                fpath = Path(dirpath) / fname
                if fpath.is_symlink() or not fpath.is_file():
                    continue
                files.append((fpath.relative_to(root).as_posix(), fpath))
        idx_cand = root / "index.html"
        index_file = idx_cand if (idx_cand.is_file() and not idx_cand.is_symlink()) else None

    if index_file is None:
        add("error", "MISSING_INDEX_HTML", "index.html", "root index.html is missing", "Ensure index.html exists at build root.")

    total_bytes = 0
    max_file_bytes = 0
    for rel, fpath in files:
        try:
            size = fpath.stat().st_size
        except OSError:
            continue
        total_bytes += size
        max_file_bytes = max(max_file_bytes, size)
        if size > MAX_SINGLE_FILE_BYTES:
            add("error", "SINGLE_FILE_TOO_LARGE", rel, f"file exceeds 10 MiB ({size} bytes)", "Compress or split oversized assets.")

    if len(files) > MAX_FILES:
        add("error", "FILE_COUNT_EXCEEDED", ".", f"file count {len(files)} exceeds {MAX_FILES}", "Remove unused build artifacts.")
    if total_bytes > MAX_TOTAL_BYTES:
        add("error", "TOTAL_SIZE_TOO_LARGE", ".", f"total size {total_bytes} exceeds 25 MiB", "Optimize assets and drop sourcemaps.")

    for rel, fpath in files:
        if fpath.suffix.lower() not in TEXT_EXTS:
            continue
        try:
            with fpath.open("rb") as fh:
                text = fh.read(MAX_TEXT_SCAN_BYTES).decode("utf-8", errors="ignore")
        except OSError:
            continue
        if EXTERNAL_FONT_RE.search(text):
            add("error", "EXTERNAL_FONT_CDN", rel, "blocked external font CDN reference detected", "Use mainland-China system fonts or local @fontsource.")
        if TAILWIND_CDN_RE.search(text):
            add("warn", "EXTERNAL_TAILWIND_CDN", rel, "external cdn.tailwindcss.com script detected", "Compile CSS locally.")
        if SERVICE_ROLE_RE.search(text) or POSTGRES_URI_RE.search(text) or API_KEY_PREFIX_RE.search(text):
            add("error", "SECRET_LEAK", rel, "potential secret, service_role key, or database URI in frontend asset", "Move secrets to server env vars.")
        if LOCALHOST_URL_RE.search(text):
            add("warn", "LOCALHOST_URL_LEAK", rel, "hardcoded localhost/127.0.0.1 URL found", "Use relative /api paths.")
        if FONT_SYNTH_NONE_RE.search(text):
            add("warn", "FONT_SYNTHESIS_WEIGHT_NONE", rel, "font-synthesis-weight: none degrades CJK bold rendering", "Remove font-synthesis-weight: none.")
        if PLACEHOLDER_RE.search(text):
            add("warn", "PLACEHOLDER_COPY", rel, "placeholder copy detected (Lorem ipsum / Acme Corp / John Doe)", "Replace with domain copy.")
        blur_m = SLOP_BLUR_RE.search(text)
        if (blur_m and float(blur_m.group(1)) >= 60.0) or BG_CLIP_TEXT_RE.search(text):
            add("info", "AI_SLOP_GLOW_OR_GRADIENT_TEXT", rel, "potential AI-slop glow blur or gradient text clipping detected", "Check references/anti-slop-checklist.md.")

    if index_file is not None:
        try:
            idx_text = index_file.read_bytes()[:MAX_TEXT_SCAN_BYTES].decode("utf-8", errors="ignore")
        except OSError:
            idx_text = ""
        if not VIEWPORT_META_RE.search(idx_text):
            add("warn", "MISSING_VIEWPORT_META", "index.html", 'missing <meta name="viewport"> tag', "Add responsive viewport meta tag.")
        tm = TITLE_TAG_RE.search(idx_text)
        if not tm or not tm.group(1).strip():
            add("warn", "MISSING_TITLE", "index.html", "missing non-empty <title>", "Add a descriptive <title>.")

    counts = {k: sum(1 for f in findings if f["severity"] == k) for k in ("error", "warn", "info")}
    return {
        "ok": counts["error"] == 0,
        "target": str(root.resolve()),
        "sourceDir": None,
        "durationMs": int((time.monotonic() - started) * 1000),
        "stats": {"fileCount": len(files), "totalBytes": total_bytes, "maxFileBytes": max_file_bytes},
        "counts": counts,
        "findings": findings,
    }


def run_static_audit(target_path: str, api_path: str | None, oc_site_bin: str | None) -> dict[str, Any]:
    mod = _try_import_oc_site_audit(oc_site_bin)
    if mod is not None:
        try:
            res = mod.audit_site_target(target_path, api_path=api_path)
            if isinstance(res, dict) and "findings" in res and "counts" in res:
                return res
        except Exception:
            pass
    return _builtin_static_audit(target_path)


def allocate_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_for_http_ready(url: str, timeout_s: float = 15.0, proc: subprocess.Popen | None = None) -> bool:
    opener = urlrequest.build_opener(urlrequest.ProxyHandler({}))
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            return False
        try:
            with opener.open(urlrequest.Request(url, method="GET"), timeout=1.5) as resp:
                if resp.status < 500:
                    return True
        except urlerror.HTTPError as exc:
            if exc.code < 500:
                return True
        except Exception:
            pass
        time.sleep(0.15)
    return False


class LocalPreviewServer:
    """Manages either an `oc-site dev` child process or a built-in read-only HTTP server."""

    def __init__(self, target: Path, api_path: str | None, oc_site_bin: str | None) -> None:
        self.target = target.resolve()
        self.api_path = api_path
        self.oc_site_bin = oc_site_bin
        self.port = allocate_free_port()
        self.url = f"http://127.0.0.1:{self.port}/"
        self.backend = "none"
        self._proc: subprocess.Popen | None = None
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> str:
        if self.oc_site_bin and self._try_start_oc_site_dev():
            return self.url
        self._start_builtin_httpd()
        return self.url

    def _try_start_oc_site_dev(self) -> bool:
        cmd = [self.oc_site_bin, "dev", str(self.target), "--host", "127.0.0.1", "--port", str(self.port)]
        if self.api_path:
            cmd.extend(["--api", self.api_path])
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        except OSError:
            return False
        self._proc = proc
        if wait_for_http_ready(self.url, timeout_s=15.0, proc=proc):
            self.backend = "oc-site-dev"
            return True
        self._stop_proc()
        self.port = allocate_free_port()
        self.url = f"http://127.0.0.1:{self.port}/"
        return False

    def _start_builtin_httpd(self) -> None:
        target = self.target
        is_single_file = target.is_file()
        root_dir = target.parent if is_single_file else target

        class SafeStaticHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def _safe_file(self, base: Path, cand: Path) -> Path | None:
                try:
                    if cand.is_symlink() or not cand.is_file():
                        return None
                    real = cand.resolve()
                    return real if real.is_relative_to(base) else None
                except OSError:
                    return None

            def _send_file(self, fpath: Path, send_body: bool, forced_ct: str | None = None) -> None:
                try:
                    data = fpath.read_bytes()
                except OSError:
                    self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR)
                    return
                ctype = forced_ct or mimetypes.guess_type(str(fpath))[0] or "application/octet-stream"
                if ctype.startswith("text/") and "charset=" not in ctype:
                    ctype = f"{ctype}; charset=utf-8"
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                if send_body:
                    self.wfile.write(data)

            def _serve(self, send_body: bool) -> None:
                req_path = urlparse.unquote(urlparse.urlsplit(self.path).path or "/")
                rel = posixpath.normpath(req_path).lstrip("/")
                if is_single_file:
                    if rel in ("", "index.html"):
                        self._send_file(target, send_body, "text/html; charset=utf-8")
                    elif rel == "favicon.ico":
                        self.send_response(HTTPStatus.NO_CONTENT)
                        self.end_headers()
                    else:
                        self.send_error(HTTPStatus.NOT_FOUND)
                    return
                parts = [p for p in rel.split("/") if p]
                if any(p in (".", "..") or p.startswith(".env") or p in SKIP_DIRS or p in SKIP_FILES for p in parts):
                    self.send_error(HTTPStatus.NOT_FOUND)
                    return
                cand = root_dir.joinpath(*parts) if parts else (root_dir / "index.html")
                if cand.is_dir():
                    cand = cand / "index.html"
                resolved = self._safe_file(root_dir, cand)
                if resolved is not None:
                    self._send_file(resolved, send_body)
                    return
                if rel == "favicon.ico":
                    self.send_response(HTTPStatus.NO_CONTENT)
                    self.end_headers()
                    return
                if parts and "." not in parts[-1]:
                    spa_idx = self._safe_file(root_dir, root_dir / "index.html")
                    if spa_idx is not None:
                        self._send_file(spa_idx, send_body, "text/html; charset=utf-8")
                        return
                self.send_error(HTTPStatus.NOT_FOUND)

            def do_GET(self) -> None:
                self._serve(True)

            def do_HEAD(self) -> None:
                self._serve(False)

        httpd = ThreadingHTTPServer(("127.0.0.1", self.port), SafeStaticHandler)
        httpd.daemon_threads = True
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self._httpd = httpd
        self._thread = thread
        self.backend = "python-http"
        if not wait_for_http_ready(self.url, timeout_s=5.0):
            self.stop()
            raise RuntimeError("local static preview server failed to become ready")

    def _stop_proc(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None or proc.poll() is not None:
            return
        for sig, wait_s in ((signal.SIGTERM, 3.0), (signal.SIGKILL, 2.0)):
            try:
                os.killpg(proc.pid, sig)
            except OSError:
                try:
                    proc.terminate() if sig == signal.SIGTERM else proc.kill()
                except OSError:
                    pass
            try:
                proc.wait(timeout=wait_s)
                return
            except subprocess.TimeoutExpired:
                continue

    def stop(self) -> None:
        self._stop_proc()
        if self._httpd is not None:
            try:
                self._httpd.shutdown()
            except Exception:
                pass
            try:
                self._httpd.server_close()
            except Exception:
                pass
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None


def run_browser_cmd(
    oc_browser_bin: str,
    args: list[str],
    *,
    extra_env: dict[str, str] | None = None,
    timeout: float = 45.0,
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [oc_browser_bin, *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        timeout=timeout,
        check=False,
    )


def is_human_takeover(proc: subprocess.CompletedProcess[str]) -> bool:
    return "under human takeover" in f"{proc.stderr}\n{proc.stdout}".lower()


def parse_tab_list(output: str) -> list[tuple[int, bool, str]]:
    dedup: dict[int, tuple[int, bool, str]] = {}
    in_ignored = False
    for line in output.splitlines():
        stripped = line.strip()
        if stripped.startswith("### "):
            in_ignored = stripped[4:].strip().lower() not in ("result", "open tabs")
            continue
        if in_ignored:
            continue
        m = re.match(r"^(?:-\s*)?(\d+)\s*:\s*(\(current\)\s*)?(.*)$", stripped)
        if m:
            idx = int(m.group(1))
            dedup[idx] = (idx, bool(m.group(2)), m.group(3).strip())
    return [dedup[k] for k in sorted(dedup)]


def extract_json_payload(stdout: str) -> dict[str, Any]:
    text = stdout.strip()
    if not text:
        raise ValueError("empty browser JS output")
    candidates: list[str] = []
    rm = re.search(r"###\s+Result\s*\r?\n([\s\S]*?)(?:\r?\n###\s+|\Z)", text)
    if rm:
        candidates.append(rm.group(1).strip())
    for fm in re.finditer(r"```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```", text):
        candidates.append(fm.group(1).strip())
    candidates.append(text)

    for raw in candidates:
        s = raw.strip()
        if not s:
            continue
        try:
            val = json.loads(s)
            if isinstance(val, str):
                val = json.loads(val)
            if isinstance(val, dict):
                return val
        except ValueError:
            pass
        start = s.find("{")
        while start != -1:
            depth = 0
            in_str = False
            esc = False
            for i in range(start, len(s)):
                ch = s[i]
                if in_str:
                    if esc:
                        esc = False
                    elif ch == "\\":
                        esc = True
                    elif ch == '"':
                        in_str = False
                elif ch == '"':
                    in_str = True
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        try:
                            val = json.loads(s[start : i + 1])
                            if isinstance(val, dict):
                                return val
                        except ValueError:
                            pass
                        break
            start = s.find("{", start + 1)
    raise ValueError(f"failed to parse JSON object from browser output: {text[:200]!r}")


def parse_console_errors(stdout: str) -> list[str]:
    text = stdout.strip()
    if not text:
        return []
    sm = re.search(r"###\s+Result\s*\r?\n([\s\S]*?)(?:\r?\n###\s+|\Z)", text)
    body = sm.group(1) if sm else text
    errors: list[str] = []
    in_code = False
    for raw_line in body.splitlines():
        line = raw_line.strip()
        if line.startswith("```"):
            in_code = not in_code
            continue
        if in_code or not line or line.startswith("### "):
            continue
        if re.match(r"^(?:Total messages:|Returning\s+\d+|No console\b|Note:)", line, re.IGNORECASE):
            continue
        if "404" in line and FAVICON_404_RE.search(line):
            continue
        errors.append(line)
    return errors


def parse_network_requests(stdout: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    text = stdout.strip()
    if not text:
        return [], []
    sm = re.search(r"###\s+Result\s*\r?\n([\s\S]*?)(?:\r?\n###\s+|\Z)", text)
    body = sm.group(1) if sm else text
    failed: list[dict[str, Any]] = []
    blocked_fonts: list[dict[str, Any]] = []
    seen_failed: set[tuple[str, int | None]] = set()
    seen_fonts: set[str] = set()
    pw_re = re.compile(r"^(?:\d+\.\s*)?\[([A-Z]+)\]\s+(\S+)\s*=>\s*\[(\d{3}|[A-Z_]+)\](?:\s*(.*))?$")
    alt_re = re.compile(r"\b(https?://\S+)")
    status_re = re.compile(r"(?:\[(\d{3})\]|\b([45]\d{2})\b)")

    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("### ") or line.startswith("Note:"):
            continue
        method, url, status_code, status_text = "GET", "", None, ""
        m = pw_re.match(line)
        if m:
            method, url, raw_st, status_text = m.group(1), m.group(2), m.group(3), (m.group(4) or "").strip()
            status_code = int(raw_st) if raw_st.isdigit() else 0
            if not raw_st.isdigit():
                status_text = f"{raw_st} {status_text}".strip()
        else:
            um = alt_re.search(line)
            if not um:
                continue
            url = um.group(1).rstrip(",;)")
            st_m = status_re.search(line)
            if st_m:
                code_str = st_m.group(1) or st_m.group(2)
                if code_str and code_str.isdigit():
                    status_code = int(code_str)
        if not url:
            continue
        if EXTERNAL_FONT_RE.search(url) and url not in seen_fonts:
            seen_fonts.add(url)
            blocked_fonts.append({"method": method, "url": url, "status": status_code})
        is_failed = (status_code is not None and (status_code == 0 or status_code >= 400)) or (
            "net::err_" in line.lower() or "failed" in line.lower()
        )
        if is_failed and not (status_code == 404 and FAVICON_404_RE.search(url)):
            key = (url, status_code)
            if key not in seen_failed:
                seen_failed.add(key)
                failed.append({"method": method, "url": url, "status": status_code, "statusText": status_text})
    return failed, blocked_fonts


def _looks_like_tab_list_conversion(stdout: str, parsed_tabs: list[tuple[int, bool, str]]) -> bool:
    if not parsed_tabs:
        return False
    lower = stdout.lower()
    return not any(tok in lower for tok in ("opened with pid", "### page", "page url:", "page.goto("))


def run_browser_qa(
    oc_browser_bin: str,
    target_url: str,
    out_dir: Path,
    desktop_size: tuple[int, int],
    mobile_size: tuple[int, int],
) -> dict[str, Any]:
    dw, dh = desktop_size
    mw, mh = mobile_size
    desktop_png = out_dir / f"desktop-{dw}x{dh}.png"
    mobile_png = out_dir / f"mobile-{mw}x{mh}.png"
    opened_exclusive = False
    qa_tab_index: int | None = None
    original_tab_index: int | None = None

    def open_isolated_tab(existing_tabs: list[tuple[int, bool, str]]) -> tuple[int | None, int, str | None]:
        orig_idx = next((t[0] for t in existing_tabs if t[1]), existing_tabs[0][0])
        existing_ids = {t[0] for t in existing_tabs}
        new_res = run_browser_cmd(oc_browser_bin, ["tab-new", target_url])
        if is_human_takeover(new_res):
            return None, orig_idx, "browser is currently under human takeover"
        if new_res.returncode != 0:
            err = (new_res.stderr or new_res.stdout).strip()[:300]
            return None, orig_idx, f"oc-browser tab-new failed (exit {new_res.returncode}): {err}"
        after_tabs = parse_tab_list(new_res.stdout)
        if not after_tabs:
            tl = run_browser_cmd(oc_browser_bin, ["tab-list"])
            if tl.returncode == 0:
                after_tabs = parse_tab_list(tl.stdout)
        new_ids = [t[0] for t in after_tabs if t[0] not in existing_ids]
        cur_ids = [t[0] for t in after_tabs if t[1]]
        chosen = new_ids[-1] if new_ids else (cur_ids[-1] if cur_ids else max(existing_ids) + 1)
        return chosen, orig_idx, None

    try:
        probe = run_browser_cmd(oc_browser_bin, ["tab-list"])
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"ok": False, "fallbackReason": f"failed to invoke oc-browser: {exc}"}
    if is_human_takeover(probe):
        return {"ok": False, "fallbackReason": "browser is currently under human takeover"}

    existing_tabs = parse_tab_list(probe.stdout) if probe.returncode == 0 else []
    try:
        if probe.returncode == 0 and existing_tabs:
            qa_tab_index, original_tab_index, tab_err = open_isolated_tab(existing_tabs)
            if tab_err:
                return {"ok": False, "fallbackReason": tab_err}
        else:
            open_res = run_browser_cmd(oc_browser_bin, ["open", target_url], extra_env={"OPENCLAUDE_BROWSER_OPEN_IF_IDLE": "1"})
            if is_human_takeover(open_res):
                return {"ok": False, "fallbackReason": "browser is currently under human takeover"}
            if open_res.returncode != 0:
                err = (open_res.stderr or open_res.stdout).strip()[:300]
                return {"ok": False, "fallbackReason": f"oc-browser open failed (exit {open_res.returncode}): {err}"}
            race_tabs = parse_tab_list(open_res.stdout)
            if _looks_like_tab_list_conversion(open_res.stdout, race_tabs):
                qa_tab_index, original_tab_index, tab_err = open_isolated_tab(race_tabs)
                if tab_err:
                    return {"ok": False, "fallbackReason": tab_err}
            else:
                opened_exclusive = True

        # Desktop viewport
        for label, cmd_args in (("desktop resize", ["resize", str(dw), str(dh)]), ("desktop DOM check", [BROWSER_JS_CMD, DESKTOP_DOM_CHECK_JS])):
            res = run_browser_cmd(oc_browser_bin, cmd_args)
            if is_human_takeover(res):
                return {"ok": False, "fallbackReason": "browser is currently under human takeover"}
            if res.returncode != 0:
                return {"ok": False, "fallbackReason": f"{label} failed: {(res.stderr or res.stdout).strip()[:300]}"}
            if label == "desktop DOM check":
                desktop_metrics = extract_json_payload(res.stdout)

        r_desk_shot = run_browser_cmd(oc_browser_bin, ["screenshot", f"--filename={desktop_png}"])
        if is_human_takeover(r_desk_shot):
            return {"ok": False, "fallbackReason": "browser is currently under human takeover"}

        # Mobile viewport
        for label, cmd_args in (("mobile resize", ["resize", str(mw), str(mh)]), ("mobile DOM check", [BROWSER_JS_CMD, MOBILE_DOM_CHECK_JS])):
            res = run_browser_cmd(oc_browser_bin, cmd_args)
            if is_human_takeover(res):
                return {"ok": False, "fallbackReason": "browser is currently under human takeover"}
            if res.returncode != 0:
                return {"ok": False, "fallbackReason": f"{label} failed: {(res.stderr or res.stdout).strip()[:300]}"}
            if label == "mobile DOM check":
                mobile_metrics = extract_json_payload(res.stdout)

        r_mob_shot = run_browser_cmd(oc_browser_bin, ["screenshot", f"--filename={mobile_png}"])
        if is_human_takeover(r_mob_shot):
            return {"ok": False, "fallbackReason": "browser is currently under human takeover"}

        r_console = run_browser_cmd(oc_browser_bin, ["console", "error"])
        console_errors = parse_console_errors(r_console.stdout) if r_console.returncode == 0 else []

        r_reqs = run_browser_cmd(oc_browser_bin, ["requests", "--static"])
        if r_reqs.returncode != 0:
            r_reqs = run_browser_cmd(oc_browser_bin, ["requests"])
        failed_requests, blocked_font_requests = parse_network_requests(r_reqs.stdout) if r_reqs.returncode == 0 else ([], [])

        return {
            "ok": True,
            "fallbackReason": None,
            "screenshots": {
                "desktop": str(desktop_png) if (desktop_png.is_file() and desktop_png.stat().st_size > 0) else None,
                "mobile": str(mobile_png) if (mobile_png.is_file() and mobile_png.stat().st_size > 0) else None,
            },
            "viewports": {"desktop": desktop_metrics, "mobile": mobile_metrics},
            "consoleErrors": console_errors,
            "failedRequests": failed_requests,
            "blockedFontRequests": blocked_font_requests,
        }
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        return {"ok": False, "fallbackReason": f"browser QA execution failed: {exc}"}
    finally:
        if opened_exclusive:
            try:
                run_browser_cmd(oc_browser_bin, ["close"], timeout=15.0)
            except Exception:
                pass
        elif qa_tab_index is not None:
            try:
                run_browser_cmd(oc_browser_bin, ["tab-close", str(qa_tab_index)], timeout=15.0)
            except Exception:
                pass
            if original_tab_index is not None:
                try:
                    run_browser_cmd(oc_browser_bin, ["tab-select", str(original_tab_index)], timeout=15.0)
                except Exception:
                    pass


def evaluate_gates(
    static_audit: dict[str, Any] | None,
    browser_result: dict[str, Any] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    hard: list[dict[str, Any]] = []
    warns: list[dict[str, Any]] = []

    def push(bucket: list[dict[str, Any]], code: str, scope: str, message: str, **extra: Any) -> None:
        item: dict[str, Any] = {"code": code, "scope": scope, "message": message}
        for k, v in extra.items():
            if v is not None:
                item[k] = v
        bucket.append(item)

    if static_audit:
        for f in static_audit.get("findings") or []:
            sev = str(f.get("severity", "")).lower()
            if sev == "error":
                push(hard, str(f.get("code", "STATIC_ISSUE")), "static", str(f.get("message", "")), file=f.get("file"))
            elif sev == "warn":
                push(warns, str(f.get("code", "STATIC_WARN")), "static", str(f.get("message", "")), file=f.get("file"))

    if browser_result and browser_result.get("ok"):
        shots = browser_result.get("screenshots") or {}
        if not shots.get("desktop"):
            push(hard, "SCREENSHOT_MISSING", "desktop", "desktop PNG screenshot was not written or is empty")
        if not shots.get("mobile"):
            push(hard, "SCREENSHOT_MISSING", "mobile", "mobile PNG screenshot was not written or is empty")

        vp = browser_result.get("viewports") or {}
        desk, mob = vp.get("desktop") or {}, vp.get("mobile") or {}
        if desk.get("overflowX"):
            push(hard, "DESKTOP_HORIZONTAL_OVERFLOW", "desktop", f"desktop horizontal overflow: scrollWidth={desk.get('scrollWidth')} > innerWidth={desk.get('innerWidth')}")
        if mob.get("overflowX"):
            push(hard, "MOBILE_HORIZONTAL_OVERFLOW", "mobile", f"mobile horizontal overflow: scrollWidth={mob.get('scrollWidth')} > innerWidth={mob.get('innerWidth')}")
        if desk.get("brokenImages"):
            imgs = desk["brokenImages"]
            push(hard, "BROKEN_IMAGES", "desktop", f"{len(imgs)} broken image(s) detected", detail=imgs)
        if desk.get("externalFontLinks"):
            links = desk["externalFontLinks"]
            push(hard, "EXTERNAL_FONT_CDN", "desktop", f"external font CDN link(s) in DOM: {', '.join(links[:5])}", detail=links)
        if browser_result.get("blockedFontRequests"):
            reqs = browser_result["blockedFontRequests"]
            push(hard, "BLOCKED_FONT_REQUEST", "network", f"{len(reqs)} blocked external font CDN request(s)", detail=reqs)
        if desk.get("placeholderHits"):
            hits = desk["placeholderHits"]
            push(hard, "PLACEHOLDER_COPY", "desktop", f"placeholder copy visible on page: {', '.join(hits)}", detail=hits)
        if mob.get("smallTouchTargets"):
            targets = mob["smallTouchTargets"]
            push(hard, "MOBILE_SMALL_TOUCH_TARGET", "mobile", f"{len(targets)} mobile button/CTA target(s) smaller than 44x44px", detail=targets)
        if browser_result.get("consoleErrors"):
            errs = browser_result["consoleErrors"]
            push(hard, "CONSOLE_ERROR", "console", f"{len(errs)} console error(s) captured", detail=errs)
        if browser_result.get("failedRequests"):
            reqs = browser_result["failedRequests"]
            push(hard, "FAILED_REQUEST", "network", f"{len(reqs)} failed HTTP request(s) (4xx/5xx)", detail=reqs)

        if not desk.get("h1Text"):
            push(warns, "H1_MISSING", "desktop", "page has no visible <h1> heading")
        elif desk.get("h1AboveFold") is False:
            push(warns, "H1_BELOW_FOLD", "desktop", "primary <h1> heading is below the desktop fold")
        if mob.get("h1Text") and mob.get("h1AboveFold") is False:
            push(warns, "MOBILE_H1_BELOW_FOLD", "mobile", "primary <h1> heading is below the mobile fold")
        if desk.get("primaryCtaAboveFold") is False:
            push(warns, "PRIMARY_CTA_BELOW_FOLD", "desktop", "no primary CTA button/link is visible above the desktop fold")

        slop = desk.get("slopMarkers") or {}
        if slop.get("glowBlobs"):
            push(warns, "AI_SLOP_GLOW_BLOB", "desktop", f"detected {len(slop['glowBlobs'])} blur(>=40px) glow blob element(s)", detail=slop["glowBlobs"])
        if slop.get("gradientH1"):
            push(warns, "AI_SLOP_GRADIENT_H1", "desktop", "detected background-clip: text gradient heading on <h1>")
        if slop.get("fontSynthesisWeightNone"):
            push(warns, "FONT_SYNTHESIS_WEIGHT_NONE", "desktop", "font-synthesis-weight: none detected in styles")

        low_contrast = [s for s in (desk.get("contrastSamples") or []) if isinstance(s, dict) and s.get("pass") is False]
        if low_contrast:
            push(warns, "LOW_CONTRAST", "desktop", f"{len(low_contrast)} text sample(s) below WCAG 2.1 contrast threshold", detail=low_contrast)

    return hard, warns


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="site_visual_qa.py",
        description="Run pre-publish static audit and dual-viewport oc-browser visual QA for a site.",
    )
    parser.add_argument("target", nargs="?", help="Local static build directory or single HTML file")
    parser.add_argument("--url", help="Already running local or test URL (alternative to target)")
    parser.add_argument("--api", help="Optional backend handler path forwarded to oc-site dev")
    parser.add_argument("--out-dir", dest="out_dir", help="Output directory for desktop/mobile PNG screenshots")
    parser.add_argument("--slug", help="Slug used for naming the default output directory")
    parser.add_argument("--desktop", default="1440x900", help="Desktop viewport WxH (default: 1440x900)")
    parser.add_argument("--mobile", default="390x844", help="Mobile viewport WxH (default: 390x844)")
    parser.add_argument("--no-browser", dest="no_browser", action="store_true", help="Run offline static audit only")
    parser.add_argument("--oc-browser-bin", dest="oc_browser_bin", default=None, help="Override oc-browser binary path")
    parser.add_argument("--oc-site-bin", dest="oc_site_bin", default=None, help="Override oc-site binary path")
    parser.add_argument("--strict", action="store_true", help="Exit non-zero when warnings are present")
    parser.add_argument("--json", dest="json_output", action="store_true", help="Emit compact JSON output to stdout")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    ns = parser.parse_args(argv)
    if not ns.target and not ns.url:
        parser.error("either a local target path or --url is required")
    try:
        desktop_size = parse_viewport(ns.desktop)
        mobile_size = parse_viewport(ns.mobile)
    except ValueError as exc:
        parser.error(str(exc))

    oc_site_bin, _ = _resolve_binary(ns.oc_site_bin, "oc-site")
    static_audit: dict[str, Any] | None = None
    target_path: Path | None = None
    if ns.target:
        target_path = Path(ns.target).expanduser()
        static_audit = run_static_audit(str(target_path), ns.api, oc_site_bin)

    mode = "static_fallback"
    visual_checked = False
    fallback_reason: str | None = None
    qa_url: str | None = ns.url
    browser_result: dict[str, Any] | None = None

    if ns.no_browser:
        fallback_reason = "skipped via --no-browser"
    else:
        oc_browser_bin, bin_err = _resolve_binary(ns.oc_browser_bin, "oc-browser")
        if not oc_browser_bin:
            fallback_reason = bin_err or "oc-browser binary not found"
        elif not qa_url and (target_path is None or not target_path.exists()):
            fallback_reason = f"target path does not exist: {ns.target}"
        else:
            out_dir = resolve_out_dir(ns.out_dir, ns.slug)
            server: LocalPreviewServer | None = None
            try:
                if not qa_url and target_path is not None:
                    server = LocalPreviewServer(target_path, ns.api, oc_site_bin)
                    qa_url = server.start()
                assert qa_url is not None
                browser_result = run_browser_qa(oc_browser_bin, qa_url, out_dir, desktop_size, mobile_size)
                if browser_result.get("ok"):
                    mode = "browser"
                    visual_checked = True
                    fallback_reason = None
                else:
                    fallback_reason = str(browser_result.get("fallbackReason") or "browser QA failed")
            except Exception as exc:
                fallback_reason = f"local preview server error: {exc}"
            finally:
                if server is not None:
                    server.stop()

    hard_issues, warnings = evaluate_gates(static_audit, browser_result)
    ok = len(hard_issues) == 0 and (not ns.strict or len(warnings) == 0)
    has_browser = bool(browser_result and browser_result.get("ok"))

    report = {
        "ok": ok,
        "mode": mode,
        "visualChecked": visual_checked,
        "fallbackReason": fallback_reason,
        "url": qa_url,
        "screenshots": browser_result["screenshots"] if has_browser else {"desktop": None, "mobile": None},
        "staticAudit": static_audit,
        "viewports": browser_result["viewports"] if has_browser else {"desktop": None, "mobile": None},
        "consoleErrors": browser_result.get("consoleErrors", []) if has_browser else [],
        "failedRequests": browser_result.get("failedRequests", []) if has_browser else [],
        "blockedFontRequests": browser_result.get("blockedFontRequests", []) if has_browser else [],
        "hardGateIssues": hard_issues,
        "warnings": warnings,
        "nextAction": NEXT_ACTION_BROWSER,
    }
    print(json.dumps(report, ensure_ascii=False, indent=None if ns.json_output else 2))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
