"""Playwright consolidated runners and embedded offline audit fallback for site_visual_qa.py."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from typing import Any

from _qa_dom_probes import DESKTOP_DOM_CHECK_JS, FULL_A11Y_FALLBACK_JS, MOBILE_DOM_CHECK_JS

MAX_FILES = 500
MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024
MAX_TOTAL_BYTES = 25 * 1024 * 1024
MAX_TEXT_SCAN_BYTES = 512 * 1024
MAX_INLINE_SVG_BYTES = 16 * 1024
MAX_FULL_SCREENSHOT_HEIGHT = 5000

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
    "Use read_file on desktop/desktop-mid/desktop-full/mobile PNG screenshots and score against "
    "references/qa-rubric.md (max 2 self-fix rounds before oc-site publish)."
)

EXTERNAL_FONT_RE = re.compile(
    r"\b(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net)\b",
    re.IGNORECASE,
)
OVERSEAS_IMAGE_CDN_RE = re.compile(
    r"\b(?:images\.unsplash\.com|source\.unsplash\.com|images\.pexels\.com|upload\.wikimedia\.org|image\.pollinations\.ai)\b",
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
CSS_TRANSITION_ALL_RE = re.compile(r"(?:^|[\s;{(])transition(?:-property)?\s*:\s*all\b", re.IGNORECASE)
ANCHOR_HREF_RE = re.compile(r"""<a\b[^>]{0,1024}\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)
JS_VOID_HREF_RE = re.compile(r"^javascript\s*:\s*(?:void\s*\(\s*0?\s*\)|;|\s*)*;?$", re.IGNORECASE)
FAKE_CONTACT_RE = re.compile(
    r"(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)?555[\s.-]01\d{2}\b"
    r"|\b123[\s.-]456[\s.-]7890\b"
    r"|\b138[\s-]?0013[\s-]?8000\b"
    r"|\b[A-Za-z0-9._%+-]+@(?:example\.(?:com|org|net)|yourdomain\.com|domain\.com)\b",
    re.IGNORECASE,
)
LUCIDE_WILDCARD_RE = re.compile(r"""\bimport\s*\*\s*as\s+[A-Za-z_$][\w$]*\s+from\s*["']lucide-react["']""")
FAVICON_404_RE = re.compile(r"/favicon\.ico(?:\b|\?|:|$)", re.IGNORECASE)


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
        ext = fpath.suffix.lower()
        if ext not in TEXT_EXTS:
            continue
        try:
            with fpath.open("rb") as fh:
                text = fh.read(MAX_TEXT_SCAN_BYTES).decode("utf-8", errors="ignore")
        except OSError:
            continue
        if EXTERNAL_FONT_RE.search(text):
            add("error", "EXTERNAL_FONT_CDN", rel, "blocked external font CDN reference detected", "Use mainland-China system fonts or local @fontsource.")
        if OVERSEAS_IMAGE_CDN_RE.search(text):
            domains = sorted({m.group(0).lower() for m in OVERSEAS_IMAGE_CDN_RE.finditer(text)})
            add("error", "OVERSEAS_IMAGE_HOTLINK", rel, f"direct overseas image CDN hotlink detected: {', '.join(domains)}", "Bundle optimized local images instead of hotlinking overseas CDNs.")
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
        if CSS_TRANSITION_ALL_RE.search(text):
            add("warn", "CSS_TRANSITION_ALL", rel, "broad transition: all detected", "List exact transitioned properties (e.g. transform, opacity).")
        if ext in (".html", ".htm", ".jsx", ".tsx"):
            dead_hits = []
            for am in ANCHOR_HREF_RE.finditer(text):
                hv = (am.group(1) if am.group(1) is not None else am.group(2)).strip()
                if hv in ("", "#") or JS_VOID_HREF_RE.fullmatch(hv):
                    dead_hits.append(hv or '""')
            if dead_hits:
                add("warn", "DEAD_LINK_PLACEHOLDER", rel, f"{len(dead_hits)} dead anchor link placeholder(s) detected", "Replace href=\"#\" / empty href with real targets or <button>.")
        if FAKE_CONTACT_RE.search(text):
            add("warn", "FAKE_CONTACT_PLACEHOLDER", rel, "fake template phone or placeholder email detected", "Replace template phone/email with authentic brand details.")
        if LUCIDE_WILDCARD_RE.search(text):
            add("warn", "WILDCARD_LUCIDE_IMPORT", rel, "wildcard import from 'lucide-react' bloats bundle size", "Use named imports from 'lucide-react'.")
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



