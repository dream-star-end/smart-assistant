#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
subset_cn_font.py — 本地精品中文字体子集化、SIL OFL 1.1 合规重命名与幂等注入引擎。

特性：
  - 零外网、零额外装包立即可用：内置系统 Noto Serif/Sans CJK SC (subfontIndex=2) 母版，
    并自动发现 OC_SITE_FONTS_DIR / /opt/oc-site-fonts/ 下的霞鹜文楷 (wenkai) 与得意黑 (smiley)。
  - 三级 WOFF2 压缩管线：python brotli/brotlicffi -> Node 22 zlib.brotliCompressSync -> WOFF1 (zlib)。
  - SIL OFL 1.1 硬合规：重写 name 表（1/2/3/4/6/16/17）与 CFF 字体名，彻底剥离保留字体名
    （Noto / Source Han）与 DSIG 数字签名表，并在输出目录写出 LICENSE-FONTS.txt。
  - 新建站 & 改造已有站双模式：智能扫描 HTML / Vite+React 源码 / 单 HTML 文件，支持
    --scope auto|headings|all，幂等注入 <!-- oc-cn-font:start -->...<!-- oc-cn-font:end -->。

用法：
  python3 subset_cn_font.py list [--json]
  python3 subset_cn_font.py build <target_dir> [--preset auto|serif-sc|sans-sc|wenkai|smiley] ...
  python3 subset_cn_font.py <target_dir> [build 选项...]
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import types
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

# ---------------------------------------------------------------------------
# Preset registry & constants
# ---------------------------------------------------------------------------

DEFAULT_SYSTEM_NOTO_DIR = Path("/usr/share/fonts/opentype/noto")
DEFAULT_EXTRA_FONTS_DIR = Path("/opt/oc-site-fonts")

AUTO_ALL_CJK_THRESHOLD = 1200
MAX_SCAN_FILE_BYTES = 5 * 1024 * 1024  # 5 MiB guard against vendor bundles

SKIP_DIRS: Set[str] = {
    "node_modules",
    ".git",
    ".oc-site-dev",
    ".vite-cache",
    "__pycache__",
    ".next",
    ".nuxt",
    ".cache",
    ".turbo",
    ".svelte-kit",
    ".venv",
    "venv",
    "fonts",
}

SKIP_FILENAMES: Set[str] = {
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "LICENSE-FONTS.txt",
    "fonts.css",
}

SCAN_EXTS: Set[str] = {
    ".html",
    ".htm",
    ".ejs",
    ".njk",
    ".hbs",
    ".tsx",
    ".ts",
    ".jsx",
    ".js",
    ".mjs",
    ".vue",
    ".svelte",
    ".json",
    ".md",
    ".mdx",
    ".txt",
    ".css",
    ".scss",
}

WEIGHT_ALIASES: Dict[str, str] = {
    "regular": "regular",
    "normal": "regular",
    "400": "regular",
    "book": "regular",
    "medium": "regular",
    "500": "regular",
    "bold": "bold",
    "semibold": "bold",
    "600": "bold",
    "700": "bold",
    "800": "bold",
}

WEIGHT_TO_CSS: Dict[str, Tuple[int, str]] = {
    "regular": (400, "Regular"),
    "bold": (700, "Bold"),
}

PRESET_DEFS: Dict[str, Dict[str, Any]] = {
    "serif-sc": {
        "id": "serif-sc",
        "label": "出版宋体 SC（基于思源宋体 / Noto Serif CJK SC）",
        "familyName": "OCDisplaySerifSC",
        "fileSlug": "oc-serif-sc",
        "role": "display",
        "fontStyle": "normal",
        "license": "SIL OFL 1.1",
        "upstreamName": "Noto Serif CJK SC (Source Han Serif SC)",
        "copyrightHolder": "Adobe Systems Incorporated / Google LLC",
        "fallbackPreset": "sans-sc",
        "candidates": {
            "regular": [
                ("NotoSerifCJK-Regular.ttc", 2),
                ("NotoSerifCJKsc-Regular.otf", None),
                ("SourceHanSerifSC-Regular.otf", None),
            ],
            "bold": [
                ("NotoSerifCJK-Bold.ttc", 2),
                ("NotoSerifCJKsc-Bold.otf", None),
                ("SourceHanSerifSC-Bold.otf", None),
            ],
        },
        "systemFallback": {
            "regular": (DEFAULT_SYSTEM_NOTO_DIR / "NotoSerifCJK-Regular.ttc", 2),
            "bold": (DEFAULT_SYSTEM_NOTO_DIR / "NotoSerifCJK-Bold.ttc", 2),
        },
    },
    "sans-sc": {
        "id": "sans-sc",
        "label": "现代黑体 SC（基于思源黑体 / Noto Sans CJK SC）",
        "familyName": "OCDisplaySansSC",
        "fileSlug": "oc-sans-sc",
        "role": "sans",
        "fontStyle": "normal",
        "license": "SIL OFL 1.1",
        "upstreamName": "Noto Sans CJK SC (Source Han Sans SC)",
        "copyrightHolder": "Adobe Systems Incorporated / Google LLC",
        "fallbackPreset": "serif-sc",
        "candidates": {
            "regular": [
                ("NotoSansCJK-Regular.ttc", 2),
                ("NotoSansCJKsc-Regular.otf", None),
                ("SourceHanSansSC-Regular.otf", None),
            ],
            "bold": [
                ("NotoSansCJK-Bold.ttc", 2),
                ("NotoSansCJKsc-Bold.otf", None),
                ("SourceHanSansSC-Bold.otf", None),
            ],
        },
        "systemFallback": {
            "regular": (DEFAULT_SYSTEM_NOTO_DIR / "NotoSansCJK-Regular.ttc", 2),
            "bold": (DEFAULT_SYSTEM_NOTO_DIR / "NotoSansCJK-Bold.ttc", 2),
        },
    },
    "wenkai": {
        "id": "wenkai",
        "label": "霞鹜文楷 SC（温润人文楷书，需镜像预置母版）",
        "familyName": "OCWenKaiSC",
        "fileSlug": "oc-wenkai-sc",
        "role": "display",
        "fontStyle": "normal",
        "license": "SIL OFL 1.1",
        "upstreamName": "LXGW WenKai (霞鹜文楷)",
        "copyrightHolder": "LXGW / FONTWORKS Inc.",
        "fallbackPreset": "serif-sc",
        "candidates": {
            "regular": [
                ("LxgwWenKai-Regular.ttf", None),
                ("LXGWWenKai-Regular.ttf", None),
                ("LxgwWenKaiLite-Regular.ttf", None),
            ],
            "bold": [
                ("LxgwWenKai-Bold.ttf", None),
                ("LXGWWenKai-Bold.ttf", None),
                ("LxgwWenKai-Medium.ttf", None),
                ("LxgwWenKaiLite-Bold.ttf", None),
            ],
        },
        "systemFallback": {},
    },
    "smiley": {
        "id": "smiley",
        "label": "得意黑展示体 SC（窄体斜切海报标题，需镜像预置母版）",
        "familyName": "OCSmileyDisplaySC",
        "fileSlug": "oc-smiley-sc",
        "role": "display",
        "fontStyle": "normal",
        "license": "SIL OFL 1.1",
        "upstreamName": "Smiley Sans (得意黑)",
        "copyrightHolder": "atelierAnchor",
        "fallbackPreset": "serif-sc",
        "candidates": {
            "regular": [
                ("SmileySans-Oblique.ttf", None),
                ("SmileySans-Oblique.otf", None),
            ],
            "bold": [
                ("SmileySans-Oblique.ttf", None),
                ("SmileySans-Oblique.otf", None),
            ],
        },
        "systemFallback": {},
    },
}

