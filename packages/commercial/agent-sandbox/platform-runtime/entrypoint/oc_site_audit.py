"""oc_site_audit — offline static pre-publish audit for oc-site CLI (stdlib only)."""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import posixpath
import re
import stat
import time
from urllib.parse import unquote

# Bundle limits and skip rules mirrored from bin/oc-site.py.
MAX_FILES = 1000
MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024
MAX_TOTAL_BYTES = 100 * 1024 * 1024
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".oc-site-dev", ".vite-cache"}
STATE_FILE_NAME = ".oc-site-state.json"
SKIP_FILES = {".DS_Store", STATE_FILE_NAME, ".oc-site-dev"}
BUILD_OUTPUT_DIR_NAMES = ("dist", "build", "out", "public", ".next")

SERVER_REL = "__oc_server/api.mjs"
RESERVED_API_FILES = (
    "server/api.mjs",
    "api/index.mjs",
    "server/api.ts",
    "api/index.ts",
    "server/api.js",
    "api/index.js",
)

# Cap per-file text scan to guarantee <200ms execution and bounded memory.
MAX_SCAN_BYTES = 512 * 1024
MAX_INLINE_SVG_BYTES = 16 * 1024
MAX_SOURCE_SCAN_FILES = 200

FONT_WARN_BYTES = 512 * 1024
FONT_ERROR_BYTES = 2 * 1024 * 1024
LOCAL_FONT_EXTS = {".woff2", ".woff", ".ttf", ".otf"}
TTC_FONT_EXT = ".ttc"

HTML_EXTS = {".html", ".htm"}
CSS_EXTS = {".css"}
JS_EXTS = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"}
FRONTEND_TEXT_EXTS = HTML_EXTS | CSS_EXTS | JS_EXTS | {".json", ".txt", ".xml", ".svg", ".webmanifest"}

# High-risk groups surfaced as non-blocking stderr warnings during `oc-site publish`:
#   1) EXTERNAL_FONT_CDN / OVERSEAS_IMAGE_HOTLINK / UNSUBSETTED_TTC_FONT / BROKEN_LOCAL_FONT_REF
#   2) SECRET_LEAK / LOCALHOST_URL_LEAK
#   3) MISSING_VIEWPORT_META / PLACEHOLDER_COPY
HIGH_RISK_PUBLISH_CODES = frozenset({
    "EXTERNAL_FONT_CDN",
    "OVERSEAS_IMAGE_HOTLINK",
    "UNSUBSETTED_TTC_FONT",
    "BROKEN_LOCAL_FONT_REF",
    "SECRET_LEAK",
    "LOCALHOST_URL_LEAK",
    "MISSING_VIEWPORT_META",
    "PLACEHOLDER_COPY",
})

# Pre-compiled linear-time regexes.
HTML_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
SCRIPT_BLOCK_RE = re.compile(r"(<script\b[^>]*>)([\s\S]*?)(</script>)", re.IGNORECASE)
STYLE_BLOCK_RE = re.compile(r"(<style\b[^>]*>)([\s\S]*?)(</style>)", re.IGNORECASE)

CSS_TOKEN_RE = re.compile(
    r'"(?:\\.|[^"\\\n])*"'
    r"|'(?:\\.|[^'\\\n])*'"
    r"|/\*[\s\S]*?\*/"
)
JS_TOKEN_RE = re.compile(
    r'"(?:\\.|[^"\\\n])*"'
    r"|'(?:\\.|[^'\\\n])*'"
    r"|`(?:\\.|[^`\\])*`"
    r"|/\*[\s\S]*?\*/"
    r"|//[^\n]*"
)

FONT_CDN_RE = re.compile(
    r"\b(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net)\b",
    re.IGNORECASE,
)
OVERSEAS_IMAGE_CDN_RE = re.compile(
    r"\b(?:images\.unsplash\.com|source\.unsplash\.com|images\.pexels\.com|upload\.wikimedia\.org|image\.pollinations\.ai)\b",
    re.IGNORECASE,
)
TAILWIND_CDN_RE = re.compile(r"\bcdn\.tailwindcss\.com\b", re.IGNORECASE)

CSS_TRANSITION_ALL_RE = re.compile(
    r"(?:^|[\s;{(])transition(?:-property)?\s*:\s*all\b",
    re.IGNORECASE,
)
INLINE_STYLE_ATTR_RE = re.compile(
    r"""\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')""",
    re.IGNORECASE,
)
CLASS_ATTR_RE = re.compile(
    r"""\b(?:class|className)\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)""",
    re.IGNORECASE,
)
TW_TRANSITION_ALL_RE = re.compile(r"(?:^|[\s:])transition-all(?=$|[\s\"'`])")
JS_TRANSITION_ALL_RE = re.compile(
    r"""\btransition(?:Property)?\s*:\s*["'`]\s*all\b""",
    re.IGNORECASE,
)

ANCHOR_HREF_RE = re.compile(
    r"""<a\b[^>]{0,1024}\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')""",
    re.IGNORECASE,
)
JS_VOID_HREF_RE = re.compile(
    r"^javascript\s*:\s*(?:void\s*\(\s*0?\s*\)|;|\s*)*;?$",
    re.IGNORECASE,
)

FAKE_CONTACT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("555-01xx phone", re.compile(r"(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)?555[\s.-]01\d{2}\b")),
    ("123-456-7890 phone", re.compile(r"\b123[\s.-]456[\s.-]7890\b")),
    ("13800138000 phone", re.compile(r"\b138[\s-]?0013[\s-]?8000\b")),
    (
        "placeholder email",
        re.compile(
            r"\b[A-Za-z0-9._%+-]+@(?:example\.(?:com|org|net)|yourdomain\.com|domain\.com)\b",
            re.IGNORECASE,
        ),
    ),
)