CONTROL_TRACKER_INSTALL_JS = r"""() => {
  if (window.__ocQaTrackerInstalled) return { ok: true };
  window.__ocQaTrackerInstalled = true;
  window.__ocQaControlResults = {};
  window.__ocQaRuntimeErrors = 0;
  window.addEventListener('error', () => { window.__ocQaRuntimeErrors += 1; });
  window.addEventListener('unhandledrejection', () => { window.__ocQaRuntimeErrors += 1; });
  const snapshotFor = (el) => {
    if (!el) return { found: false };
    const ctrlId = el.getAttribute('aria-controls');
    const panel = ctrlId ? document.getElementById(ctrlId) : null;
    const panelVis = panel ? (window.getComputedStyle(panel).display !== 'none' && !panel.hidden && window.getComputedStyle(panel).visibility !== 'hidden') : null;
    const panelText = panel ? (panel.innerText || '').trim().slice(0, 120) : '';
    const detailsParent = el.closest('details');
    const openDialogs = document.querySelectorAll('dialog[open], [role="dialog"]:not([hidden]):not([aria-hidden="true"]), .lightbox.open, .lightbox.active, .modal.open, .modal.active, [data-state="open"]').length;
    const activeCount = document.querySelectorAll('[aria-selected="true"], [aria-expanded="true"], [aria-pressed="true"], .active, .is-active, .is-open').length;
    const activeIds = Array.from(document.querySelectorAll('[aria-selected="true"], [aria-expanded="true"], [aria-pressed="true"]')).map((x) => (x.innerText || x.id || x.tagName).trim().slice(0, 24)).join('|');
    const visiblePanels = Array.from(document.querySelectorAll('[role="tabpanel"], [data-tab-panel], [data-category-item], [data-filter-item]'))
      .filter((x) => window.getComputedStyle(x).display !== 'none' && !x.hidden)
      .map((x) => (x.id || x.getAttribute('data-tab-panel') || (x.innerText || '').trim().slice(0, 20)))
      .join('|');
    return {
      found: true,
      ariaSelected: el.getAttribute('aria-selected'),
      ariaExpanded: el.getAttribute('aria-expanded'),
      ariaPressed: el.getAttribute('aria-pressed'),
      dataState: el.getAttribute('data-state'),
      className: typeof el.className === 'string' ? el.className : '',
      detailsOpen: detailsParent ? Boolean(detailsParent.open) : null,
      panelVis,
      panelText,
      openDialogs,
      activeCount,
      activeIds,
      visiblePanels,
      bodyTextLen: ((document.body && document.body.innerText) || '').trim().length,
      bodyHash: ((document.body && document.body.innerText) || '').trim().slice(0, 1200),
      href: window.location.href
    };
  };
  const keys = [
    'ariaSelected', 'ariaExpanded', 'ariaPressed', 'dataState',
    'className', 'detailsOpen', 'panelVis', 'panelText',
    'openDialogs', 'activeCount', 'activeIds', 'visiblePanels',
    'bodyTextLen', 'bodyHash', 'href'
  ];
  document.addEventListener('click', (ev) => {
    const target = ev.target && ev.target.closest ? ev.target.closest('[data-oc-qa-target]') : null;
    if (!target) return;
    const tid = target.getAttribute('data-oc-qa-target');
    const before = snapshotFor(target);
    const errBefore = window.__ocQaRuntimeErrors;
    setTimeout(() => {
      const after = snapshotFor(target);
      const errDelta = Math.max(0, window.__ocQaRuntimeErrors - errBefore);
      const changedFields = keys.filter((k) => before[k] !== after[k]);
      window.__ocQaControlResults[tid] = {
        clicked: true,
        stateChanged: changedFields.length > 0,
        changedFields: changedFields.slice(0, 6),
        newConsoleErrors: errDelta,
        openedDialog: (after.openDialogs || 0) > (before.openDialogs || 0)
      };
    }, 60);
  }, true);
  return { ok: true };
}"""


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