PRESET_ORDER = ("serif-sc", "sans-sc", "wenkai", "smiley")

RESERVED_NAME_RE = re.compile(
    r"(noto|source\s*han|lxgw|wenkai|smiley\s*sans)",
    re.IGNORECASE,
)

# Standard fallback stacks (never use font-synthesis-weight: none!)
SYSTEM_SERIF_FALLBACK = (
    'Georgia, "Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", "SimSun", serif'
)
SYSTEM_SANS_FALLBACK = (
    '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", '
    '"HarmonyOS Sans SC", "MiSans", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif'
)

INJECT_START = "<!-- oc-cn-font:start -->"
INJECT_END = "<!-- oc-cn-font:end -->"
INJECT_BLOCK_RE = re.compile(
    r"<!--\s*oc-cn-font:start\s*-->[\s\S]*?<!--\s*oc-cn-font:end\s*-->"
)

# ---------------------------------------------------------------------------
# WOFF2 3-tier compression backend (python brotli -> Node zlib -> WOFF1)
# ---------------------------------------------------------------------------

_NODE_COMPRESS_JS = (
    "const z=require('zlib'),c=z.constants,chunks=[];"
    "process.stdin.on('data',d=>chunks.push(d));"
    "process.stdin.on('end',()=>{"
    "const buf=Buffer.concat(chunks);"
    "const mode=Number(process.argv[1]||0);"
    "const qual=Number(process.argv[2]||11);"
    "const out=z.brotliCompressSync(buf,{params:{"
    "[c.BROTLI_PARAM_MODE]:mode,[c.BROTLI_PARAM_QUALITY]:qual}});"
    "process.stdout.write(out);});"
)

_NODE_DECOMPRESS_JS = (
    "const z=require('zlib'),chunks=[];"
    "process.stdin.on('data',d=>chunks.push(d));"
    "process.stdin.on('end',()=>{"
    "process.stdout.write(z.brotliDecompressSync(Buffer.concat(chunks)));});"
)

_CACHED_BACKEND: Optional[Tuple[str, str]] = None


def _build_node_brotli_module(node_bin: str) -> types.ModuleType:
    """Create a minimal brotli-compatible module backed by Node's built-in zlib."""
    mod = types.ModuleType("brotli")
    mod.MODE_GENERIC = 0  # type: ignore[attr-defined]
    mod.MODE_TEXT = 1  # type: ignore[attr-defined]
    mod.MODE_FONT = 2  # type: ignore[attr-defined]

    def compress(
        data: bytes,
        mode: int = 0,
        quality: int = 11,
        lgwin: int = 22,
        lgblock: int = 0,
    ) -> bytes:
        del lgwin, lgblock
        res = subprocess.run(
            [node_bin, "-e", _NODE_COMPRESS_JS, str(int(mode)), str(int(quality))],
            input=bytes(data),
            capture_output=True,
            check=True,
        )
        return res.stdout

    def decompress(data: bytes) -> bytes:
        res = subprocess.run(
            [node_bin, "-e", _NODE_DECOMPRESS_JS],
            input=bytes(data),
            capture_output=True,
            check=True,
        )
        return res.stdout

    mod.compress = compress  # type: ignore[attr-defined]
    mod.decompress = decompress  # type: ignore[attr-defined]
    return mod


def ensure_brotli_backend() -> Tuple[str, str]:
    """
    Configure the best available webfont compression backend for fontTools.

    Returns:
      (format_name, backend_name)
      e.g. ("woff2", "python-brotli"), ("woff2", "python-brotlicffi"),
           ("woff2", "node-zlib-brotli"), or ("woff", "woff-zlib").
    """
    global _CACHED_BACKEND
    if _CACHED_BACKEND is not None:
        return _CACHED_BACKEND

    # Tier 1: native python brotli or brotlicffi
    for pkg_name, label in (("brotli", "python-brotli"), ("brotlicffi", "python-brotlicffi")):
        try:
            mod = __import__(pkg_name)
            if hasattr(mod, "compress") and hasattr(mod, "decompress"):
                _attach_woff2_brotli(mod)
                _CACHED_BACKEND = ("woff2", label)
                return _CACHED_BACKEND
        except ImportError:
            continue

    # Tier 2: Node.js built-in zlib brotli shim
    node_bin = shutil.which("node")
    if node_bin:
        try:
            probe = subprocess.run(
                [node_bin, "-e", "const z=require('zlib');if(!z.brotliCompressSync)process.exit(1);"],
                capture_output=True,
                timeout=5,
            )
            if probe.returncode == 0:
                shim = _build_node_brotli_module(node_bin)
                sys.modules["brotli"] = shim
                _attach_woff2_brotli(shim)
                _CACHED_BACKEND = ("woff2", "node-zlib-brotli")
                return _CACHED_BACKEND
        except Exception:
            pass

    # Tier 3: graceful fallback to WOFF1 (stdlib zlib)
    _CACHED_BACKEND = ("woff", "woff-zlib")
    return _CACHED_BACKEND


def _attach_woff2_brotli(mod: Any) -> None:
    try:
        from fontTools.ttLib import woff2  # type: ignore

        woff2.brotli = mod
        woff2.haveBrotli = True
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Master font discovery
# ---------------------------------------------------------------------------


def get_custom_font_dirs() -> List[Path]:
    dirs: List[Path] = []
    env_dir = os.environ.get("OC_SITE_FONTS_DIR", "").strip()
    if env_dir:
        for part in env_dir.split(os.pathsep):
            p = Path(part.strip())
            if p and p not in dirs:
                dirs.append(p)
    if DEFAULT_EXTRA_FONTS_DIR not in dirs:
        dirs.append(DEFAULT_EXTRA_FONTS_DIR)
    return dirs


def _find_in_dir(directory: Path, filename: str) -> Optional[Path]:
    direct = directory / filename
    if direct.is_file():
        return direct
    if not directory.is_dir():
        return None
    target_lower = filename.lower()
    try:
        for entry in directory.iterdir():
            if entry.is_file() and entry.name.lower() == target_lower:
                return entry
    except OSError:
        return None
    return None