SVG_OPEN_RE = re.compile(r"<svg(?=[\s>])", re.IGNORECASE)
SVG_CLOSE_RE = re.compile(r"</svg\s*>", re.IGNORECASE)
LUCIDE_WILDCARD_RE = re.compile(
    r"""\bimport\s*\*\s*as\s+[A-Za-z_$][\w$]*\s+from\s*["']lucide-react["']""",
)

LOCALHOST_URL_RE = re.compile(
    r"\bhttps?://(?:localhost|127\.0\.0\.1):\d+(?:/[^\s\"'<>`)]*)?",
    re.IGNORECASE,
)

VIEWPORT_META_RE = re.compile(
    r"<meta\b[^>]{0,512}\bname\s*=\s*(?:[\"']viewport[\"']|viewport\b)[^>]{0,512}>",
    re.IGNORECASE,
)
TITLE_RE = re.compile(r"<title\b[^>]{0,256}>([\s\S]*?)</title>", re.IGNORECASE)
FONT_SYNTHESIS_NONE_RE = re.compile(r"\bfont-synthesis-weight\s*:\s*none\b", re.IGNORECASE)
FONT_FACE_BLOCK_RE = re.compile(r"@font-face\s*\{([^{}]*)\}", re.IGNORECASE)
FONT_DISPLAY_OK_RE = re.compile(
    r"(?:^|[\s;])font-display\s*:\s*(?:swap|optional|fallback)\b",
    re.IGNORECASE,
)
FONT_FACE_URL_RE = re.compile(
    r"""\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']+))\s*\)""",
    re.IGNORECASE,
)

PLACEHOLDER_COPY_RE = re.compile(
    r"\b(?:lorem\s+ipsum|acme\s+corp(?:oration)?|john\s+doe|jane\s+doe)\b",
    re.IGNORECASE,
)

BLUR_PX_RE = re.compile(
    r"\bblur(?:\(\s*|-\[\s*)(\d+(?:\.\d+)?)\s*px\s*(?:\)|\])",
    re.IGNORECASE,
)
BG_CLIP_TEXT_RE = re.compile(
    r"(?:^|[\s;{(])(?:-\w+-)?background-clip\s*:\s*text\b",
    re.IGNORECASE,
)
TW_BG_CLIP_TEXT_RE = re.compile(r"\bbg-clip-text\b")
TW_TEXT_TRANSPARENT_RE = re.compile(r"\btext-transparent\b")