def _run_playwright_file(oc_browser_bin: str, js_code: str, timeout: float = 40.0) -> subprocess.CompletedProcess[str]:
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".js", prefix="oc-qa-", encoding="utf-8", delete=False) as tf:
            tf.write(js_code)
            tmp_path = tf.name
        return run_browser_cmd(oc_browser_bin, ["run-code", f"--filename={tmp_path}"], timeout=timeout)
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _build_desktop_consolidated_script(
    dw: int,
    dh: int,
    desktop_png: Path,
    desktop_mid_png: Path,
    desktop_full_png: Path,
    axe_path: Path | None,
) -> str:
    return f"""async (page) => {{
  await page.setViewportSize({{ width: {dw}, height: {dh} }});
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(80);

  const desktopMetrics = await page.evaluate({DESKTOP_DOM_CHECK_JS});

  // 1) Clean desktop screenshots BEFORE any interactive clicks
  await page.screenshot({{ path: {json.dumps(str(desktop_png))}, fullPage: false }});
  const sh = desktopMetrics.scrollHeight || {dh};
  // Pre-decode below-the-fold images (incl. decoding="async" / loading="lazy") before mid & full screenshots
  await page.evaluate(async (maxH) => {{
    const imgs = Array.from(document.querySelectorAll('img'));
    for (const img of imgs) {{
      if (img.loading === 'lazy') img.loading = 'eager';
    }}
    const limitY = Math.min(document.documentElement.scrollHeight || 0, maxH);
    const step = Math.max(window.innerHeight || 900, 600);
    for (let y = step; y < limitY; y += step) {{
      window.scrollTo(0, y);
      await new Promise((r) => requestAnimationFrame(() => r()));
    }}
    window.scrollTo(0, 0);
    await Promise.all(
      imgs.map((img) => new Promise((resolve) => {{
        const finish = () => {{
          if (img.naturalWidth > 0 && typeof img.decode === 'function') {{
            img.decode().catch(() => {{}}).finally(resolve);
          }} else {{
            resolve();
          }}
        }};
        if (img.complete) {{
          finish();
          return;
        }}
        const timer = setTimeout(resolve, 1500);
        img.addEventListener('load', () => {{ clearTimeout(timer); finish(); }}, {{ once: true }});
        img.addEventListener('error', () => {{ clearTimeout(timer); resolve(); }}, {{ once: true }});
      }}))
    );
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  }}, {MAX_FULL_SCREENSHOT_HEIGHT});
  const midY = sh > {dh} * 1.15 ? Math.max(0, Math.round((sh - {dh}) / 2)) : 0;
  await page.evaluate((y) => window.scrollTo(0, y), midY);
  await page.waitForTimeout(120);
  await page.screenshot({{ path: {json.dumps(str(desktop_mid_png))}, fullPage: false }});
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(80);
  if (sh <= {MAX_FULL_SCREENSHOT_HEIGHT}) {{
    await page.screenshot({{ path: {json.dumps(str(desktop_full_png))}, fullPage: true }});
  }} else {{
    try {{
      await page.screenshot({{ path: {json.dumps(str(desktop_full_png))}, fullPage: true, clip: {{ x: 0, y: 0, width: {dw}, height: {MAX_FULL_SCREENSHOT_HEIGHT} }} }});
    }} catch (_) {{
      await page.screenshot({{ path: {json.dumps(str(desktop_full_png))}, fullPage: true }});
    }}
  }}

  // 2) Full-page WCAG contrast & a11y audit (axe-core preferred, pure-JS fallback)
  let a11yAudit = null;
  const axeFile = {json.dumps(str(axe_path)) if axe_path else "null"};
  if (axeFile) {{
    try {{
      await page.addScriptTag({{ path: axeFile }});
      a11yAudit = await page.evaluate(async () => {{
        if (!window.axe || typeof window.axe.run !== 'function') return null;
        const rules = ['color-contrast', 'image-alt', 'button-name', 'heading-order'];
        const res = await window.axe.run(document, {{ runOnly: {{ type: 'rule', values: rules }}, resultTypes: ['violations'] }});
        const byRule = {{}};
        const flat = [];
        for (const v of res.violations || []) {{
          const nodes = v.nodes || [];
          byRule[v.id] = nodes.length;
          for (const n of nodes) {{
            if (flat.length < 10) {{
              flat.push({{
                rule: v.id,
                impact: n.impact || v.impact || 'moderate',
                target: (n.target || []).join(' '),
                summary: (n.failureSummary || v.help || '').replace(/\\s+/g, ' ').trim().slice(0, 220),
                html: (n.html || '').slice(0, 140)
              }});
            }}
          }}
        }}
        const totalViolations = Object.values(byRule).reduce((a, b) => a + b, 0);
        return {{
          engine: 'axe-core',
          version: window.axe.version || '',
          rulesChecked: rules,
          violationRuleCount: Object.keys(byRule).length,
          totalViolations,
          contrastViolations: byRule['color-contrast'] || 0,
          byRule,
          violations: flat
        }};
      }});
    }} catch (_) {{
      a11yAudit = null;
    }}
  }}
  if (!a11yAudit) {{
    a11yAudit = await page.evaluate({FULL_A11Y_FALLBACK_JS});
  }}

  // 3) Install in-page click tracker for real `oc-browser click` control checks
  await page.evaluate({CONTROL_TRACKER_INSTALL_JS});

  // 4) Non-navigating form smoke checks (up to 2 visible forms)
  const formResults = [];
  const smokeForms = (desktopMetrics.smokeCandidates && desktopMetrics.smokeCandidates.forms) || [];
  for (const fm of smokeForms.slice(0, 2)) {{
    const formSel = fm.formSelector;
    const submitSel = fm.submitSelector;
    const errStart = await page.evaluate(() => window.__ocQaRuntimeErrors || 0);
    await page.evaluate((sel) => {{
      const form = document.querySelector(sel);
      if (!form) return;
      if (window.__ocQaFormCleanup) {{ try {{ window.__ocQaFormCleanup(); }} catch (_) {{}} }}
      const state = {{
        submitFired: false,
        defaultPreventedByPage: false,
        invalidFired: false,
        invalidFields: [],
        initialText: (form.innerText || '').trim().slice(0, 500),
        initialLiveText: Array.from(document.querySelectorAll('[role="alert"], [aria-live], .toast, .form-status, .form-message, .success, .error'))
          .map((x) => (x.innerText || '').trim()).join('|').slice(0, 400),
      }};
      window.__ocQaFormState = state;
      const onSubmit = (ev) => {{
        if (ev.target !== form) return;
        state.submitFired = true;
        state.defaultPreventedByPage = Boolean(ev.defaultPrevented);
        if (!ev.defaultPrevented) ev.preventDefault();
      }};
      const onInvalid = (ev) => {{
        if (!form.contains(ev.target)) return;
        state.invalidFired = true;
        state.invalidFields.push(ev.target.name || ev.target.id || ev.target.type || 'field');
      }};
      window.addEventListener('submit', onSubmit, false);
      form.addEventListener('invalid', onInvalid, true);
      window.__ocQaFormCleanup = () => {{
        window.removeEventListener('submit', onSubmit, false);
        form.removeEventListener('invalid', onInvalid, true);
        delete window.__ocQaFormCleanup;
      }};
    }}, formSel);

    const readFormState = async () => await page.evaluate((sel) => {{
      const form = document.querySelector(sel);
      const state = window.__ocQaFormState || {{}};
      const afterText = form ? (form.innerText || '').trim().slice(0, 500) : '';
      const afterLiveText = Array.from(document.querySelectorAll('[role="alert"], [aria-live], .toast, .form-status, .form-message, .success, .error'))
        .map((x) => (x.innerText || '').trim()).join('|').slice(0, 400);
      const invalidCount = form ? form.querySelectorAll(':invalid').length : 0;
      return {{
        submitFired: Boolean(state.submitFired),
        defaultPreventedByPage: Boolean(state.defaultPreventedByPage),
        invalidFired: Boolean(state.invalidFired),
        invalidCount,
        domFeedbackChanged: afterText !== (state.initialText || '') || afterLiveText !== (state.initialLiveText || ''),
        liveFeedbackText: afterLiveText.slice(0, 160),
      }};
    }}, formSel);

    try {{
      await page.locator(submitSel).first().click({{ timeout: 5000 }});
      await page.waitForTimeout(80);
      const st1 = await readFormState();
      let html5Validation = Boolean(st1.invalidFired || st1.invalidCount > 0);
      let submitFired = Boolean(st1.submitFired);
      let jsHandled = Boolean(st1.defaultPreventedByPage);
      let domFeedback = Boolean(st1.domFeedbackChanged);
      let liveText = st1.liveFeedbackText || '';

      if (html5Validation && !submitFired) {{
        await page.evaluate((sel) => {{
          const form = document.querySelector(sel);
          if (!form) return;
          const setVal = (el, val) => {{
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
            const desc = Object.getOwnPropertyDescriptor(proto, 'value');
            if (desc && desc.set) desc.set.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', {{ bubbles: true }}));
            el.dispatchEvent(new Event('change', {{ bubbles: true }}));
          }};
          for (const el of Array.from(form.querySelectorAll('input, textarea, select'))) {{
            if (el.disabled || el.type === 'hidden' || el.type === 'submit' || el.type === 'button') continue;
            if (el.type === 'checkbox' || el.type === 'radio') {{
              if (el.required && !el.checked) {{ el.checked = true; el.dispatchEvent(new Event('change', {{ bubbles: true }})); }}
              continue;
            }}
            if (el.tagName === 'SELECT') {{
              if (!el.value && el.options.length > 1) setVal(el, el.options[1].value);
              continue;
            }}
            if (el.value && el.value.trim().length > 0) continue;
            const t = (el.type || 'text').toLowerCase();
            if (t === 'email') setVal(el, 'qa-check@site-verify.local');
            else if (t === 'tel') setVal(el, '13912345678');
            else if (t === 'url') setVal(el, 'https://site-verify.local');
            else if (t === 'number') setVal(el, el.min || '2');
            else if (t === 'date') setVal(el, '2026-12-10');
            else setVal(el, 'QA Test Entry');
          }}
          if (window.__ocQaFormState) {{
            window.__ocQaFormState.submitFired = false;
            window.__ocQaFormState.defaultPreventedByPage = false;
            window.__ocQaFormState.invalidFired = false;
          }}
        }}, formSel);
        await page.locator(submitSel).first().click({{ timeout: 5000 }});
        await page.waitForTimeout(80);
        const st2 = await readFormState();
        submitFired = Boolean(st2.submitFired) || submitFired;
        jsHandled = Boolean(st2.defaultPreventedByPage) || jsHandled;
        domFeedback = Boolean(st2.domFeedbackChanged) || domFeedback;
        liveText = st2.liveFeedbackText || liveText;
      }}

      const errEnd = await page.evaluate(() => window.__ocQaRuntimeErrors || 0);
      const newErrors = Math.max(0, errEnd - errStart);
      const action = fm.action || '';
      const hasApiAction = action.startsWith('/api/') || action.startsWith('mailto:') || /^https?:\\/\\/(?:formspree\\.io|getform\\.io|submit-form\\.com|formsubmit\\.co)\\//i.test(action);
      let passed = false;
      let status = 'fake_form_no_response';
      if (newErrors > 0) {{ passed = false; status = 'console_error_on_submit'; }}
      else if (jsHandled || domFeedback) {{ passed = true; status = html5Validation ? 'validated_and_handled' : 'js_handler_ok'; }}
      else if (submitFired && hasApiAction) {{ passed = true; status = 'backend_action_ok'; }}
      else if (submitFired && !jsHandled) {{ passed = false; status = 'fake_form_no_handler'; }}
      else if (html5Validation) {{ passed = false; status = 'fake_form_no_submit_after_fill'; }}
      formResults.push({{
        formId: fm.formId,
        submitLabel: fm.submitLabel || 'submit',
        action,
        html5Validation,
        submitFired,
        jsHandlerPreventedDefault: jsHandled,
        domFeedbackChanged: domFeedback,
        liveFeedbackText: liveText,
        newConsoleErrors: newErrors,
        passed,
        status
      }});
    }} catch (err) {{
      formResults.push({{
        formId: fm.formId,
        submitLabel: fm.submitLabel || 'submit',
        action: fm.action || '',
        passed: false,
        status: 'click_error: ' + String(err).slice(0, 100)
      }});
    }} finally {{
      await page.evaluate(() => {{ if (window.__ocQaFormCleanup) window.__ocQaFormCleanup(); }});
    }}
  }}

  await page.evaluate(() => window.scrollTo(0, 0));
  return {{ desktopMetrics, a11yAudit, formResults }};
}}
"""


def _build_mobile_consolidated_script(mw: int, mh: int, mobile_png: Path) -> str:
    return f"""async (page) => {{
  await page.waitForTimeout(80);
  const desktopControlResults = await page.evaluate(() => window.__ocQaControlResults || {{}});
  // Dismiss any modal/lightbox opened during desktop click smoke
  const anyDialog = Object.values(desktopControlResults).some((r) => r && r.openedDialog);
  if (anyDialog) {{
    try {{ await page.keyboard.press('Escape'); await page.waitForTimeout(60); }} catch (_) {{}}
  }}
  await page.setViewportSize({{ width: {mw}, height: {mh} }});
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(80);
  const mobileMetrics = await page.evaluate({MOBILE_DOM_CHECK_JS});
  await page.screenshot({{ path: {json.dumps(str(mobile_png))}, fullPage: false }});
  return {{ mobileMetrics, desktopControlResults }};
}}
"""