def resolve_preset_masters(preset_id: str) -> Dict[str, Dict[str, Any]]:
    """Locate available master font files for each weight of a preset."""
    spec = PRESET_DEFS[preset_id]
    search_dirs = get_custom_font_dirs()
    resolved: Dict[str, Dict[str, Any]] = {}

    for weight in ("regular", "bold"):
        found_path: Optional[Path] = None
        found_idx: Optional[int] = None

        # 1. Search OC_SITE_FONTS_DIR and /opt/oc-site-fonts/
        for directory in search_dirs:
            for fname, sub_idx in spec["candidates"].get(weight, []):
                candidate = _find_in_dir(directory, fname)
                if candidate is not None:
                    found_path = candidate
                    found_idx = sub_idx
                    break
            if found_path is not None:
                break

        # 2. Search system fallback path (e.g. /usr/share/fonts/opentype/noto/)
        if found_path is None:
            sys_entry = spec.get("systemFallback", {}).get(weight)
            if sys_entry is not None:
                sys_path, sub_idx = sys_entry
                if Path(sys_path).is_file():
                    found_path = Path(sys_path)
                    found_idx = sub_idx

        if found_path is not None:
            resolved[weight] = {
                "path": str(found_path),
                "exists": True,
                "subfontIndex": found_idx,
                "sizeBytes": found_path.stat().st_size,
            }
        else:
            expected_names = [fn for fn, _ in spec["candidates"].get(weight, [])]
            resolved[weight] = {
                "path": str(DEFAULT_EXTRA_FONTS_DIR / expected_names[0]) if expected_names else None,
                "exists": False,
                "subfontIndex": None,
                "sizeBytes": 0,
            }

    return resolved


def list_presets_info() -> Dict[str, Any]:
    preferred_fmt, backend = ensure_brotli_backend()
    supported_formats = ["woff2", "woff"] if preferred_fmt == "woff2" else ["woff"]
    custom_dirs = get_custom_font_dirs()

    presets_out: List[Dict[str, Any]] = []
    for pid in PRESET_ORDER:
        spec = PRESET_DEFS[pid]
        weights = resolve_preset_masters(pid)
        available = any(w["exists"] for w in weights.values())
        status = "available" if available else "missing_master_fallback_ready"
        presets_out.append(
            {
                "id": pid,
                "preset": pid,
                "label": spec["label"],
                "familyName": spec["familyName"],
                "role": spec["role"],
                "license": spec["license"],
                "upstreamName": spec["upstreamName"],
                "status": status,
                "available": available,
                "fallbackPreset": spec["fallbackPreset"],
                "supportedFormats": supported_formats,
                "weights": weights,
            }
        )

    return {
        "ok": True,
        "preferredFormat": preferred_fmt,
        "supportedFormats": supported_formats,
        "compressionBackend": backend,
        "fontsDirs": [str(d) for d in custom_dirs] + [str(DEFAULT_SYSTEM_NOTO_DIR)],
        "presets": presets_out,
    }


def choose_auto_preset(target_dir: Path) -> str:
    """Infer best available preset for --preset auto (honoring DESIGN.md hints when available)."""
    design_md = target_dir / "DESIGN.md" if target_dir.is_dir() else target_dir.parent / "DESIGN.md"
    hint_text = ""
    if design_md.is_file():
        try:
            hint_text = design_md.read_text(encoding="utf-8", errors="ignore").lower()
        except OSError:
            hint_text = ""

    def is_avail(pid: str) -> bool:
        return any(w["exists"] for w in resolve_preset_masters(pid).values())

    if hint_text:
        if ("wenkai" in hint_text or "霞鹜文楷" in hint_text) and is_avail("wenkai"):
            return "wenkai"
        if ("smiley" in hint_text or "得意黑" in hint_text) and is_avail("smiley"):
            return "smiley"
        sans_signals = ("sans-sc", "swiss-precision", "gallery-minimal", "instrument-mono", "tactile-utility")
        serif_signals = ("serif-sc", "editorial-serif", "editorial", "craft-humanist")
        if any(s in hint_text for s in sans_signals) and not any(s in hint_text for s in serif_signals):
            if is_avail("sans-sc"):
                return "sans-sc"

    if is_avail("serif-sc"):
        return "serif-sc"
    if is_avail("sans-sc"):
        return "sans-sc"
    for pid in PRESET_ORDER:
        if is_avail(pid):
            return pid
    return "serif-sc"


def detect_ttc_sc_index(font_path: Path) -> int:
    """Detect Simplified Chinese subfont index in a TTC collection."""
    from fontTools.ttLib import TTCollection  # type: ignore

    ttc = TTCollection(str(font_path))
    for idx, font in enumerate(ttc.fonts):
        name_tbl = font["name"]
        joined = " ".join(
            str(name_tbl.getDebugName(nid) or "") for nid in (1, 4, 6)
        ).lower()
        if " sc" in joined or "cjksc" in joined or "hans" in joined:
            return idx
    return 0


# ---------------------------------------------------------------------------
# Text scanning & CJK extraction (New Site & Retrofit Dual-Mode)
# ---------------------------------------------------------------------------


def is_cjk_char(ch: str) -> bool:
    cp = ord(ch)
    return (
        0x4E00 <= cp <= 0x9FFF
        or 0x3400 <= cp <= 0x4DBF
        or 0xF900 <= cp <= 0xFAFF
        or 0x20000 <= cp <= 0x2A6DF
    )


_URL_RE = re.compile(r"https?://[^\s\"'<>()]+", re.IGNORECASE)
_HTML_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
_BLOCK_COMMENT_RE = re.compile(r"/\*[\s\S]*?\*/")
_LINE_COMMENT_RE = re.compile(r"(^|[\s;,{(\[])//[^\n]*")
_STYLE_BLOCK_RE = re.compile(r"<style\b[^>]*>[\s\S]*?</style>", re.IGNORECASE)
_ATTR_VISIBLE_RE = re.compile(
    r'\b(?:alt|title|placeholder|aria-label|data-label|data-title)\s*=\s*(?:"([^"]*)"|\'([^\']*)\')',
    re.IGNORECASE,
)
_TAG_RE = re.compile(r"<[^>]+>")

_HEADING_TAG_RE = re.compile(
    r"<(title|h[1-6]|header|nav|button|label|th|figcaption|strong)\b[^>]*>([\s\S]*?)</\1>",
    re.IGNORECASE,
)
_HERO_CLASS_RE = re.compile(
    r"<([a-z][a-z0-9-]*)\b[^>]*(?:class|className)\s*=\s*[\"\'][^\"\']*"
    r"(?:hero|display|heading|title|brand|logo|serif|eyebrow|badge|tagline|subtitle|cta)"
    r"[^\"\']*[\"\'][^>]*>([\s\S]*?)</\1>",
    re.IGNORECASE,
)
_JS_HEADING_PROP_RE = re.compile(
    r"(?:['\"])?(?:title|heading|subtitle|name|brand|tagline|eyebrow|label|cta|badge|"
    r"heroTitle|sectionTitle|siteTitle|headline|slogan)(?:['\"])?\s*:\s*"
    r"(?:\"([^\"\\]*(?:\\.[^\"\\]*)*)\"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`)",
    re.IGNORECASE,
)
_MD_HEADING_RE = re.compile(r"^\s*#{1,6}\s+(.+)$", re.MULTILINE)