# High-signal secret patterns designed to avoid false positives on ordinary English prose.
SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("Anthropic API key (sk-ant-*)", re.compile(r"\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{16,}\b")),
    ("OpenAI API key (sk-proj-/sk-svcacct-*)", re.compile(r"\bsk-(?:proj|svcacct|live|test)-[A-Za-z0-9_-]{16,}\b")),
    ("Google API key (AIzaSy*)", re.compile(r"\bAIzaSy[A-Za-z0-9_-]{20,}\b")),
    ("AWS access key (AKIA*)", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("GitHub personal access token", re.compile(r"\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b")),
    ("Stripe live secret key", re.compile(r"\bsk_live_[A-Za-z0-9]{16,}\b")),
    ("Supabase secret key (sb_secret_*)", re.compile(r"\bsb_secret_[A-Za-z0-9_-]{16,}\b")),
    ("Private key PEM block", re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----")),
    ("PostgreSQL connection string", re.compile(r"\bpostgres(?:ql)?://[^\s\"'<>`()]{4,}", re.IGNORECASE)),
    (
        "service_role secret assignment",
        re.compile(
            r"""(?:SUPABASE_SERVICE_ROLE_KEY|service_role_key|serviceRoleKey)\s*[:=]\s*["']?[A-Za-z0-9_./+-]{12,}""",
            re.IGNORECASE,
        ),
    ),
    (
        "service_role token assignment",
        re.compile(
            r"""\bservice_role\b\s*[:=]\s*["']?(?:eyJ[A-Za-z0-9_.-]{10,}|sb_secret_[A-Za-z0-9_-]{12,}|[A-Za-z0-9_./+-]{20,})""",
            re.IGNORECASE,
        ),
    ),
)
JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{6,}\.([A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{6,}\b")


def _has_safe_regular_subpath(root_dir: Path, rel: str) -> bool:
    try:
        if root_dir.is_symlink() or not root_dir.is_dir():
            return False
        cur = root_dir
        parts = Path(rel).parts
        for idx, part in enumerate(parts):
            cur = cur / part
            if cur.is_symlink():
                return False
            if idx < len(parts) - 1:
                if not cur.is_dir():
                    return False
            elif not cur.is_file():
                return False
        return True
    except OSError:
        return False


def _detect_source_dir(target: Path, explicit_source_dir: str | None) -> str | None:
    if explicit_source_dir:
        return str(Path(explicit_source_dir).expanduser().resolve())
    raw_base = target if target.is_dir() else target.parent
    resolved = target.resolve()
    base = resolved if resolved.is_dir() else resolved.parent
    if base.name in BUILD_OUTPUT_DIR_NAMES and not raw_base.parent.is_symlink():
        parent = base.parent
        if not parent.is_symlink() and (
            (parent / "package.json").is_file()
            or (parent / "src").is_dir()
            or any(_has_safe_regular_subpath(parent, rel) for rel in RESERVED_API_FILES)
        ):
            return str(parent)
    if (base / "package.json").is_file() or (base / "src").is_dir():
        return str(base)
    if resolved.is_dir():
        return str(base)
    return None


def _strip_css_comments(text: str) -> str:
    return CSS_TOKEN_RE.sub(lambda m: "" if m.group(0).startswith("/*") else m.group(0), text)


def _strip_js_comments(text: str) -> str:
    return JS_TOKEN_RE.sub(lambda m: "" if m.group(0).startswith(("/*", "//")) else m.group(0), text)


def _strip_html_comments(text: str, *, strip_embedded: bool = False) -> str:
    cleaned = HTML_COMMENT_RE.sub("", text)
    if not strip_embedded:
        return cleaned
    cleaned = SCRIPT_BLOCK_RE.sub(
        lambda m: f"{m.group(1)}{_strip_js_comments(m.group(2))}{m.group(3)}",
        cleaned,
    )
    cleaned = STYLE_BLOCK_RE.sub(
        lambda m: f"{m.group(1)}{_strip_css_comments(m.group(2))}{m.group(3)}",
        cleaned,
    )
    return cleaned


def _has_service_role_jwt(text: str) -> bool:
    for match in JWT_RE.finditer(text):
        payload_b64 = match.group(1)
        pad = "=" * ((4 - len(payload_b64) % 4) % 4)
        try:
            decoded = base64.urlsafe_b64decode(payload_b64 + pad).decode("utf-8", errors="ignore")
        except (ValueError, OSError):
            continue
        if "service_role" not in decoded:
            continue
        try:
            parsed = json.loads(decoded)
            if isinstance(parsed, dict) and str(parsed.get("role", "")).lower() == "service_role":
                return True
        except ValueError:
            if '"role":"service_role"' in decoded.replace(" ", "").lower():
                return True
    return False


def _detect_secret_kinds(text: str) -> list[str]:
    kinds: list[str] = []
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(text):
            kinds.append(label)
    if _has_service_role_jwt(text):
        kinds.append("service_role JWT")
    return kinds


def _read_text_prefix(path: Path) -> str | None:
    try:
        with path.open("rb") as fh:
            raw = fh.read(MAX_SCAN_BYTES)
    except OSError:
        return None
    if b"\x00" in raw:
        return None
    return raw.decode("utf-8", errors="ignore")


def _make_finding(severity: str, code: str, file_rel: str, message: str, hint: str) -> dict:
    return {
        "severity": severity,
        "code": code,
        "file": file_rel,
        "message": message,
        "hint": hint,
    }


def _detect_transition_all(ext: str, code_text: str) -> str | None:
    if ext in CSS_EXTS:
        m = CSS_TRANSITION_ALL_RE.search(code_text)
        return m.group(0).strip() if m else None
    if ext in HTML_EXTS:
        for sb in STYLE_BLOCK_RE.finditer(code_text):
            m = CSS_TRANSITION_ALL_RE.search(sb.group(2))
            if m:
                return m.group(0).strip()
        for st in INLINE_STYLE_ATTR_RE.finditer(code_text):
            val = st.group(1) if st.group(1) is not None else st.group(2)
            m = CSS_TRANSITION_ALL_RE.search(val)
            if m:
                return m.group(0).strip()
        for cl in CLASS_ATTR_RE.finditer(code_text):
            val = cl.group(1) or cl.group(2) or cl.group(3) or ""
            if TW_TRANSITION_ALL_RE.search(val):
                return "transition-all"
        return None
    if ext in JS_EXTS:
        m = JS_TRANSITION_ALL_RE.search(code_text)
        if m:
            return m.group(0).strip()
        for cl in CLASS_ATTR_RE.finditer(code_text):
            val = cl.group(1) or cl.group(2) or cl.group(3) or ""
            if TW_TRANSITION_ALL_RE.search(val):
                return "transition-all"
    return None


def _detect_dead_link_placeholders(code_text: str) -> list[str]:
    hits: list[str] = []
    for m in ANCHOR_HREF_RE.finditer(code_text):
        raw = m.group(1) if m.group(1) is not None else m.group(2)
        href = raw.strip()
        if href == "" or href == "#" or JS_VOID_HREF_RE.fullmatch(href):
            hits.append(href if href else '""')
    return hits


def _detect_fake_contacts(code_text: str) -> list[str]:
    hits: list[str] = []
    seen: set[str] = set()
    for _, pat in FAKE_CONTACT_PATTERNS:
        for m in pat.finditer(code_text):
            val = m.group(0).strip()
            key = val.lower()
            if key not in seen:
                seen.add(key)
                hits.append(val)
                if len(hits) >= 4:
                    return hits
    return hits


def _detect_oversized_inline_svgs(code_text: str) -> tuple[int, int]:
    """Return (oversized_count, max_svg_bytes) in O(n) linear time."""
    if "<svg" not in code_text.lower():
        return 0, 0
    oversized = 0
    max_bytes = 0
    pos = 0
    length = len(code_text)
    while pos < length:
        om = SVG_OPEN_RE.search(code_text, pos)
        if not om:
            break
        start = om.start()
        depth = 1
        cursor = om.end()
        end = -1
        while depth > 0 and cursor < length:
            next_open = SVG_OPEN_RE.search(code_text, cursor)
            next_close = SVG_CLOSE_RE.search(code_text, cursor)
            if not next_close:
                break
            if next_open and next_open.start() < next_close.start():
                depth += 1
                cursor = next_open.end()
            else:
                depth -= 1
                cursor = next_close.end()
                if depth == 0:
                    end = next_close.end()
        if end == -1:
            break
        size_bytes = len(code_text[start:end].encode("utf-8", errors="ignore"))
        if size_bytes > MAX_INLINE_SVG_BYTES:
            oversized += 1
            if size_bytes > max_bytes:
                max_bytes = size_bytes
        pos = end
    return oversized, max_bytes


def _scan_source_dir_for_lucide_wildcard(
    source_dir: Path,
    target_real: Path,
    findings: list[dict],
) -> None:
    """Bounded scan of source directory for `import * as ... from 'lucide-react'`."""
    if not source_dir.is_dir() or source_dir == target_real:
        return
    skip = SKIP_DIRS | set(BUILD_OUTPUT_DIR_NAMES)
    scanned = 0
    stack: list[tuple[str, str]] = [(str(source_dir), "")]
    while stack and scanned < MAX_SOURCE_SCAN_FILES:
        cur_dir, rel_prefix = stack.pop()
        try:
            with os.scandir(cur_dir) as it:
                entries = sorted(it, key=lambda e: e.name)
        except OSError:
            continue
        subdirs: list[tuple[str, str]] = []
        for entry in entries:
            if scanned >= MAX_SOURCE_SCAN_FILES:
                break
            name = entry.name
            try:
                if entry.is_symlink():
                    continue
                is_dir = entry.is_dir(follow_symlinks=False)
            except OSError:
                continue
            if is_dir:
                if name in skip or name.startswith("."):
                    continue
                child_rel = f"{rel_prefix}/{name}" if rel_prefix else name
                subdirs.append((entry.path, child_rel))
                continue
            _, dot_ext = os.path.splitext(name)
            if dot_ext.lower() not in JS_EXTS:
                continue
            scanned += 1
            text = _read_text_prefix(Path(entry.path))
            if text is None:
                continue
            code_text = _strip_js_comments(text)
            if LUCIDE_WILDCARD_RE.search(code_text):
                rel = f"{rel_prefix}/{name}" if rel_prefix else name
                findings.append(
                    _make_finding(
                        "warn",
                        "WILDCARD_LUCIDE_IMPORT",
                        rel,
                        "Wildcard import from 'lucide-react' (`import * as ...`) bloats bundle size",
                        "Use named imports (e.g. `import { ArrowRight } from 'lucide-react'`) for tree-shaking.",
                    )
                )
        if subdirs:
            for sub in reversed(subdirs):
                stack.append(sub)


def _extract_font_face_info(ext: str, code_text: str) -> tuple[int, list[str]]:
    """Return (missing_font_display_count, local_url_refs) across @font-face blocks."""
    css_chunks: list[str] = []
    if ext in CSS_EXTS:
        if "@font-face" in code_text.lower():
            css_chunks.append(code_text)
    elif ext in HTML_EXTS:
        if "@font-face" in code_text.lower():
            for sb in STYLE_BLOCK_RE.finditer(code_text):
                body = sb.group(2)
                if "@font-face" in body.lower():
                    css_chunks.append(body)
    if not css_chunks:
        return 0, []

    missing_display = 0
    local_refs: list[str] = []
    for chunk in css_chunks:
        for block_match in FONT_FACE_BLOCK_RE.finditer(chunk):
            block_body = block_match.group(1)
            if not FONT_DISPLAY_OK_RE.search(block_body):
                missing_display += 1
            for url_match in FONT_FACE_URL_RE.finditer(block_body):
                raw_url = (url_match.group(1) or url_match.group(2) or url_match.group(3) or "").strip()
                if not raw_url:
                    continue
                lower_url = raw_url.lower()
                if lower_url.startswith(("data:", "http://", "https://", "//", "blob:")):
                    continue
                local_refs.append(raw_url)
    return missing_display, local_refs


def _resolve_local_asset_ref(source_rel: str, raw_ref: str) -> tuple[str, str]:
    """Resolve a local CSS/HTML url(...) reference to normalized site-root posix path(s)."""
    clean = raw_ref.split("#", 1)[0].split("?", 1)[0].strip().replace("\\", "/")
    if not clean:
        return "", ""
    if clean.startswith("/"):
        norm = posixpath.normpath(clean.lstrip("/"))
    else:
        base_dir = posixpath.dirname(source_rel)
        norm = posixpath.normpath(posixpath.join(base_dir, clean) if base_dir else clean)
    norm_unquoted = posixpath.normpath(unquote(norm)) if "%" in norm else norm
    return norm, norm_unquoted


def _check_broken_local_font_refs(
    font_ref_entries: list[tuple[str, list[str]]],
    published_files: set[str],
    findings: list[dict],
) -> None:
    for file_rel, raw_refs in font_ref_entries:
        broken: list[str] = []
        seen: set[str] = set()
        for raw_ref in raw_refs:
            norm, norm_unquoted = _resolve_local_asset_ref(file_rel, raw_ref)
            valid_norm = (
                bool(norm)
                and norm not in (".", "..")
                and not norm.startswith("../")
                and norm in published_files
            )
            valid_unquoted = (
                bool(norm_unquoted)
                and norm_unquoted not in (".", "..")
                and not norm_unquoted.startswith("../")
                and norm_unquoted in published_files
            )
            if not valid_norm and not valid_unquoted:
                if raw_ref not in seen:
                    seen.add(raw_ref)
                    broken.append(raw_ref)
        if broken:
            sample = ", ".join(broken[:4])
            findings.append(
                _make_finding(
                    "error",
                    "BROKEN_LOCAL_FONT_REF",
                    file_rel,
                    f"Broken local @font-face font reference(s): {sample}",
                    "Ensure every local @font-face url(...) resolves to a font file present in the publish bundle (or regenerate with `oc-site font-subset`).",
                )
            )


def _scan_frontend_file(
    rel: str,
    ext: str,
    text: str,
    is_root_index: bool,
    findings: list[dict],
    font_ref_entries: list[tuple[str, list[str]]] | None = None,
) -> None:
    # 1) Secrets (scan raw text: even dist comments are served publicly).
    secret_kinds = _detect_secret_kinds(text)
    if secret_kinds:
        findings.append(
            _make_finding(
                "error",
                "SECRET_LEAK",
                rel,
                f"Potential secret detected in frontend bundle: {', '.join(secret_kinds)}",
                "Remove secrets from frontend assets; store them via `oc-site env-set --secret` and access only inside server/api.*.",
            )
        )

    # Comment-stripped text for runtime/HTML/CSS/copy checks.
    if ext in HTML_EXTS:
        code_text = _strip_html_comments(text, strip_embedded=True)
    elif ext in CSS_EXTS:
        code_text = _strip_css_comments(text)
    elif ext in JS_EXTS:
        code_text = _strip_js_comments(text)
    else:
        code_text = text

    # 2) Overseas blocked font CDN.
    font_domains = sorted({m.group(0).lower() for m in FONT_CDN_RE.finditer(code_text)})
    if font_domains:
        findings.append(
            _make_finding(
                "error",
                "EXTERNAL_FONT_CDN",
                rel,
                f"Blocked overseas font CDN reference: {', '.join(font_domains)}",
                "Replace with self-hosted WOFF2 fonts, domestic mirrors, or system CJK/sans font stacks.",
            )
        )

    # 2b) Overseas image hotlinks (often broken or timed out in mainland China).
    if ext in (HTML_EXTS | CSS_EXTS | JS_EXTS | {".json", ".svg"}):
        hotlink_domains = sorted({m.group(0).lower() for m in OVERSEAS_IMAGE_CDN_RE.finditer(code_text)})
        if hotlink_domains:
            findings.append(
                _make_finding(
                    "error",
                    "OVERSEAS_IMAGE_HOTLINK",
                    rel,
                    f"Direct overseas image CDN hotlink detected: {', '.join(hotlink_domains)}",
                    "Download and optimize images locally inside your bundle (WebP/AVIF/JPEG) instead of hotlinking overseas image hosts.",
                )
            )

    # 3) Runtime Tailwind CDN.
    if TAILWIND_CDN_RE.search(code_text):
        findings.append(
            _make_finding(
                "warn",
                "EXTERNAL_TAILWIND_CDN",
                rel,
                "Runtime cdn.tailwindcss.com script detected",
                "Compile Tailwind CSS during build instead of loading cdn.tailwindcss.com at runtime.",
            )
        )

    # 4) Hardcoded localhost / 127.0.0.1 URLs in HTML/JS/CSS (non-comment).
    if ext in (HTML_EXTS | CSS_EXTS | JS_EXTS):
        local_match = LOCALHOST_URL_RE.search(code_text)
        if local_match:
            findings.append(
                _make_finding(
                    "warn",
                    "LOCALHOST_URL_LEAK",
                    rel,
                    f"Hardcoded local development URL found: {local_match.group(0)[:80]}",
                    "Use relative paths (e.g. /api/...) instead of hardcoded http://localhost or http://127.0.0.1 URLs.",
                )
            )

    # 5) Root index.html meta viewport & title checks.
    if is_root_index:
        html_no_comments = _strip_html_comments(text, strip_embedded=False)
        if not VIEWPORT_META_RE.search(html_no_comments):
            findings.append(
                _make_finding(
                    "warn",
                    "MISSING_VIEWPORT_META",
                    rel,
                    'Root HTML is missing <meta name="viewport">',
                    'Add <meta name="viewport" content="width=device-width, initial-scale=1.0"> inside <head>.',
                )
            )
        title_match = TITLE_RE.search(html_no_comments)
        if not title_match or not title_match.group(1).strip():
            findings.append(
                _make_finding(
                    "warn",
                    "MISSING_TITLE",
                    rel,
                    "Root HTML is missing a non-empty <title>",
                    "Add a descriptive <title> inside <head>.",
                )
            )

    # 6) CJK typography hygiene: font-synthesis-weight: none + @font-face display/ref checks.
    if ext in (CSS_EXTS | HTML_EXTS):
        if FONT_SYNTHESIS_NONE_RE.search(code_text):
            findings.append(
                _make_finding(
                    "warn",
                    "FONT_SYNTHESIS_WEIGHT_NONE",
                    rel,
                    "CSS sets font-synthesis-weight: none, which breaks bold rendering on CJK fonts",
                    "Remove font-synthesis-weight: none or use font-synthesis-weight: auto.",
                )
            )
        missing_display, local_font_refs = _extract_font_face_info(ext, code_text)
        if missing_display > 0:
            findings.append(
                _make_finding(
                    "warn",
                    "MISSING_FONT_DISPLAY_SWAP",
                    rel,
                    f"{missing_display} @font-face block(s) missing font-display: swap/optional/fallback",
                    "Add `font-display: swap;` inside every @font-face rule to prevent invisible text (FOIT) during font loading.",
                )
            )
        if local_font_refs and font_ref_entries is not None:
            font_ref_entries.append((rel, local_font_refs))

    # 7) Placeholder copy.
    placeholders = sorted({m.group(0) for m in PLACEHOLDER_COPY_RE.finditer(code_text)}, key=str.lower)
    if placeholders:
        findings.append(
            _make_finding(
                "warn",
                "PLACEHOLDER_COPY",
                rel,
                f"Placeholder copy detected: {', '.join(placeholders[:4])}",
                "Replace placeholder text (Lorem ipsum / Acme Corp / John Doe / Jane Doe) with real content.",
            )
        )

    # 7b) Performance/motion hygiene: `transition: all` / Tailwind `transition-all`.
    if ext in (CSS_EXTS | HTML_EXTS | JS_EXTS):
        tr_hit = _detect_transition_all(ext, code_text)
        if tr_hit:
            findings.append(
                _make_finding(
                    "warn",
                    "CSS_TRANSITION_ALL",
                    rel,
                    f"Broad transition rule detected ({tr_hit}), which animates unintended properties off-GPU",
                    "List exact properties (e.g. `transition: transform 180ms ease-out, opacity 180ms ease-out`) instead of `transition: all`.",
                )
            )

    # 7c) Dead anchor link placeholders (`href="#"`, `href=""`, `javascript:void(0)`).
    if ext in (HTML_EXTS | {".jsx", ".tsx"}):
        dead_hrefs = _detect_dead_link_placeholders(code_text)
        if dead_hrefs:
            sample = ", ".join(dead_hrefs[:3])
            findings.append(
                _make_finding(
                    "warn",
                    "DEAD_LINK_PLACEHOLDER",
                    rel,
                    f"{len(dead_hrefs)} dead anchor link placeholder(s) detected ({sample})",
                    "Point links to real routes or valid #section-id anchors, or use <button> for interactive actions.",
                )
            )

    # 7d) Fake phone / fake email template leaks.
    if ext in (HTML_EXTS | JS_EXTS | {".json"}):
        fake_contacts = _detect_fake_contacts(code_text)
        if fake_contacts:
            findings.append(
                _make_finding(
                    "warn",
                    "FAKE_CONTACT_PLACEHOLDER",
                    rel,
                    f"Fake template contact placeholder detected: {', '.join(fake_contacts[:4])}",
                    "Replace template phones/emails (555-01xx, 13800138000, 123-456-7890, *@example.com) with authentic or clearly branded contact details.",
                )
            )

    # 7e) Oversized inline <svg> (>16 KiB).
    if ext in (HTML_EXTS | {".jsx", ".tsx"}):
        svg_count, max_svg_bytes = _detect_oversized_inline_svgs(code_text)
        if svg_count > 0:
            findings.append(
                _make_finding(
                    "warn",
                    "OVERSIZED_INLINE_SVG",
                    rel,
                    f"Oversized inline <svg> detected ({svg_count} block(s), largest {max_svg_bytes / 1024:.1f} KiB > 16 KiB)",
                    "Replace large inline SVGs with compressed WebP/AVIF raster images or external SVG files.",
                )
            )

    # 7f) Wildcard lucide-react import (`import * as ... from 'lucide-react'`).
    if ext in (JS_EXTS | HTML_EXTS) and LUCIDE_WILDCARD_RE.search(code_text):
        findings.append(
            _make_finding(
                "warn",
                "WILDCARD_LUCIDE_IMPORT",
                rel,
                "Wildcard import from 'lucide-react' (`import * as ...`) bloats bundle size",
                "Use named imports (e.g. `import { ArrowRight } from 'lucide-react'`) for tree-shaking.",
            )
        )

    # 8) AI Slop heuristics: large blur(60px+) glow orbs or background-clip: text gradient headings.
    if ext in (CSS_EXTS | HTML_EXTS | JS_EXTS):
        slop_signals: list[str] = []
        for blur_match in BLUR_PX_RE.finditer(code_text):
            try:
                if float(blur_match.group(1)) >= 60.0:
                    slop_signals.append(f"large blur ({blur_match.group(1)}px)")
                    break
            except ValueError:
                pass
        if BG_CLIP_TEXT_RE.search(code_text) or (
            TW_BG_CLIP_TEXT_RE.search(code_text) and TW_TEXT_TRANSPARENT_RE.search(code_text)
        ):
            slop_signals.append("background-clip: text gradient")
        if slop_signals:
            findings.append(
                _make_finding(
                    "info",
                    "AI_SLOP_GLOW_OR_GRADIENT_TEXT",
                    rel,
                    f"Potential generic AI visual trope detected: {', '.join(slop_signals)}",
                    "Prefer deliberate typography, solid contrast, and restrained surfaces over heavy glow orbs or gradient text.",
                )
            )


def _build_report(
    target_str: str,
    source_dir: str | None,
    started: float,
    file_count: int,
    total_bytes: int,
    max_file_bytes: int,
    findings: list[dict],
) -> dict:
    counts = {"error": 0, "warn": 0, "info": 0}
    for f in findings:
        sev = f.get("severity")
        if sev in counts:
            counts[sev] += 1
    duration_ms = int(round((time.perf_counter() - started) * 1000))
    return {
        "ok": counts["error"] == 0,
        "target": target_str,
        "sourceDir": source_dir,
        "durationMs": duration_ms,
        "stats": {
            "fileCount": file_count,
            "totalBytes": total_bytes,
            "maxFileBytes": max_file_bytes,
        },
        "counts": counts,
        "findings": findings,
    }


def audit_site_target(
    target_path: str,
    api_path: str | None = None,
    no_api: bool = False,
    source_dir: str | None = None,
) -> dict:
    started = time.perf_counter()
    findings: list[dict] = []
    file_count = 0
    total_bytes = 0
    max_file_bytes = 0

    raw_target = Path(target_path).expanduser()
    if not raw_target.exists():
        findings.append(
            _make_finding(
                "error",
                "TARGET_NOT_FOUND",
                str(raw_target),
                f"Target path does not exist: {raw_target}",
                "Pass a valid site build directory (e.g. ./dist) or single .html file.",
            )
        )
        return _build_report(str(raw_target), None, started, 0, 0, 0, findings)

    if raw_target.is_symlink():
        findings.append(
            _make_finding(
                "error",
                "INVALID_TARGET",
                str(raw_target),
                f"Target path cannot be a symlink: {raw_target}",
                "Pass a regular directory or regular .html file path.",
            )
        )
        return _build_report(str(raw_target), None, started, 0, 0, 0, findings)

    target_real = raw_target.resolve()
    detected_source_dir = _detect_source_dir(raw_target, source_dir)

    if no_api and api_path:
        findings.append(
            _make_finding(
                "error",
                "INVALID_INPUT",
                ".",
                "--api and --no-api cannot be combined",
                "Pass either --api or --no-api, not both.",
            )
        )

    explicit_api_real: Path | None = None
    if api_path and not no_api:
        api_p = Path(api_path).expanduser()
        if not api_p.exists() or api_p.is_symlink() or not api_p.is_file():
            findings.append(
                _make_finding(
                    "error",
                    "INVALID_API_PATH",
                    str(api_p),
                    f"API handler must be an existing regular file: {api_p}",
                    "Pass a valid non-symlink .mjs/.ts/.js API handler file.",
                )
            )
        else:
            explicit_api_real = api_p.resolve()
            try:
                api_size = explicit_api_real.stat().st_size
            except OSError:
                api_size = 0
            file_count += 1
            total_bytes += api_size
            if api_size > max_file_bytes:
                max_file_bytes = api_size
            if api_size > MAX_SINGLE_FILE_BYTES:
                findings.append(
                    _make_finding(
                        "error",
                        "SINGLE_FILE_TOO_LARGE",
                        api_p.name,
                        f"API handler exceeds 25 MiB single-file limit ({api_size / (1024 * 1024):.2f} MiB)",
                        "Reduce API handler bundle size below 25 MiB.",
                    )
                )

    has_index_html = False
    published_files: set[str] = set()
    font_ref_entries: list[tuple[str, list[str]]] = []

    if raw_target.is_file():
        ext = raw_target.suffix.lower()
        if ext not in HTML_EXTS:
            findings.append(
                _make_finding(
                    "error",
                    "INVALID_TARGET",
                    raw_target.name,
                    "Single-file site requires an .html or .htm file",
                    "Provide an .html/.htm file or a directory containing index.html.",
                )
            )
            return _build_report(str(target_real), detected_source_dir, started, file_count, total_bytes, max_file_bytes, findings)
        has_index_html = True
        published_files.add("index.html")
        try:
            size = target_real.stat().st_size
        except OSError:
            size = 0
        file_count += 1
        total_bytes += size
        if size > max_file_bytes:
            max_file_bytes = size
        if size > MAX_SINGLE_FILE_BYTES:
            findings.append(
                _make_finding(
                    "error",
                    "SINGLE_FILE_TOO_LARGE",
                    raw_target.name,
                    f"File exceeds 25 MiB single-file limit ({size / (1024 * 1024):.2f} MiB)",
                    "Reduce HTML file size below 25 MiB (avoid huge inline base64 assets).",
                )
            )
        text = _read_text_prefix(target_real)
        if text is not None:
            _scan_frontend_file(raw_target.name, ext, text, True, findings, font_ref_entries)
        _check_broken_local_font_refs(font_ref_entries, published_files, findings)
    elif raw_target.is_dir():
        reserved_api_set = {SERVER_REL, *RESERVED_API_FILES}
        explicit_api_str = str(explicit_api_real) if explicit_api_real is not None else None
        stack: list[tuple[str, str]] = [(str(target_real), "")]
        while stack:
            cur_dir, rel_prefix = stack.pop()
            try:
                with os.scandir(cur_dir) as it:
                    entries = sorted(it, key=lambda e: e.name)
            except OSError:
                continue

            subdirs: list[tuple[str, str]] = []
            for entry in entries:
                name = entry.name
                try:
                    if entry.is_symlink():
                        continue
                    is_dir = entry.is_dir(follow_symlinks=False)
                except OSError:
                    continue

                if is_dir:
                    if name in SKIP_DIRS:
                        continue
                    child_rel = f"{rel_prefix}/{name}" if rel_prefix else name
                    subdirs.append((entry.path, child_rel))
                    continue

                if name in SKIP_FILES or name == ".env" or name.startswith(".env."):
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if not stat.S_ISREG(st.st_mode):
                    continue
                if explicit_api_str is not None and entry.path == explicit_api_str:
                    continue

                rel = f"{rel_prefix}/{name}" if rel_prefix else name
                is_server_api = rel in reserved_api_set
                if is_server_api and no_api:
                    continue

                size = st.st_size
                file_count += 1
                total_bytes += size
                if size > max_file_bytes:
                    max_file_bytes = size

                if size > MAX_SINGLE_FILE_BYTES:
                    findings.append(
                        _make_finding(
                            "error",
                            "SINGLE_FILE_TOO_LARGE",
                            rel,
                            f"File exceeds 25 MiB single-file limit ({size / (1024 * 1024):.2f} MiB)",
                            "Compress large assets or split bundles so every file stays under 25 MiB.",
                        )
                    )

                if is_server_api:
                    continue

                published_files.add(rel)

                if rel == "index.html":
                    has_index_html = True

                _, dot_ext = os.path.splitext(name)
                ext = dot_ext.lower()
                if ext == TTC_FONT_EXT:
                    findings.append(
                        _make_finding(
                            "error",
                            "UNSUBSETTED_TTC_FONT",
                            rel,
                            f"Unsubsetted TrueType font collection (.ttc) detected ({size / (1024 * 1024):.2f} MiB)",
                            "Subset Chinese/CJK fonts into compact .woff2 files with `oc-site font-subset` instead of shipping raw .ttc collections.",
                        )
                    )
                elif ext in LOCAL_FONT_EXTS:
                    if size > FONT_ERROR_BYTES:
                        findings.append(
                            _make_finding(
                                "error",
                                "OVERSIZED_LOCAL_FONT",
                                rel,
                                f"Local font file exceeds 2 MiB limit ({size / (1024 * 1024):.2f} MiB); likely an unsubsetted CJK font",
                                "Run `oc-site font-subset` to subset CJK fonts into compact .woff2 files (<= 350 KiB recommended).",
                            )
                        )
                    elif size > FONT_WARN_BYTES:
                        findings.append(
                            _make_finding(
                                "warn",
                                "OVERSIZED_LOCAL_FONT",
                                rel,
                                f"Local font file exceeds 512 KiB budget ({size / 1024:.1f} KiB)",
                                "Run `oc-site font-subset` to keep local subset fonts compact (<= 350 KiB recommended).",
                            )
                        )
                elif ext in FRONTEND_TEXT_EXTS:
                    text = _read_text_prefix(Path(entry.path))
                    if text is not None:
                        _scan_frontend_file(rel, ext, text, rel == "index.html", findings, font_ref_entries)

            if subdirs:
                for sub in reversed(subdirs):
                    stack.append(sub)

        _check_broken_local_font_refs(font_ref_entries, published_files, findings)

        if not has_index_html:
            findings.append(
                _make_finding(
                    "error",
                    "MISSING_INDEX_HTML",
                    "index.html",
                    "Site root is missing index.html",
                    "Ensure your build output directory contains a root index.html before publishing.",
                )
            )
    else:
        findings.append(
            _make_finding(
                "error",
                "INVALID_TARGET",
                str(raw_target),
                f"Unsupported target path type: {raw_target}",
                "Pass a directory containing index.html or a single .html file.",
            )
        )
        return _build_report(str(target_real), detected_source_dir, started, file_count, total_bytes, max_file_bytes, findings)

    # Bundle-wide hard limits.
    if file_count > MAX_FILES:
        findings.append(
            _make_finding(
                "error",
                "FILE_COUNT_EXCEEDED",
                ".",
                f"Publishable file count ({file_count}) exceeds {MAX_FILES} file limit",
                "Bundle assets, prune unused files, or remove generated source maps/caches.",
            )
        )
    if total_bytes > MAX_TOTAL_BYTES:
        findings.append(
            _make_finding(
                "error",
                "TOTAL_SIZE_TOO_LARGE",
                ".",
                f"Total site size ({total_bytes / (1024 * 1024):.2f} MiB) exceeds 100 MiB bundle limit",
                "Compress images/media (WebP/AVIF) and remove unused build artifacts.",
            )
        )

    # Scan inferred sourceDir for wildcard lucide-react imports (when auditing a build output like ./dist).
    if detected_source_dir:
        src_p = Path(detected_source_dir)
        _scan_source_dir_for_lucide_wildcard(src_p, target_real, findings)
        # Gentle DESIGN.md reminder when sourceDir is detected (info only, never error/warn).
        if src_p.is_dir() and not (src_p / "DESIGN.md").is_file():
            findings.append(
                _make_finding(
                    "info",
                    "MISSING_DESIGN_MD",
                    "DESIGN.md",
                    f"No DESIGN.md found in inferred sourceDir ({detected_source_dir})",
                    "Consider recording your color palette, typography, and layout decisions in DESIGN.md.",
                )
            )

    return _build_report(
        str(target_real),
        detected_source_dir,
        started,
        file_count,
        total_bytes,
        max_file_bytes,
        findings,
    )


def collect_publish_high_risk_warnings(
    target_path: str,
    api_path: str | None = None,
    no_api: bool = False,
    source_dir: str | None = None,
) -> list[dict]:
    report = audit_site_target(
        target_path,
        api_path=api_path,
        no_api=no_api,
        source_dir=source_dir,
    )
    return [f for f in report.get("findings", []) if f.get("code") in HIGH_RISK_PUBLISH_CODES]


def run_audit_command(ns) -> int:
    report = audit_site_target(
        getattr(ns, "path", "."),
        api_path=getattr(ns, "api", None),
        no_api=bool(getattr(ns, "no_api", False)),
        source_dir=getattr(ns, "source_dir", None),
    )
    counts = report["counts"]
    strict = bool(getattr(ns, "strict", False))
    passed = counts["error"] == 0 and (not strict or counts["warn"] == 0)
    report["ok"] = passed
    print(json.dumps(report, ensure_ascii=False))
    return 0 if passed else 1