def _strip_comments_and_urls(raw: str, ext: str) -> str:
    text = _URL_RE.sub(" ", raw)
    text = _HTML_COMMENT_RE.sub(" ", text)
    if ext in (".css", ".scss", ".js", ".mjs", ".ts", ".tsx", ".jsx", ".vue", ".svelte", ".html", ".htm"):
        text = _BLOCK_COMMENT_RE.sub(" ", text)
    if ext in (".js", ".mjs", ".ts", ".tsx", ".jsx", ".vue", ".svelte", ".html", ".htm"):
        text = _LINE_COMMENT_RE.sub(r"\1", text)
    return text


def _extract_cjk_from_text(text: str) -> Set[str]:
    return {ch for ch in text if is_cjk_char(ch)}


def _extract_file_chars(path: Path) -> Tuple[Set[str], Set[str]]:
    """Return (all_cjk, heading_cjk) extracted from a single file."""
    ext = path.suffix.lower()
    try:
        if path.stat().st_size > MAX_SCAN_FILE_BYTES:
            return set(), set()
        raw = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return set(), set()

    cleaned = _strip_comments_and_urls(raw, ext)

    # Extract heading-scoped CJK
    heading_chunks: List[str] = []
    if ext in (".html", ".htm", ".ejs", ".njk", ".hbs", ".tsx", ".jsx", ".vue", ".svelte"):
        for m in _HEADING_TAG_RE.finditer(cleaned):
            heading_chunks.append(_TAG_RE.sub(" ", m.group(2)))
        for m in _HERO_CLASS_RE.finditer(cleaned):
            heading_chunks.append(_TAG_RE.sub(" ", m.group(2)))
    if ext in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".json", ".html", ".htm", ".vue", ".svelte"):
        for m in _JS_HEADING_PROP_RE.finditer(cleaned):
            val = m.group(1) or m.group(2) or m.group(3) or ""
            heading_chunks.append(val)
    if ext in (".md", ".mdx"):
        for m in _MD_HEADING_RE.finditer(cleaned):
            heading_chunks.append(m.group(1))

    heading_cjk = _extract_cjk_from_text("\n".join(heading_chunks))

    # Extract all CJK (strip <style> blocks and HTML tags, but keep visible attribute text)
    all_source = cleaned
    if ext in (".html", ".htm", ".ejs", ".njk", ".hbs", ".vue", ".svelte"):
        attrs: List[str] = []
        for m in _ATTR_VISIBLE_RE.finditer(all_source):
            attrs.append(m.group(1) or m.group(2) or "")
        all_source = _STYLE_BLOCK_RE.sub(" ", all_source)
        all_source = _TAG_RE.sub(" ", all_source) + "\n" + "\n".join(attrs)
    elif ext in (".tsx", ".jsx"):
        attrs = []
        for m in _ATTR_VISIBLE_RE.finditer(all_source):
            attrs.append(m.group(1) or m.group(2) or "")
        all_source = _TAG_RE.sub(" ", all_source) + "\n" + "\n".join(attrs)

    all_cjk = _extract_cjk_from_text(all_source)
    return all_cjk, heading_cjk


def collect_scan_files(scan_path: Path) -> List[Path]:
    """Walk scan_path intelligently for static HTML, Vite+React source, or single HTML file."""
    if scan_path.is_file():
        return [scan_path]
    if not scan_path.is_dir():
        return []

    is_vite_root = (
        (scan_path / "package.json").is_file()
        and (scan_path / "src").is_dir()
        and scan_path.name not in ("dist", "build")
    )

    files: List[Path] = []
    for root, dirnames, filenames in os.walk(scan_path):
        root_path = Path(root)
        # Prune ignored directories in place
        kept_dirs: List[str] = []
        for d in sorted(dirnames):
            if d in SKIP_DIRS or d.startswith(".oc-retrofit-backup"):
                continue
            if is_vite_root and root_path == scan_path and d in ("dist", "build", "out"):
                continue
            kept_dirs.append(d)
        dirnames[:] = kept_dirs

        for fname in sorted(filenames):
            if fname in SKIP_FILENAMES:
                continue
            fpath = root_path / fname
            if fpath.suffix.lower() in SCAN_EXTS:
                files.append(fpath)

    return files


def build_base_unicodes() -> Set[int]:
    """Mandatory ASCII, CJK punctuation, fullwidth forms & common Chinese UI symbols."""
    cps: Set[int] = set()
    # U+0020-007E Basic Latin
    cps.update(range(0x0020, 0x007F))
    # U+2010-2027 General Punctuation (dashes, curly quotes, ellipsis, bullets)
    cps.update(range(0x2010, 0x2028))
    # U+3000-303F CJK Symbols and Punctuation
    cps.update(range(0x3000, 0x3040))
    # U+FF00-FFEF Halfwidth and Fullwidth Forms
    cps.update(range(0xFF00, 0xFFF0))
    # Helpful everyday Chinese typography symbols (NBSP, ¥, ©, ·, ×, ‰, arrows)
    cps.update({0x00A0, 0x00A5, 0x00A9, 0x00B7, 0x00D7, 0x2030, 0x2190, 0x2191, 0x2192, 0x2193})
    return cps


def scan_site_unicodes(
    scan_path: Path,
    requested_scope: str,
    extra_text: str,
    warnings: List[str],
) -> Tuple[Set[int], str, int, int]:
    """
    Scan site files and build final Unicode codepoint set.

    Returns:
      (unicodes, resolved_scope, unique_cjk_count, scanned_files_count)
    """
    files = collect_scan_files(scan_path)
    all_cjk: Set[str] = set()
    heading_cjk: Set[str] = set()

    for fpath in files:
        f_all, f_head = _extract_file_chars(fpath)
        all_cjk.update(f_all)
        heading_cjk.update(f_head)

    extra_cjk = _extract_cjk_from_text(extra_text)

    if requested_scope == "all":
        resolved_scope = "all"
        selected_cjk = set(all_cjk)
    elif requested_scope == "headings":
        resolved_scope = "headings"
        if heading_cjk:
            selected_cjk = set(heading_cjk)
        elif all_cjk:
            selected_cjk = set(sorted(all_cjk)[:AUTO_ALL_CJK_THRESHOLD])
            warnings.append(
                "未在标题标签中检测到汉字，已回退提取全站前 "
                f"{len(selected_cjk)} 个去重汉字。"
            )
        else:
            selected_cjk = set()
    else:  # auto
        if len(all_cjk) <= AUTO_ALL_CJK_THRESHOLD:
            resolved_scope = "all"
            selected_cjk = set(all_cjk)
        else:
            resolved_scope = "headings"
            if heading_cjk:
                selected_cjk = set(heading_cjk)
                warnings.append(
                    f"全站去重汉字共 {len(all_cjk)} 个（超过 {AUTO_ALL_CJK_THRESHOLD} 阈值），"
                    f"--scope auto 已自动切换为 headings（保留 {len(selected_cjk)} 个标题核心汉字）以严控首屏体积。"
                )
            else:
                selected_cjk = set(sorted(all_cjk)[:AUTO_ALL_CJK_THRESHOLD])
                warnings.append(
                    f"全站去重汉字共 {len(all_cjk)} 个且未命中标准标题标签，已截取前 {len(selected_cjk)} 个去重汉字。"
                )

    selected_cjk.update(extra_cjk)

    unicodes = build_base_unicodes()
    for ch in selected_cjk:
        unicodes.add(ord(ch))
    for ch in extra_text:
        unicodes.add(ord(ch))

    return unicodes, resolved_scope, len(selected_cjk), len(files)


# ---------------------------------------------------------------------------
# SIL OFL 1.1 compliant subsetting, name-table rewrite & round-trip verify
# ---------------------------------------------------------------------------


def _sanitize_reserved_text(text: str, family_name: str) -> str:
    if RESERVED_NAME_RE.search(text):
        return RESERVED_NAME_RE.sub(family_name, text)
    return text


def rewrite_ofl_metadata(font: Any, family_name: str, subfamily: str) -> None:
    """
    Enforce SIL OFL 1.1 Section 3 compliance:
      - Rewrite nameID 1, 2, 3, 4, 6, 16, 17 to non-reserved OC subset names.
      - Strip stale localized/trademark records containing Reserved Font Names.
      - Update CFF fontNames / FullName / FamilyName when CFF table exists.
      - Strip DSIG digital signature table if present.
    """
    ps_family = re.sub(r"[^A-Za-z0-9]", "", family_name) or "OCSubsetSC"
    ps_sub = re.sub(r"[^A-Za-z0-9]", "", subfamily) or "Regular"
    ps_name = f"{ps_family}-{ps_sub}"[:63]
    full_name = f"{family_name} {subfamily}".strip()
    unique_id = f"OCSubset;{ps_name}"

    name_tbl = font["name"]
    # Keep only safe copyright/version/license records (0, 5, 13, 14) and sanitize if needed
    kept_records = []
    for rec in name_tbl.names:
        if rec.nameID in (0, 5, 13, 14):
            try:
                val = rec.toUnicode()
                if RESERVED_NAME_RE.search(val):
                    rec.string = _sanitize_reserved_text(val, family_name)
                kept_records.append(rec)
            except Exception:
                continue
    name_tbl.names = kept_records

    # Set clean Windows Unicode BMP (platformID=3, platEncID=1, langID=0x409) records
    records_to_set = {
        1: family_name,
        2: subfamily,
        3: unique_id,
        4: full_name,
        6: ps_name,
        16: family_name,
        17: subfamily,
    }
    for nid, value in records_to_set.items():
        name_tbl.setName(value, nid, 3, 1, 0x409)

    # Ensure version (nameID 5) exists
    if not name_tbl.getDebugName(5):
        name_tbl.setName("Version 1.000;OCSubset", 5, 3, 1, 0x409)

    # Update CFF metadata if present (e.g., Noto CJK OTF/TTC)
    if "CFF " in font:
        try:
            cff = font["CFF "].cff
            if getattr(cff, "fontNames", None):
                cff.fontNames = [ps_name]
            if getattr(cff, "topDictIndex", None) and len(cff.topDictIndex) > 0:
                td = cff.topDictIndex[0]
                if hasattr(td, "FullName"):
                    td.FullName = full_name
                if hasattr(td, "FamilyName"):
                    td.FamilyName = family_name
        except Exception:
            pass

    # Strip DSIG table if present
    if "DSIG" in font:
        del font["DSIG"]


def verify_subset_roundtrip(out_path: Path, expected_format: str, expected_family: str) -> int:
    """Re-open generated webfont via TTFont and verify magic header + OFL name compliance."""
    from fontTools.ttLib import TTFont  # type: ignore

    raw_head = out_path.read_bytes()[:4]
    if expected_format == "woff2" and raw_head != b"wOF2":
        raise RuntimeError(f"生成的 WOFF2 文件魔数异常: {raw_head!r}")
    if expected_format == "woff" and raw_head != b"wOFF":
        raise RuntimeError(f"生成的 WOFF 文件魔数异常: {raw_head!r}")

    verify_font = TTFont(str(out_path))
    try:
        name_tbl = verify_font["name"]
        for rec in name_tbl.names:
            val = rec.toUnicode()
            if RESERVED_NAME_RE.search(val):
                raise RuntimeError(
                    f"OFL 合规校验失败：nameID={rec.nameID} 仍残留保留字体名: {val!r}"
                )
        if name_tbl.getDebugName(1) != expected_family:
            raise RuntimeError(
                f"nameID=1 校验失败：期望 {expected_family!r}，实际 {name_tbl.getDebugName(1)!r}"
            )
        if "DSIG" in verify_font:
            raise RuntimeError("DSIG 表未成功剥离")
        return len(verify_font.getGlyphOrder())
    finally:
        verify_font.close()


def subset_single_weight(
    master_path: Path,
    subfont_index: Optional[int],
    unicodes: Set[int],
    out_path: Path,
    family_name: str,
    subfamily: str,
    fmt: str,
) -> Tuple[int, int]:
    """Subset a master font into WOFF2/WOFF and return (size_bytes, glyph_count)."""
    from fontTools import subset as ft_subset  # type: ignore
    from fontTools.ttLib import TTFont  # type: ignore

    load_kwargs: Dict[str, Any] = {}
    if subfont_index is not None:
        load_kwargs["fontNumber"] = subfont_index
    elif master_path.suffix.lower() in (".ttc", ".otc"):
        load_kwargs["fontNumber"] = detect_ttc_sc_index(master_path)

    font = TTFont(str(master_path), **load_kwargs)
    try:
        opts = ft_subset.Options()
        opts.layout_features = ["kern", "liga", "ccmp", "locl", "mark", "mkmk", "palt", "halt"]
        opts.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14, 16, 17]
        opts.name_languages = ["*"]
        opts.drop_tables = list(opts.drop_tables) + ["DSIG"]
        opts.desubroutinize = False

        subsetter = ft_subset.Subsetter(options=opts)
        subsetter.populate(unicodes=unicodes)
        subsetter.subset(font)

        rewrite_ofl_metadata(font, family_name=family_name, subfamily=subfamily)

        out_path.parent.mkdir(parents=True, exist_ok=True)
        font.flavor = fmt
        font.save(str(out_path))
    finally:
        font.close()

    glyph_count = verify_subset_roundtrip(out_path, fmt, family_name)
    return out_path.stat().st_size, glyph_count


# ---------------------------------------------------------------------------
# CSS, LICENSE-FONTS.txt & Idempotent HTML Injection
# ---------------------------------------------------------------------------


def generate_fonts_css(
    family_name: str,
    preset_id: str,
    role: str,
    fmt: str,
    font_entries: Sequence[Dict[str, Any]],
    apply_selectors: str,
) -> str:
    css_format = "woff2" if fmt == "woff2" else "woff"
    lines: List[str] = [
        f"/* Auto-generated by subset_cn_font.py (preset={preset_id}, family={family_name}) */",
        "/* SIL OFL 1.1 compliant local subset — zero external requests, font-display: swap */",
        "",
    ]

    for entry in font_entries:
        fname = entry["filename"]
        fweight = entry["fontWeight"]
        fstyle = entry.get("fontStyle", "normal")
        lines.extend(
            [
                "@font-face {",
                f'  font-family: "{family_name}";',
                f"  src: url('./{fname}') format('{css_format}');",
                f"  font-weight: {fweight};",
                f"  font-style: {fstyle};",
                "  font-display: swap;",
                "}",
                "",
            ]
        )

    if role == "sans":
        display_stack = f'"{family_name}", {SYSTEM_SANS_FALLBACK}'
        sans_stack = f'"{family_name}", {SYSTEM_SANS_FALLBACK}'
    else:
        display_stack = f'"{family_name}", {SYSTEM_SERIF_FALLBACK}'
        sans_stack = SYSTEM_SANS_FALLBACK

    lines.extend(
        [
            ":root {",
            f"  --oc-font-display-cn: {display_stack};",
            f"  --oc-font-sans-cn: {sans_stack};",
            "}",
        ]
    )

    if apply_selectors == "display":
        lines.extend(
            [
                "",
                "h1, h2, h3, .font-serif, .font-display {",
                "  font-family: var(--oc-font-display-cn);",
                "}",
            ]
        )
    elif apply_selectors == "body":
        body_stack = f'"{family_name}", {SYSTEM_SANS_FALLBACK}' if role != "sans" else "var(--oc-font-sans-cn)"
        lines.extend(
            [
                "",
                "body {",
                f"  font-family: {body_stack};",
                "}",
                "",
                "h1, h2, h3, .font-serif, .font-display {",
                "  font-family: var(--oc-font-display-cn);",
                "}",
            ]
        )

    return "\n".join(lines) + "\n"


def generate_license_text(
    family_name: str,
    upstream_name: str,
    copyright_holder: str,
    font_entries: Sequence[Dict[str, Any]],
) -> str:
    file_list = "\n".join(f"  - {e['filename']} (weight {e['fontWeight']}, {e['sizeKb']} KB)" for e in font_entries)
    return f"""Local Subset Webfont License Notice (SIL Open Font License 1.1)
=================================================================

Subset Font Family Name (Non-Reserved): {family_name}
Derived From Upstream Font: {upstream_name}
Original Copyright Holder(s): {copyright_holder}
License: SIL Open Font License, Version 1.1 (https://scripts.sil.org/OFL)

Generated Subset Files:
{file_list}

Compliance Notes:
1. This webfont subset is a Modified Version created by subsetting characters
   actually used by this site and renaming internal font name tables to the
   non-reserved family name "{family_name}" in accordance with SIL OFL 1.1
   Section 3 (No Reserved Font Names are used in the modified font software).
2. Original copyright and SIL OFL 1.1 license notices are preserved.
3. The Font Software is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR
   CONDITIONS OF ANY KIND, either express or implied. See the SIL Open Font
   License 1.1 at https://scripts.sil.org/OFL for full terms and conditions.
"""


def compute_css_href(target_root: Path, css_path: Path, html_path: Path) -> str:
    """Compute clean relative href (typically './fonts/fonts.css') for HTML <link>."""
    # For Vite projects writing to <target_root>/public/<rel>, Vite serves public/ at './<rel>'
    public_dir = target_root / "public"
    try:
        rel_pub = css_path.resolve().relative_to(public_dir.resolve())
        return "./" + rel_pub.as_posix()
    except ValueError:
        pass

    rel = os.path.relpath(str(css_path.resolve()), str(html_path.parent.resolve()))
    rel_posix = Path(rel).as_posix()
    if not rel_posix.startswith((".", "/")):
        rel_posix = "./" + rel_posix
    return rel_posix


def inject_html_link(html_path: Path, css_href: str) -> bool:
    """Idempotently inject or update the oc-cn-font marker block in an HTML file."""
    content = html_path.read_text(encoding="utf-8", errors="ignore")
    block = f'{INJECT_START}\n  <link rel="stylesheet" href="{css_href}">\n  {INJECT_END}'

    if INJECT_BLOCK_RE.search(content):
        updated = INJECT_BLOCK_RE.sub(block, content, count=1)
    else:
        head_match = re.search(r"</head>", content, re.IGNORECASE)
        if head_match:
            pos = head_match.start()
            prefix = content[:pos]
            suffix = content[pos:]
            sep = "" if (prefix.endswith("\n") or not prefix) else "\n"
            updated = f"{prefix}{sep}  {block}\n{suffix}"
        else:
            doc_match = re.match(r"(\s*<!DOCTYPE[^>]*>\s*)", content, re.IGNORECASE)
            if doc_match:
                pos = doc_match.end()
                updated = f"{content[:pos]}{block}\n{content[pos:]}"
            else:
                updated = f"{block}\n{content}"

    html_path.write_text(updated, encoding="utf-8")
    return True


# ---------------------------------------------------------------------------
# Build pipeline
# ---------------------------------------------------------------------------


def parse_weights(weights_arg: str) -> List[str]:
    out: List[str] = []
    for token in weights_arg.split(","):
        key = token.strip().lower()
        if not key:
            continue
        mapped = WEIGHT_ALIASES.get(key)
        if mapped is None:
            raise ValueError(f"不支持的字重参数 '{token}'，可选: regular, bold")
        if mapped not in out:
            out.append(mapped)
    return out or ["regular"]


def infer_out_dir(target_path: Path, explicit_out: Optional[str]) -> Path:
    if explicit_out:
        return Path(explicit_out).resolve()
    if target_path.is_file():
        return (target_path.parent / "fonts").resolve()
    if (target_path / "package.json").is_file() and target_path.name not in ("dist", "build"):
        return (target_path / "public" / "fonts").resolve()
    return (target_path / "fonts").resolve()


def run_build(args: argparse.Namespace) -> Tuple[int, Dict[str, Any]]:
    t0 = time.monotonic()
    warnings: List[str] = []

    target_path = Path(args.target_dir).resolve()
    if not target_path.exists():
        return 2, {"ok": False, "error": f"目标路径不存在: {target_path}"}

    target_root = target_path.parent if target_path.is_file() else target_path
    scan_path = Path(args.scan).resolve() if args.scan else target_path
    if not scan_path.exists():
        return 2, {"ok": False, "error": f"扫描路径不存在: {scan_path}"}

    try:
        weights = parse_weights(args.weights)
    except ValueError as exc:
        return 2, {"ok": False, "error": str(exc)}

    try:
        import fontTools  # noqa: F401
    except ImportError as exc:
        return 2, {"ok": False, "error": f"fontTools 未安装: {exc}"}

    fmt, backend = ensure_brotli_backend()
    if fmt == "woff":
        warnings.append(
            "当前环境缺少 python brotli 与 Node.js，已自动降级为 WOFF1 (stdlib zlib) 输出。"
        )

    requested_preset = args.preset
    fallback_used = False
    custom_font_file = Path(args.font_file).resolve() if args.font_file else None

    if custom_font_file is not None:
        if not custom_font_file.is_file():
            return 2, {"ok": False, "error": f"--font-file 不存在: {custom_font_file}"}
        resolved_preset = requested_preset if requested_preset != "auto" else "custom"
        spec = PRESET_DEFS.get(
            resolved_preset,
            {
                "id": "custom",
                "familyName": "OCCustomSubsetSC",
                "fileSlug": "oc-custom-sc",
                "role": "display",
                "fontStyle": "normal",
                "upstreamName": custom_font_file.stem,
                "copyrightHolder": "Original Font Authors (SIL OFL 1.1)",
            },
        )
        weight_masters: Dict[str, Dict[str, Any]] = {
            w: {
                "path": str(custom_font_file),
                "exists": True,
                "subfontIndex": None,
                "sizeBytes": custom_font_file.stat().st_size,
            }
            for w in weights
        }
    else:
        if requested_preset == "auto":
            resolved_preset = choose_auto_preset(target_root)
        else:
            resolved_preset = requested_preset

        weight_masters = resolve_preset_masters(resolved_preset)
        has_any_master = any(w["exists"] for w in weight_masters.values())

        if not has_any_master:
            if args.strict_font:
                return 2, {
                    "ok": False,
                    "preset": resolved_preset,
                    "requestedPreset": requested_preset,
                    "fallbackUsed": False,
                    "error": (
                        f"预设 '{resolved_preset}' 缺少本地字体母版"
                        f"（可将母版放入 OC_SITE_FONTS_DIR 或 {DEFAULT_EXTRA_FONTS_DIR}），"
                        "且已启用 --strict-font 禁止回退。"
                    ),
                }
            # Graceful fallback to serif-sc (or sans-sc if serif-sc is unavailable)
            fallback_target = PRESET_DEFS[resolved_preset].get("fallbackPreset", "serif-sc")
            fb_masters = resolve_preset_masters(fallback_target)
            if not any(w["exists"] for w in fb_masters.values()):
                for alt in ("serif-sc", "sans-sc"):
                    alt_masters = resolve_preset_masters(alt)
                    if any(w["exists"] for w in alt_masters.values()):
                        fallback_target = alt
                        fb_masters = alt_masters
                        break
            if not any(w["exists"] for w in fb_masters.values()):
                return 2, {
                    "ok": False,
                    "preset": resolved_preset,
                    "requestedPreset": requested_preset,
                    "fallbackUsed": False,
                    "error": "未找到任何可用的本地中文字体母版（含系统 Noto CJK）。",
                }
            warnings.append(
                f"预设 '{requested_preset}' 的本地母版尚未安装（可在 {DEFAULT_EXTRA_FONTS_DIR} 预置），"
                f"已自动优雅回退为 '{fallback_target}'（{PRESET_DEFS[fallback_target]['label']}）。"
            )
            resolved_preset = fallback_target
            weight_masters = fb_masters
            fallback_used = True

        spec = PRESET_DEFS[resolved_preset]

    # Scan site characters
    unicodes, resolved_scope, unique_cjk_count, scanned_files_count = scan_site_unicodes(
        scan_path=scan_path,
        requested_scope=args.scope,
        extra_text=args.extra_text or "",
        warnings=warnings,
    )

    out_dir = infer_out_dir(target_path, args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    family_name: str = spec["familyName"]
    file_slug: str = spec["fileSlug"]
    role: str = spec["role"]
    font_style: str = spec.get("fontStyle", "normal")

    # Subset requested weights (deduplicating if single-master font maps both weights to same file)
    generated_files: List[Dict[str, Any]] = []
    seen_masters: Dict[Tuple[str, Optional[int]], Dict[str, Any]] = {}
    max_kb = float(args.max_kb)

    for w in weights:
        m_info = weight_masters.get(w)
        if not m_info or not m_info.get("exists"):
            warnings.append(f"预设 '{resolved_preset}' 缺少 '{w}' 字重母版，已跳过该字重。")
            continue

        master_path = Path(m_info["path"])
        sub_idx = m_info.get("subfontIndex")
        css_weight, subfamily = WEIGHT_TO_CSS[w]
        master_key = (str(master_path), sub_idx)

        if master_key in seen_masters:
            # Reuse already subsetted single-weight master (e.g. Smiley Sans or single --font-file)
            prev = seen_masters[master_key]
            prev["fontWeight"] = "400 700"
            warnings.append(
                f"字重 '{w}' 与 '{prev['weight']}' 指向同一母版文件 {master_path.name}，已复用同一子集文件。"
            )
            continue

        filename = f"{file_slug}-{css_weight}.{fmt}"
        out_path = out_dir / filename
        size_bytes, glyph_count = subset_single_weight(
            master_path=master_path,
            subfont_index=sub_idx,
            unicodes=unicodes,
            out_path=out_path,
            family_name=family_name,
            subfamily=subfamily,
            fmt=fmt,
        )
        size_kb = round(size_bytes / 1024.0, 1)
        within_budget = size_kb <= max_kb
        if not within_budget:
            warnings.append(
                f"{filename} 体积 {size_kb} KB 超过 --max-kb={args.max_kb} KB，"
                "建议改用 --scope headings 或减少字重。"
            )

        entry = {
            "weight": w,
            "fontWeight": css_weight,
            "fontStyle": font_style,
            "sourcePath": str(master_path),
            "subfontIndex": sub_idx,
            "path": str(out_path),
            "filename": filename,
            "sourceBytes": m_info["sizeBytes"],
            "sizeBytes": size_bytes,
            "sizeKb": size_kb,
            "glyphCount": glyph_count,
            "withinBudget": within_budget,
        }
        generated_files.append(entry)
        seen_masters[master_key] = entry

    if not generated_files:
        return 2, {
            "ok": False,
            "preset": resolved_preset,
            "requestedPreset": requested_preset,
            "fallbackUsed": fallback_used,
            "error": "未能生成任何子集字体文件。",
            "warnings": warnings,
        }

    # Write fonts.css
    css_path = out_dir / "fonts.css"
    css_content = generate_fonts_css(
        family_name=family_name,
        preset_id=resolved_preset,
        role=role,
        fmt=fmt,
        font_entries=generated_files,
        apply_selectors=args.apply_selectors,
    )
    css_path.write_text(css_content, encoding="utf-8")

    # Write LICENSE-FONTS.txt (SIL OFL 1.1)
    license_path = out_dir / "LICENSE-FONTS.txt"
    license_content = generate_license_text(
        family_name=family_name,
        upstream_name=spec["upstreamName"],
        copyright_holder=spec["copyrightHolder"],
        font_entries=generated_files,
    )
    license_path.write_text(license_content, encoding="utf-8")

    # Optional idempotent HTML injection
    injected_html: Optional[str] = None
    if args.inject:
        if args.html:
            html_path = Path(args.html).resolve()
        elif target_path.is_file() and target_path.suffix.lower() in (".html", ".htm"):
            html_path = target_path
        else:
            html_path = (target_root / "index.html").resolve()

        if html_path.is_file():
            css_href = compute_css_href(target_root=target_root, css_path=css_path, html_path=html_path)
            inject_html_link(html_path=html_path, css_href=css_href)
            injected_html = str(html_path)
        else:
            warnings.append(f"--inject 未找到目标 HTML 文件: {html_path}，已跳过注入。")

    total_glyphs = max(f["glyphCount"] for f in generated_files)
    elapsed_ms = int(round((time.monotonic() - t0) * 1000))

    result = {
        "ok": True,
        "preset": resolved_preset,
        "requestedPreset": requested_preset,
        "fallbackUsed": fallback_used,
        "familyName": family_name,
        "format": fmt,
        "compressionBackend": backend,
        "scope": resolved_scope,
        "uniqueCjkCount": unique_cjk_count,
        "totalGlyphs": total_glyphs,
        "scannedFiles": scanned_files_count,
        "outDir": str(out_dir),
        "applySelectors": args.apply_selectors,
        "maxKb": args.max_kb,
        "sourceTotalBytes": sum(f["sourceBytes"] for f in generated_files),
        "outputTotalBytes": sum(f["sizeBytes"] for f in generated_files),
        "elapsedMs": elapsed_ms,
        "files": generated_files,
        "cssPath": str(css_path),
        "licensePath": str(license_path),
        "injectedHtml": injected_html,
        "warnings": warnings,
    }
    return 0, result


# ---------------------------------------------------------------------------
# CLI argument parsing & output formatting
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="subset_cn_font.py",
        description="本地中文字体子集化、SIL OFL 1.1 合规重命名与幂等注入引擎",
    )
    subparsers = parser.add_subparsers(dest="command")

    # list subcommand
    p_list = subparsers.add_parser("list", help="探测并列出本机可用中文字体预设与压缩后端")
    p_list.add_argument("--json", action="store_true", help="输出结构化 JSON")

    # build subcommand
    p_build = subparsers.add_parser("build", help="扫描站点文案并生成本地子集化 WOFF2/WOFF 字体")
    p_build.add_argument("target_dir", help="站点根目录或单个 HTML 文件路径")
    p_build.add_argument(
        "--preset",
        choices=["auto", "serif-sc", "sans-sc", "wenkai", "smiley"],
        default="auto",
        help="字体预设（默认 auto）",
    )
    p_build.add_argument("--font-file", default=None, help="显式指定本地 TTF/OTF/TTC 母版字体路径")
    p_build.add_argument("--scan", default=None, help="自定义扫描目录/文件（默认等同 target_dir）")
    p_build.add_argument("--out", default=None, help="输出目录（默认 Vite 写 public/fonts/，静态站写 fonts/）")
    p_build.add_argument(
        "--scope",
        choices=["auto", "headings", "all"],
        default="auto",
        help="汉字扫描范围：auto（<=1200 全站，否则标题）/ headings / all",
    )
    p_build.add_argument(
        "--weights",
        default="regular,bold",
        help="逗号分隔字重列表（默认 regular,bold）",
    )
    p_build.add_argument("--extra-text", default="", help="额外强制保底并入子集的文本")
    p_build.add_argument("--inject", action="store_true", help="幂等注入 <link> 标记块到 HTML")
    p_build.add_argument(
        "--apply-selectors",
        choices=["none", "display", "body"],
        default="none",
        help="在 fonts.css 中自动绑定选择器：none / display / body",
    )
    p_build.add_argument("--html", default=None, help="--inject 注入的目标 HTML 路径（默认 <target_dir>/index.html）")
    p_build.add_argument(
        "--fallback",
        action="store_true",
        help="缺少指定母版时显式允许优雅回退（默认已开启，除非指定 --strict-font）",
    )
    p_build.add_argument(
        "--strict-font",
        action="store_true",
        help="缺少指定母版时直接报错退出，不回退",
    )
    p_build.add_argument(
        "--max-kb",
        type=int,
        default=350,
        help="单文件体积告警阈值（KB，默认 350）",
    )
    p_build.add_argument("--json", action="store_true", help="输出结构化 JSON 报告")

    return parser


def _print_list_human(info: Dict[str, Any]) -> None:
    print(
        f"Compression backend: {info['compressionBackend']} "
        f"(preferred={info['preferredFormat']}, formats={','.join(info['supportedFormats'])})"
    )
    for p in info["presets"]:
        badge = "READY" if p["available"] else "FALLBACK"
        print(f"  [{badge:<8}] {p['id']:<10} family={p['familyName']:<20} status={p['status']}")
        for w_name, w_info in p["weights"].items():
            mark = "ok" if w_info["exists"] else "missing"
            print(f"             - {w_name:<7} ({mark}): {w_info['path']}")


def _print_build_human(res: Dict[str, Any]) -> None:
    if not res.get("ok"):
        print(f"ERROR: {res.get('error', 'unknown error')}", file=sys.stderr)
        return
    src_mb = res["sourceTotalBytes"] / (1024 * 1024)
    out_kb = res["outputTotalBytes"] / 1024.0
    print(
        f"Subset OK: preset={res['preset']} family={res['familyName']} "
        f"format={res['format']} ({res['compressionBackend']}) "
        f"scope={res['scope']} cjk={res['uniqueCjkCount']} glyphs={res['totalGlyphs']} "
        f"size={src_mb:.1f}MB -> {out_kb:.1f}KB ({res['elapsedMs']}ms)"
    )
    for f in res["files"]:
        mark = "PASS" if f["withinBudget"] else "WARN"
        print(f"  [{mark}] {f['filename']:<24} weight={f['fontWeight']}  {f['sizeKb']} KB  glyphs={f['glyphCount']}")
    print(f"  CSS    : {res['cssPath']}")
    print(f"  License: {res['licensePath']}")
    if res.get("injectedHtml"):
        print(f"  HTML   : {res['injectedHtml']} (injected)")
    for w in res.get("warnings", []):
        print(f"  WARN   : {w}")


def main(argv: Optional[Sequence[str]] = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    # Shortcut compatibility: if first positional arg is a path rather than list/build, treat as build
    if raw_argv and raw_argv[0] not in ("list", "build", "-h", "--help") and not raw_argv[0].startswith("-"):
        raw_argv = ["build"] + raw_argv

    parser = build_parser()
    if not raw_argv:
        parser.print_help()
        return 2

    args = parser.parse_args(raw_argv)

    if args.command == "list":
        info = list_presets_info()
        if args.json:
            print(json.dumps(info, ensure_ascii=False, indent=2))
        else:
            _print_list_human(info)
        return 0

    if args.command == "build":
        code, result = run_build(args)
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            _print_build_human(result)
        return code

    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
