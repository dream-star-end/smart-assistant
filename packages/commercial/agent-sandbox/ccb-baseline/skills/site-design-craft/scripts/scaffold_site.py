#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
scaffold_site.py — OpenClaude P1 黄金建站脚手架 + 已有站点双模式改造引擎。

支持三大子命令：
  1. new      — 从 0 到 1 生成零安装秒构建 Vite 8 + React 19 + Tailwind CSS v4 黄金站点
  2. inspect  — 改造已有站点前的无损资产盘点与风险诊断
  3. retrofit — 支持 in-place（原地无损升级+外部备份）与 migrate（平滑迁移+RETROFIT_PLAN.md）双策略

仅使用 Python 标准库（零动态代码求值），单文件严控 <= 60 KB。
"""

from __future__ import annotations

import argparse
import html as html_lib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import _scaffold_blocks as blocks  # noqa: E402

try:
    import design_recommend  # type: ignore # noqa: E402
except Exception:
    design_recommend = None

BLUEPRINT_CHOICES = ("cafe", "portfolio", "landing", "event", "personal", "utility")
ARCHETYPE_CHOICES = ("editorial", "swiss", "obsidian", "monograph", "tactile", "botanical")
FONT_SUBSET_CHOICES = ("auto", "serif-sc", "sans-sc", "none")

BP_ID_TO_CLI = {
    "local-shop": "cafe",
    "portfolio-showcase": "portfolio",
    "product-landing": "landing",
    "event-signup": "event",
    "personal-home": "personal",
    "interactive-utility": "utility",
}

RESERVED_API_FILES = (
    "server/api.ts",
    "server/api.mjs",
    "server/api.js",
    "api/index.ts",
    "api/index.mjs",
    "api/index.js",
)
STATE_FILE_NAME = ".oc-site-state.json"
SKIP_SCAN_DIRS = {".git", "node_modules", "__pycache__", ".oc-site-dev", ".vite-cache"}
IMAGE_EXTS = {".webp", ".png", ".jpg", ".jpeg", ".avif", ".gif", ".svg"}
TEXT_SCAN_EXTS = {".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"}

EXT_FONT_DOMAINS_RE = re.compile(
    r"https?://[^\s\"'<>)]*(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net)[^\s\"'<>)]*"
    r"|(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net)",
    re.IGNORECASE,
)
OVERSEAS_IMG_RE = re.compile(
    r"https?://[^\s\"'<>)]*(?:images\.unsplash\.com|source\.unsplash\.com|images\.pexels\.com|upload\.wikimedia\.org|image\.pollinations\.ai)[^\s\"'<>)]*"
    r"|(?:images\.unsplash\.com|source\.unsplash\.com|images\.pexels\.com|upload\.wikimedia\.org|image\.pollinations\.ai)",
    re.IGNORECASE,
)
TAILWIND_CDN_RE = re.compile(r"https?://[^\s\"'<>)]*cdn\.tailwindcss\.com[^\s\"'<>)]*|cdn\.tailwindcss\.com", re.IGNORECASE)
FONT_SYNTH_NONE_RE = re.compile(r"\bfont-synthesis-weight\s*:\s*none\b", re.IGNORECASE)
DEAD_LINK_RE = re.compile(r"""<a\b[^>]{0,600}\bhref\s*=\s*(?:"(#||javascript:void\(0\))"|'(#||javascript:void\(0\))')""", re.IGNORECASE)
API_ENDPOINT_RE = re.compile(r"""["'`](/api/[a-zA-Z0-9_\-./]+)["'`]""")

HTML_EXT_FONT_LINK_RE = re.compile(
    r"""[ \t]*<link\b[^>]*\bhref\s*=\s*["'][^"']*(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net)[^"']*["'][^>]*>\s*\n?""",
    re.IGNORECASE,
)
CSS_EXT_FONT_IMPORT_RE = re.compile(
    r"""[ \t]*@import\s+(?:url\(\s*)?["']?[^"');\n]*(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net)[^"');\n]*["']?\s*\)?[^;\n]*;\s*\n?""",
    re.IGNORECASE,
)
UPGRADE_MARKER_START = "<!-- oc-craft-upgrade:start -->"
UPGRADE_MARKER_END = "<!-- oc-craft-upgrade:end -->"
UPGRADE_BLOCK_RE = re.compile(
    re.escape(UPGRADE_MARKER_START) + r"[\s\S]*?" + re.escape(UPGRADE_MARKER_END),
    re.IGNORECASE,
)
VIEWPORT_META_RE = re.compile(r"""<meta\b[^>]*\bname\s*=\s*["']?viewport["']?[^>]*>""", re.IGNORECASE)


def _slugify_pkg(name: str) -> str:
    s = re.sub(r"[^a-zA-Z0-9_-]+", "-", name.strip().lower()).strip("-")
    return s or "oc-site-app"


def _extract_quoted_title(prompt: str) -> Optional[str]:
    for pat in (r"「([^「」]{2,24})」", r"《([^《》]{2,24})》", r"“([^“”]{2,24})”", r'"([^"]{2,24})"'):
        m = re.search(pat, prompt)
        if m:
            return m.group(1).strip()
    return None


def _map_archetype_name(raw: str) -> str:
    low = (raw or "").lower()
    if "botanical" in low or "craft" in low:
        return "botanical"
    if "swiss" in low:
        return "swiss"
    if "obsidian" in low or "instrument" in low:
        return "obsidian"
    if "monograph" in low or "museum" in low:
        return "monograph"
    if "tactile" in low or "utility" in low:
        return "tactile"
    return "editorial"


def _resolve_font_subset_preset(requested: str, archetype: str, font_preset_id: str) -> Optional[str]:
    if requested == "none":
        return None
    if requested in ("serif-sc", "sans-sc"):
        return requested
    # auto mapping
    if font_preset_id in ("editorial-serif", "craft-humanist") or archetype in ("editorial", "botanical"):
        return "serif-sc"
    return "sans-sc"


def _ensure_aa_faint(palette: Dict[str, str]) -> None:
    """Guarantee --faint achieves >= 4.6:1 contrast against --bg, --surface, and --elevated."""
    if design_recommend is None:
        return
    bgs = [palette.get(k, "") for k in ("--bg", "--surface", "--elevated") if str(palette.get(k, "")).startswith("#")]
    faint, fg = str(palette.get("--faint", "")), str(palette.get("--fg", ""))
    if not bgs or not faint.startswith("#") or not fg.startswith("#"):
        return
    try:
        if min(design_recommend.contrast_ratio(faint, bg) for bg in bgs) >= 4.6:
            return
        fh, th = faint.lstrip("#"), fg.lstrip("#")
        if len(fh) == 3:
            fh = "".join(c * 2 for c in fh)
        if len(th) == 3:
            th = "".join(c * 2 for c in th)
        fr, fg_c, fb = int(fh[0:2], 16), int(fh[2:4], 16), int(fh[4:6], 16)
        tr, tg, tb = int(th[0:2], 16), int(th[2:4], 16), int(th[4:6], 16)
        for step in range(1, 21):
            t = step / 20.0
            cand = f"#{int(fr + (tr - fr) * t):02x}{int(fg_c + (tg - fg_c) * t):02x}{int(fb + (tb - fb) * t):02x}"
            if min(design_recommend.contrast_ratio(cand, bg) for bg in bgs) >= 4.7:
                palette["--faint"] = cand
                return
        palette["--faint"] = palette.get("--muted", fg)
    except Exception:
        return


def _resolve_design_spec(
    prompt: str,
    blueprint_arg: Optional[str],
    archetype_arg: Optional[str],
    title_arg: Optional[str],
) -> Dict[str, Any]:
    rec_primary: Optional[Dict[str, Any]] = None
    if prompt and design_recommend is not None:
        try:
            rec_primary = design_recommend.recommend(prompt, top_k=1).get("primary")
        except Exception:
            rec_primary = None

    if blueprint_arg in BLUEPRINT_CHOICES:
        blueprint = blueprint_arg
    elif rec_primary and rec_primary.get("blueprint", {}).get("id") in BP_ID_TO_CLI:
        blueprint = BP_ID_TO_CLI[rec_primary["blueprint"]["id"]]
    else:
        blueprint = "cafe"

    bp_meta = blocks.BLUEPRINT_DEFAULTS[blueprint]

    rec_arch = _map_archetype_name(rec_primary.get("archetype", "")) if rec_primary else ""
    if archetype_arg in ARCHETYPE_CHOICES:
        archetype = archetype_arg
    elif rec_arch in ARCHETYPE_CHOICES:
        archetype = rec_arch
    else:
        archetype = bp_meta["default_archetype"]

    arch_meta = blocks.ARCHETYPE_DEFAULTS[archetype]

    # Use recommendation palette when archetype matches recommendation; otherwise use archetype's coherent palette
    if rec_primary and (not archetype_arg or archetype == rec_arch):
        palette = dict(arch_meta["palette"])
        palette.update(rec_primary.get("palette", {}))
        diversity_group = rec_primary.get("diversity_group", arch_meta["diversity_group"])
        archetype_label = rec_primary.get("archetype", arch_meta["label"])
        site_kind = rec_primary.get("site_kind", bp_meta["site_kind"])
        visual_vehicle = rec_primary.get("visual_vehicle", "语义排版 + 本地实景图像 + 交互区块")
        anti_patterns = list(rec_primary.get("anti_patterns", []))
        cn_ty = rec_primary.get("cn_typography") or {}
        font_preset_id = cn_ty.get("preset_id", arch_meta["font_preset"])
        base_typo = dict(blocks.FONT_STACK_DEFAULTS.get(font_preset_id, blocks.FONT_STACK_DEFAULTS["editorial-serif"]))
        for k in ("display_stack", "body_stack", "mono_stack", "body_size_px", "line_height", "measure", "display_tracking"):
            if cn_ty.get(k):
                base_typo[k] = cn_ty[k]
    else:
        palette = dict(arch_meta["palette"])
        diversity_group = arch_meta["diversity_group"]
        archetype_label = arch_meta["label"]
        site_kind = bp_meta["site_kind"]
        visual_vehicle = "语义排版 + 本地实景图像 + 真实交互组件"
        anti_patterns = []
        font_preset_id = arch_meta["font_preset"]
        base_typo = dict(blocks.FONT_STACK_DEFAULTS[font_preset_id])

    _ensure_aa_faint(palette)
    extracted = _extract_quoted_title(prompt) if prompt else None
    title = (title_arg or "").strip() or extracted or bp_meta["default_title"]
    description = bp_meta["default_desc"]
    if prompt and not title_arg:
        clean_p = re.sub(r"\s+", " ", prompt).strip()
        if 6 <= len(clean_p) <= 100:
            description = clean_p

    return {
        "blueprint": blueprint,
        "blueprint_id": bp_meta["blueprint_id"],
        "site_kind": site_kind,
        "archetype": archetype,
        "archetype_label": archetype_label,
        "diversity_group": diversity_group,
        "radius": arch_meta["radius"],
        "palette": palette,
        "font_preset_id": font_preset_id,
        "typo": base_typo,
        "visual_vehicle": visual_vehicle,
        "anti_patterns": anti_patterns,
        "title": title,
        "description": description,
    }


def detect_shared_node_modules() -> Optional[Path]:
    candidates: List[Path] = []
    env_pool = os.environ.get("OC_SITE_GOLDEN_NODE_MODULES", "").strip()
    if env_pool:
        candidates.append(Path(env_pool).expanduser())
    candidates.append(Path("/opt/oc-site-templates/golden-react-tw4/node_modules"))
    candidates.append(Path("/opt/openclaude/node_modules"))

    for cand in candidates:
        try:
            if cand.is_dir() and (cand / "vite").exists() and (cand / "react").exists():
                return cand
        except OSError:
            continue
    return None


def link_shallow_node_modules(target_dir: Path, pool_dir: Path, warnings: List[str]) -> str:
    """Create a local writable ./node_modules/ and symlink top-level entries & .bin from read-only pool."""
    local_nm = target_dir / "node_modules"
    if local_nm.is_symlink():
        local_nm.unlink()
    local_nm.mkdir(parents=True, exist_ok=True)

    skip_names = {".vite", ".vite-temp", ".cache", ".package-lock.json"}
    try:
        with os.scandir(pool_dir) as it:
            for entry in it:
                name = entry.name
                if name in skip_names:
                    continue
                dst = local_nm / name
                if dst.exists() or dst.is_symlink():
                    continue
                try:
                    os.symlink(entry.path, dst)
                except OSError as exc:
                    warnings.append(f"node_modules 链接条目跳过 {name}: {exc}")
    except OSError as exc:
        warnings.append(f"扫描共享依赖池失败: {exc}")
    return str(pool_dir)


def run_font_subset(target_dir: Path, preset: Optional[str], warnings: List[str]) -> Optional[Dict[str, Any]]:
    if not preset:
        return None
    subset_script = _SCRIPT_DIR / "subset_cn_font.py"
    if not subset_script.is_file():
        warnings.append("同目录未找到 subset_cn_font.py，已跳过本地中文字体子集化（可稍后补跑）。")
        return {"ok": False, "skipped": True, "preset": preset, "reason": "subset_cn_font.py not found"}

    cmd = [
        sys.executable,
        str(subset_script),
        "build",
        str(target_dir),
        "--preset",
        preset,
        "--inject",
        "--apply-selectors",
        "display",
        "--json",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=90, check=False)
    except Exception as exc:
        warnings.append(f"字体子集化调用失败: {exc}")
        return {"ok": False, "preset": preset, "error": str(exc)}

    raw_out = (proc.stdout or "").strip()
    parsed: Optional[Dict[str, Any]] = None
    if raw_out:
        try:
            parsed = json.loads(raw_out)
        except ValueError:
            parsed = None

    if proc.returncode != 0:
        err_msg = (parsed or {}).get("error") or (proc.stderr or raw_out or f"exit {proc.returncode}").strip()[:300]
        warnings.append(f"字体子集化未成功完成: {err_msg}")
        return parsed if isinstance(parsed, dict) else {"ok": False, "preset": preset, "error": err_msg}

    return parsed if isinstance(parsed, dict) else {"ok": True, "preset": preset}


def _write_text(base_dir: Path, rel_path: str, content: str, written: List[str]) -> None:
    full = base_dir / rel_path
    full.parent.mkdir(parents=True, exist_ok=True)
    full.write_text(content, encoding="utf-8")
    written.append(rel_path)


def create_golden_project(
    target_dir: Path,
    *,
    prompt: str = "",
    blueprint_arg: Optional[str] = None,
    archetype_arg: Optional[str] = None,
    title_arg: Optional[str] = None,
    fullstack: bool = False,
    skip_api_template: bool = False,
    font_subset_arg: str = "auto",
    no_link_deps: bool = False,
    force: bool = False,
) -> Dict[str, Any]:
    warnings: List[str] = []
    target_dir = target_dir.expanduser()

    if target_dir.exists():
        if not target_dir.is_dir():
            return {"ok": False, "mode": "new", "dir": str(target_dir), "error": f"目标路径不是目录: {target_dir}"}
        if any(target_dir.iterdir()) and not force:
            return {
                "ok": False,
                "mode": "new",
                "dir": str(target_dir),
                "error": f"目标目录非空: {target_dir}（如需覆盖请传 --force）",
            }
    target_dir.mkdir(parents=True, exist_ok=True)
    target_real = target_dir.resolve()

    spec = _resolve_design_spec(prompt, blueprint_arg, archetype_arg, title_arg)
    resolved_font_preset = _resolve_font_subset_preset(font_subset_arg, spec["archetype"], spec["font_preset_id"])
    subset_script_path = _SCRIPT_DIR / "subset_cn_font.py"
    font_cmd_preset = resolved_font_preset or "auto"
    font_subset_cmd = (
        f"python3 {subset_script_path} build . --preset {font_cmd_preset} --inject --apply-selectors display --json"
    )

    files_written: List[str] = []
    _write_text(
        target_real,
        "DESIGN.md",
        blocks.render_design_md(
            title=spec["title"],
            site_kind=spec["site_kind"],
            blueprint_id=spec["blueprint_id"],
            archetype_label=spec["archetype_label"],
            diversity_group=spec["diversity_group"],
            palette=spec["palette"],
            typo=spec["typo"],
            visual_vehicle=spec["visual_vehicle"],
            anti_patterns=spec["anti_patterns"],
            prompt=prompt,
        ),
        files_written,
    )
    _write_text(target_real, "package.json", blocks.render_package_json(_slugify_pkg(target_real.name), font_subset_cmd), files_written)
    _write_text(target_real, "vite.config.mjs", blocks.VITE_CONFIG_MJS, files_written)
    _write_text(target_real, "tsconfig.json", blocks.TSCONFIG_JSON, files_written)
    _write_text(target_real, ".gitignore", blocks.GITIGNORE, files_written)
    _write_text(target_real, "index.html", blocks.render_index_html(spec["title"], spec["description"]), files_written)
    _write_text(
        target_real,
        "src/index.css",
        blocks.render_tokens_css(spec["palette"], spec["typo"], spec["radius"], include_tailwind=True),
        files_written,
    )
    _write_text(target_real, "src/main.tsx", blocks.SRC_MAIN_TSX, files_written)
    _write_text(target_real, "src/lib/utils.ts", blocks.SRC_LIB_UTILS_TS, files_written)

    # MIT UI primitives
    _write_text(target_real, "src/components/ui/Button.tsx", blocks.UI_BUTTON_TSX, files_written)
    _write_text(target_real, "src/components/ui/Card.tsx", blocks.UI_CARD_TSX, files_written)
    _write_text(target_real, "src/components/ui/Badge.tsx", blocks.UI_BADGE_TSX, files_written)
    _write_text(target_real, "src/components/ui/Input.tsx", blocks.UI_INPUT_TSX, files_written)
    _write_text(target_real, "src/components/ui/Modal.tsx", blocks.UI_MODAL_TSX, files_written)

    # Reusable interactive blocks
    _write_text(target_real, "src/components/blocks/SiteHeader.tsx", blocks.BLOCK_SITE_HEADER_TSX, files_written)
    _write_text(target_real, "src/components/blocks/HeroSection.tsx", blocks.BLOCK_HERO_SECTION_TSX, files_written)
    _write_text(target_real, "src/components/blocks/LightboxGallery.tsx", blocks.BLOCK_LIGHTBOX_GALLERY_TSX, files_written)
    _write_text(target_real, "src/components/blocks/ActionForm.tsx", blocks.BLOCK_ACTION_FORM_TSX, files_written)
    _write_text(target_real, "src/components/blocks/Reveal.tsx", blocks.BLOCK_REVEAL_TSX, files_written)
    _write_text(target_real, "src/components/blocks/SiteFooter.tsx", blocks.BLOCK_SITE_FOOTER_TSX, files_written)

    # Blueprint App.tsx
    _write_text(
        target_real,
        "src/App.tsx",
        blocks.render_app_tsx(spec["blueprint"], spec["title"], fullstack),
        files_written,
    )

    if fullstack and not skip_api_template:
        _write_text(target_real, "server/api.ts", blocks.SERVER_API_TS, files_written)

    linked_deps_from: Optional[str] = None
    if not no_link_deps:
        pool = detect_shared_node_modules()
        if pool is not None:
            linked_deps_from = link_shallow_node_modules(target_real, pool, warnings)
        else:
            warnings.append("未探测到共享 node_modules 依赖池，请先运行 npm install。")

    font_subset_res = run_font_subset(target_real, resolved_font_preset, warnings)

    return {
        "ok": True,
        "mode": "new",
        "dir": str(target_real),
        "blueprint": spec["blueprint"],
        "archetype": spec["archetype"],
        "linkedDepsFrom": linked_deps_from,
        "filesWritten": sorted(files_written),
        "fullstack": bool(fullstack),
        "fontSubset": font_subset_res,
        "warnings": warnings,
    }


def _read_text_safe(path: Path, max_bytes: int = 512 * 1024) -> str:
    try:
        with path.open("rb") as fh:
            raw = fh.read(max_bytes)
        if b"\x00" in raw:
            return ""
        return raw.decode("utf-8", errors="ignore")
    except OSError:
        return ""


def _strip_tags(fragment: str) -> str:
    cleaned = re.sub(r"<script[\s\S]*?</script>", " ", fragment, flags=re.IGNORECASE)
    cleaned = re.sub(r"<style[\s\S]*?</style>", " ", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = html_lib.unescape(cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def _extract_html_summary(html_text: str) -> Dict[str, Any]:
    title_m = re.search(r"<title\b[^>]*>([\s\S]*?)</title>", html_text, re.IGNORECASE)
    title = _strip_tags(title_m.group(1)) if title_m else ""

    h1_m = re.search(r"<h1\b[^>]*>([\s\S]*?)</h1>", html_text, re.IGNORECASE)
    h1 = _strip_tags(h1_m.group(1)) if h1_m else ""

    nav_links: List[Dict[str, str]] = []
    seen_nav = set()
    for m in re.finditer(r"""<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)</a>""", html_text, re.IGNORECASE):
        href = (m.group(1) if m.group(1) is not None else m.group(2) or "").strip()
        label = _strip_tags(m.group(3))
        if label and len(label) <= 40 and (href, label) not in seen_nav:
            seen_nav.add((href, label))
            nav_links.append({"label": label, "href": href or "(empty)"})
            if len(nav_links) >= 12:
                break

    paragraphs: List[str] = []
    for m in re.finditer(r"<p\b[^>]*>([\s\S]*?)</p>", html_text, re.IGNORECASE):
        txt = _strip_tags(m.group(1))
        if len(txt) >= 12:
            paragraphs.append(txt[:220])
            if len(paragraphs) >= 6:
                break

    return {"title": title, "h1": h1, "navLinks": nav_links, "paragraphs": paragraphs}


def inspect_site(target_raw: Path) -> Dict[str, Any]:
    target = target_raw.expanduser()
    if not target.exists():
        return {"ok": False, "mode": "inspect", "dir": str(target), "error": f"目标路径不存在: {target}"}

    is_single_file = target.is_file()
    if is_single_file:
        if target.suffix.lower() not in (".html", ".htm"):
            return {"ok": False, "mode": "inspect", "dir": str(target), "error": "单文件 inspect 仅支持 .html/.htm 文件"}
        root = target.resolve().parent
        entry_html_path: Optional[Path] = target.resolve()
    else:
        root = target.resolve()
        entry_html_path = root / "index.html" if (root / "index.html").is_file() else None

    pkg_path = root / "package.json"
    pkg_text = _read_text_safe(pkg_path) if pkg_path.is_file() else ""
    is_vite_react = (
        not is_single_file
        and pkg_path.is_file()
        and ((root / "src").is_dir() or '"vite"' in pkg_text or '"react"' in pkg_text)
    )

    api_files: List[str] = []
    if not is_single_file:
        for rel in RESERVED_API_FILES:
            cand = root / rel
            if cand.is_file() and not cand.is_symlink():
                api_files.append(rel)

    state_path = root / STATE_FILE_NAME
    has_site_state = (not is_single_file) and state_path.is_file() and not state_path.is_symlink()
    site_state: Optional[Dict[str, Any]] = None
    if has_site_state:
        try:
            parsed = json.loads(state_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                site_state = parsed
        except (OSError, ValueError):
            site_state = None

    has_design_md = (not is_single_file) and (root / "DESIGN.md").is_file()

    local_images: List[str] = []
    external_font_refs: List[Dict[str, str]] = []
    overseas_image_refs: List[Dict[str, str]] = []
    tailwind_cdn_refs: List[Dict[str, str]] = []
    font_synth_refs: List[str] = []
    dead_link_refs: List[str] = []
    api_endpoints_set = set()
    html_files: List[str] = []
    css_or_js_files: List[str] = []

    skip_dirs = set(SKIP_SCAN_DIRS)
    if is_vite_react:
        skip_dirs.update({"dist", "build", "out"})

    files_to_scan: List[Tuple[str, Path]] = []
    if is_single_file and entry_html_path is not None:
        files_to_scan.append((entry_html_path.name, entry_html_path))
    else:
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            kept = []
            for d in sorted(dirnames):
                if d in skip_dirs or d.startswith(".oc-retrofit-backup-"):
                    continue
                if (Path(dirpath) / d).is_symlink():
                    continue
                kept.append(d)
            dirnames[:] = kept

            for fn in sorted(filenames):
                full_f = Path(dirpath) / fn
                if full_f.is_symlink() or not full_f.is_file():
                    continue
                rel = full_f.relative_to(root).as_posix()
                files_to_scan.append((rel, full_f))

    for rel, full_f in files_to_scan:
        ext = full_f.suffix.lower()
        if ext in IMAGE_EXTS:
            local_images.append(rel)
        if ext in (".html", ".htm"):
            html_files.append(rel)
        elif ext in (".css", ".js", ".mjs", ".ts", ".tsx", ".jsx") and rel not in api_files:
            css_or_js_files.append(rel)

        if ext not in TEXT_SCAN_EXTS:
            continue
        text = _read_text_safe(full_f)
        if not text:
            continue

        for m in EXT_FONT_DOMAINS_RE.finditer(text):
            val = m.group(0)
            entry = {"file": rel, "ref": val}
            if entry not in external_font_refs:
                external_font_refs.append(entry)
        for m in OVERSEAS_IMG_RE.finditer(text):
            val = m.group(0)
            entry = {"file": rel, "ref": val}
            if entry not in overseas_image_refs:
                overseas_image_refs.append(entry)
        for m in TAILWIND_CDN_RE.finditer(text):
            val = m.group(0)
            entry = {"file": rel, "ref": val}
            if entry not in tailwind_cdn_refs:
                tailwind_cdn_refs.append(entry)
        if ext in (".html", ".htm", ".css") and FONT_SYNTH_NONE_RE.search(text):
            font_synth_refs.append(rel)
        if ext in (".html", ".htm", ".jsx", ".tsx") and DEAD_LINK_RE.search(text):
            dead_link_refs.append(rel)
        for m in API_ENDPOINT_RE.finditer(text):
            api_endpoints_set.add(m.group(1))

    if is_single_file:
        kind = "single-html"
    elif is_vite_react:
        kind = "vite-react"
    elif len(html_files) <= 1 and not css_or_js_files and not local_images:
        kind = "single-html"
    else:
        kind = "static-html"

    # Extract summary from entry HTML
    if entry_html_path is None and html_files:
        entry_html_path = root / html_files[0]
    html_summary = _extract_html_summary(_read_text_safe(entry_html_path)) if entry_html_path else {
        "title": "",
        "h1": "",
        "navLinks": [],
        "paragraphs": [],
    }

    if kind == "vite-react":
        rec_strategy = "in-place"
        rec_reason = "检测到已有 Vite+React 工程，推荐原地只增不覆升级（in-place），保护原业务代码与组件。"
    elif kind == "single-html":
        entry_size = entry_html_path.stat().st_size if entry_html_path and entry_html_path.is_file() else 0
        if entry_size < 12000 or tailwind_cdn_refs:
            rec_strategy = "migrate"
            rec_reason = "检测到单文件极简旧 HTML（或依赖运行时 Tailwind CDN），若需组件化重构可迁移至黄金脚手架（migrate），或快速原地增强（in-place）。"
        else:
            rec_strategy = "in-place"
            rec_reason = "检测到完整单文件 HTML，推荐原地无损注入排印/字体/微交互升级（in-place）。"
    else:
        rec_strategy = "in-place"
        rec_reason = "检测到结构清晰的静态站点，推荐原地无损升级（in-place）以 100% 保护原 HTML、图片、后端与发布状态。"

    protected_assets: List[str] = []
    for item in api_files:
        protected_assets.append(item)
    if has_site_state:
        protected_assets.append(STATE_FILE_NAME)
    if has_design_md:
        protected_assets.append("DESIGN.md")
    for img in sorted(local_images):
        if img not in protected_assets:
            protected_assets.append(img)

    return {
        "ok": True,
        "mode": "inspect",
        "dir": str(target.resolve() if is_single_file else root),
        "kind": kind,
        "fullstack": bool(api_files or api_endpoints_set),
        "apiFiles": sorted(api_files),
        "hasSiteState": has_site_state,
        "siteState": site_state,
        "hasDesignMd": has_design_md,
        "localImages": sorted(local_images),
        "externalFontRefs": external_font_refs,
        "overseasImageRefs": overseas_image_refs,
        "tailwindCdnRefs": tailwind_cdn_refs,
        "fontSynthesisNoneRefs": sorted(set(font_synth_refs)),
        "deadLinkRefs": sorted(set(dead_link_refs)),
        "apiEndpoints": sorted(api_endpoints_set),
        "recommendedStrategy": rec_strategy,
        "recommendedReason": rec_reason,
        "protectedAssets": protected_assets,
        "htmlSummary": html_summary,
    }


def _allocate_external_backup_dir(source_root: Path) -> Path:
    parent = source_root.parent
    stamp = time.strftime("%Y%m%d-%H%M%S")
    base_name = f".oc-retrofit-backup-{source_root.name}-{stamp}"
    cand = parent / base_name
    idx = 1
    while cand.exists():
        cand = parent / f"{base_name}-{idx}"
        idx += 1
    # Safety invariant: backup dir MUST be strictly outside source_root
    cand_res = cand.resolve()
    src_res = source_root.resolve()
    if cand_res == src_res or src_res in cand_res.parents:
        raise ValueError(f"backup directory must be outside site root: {cand_res}")
    return cand


def _backup_file_once(source_root: Path, rel_path: str, backup_dir: Path, backed_up: set, dry_run: bool) -> None:
    if dry_run or rel_path in backed_up:
        return
    src = source_root / rel_path
    if not src.is_file():
        return
    dst = backup_dir / rel_path
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    backed_up.add(rel_path)


def _strip_external_fonts_from_html(text: str, rel: str, stripped: List[str]) -> str:
    def _repl_link(match: re.Match[str]) -> str:
        raw = match.group(0).strip()
        href_m = re.search(r"""\bhref\s*=\s*["']([^"']+)["']""", raw, re.IGNORECASE)
        stripped.append(f"{rel}: {href_m.group(1) if href_m else raw[:120]}")
        return ""

    def _repl_import(match: re.Match[str]) -> str:
        raw = match.group(0).strip()
        stripped.append(f"{rel}: {raw[:140]}")
        return ""

    out = HTML_EXT_FONT_LINK_RE.sub(_repl_link, text)
    out = CSS_EXT_FONT_IMPORT_RE.sub(_repl_import, out)
    return out


def _strip_external_fonts_from_css(text: str, rel: str, stripped: List[str]) -> str:
    def _repl_import(match: re.Match[str]) -> str:
        raw = match.group(0).strip()
        stripped.append(f"{rel}: {raw[:140]}")
        return ""

    return CSS_EXT_FONT_IMPORT_RE.sub(_repl_import, text)


def _inject_upgrade_css_into_html(html_text: str, css_href: str) -> str:
    lines = [UPGRADE_MARKER_START]
    if not VIEWPORT_META_RE.search(html_text):
        lines.append('    <meta name="viewport" content="width=device-width, initial-scale=1.0" />')
    lines.append(f'    <link rel="stylesheet" href="{css_href}" />')
    lines.append(f"    {UPGRADE_MARKER_END}")
    block = "\n".join(lines)

    if UPGRADE_BLOCK_RE.search(html_text):
        return UPGRADE_BLOCK_RE.sub(lambda _: block, html_text, count=1)

    head_close = re.search(r"</head>", html_text, re.IGNORECASE)
    if head_close:
        idx = head_close.start()
        return html_text[:idx] + f"    {block}\n  " + html_text[idx:]

    head_open = re.search(r"<head\b[^>]*>", html_text, re.IGNORECASE)
    if head_open:
        idx = head_open.end()
        return html_text[:idx] + f"\n    {block}\n" + html_text[idx:]

    return f"{block}\n" + html_text


def _render_retrofit_plan_md(
    source_root: Path,
    target_root: Path,
    info: Dict[str, Any],
    image_map: List[Tuple[str, str]],
    copied_apis: List[str],
    spec: Dict[str, Any],
) -> str:
    site_state = info.get("siteState") or {}
    slug = site_state.get("slug") or "<请填入原站点slug>"
    site_id = site_state.get("siteId") or "（原站无 .oc-site-state.json）"
    edge_rev = site_state.get("edgeRevision")
    content_sha = site_state.get("contentSha256") or "（无）"

    summary = info.get("htmlSummary") or {}
    orig_title = summary.get("title") or "（未检测到 <title>）"
    orig_h1 = summary.get("h1") or "（未检测到 <h1>）"
    nav_links = summary.get("navLinks") or []
    paragraphs = summary.get("paragraphs") or []

    img_rows = (
        "\n".join(f"| `{src}` | `{dst}` |" for src, dst in image_map)
        if image_map
        else "| （原站无本地图片） | — |"
    )
    api_list = "\n".join(f"- 已无损复制后端入口：`{a}`" for a in copied_apis) if copied_apis else "- 原站无 `server/api.*` 后端文件"
    ep_list = "\n".join(f"- `{ep}`" for ep in info.get("apiEndpoints", [])) if info.get("apiEndpoints") else "- 未检测到前端 `/api/*` 调用"
    nav_list = (
        "\n".join(f"- [{item['label']}]({item['href']})" for item in nav_links)
        if nav_links
        else "- 未提取到显式导航链接"
    )
    para_list = "\n".join(f"- {p}" for p in paragraphs) if paragraphs else "- 未提取到正文段落摘要"

    rev_flags = ""
    if site_state.get("siteId"):
        rev_flags += f" --base-site-id {site_state['siteId']}"
    if isinstance(edge_rev, int):
        rev_flags += f" --base-rev {edge_rev}"
    if isinstance(site_state.get("contentSha256"), str) and len(site_state["contentSha256"]) == 64:
        rev_flags += f" --base-sha {site_state['contentSha256']}"

    return f"""# RETROFIT_PLAN.md — 已有站点平滑迁移交接文档

> 由 `scaffold_site.py retrofit --strategy migrate` 自动生成。请按本文档将原站文案、图片与接口精准承接到新黄金脚手架中，切勿丢失原站后端与版本锁。

## 1. 迁移源与目标概况
- **原站点路径**：`{source_root}`（识别类型：`{info['kind']}`）
- **新工程路径**：`{target_root}`（蓝图：`{spec['blueprint']}` ｜ 审美原型：`{spec['archetype']}`）
- **原站 `<title>`**：{orig_title}
- **原站 `<h1>`**：{orig_h1}

## 2. 发布状态与版本锁（来自原 `.oc-site-state.json`）
| 字段 | 原站值 |
|---|---|
| `slug` | `{slug}` |
| `siteId` | `{site_id}` |
| `edgeRevision` | `{edge_rev if edge_rev is not None else '（无）'}` |
| `contentSha256` | `{content_sha}` |

构建验收通过后，使用以下命令安全覆盖发布原站（不丢后端与乐观锁校验）：

```bash
./node_modules/.bin/vite build
oc-site audit ./dist
oc-site publish ./dist --slug {slug}{rev_flags}
```

## 3. 已无损保留的后端与 `/api/*` 契约
{api_list}

### 原站检测到的 `/api/*` 路由引用
{ep_list}

## 4. 已无损复制的本地图片映射（`public/images/`）
| 原站相对路径 | 新工程路径（前端引用 `./images/...`） |
|---|---|
{img_rows}

## 5. 原站导航与文案摘录（供承接业务内容）
### 导航链接
{nav_list}

### 主要段落摘要
{para_list}

## 6. 原站风险诊断（迁移后须全部归零）
- 墙外字体引用数：`{len(info.get('externalFontRefs', []))}`（新工程已彻底零外链）
- 海外图床引用数：`{len(info.get('overseasImageRefs', []))}`（请全部替换为 `public/images/` 本地 WebP）
- `cdn.tailwindcss.com` 引用数：`{len(info.get('tailwindCdnRefs', []))}`（新工程已切至编译期 Tailwind CSS v4）
- 死链风险文件数：`{len(info.get('deadLinkRefs', []))}`
"""


def retrofit_site(
    source_raw: Path,
    *,
    strategy_arg: str = "auto",
    out_raw: Optional[Path] = None,
    prompt: str = "",
    blueprint_arg: Optional[str] = None,
    archetype_arg: Optional[str] = None,
    title_arg: Optional[str] = None,
    strip_external_fonts: bool = False,
    font_subset_arg: str = "auto",
    no_link_deps: bool = False,
    dry_run: bool = False,
    force: bool = False,
) -> Dict[str, Any]:
    warnings: List[str] = []
    info = inspect_site(source_raw)
    if not info.get("ok"):
        return {
            "ok": False,
            "mode": "retrofit",
            "strategy": strategy_arg,
            "sourceDir": str(source_raw),
            "targetDir": str(out_raw) if out_raw else str(source_raw),
            "backupDir": None,
            "protectedAssets": [],
            "filesWritten": [],
            "skippedExisting": [],
            "strippedExternalFonts": [],
            "retrofitPlanPath": None,
            "fontSubset": None,
            "dryRun": dry_run,
            "warnings": warnings,
            "error": info.get("error", "inspect failed"),
        }

    src_path = source_raw.expanduser().resolve()
    is_single_file = src_path.is_file()
    source_root = src_path.parent if is_single_file else src_path
    protected_assets: List[str] = list(info["protectedAssets"])

    strategy = strategy_arg
    if strategy == "auto":
        strategy = info["recommendedStrategy"]
        if strategy == "migrate" and not out_raw:
            strategy = "in-place"
            warnings.append("auto 模式下未传 --out，已自动选用 in-place 原地无损升级。")

    if strategy == "migrate":
        if not out_raw:
            return {
                "ok": False,
                "mode": "retrofit",
                "strategy": "migrate",
                "sourceDir": str(source_root),
                "targetDir": "",
                "backupDir": None,
                "protectedAssets": protected_assets,
                "filesWritten": [],
                "skippedExisting": [],
                "strippedExternalFonts": [],
                "retrofitPlanPath": None,
                "fontSubset": None,
                "dryRun": dry_run,
                "warnings": warnings,
                "error": "migrate 策略必须显式提供 --out <new_dir>",
            }
        out_real = out_raw.expanduser().resolve()
        if out_real == source_root or source_root in out_real.parents or out_real in source_root.parents:
            return {
                "ok": False,
                "mode": "retrofit",
                "strategy": "migrate",
                "sourceDir": str(source_root),
                "targetDir": str(out_real),
                "backupDir": None,
                "protectedAssets": protected_assets,
                "filesWritten": [],
                "skippedExisting": [],
                "strippedExternalFonts": [],
                "retrofitPlanPath": None,
                "fontSubset": None,
                "dryRun": dry_run,
                "warnings": warnings,
                "error": "--out 目标目录不能与源站点目录相同或互为父子目录",
            }

        summary = info.get("htmlSummary") or {}
        inferred_title = title_arg or summary.get("title") or summary.get("h1") or source_root.name
        spec = _resolve_design_spec(prompt, blueprint_arg, archetype_arg, inferred_title)

        image_map: List[Tuple[str, str]] = []
        used_dst = set()
        for rel_img in info["localImages"]:
            stripped_rel = rel_img
            for prefix in ("public/images/", "images/", "public/"):
                if stripped_rel.startswith(prefix):
                    stripped_rel = stripped_rel[len(prefix):]
                    break
            dst_rel = f"public/images/{stripped_rel}"
            if dst_rel in used_dst:
                stem = Path(stripped_rel).stem
                suf = Path(stripped_rel).suffix
                dst_rel = f"public/images/{stem}-{len(used_dst)}{suf}"
            used_dst.add(dst_rel)
            image_map.append((rel_img, dst_rel))

        if dry_run:
            planned_files = ["DESIGN.md", "package.json", "vite.config.mjs", "index.html", "src/App.tsx", "RETROFIT_PLAN.md"]
            planned_files.extend(dst for _, dst in image_map)
            planned_files.extend(info["apiFiles"])
            return {
                "ok": True,
                "mode": "retrofit",
                "strategy": "migrate",
                "sourceDir": str(source_root),
                "targetDir": str(out_real),
                "backupDir": None,
                "protectedAssets": protected_assets,
                "filesWritten": sorted(set(planned_files)),
                "skippedExisting": [],
                "strippedExternalFonts": [],
                "retrofitPlanPath": str(out_real / "RETROFIT_PLAN.md"),
                "fontSubset": None,
                "dryRun": True,
                "warnings": warnings,
            }

        has_orig_api = bool(info["apiFiles"])
        new_res = create_golden_project(
            out_real,
            prompt=prompt,
            blueprint_arg=spec["blueprint"],
            archetype_arg=spec["archetype"],
            title_arg=inferred_title,
            fullstack=bool(info["fullstack"]),
            skip_api_template=has_orig_api,
            font_subset_arg="none",  # run font subset after copying plan/assets
            no_link_deps=no_link_deps,
            force=force,
        )
        if not new_res.get("ok"):
            return {
                "ok": False,
                "mode": "retrofit",
                "strategy": "migrate",
                "sourceDir": str(source_root),
                "targetDir": str(out_real),
                "backupDir": None,
                "protectedAssets": protected_assets,
                "filesWritten": [],
                "skippedExisting": [],
                "strippedExternalFonts": [],
                "retrofitPlanPath": None,
                "fontSubset": None,
                "dryRun": False,
                "warnings": warnings + list(new_res.get("warnings", [])),
                "error": new_res.get("error", "failed to create target scaffold"),
            }

        files_written = list(new_res["filesWritten"])
        warnings.extend(new_res.get("warnings", []))

        # Losslessly copy local images
        for src_rel, dst_rel in image_map:
            src_f = source_root / src_rel
            dst_f = out_real / dst_rel
            if src_f.is_file():
                dst_f.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_f, dst_f)
                files_written.append(dst_rel)

        # Losslessly copy original server API files
        copied_apis: List[str] = []
        for api_rel in info["apiFiles"]:
            src_f = source_root / api_rel
            dst_f = out_real / api_rel
            if src_f.is_file():
                dst_f.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_f, dst_f)
                files_written.append(api_rel)
                copied_apis.append(api_rel)

        plan_content = _render_retrofit_plan_md(source_root, out_real, info, image_map, copied_apis, spec)
        _write_text(out_real, "RETROFIT_PLAN.md", plan_content, files_written)

        resolved_font_preset = _resolve_font_subset_preset(font_subset_arg, spec["archetype"], spec["font_preset_id"])
        font_subset_res = run_font_subset(out_real, resolved_font_preset, warnings)

        return {
            "ok": True,
            "mode": "retrofit",
            "strategy": "migrate",
            "sourceDir": str(source_root),
            "targetDir": str(out_real),
            "backupDir": None,
            "protectedAssets": protected_assets,
            "filesWritten": sorted(set(files_written)),
            "skippedExisting": [],
            "strippedExternalFonts": [],
            "retrofitPlanPath": str(out_real / "RETROFIT_PLAN.md"),
            "fontSubset": font_subset_res,
            "dryRun": False,
            "warnings": warnings,
        }

    # ── strategy == "in-place" ───────────────────────────────────────────────
    summary = info.get("htmlSummary") or {}
    inferred_title = title_arg or summary.get("title") or summary.get("h1") or source_root.name
    spec = _resolve_design_spec(prompt, blueprint_arg, archetype_arg, inferred_title)

    backup_dir = _allocate_external_backup_dir(source_root)
    backed_up_files: set = set()
    files_written: List[str] = []
    skipped_existing: List[str] = []
    stripped_external_fonts: List[str] = []

    if not dry_run:
        backup_dir.mkdir(parents=True, exist_ok=True)

    # 1) Create DESIGN.md only if absent
    design_rel = "DESIGN.md"
    if (source_root / design_rel).exists():
        skipped_existing.append(design_rel)
    else:
        if not dry_run:
            _write_text(
                source_root,
                design_rel,
                blocks.render_design_md(
                    title=spec["title"],
                    site_kind=spec["site_kind"],
                    blueprint_id=spec["blueprint_id"],
                    archetype_label=spec["archetype_label"],
                    diversity_group=spec["diversity_group"],
                    palette=spec["palette"],
                    typo=spec["typo"],
                    visual_vehicle=spec["visual_vehicle"],
                    anti_patterns=spec["anti_patterns"],
                    prompt=prompt,
                ),
                files_written,
            )
        else:
            files_written.append(design_rel)

    # 2) Optional strip external fonts across HTML & CSS (never touching protected assets)
    if strip_external_fonts:
        skip_dirs = set(SKIP_SCAN_DIRS)
        if info["kind"] == "vite-react":
            skip_dirs.update({"dist", "build", "out"})

        candidate_files: List[Tuple[str, Path]] = []
        if is_single_file:
            candidate_files.append((src_path.name, src_path))
        else:
            for dirpath, dirnames, filenames in os.walk(source_root, followlinks=False):
                dirnames[:] = [
                    d for d in sorted(dirnames)
                    if d not in skip_dirs and not d.startswith(".oc-retrofit-backup-") and not (Path(dirpath) / d).is_symlink()
                ]
                for fn in sorted(filenames):
                    fp = Path(dirpath) / fn
                    if fp.is_symlink() or not fp.is_file():
                        continue
                    rel = fp.relative_to(source_root).as_posix()
                    if rel in info["apiFiles"] or rel == STATE_FILE_NAME or rel == "styles/oc-craft-upgrade.css":
                        continue
                    if fp.suffix.lower() in (".html", ".htm", ".css"):
                        candidate_files.append((rel, fp))

        for rel, fp in candidate_files:
            orig_text = _read_text_safe(fp)
            if not orig_text:
                continue
            ext = fp.suffix.lower()
            if ext in (".html", ".htm"):
                new_text = _strip_external_fonts_from_html(orig_text, rel, stripped_external_fonts)
            else:
                new_text = _strip_external_fonts_from_css(orig_text, rel, stripped_external_fonts)
            if new_text != orig_text:
                _backup_file_once(source_root, rel, backup_dir, backed_up_files, dry_run)
                if not dry_run:
                    fp.write_text(new_text, encoding="utf-8")
                files_written.append(rel)

    # 3) Apply kind-specific non-destructive upgrades
    if info["kind"] in ("static-html", "single-html"):
        upgrade_css_rel = "styles/oc-craft-upgrade.css"
        if (source_root / upgrade_css_rel).exists():
            _backup_file_once(source_root, upgrade_css_rel, backup_dir, backed_up_files, dry_run)
        if not dry_run:
            _write_text(
                source_root,
                upgrade_css_rel,
                blocks.render_retrofit_upgrade_css(spec["palette"], spec["typo"], spec["radius"]),
                files_written,
            )
        else:
            files_written.append(upgrade_css_rel)

        entry_rel = src_path.name if is_single_file else "index.html"
        entry_fp = source_root / entry_rel
        if entry_fp.is_file():
            orig_html = _read_text_safe(entry_fp)
            updated_html = _inject_upgrade_css_into_html(orig_html, "./styles/oc-craft-upgrade.css")
            if updated_html != orig_html:
                _backup_file_once(source_root, entry_rel, backup_dir, backed_up_files, dry_run)
                if not dry_run:
                    entry_fp.write_text(updated_html, encoding="utf-8")
                files_written.append(entry_rel)
        else:
            warnings.append(f"未找到入口 HTML ({entry_rel})，已仅写出 {upgrade_css_rel}。")
    else:
        # vite-react: strictly add-only (never overwrite existing project files!)
        add_only_files = [
            ("src/styles/oc-craft-tokens.css", blocks.render_tokens_css(spec["palette"], spec["typo"], spec["radius"], include_tailwind=False)),
            ("src/lib/utils.ts", blocks.SRC_LIB_UTILS_TS),
            ("src/components/ui/Button.tsx", blocks.UI_BUTTON_TSX),
            ("src/components/ui/Card.tsx", blocks.UI_CARD_TSX),
            ("src/components/ui/Badge.tsx", blocks.UI_BADGE_TSX),
            ("src/components/ui/Input.tsx", blocks.UI_INPUT_TSX),
            ("src/components/ui/Modal.tsx", blocks.UI_MODAL_TSX),
        ]
        for rel, content in add_only_files:
            if (source_root / rel).exists():
                skipped_existing.append(rel)
            else:
                if not dry_run:
                    _write_text(source_root, rel, content, files_written)
                else:
                    files_written.append(rel)

        # Mount shallow writable shared node_modules if missing
        if not no_link_deps and not (source_root / "node_modules").exists() and not dry_run:
            pool = detect_shared_node_modules()
            if pool is not None:
                link_shallow_node_modules(source_root, pool, warnings)
            else:
                warnings.append("vite-react 工程缺少 node_modules 且未探测到共享依赖池。")

    # Write backup manifest outside site root
    if not dry_run:
        # Snapshot entry index.html into backup if not already backed up (e.g. font-subset may touch it)
        if (source_root / "index.html").is_file() and "index.html" not in backed_up_files:
            _backup_file_once(source_root, "index.html", backup_dir, backed_up_files, dry_run)
        manifest = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "sourceDir": str(source_root),
            "strategy": "in-place",
            "backedUpFiles": sorted(backed_up_files),
            "protectedAssets": protected_assets,
        }
        (backup_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # 4) Optional local CN font subsetting
    font_subset_res: Optional[Dict[str, Any]] = None
    resolved_font_preset = _resolve_font_subset_preset(font_subset_arg, spec["archetype"], spec["font_preset_id"])
    if not dry_run and resolved_font_preset:
        font_subset_res = run_font_subset(source_root, resolved_font_preset, warnings)

    return {
        "ok": True,
        "mode": "retrofit",
        "strategy": "in-place",
        "sourceDir": str(source_root),
        "targetDir": str(source_root),
        "backupDir": str(backup_dir),
        "protectedAssets": protected_assets,
        "filesWritten": sorted(set(files_written)),
        "skippedExisting": sorted(set(skipped_existing)),
        "strippedExternalFonts": stripped_external_fonts,
        "retrofitPlanPath": None,
        "fontSubset": font_subset_res,
        "dryRun": dry_run,
        "warnings": warnings,
    }


def _print_human(res: Dict[str, Any]) -> None:
    mode = res.get("mode", "")
    if not res.get("ok"):
        print(f"[scaffold_site:{mode}] ERROR: {res.get('error', 'unknown error')}", file=sys.stderr)
        return
    if mode == "new":
        print(f"[scaffold_site:new] 已生成黄金站点：{res['dir']}")
        print(f"  蓝图: {res['blueprint']} | 原型: {res['archetype']} | 全栈: {res['fullstack']}")
        print(f"  依赖池: {res['linkedDepsFrom'] or '未链接'} | 写入文件: {len(res['filesWritten'])} 个")
    elif mode == "inspect":
        print(f"[scaffold_site:inspect] 站点盘点：{res['dir']}")
        print(f"  类型: {res['kind']} | 全栈: {res['fullstack']} | 推荐策略: {res['recommendedStrategy']}")
        print(f"  受保护资产: {len(res['protectedAssets'])} 项 | 墙外字体: {len(res['externalFontRefs'])} | 海外图床: {len(res['overseasImageRefs'])}")
    elif mode == "retrofit":
        print(f"[scaffold_site:retrofit:{res['strategy']}] 改造完成（dryRun={res['dryRun']}）")
        print(f"  源目录: {res['sourceDir']} -> 目标目录: {res['targetDir']}")
        if res.get("backupDir"):
            print(f"  外部备份: {res['backupDir']}")
        if res.get("retrofitPlanPath"):
            print(f"  迁移交接文档: {res['retrofitPlanPath']}")
        print(f"  写入: {len(res['filesWritten'])} | 保护跳过: {len(res['skippedExisting'])} | 剥离墙外字体: {len(res['strippedExternalFonts'])}")
    for w in res.get("warnings") or []:
        print(f"  [warn] {w}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="OpenClaude 黄金建站脚手架与已有站点双模式改造引擎")
    sub = parser.add_subparsers(dest="command", required=True)

    # Subcommand 1: new
    p_new = sub.add_parser("new", help="从 0 到 1 新建零安装 Vite 8 + React 19 + Tailwind v4 黄金站点")
    p_new.add_argument("target_dir", help="新建站点输出目录")
    p_new.add_argument("--prompt", default="", help="一句话建站需求（自动调用 design_recommend.py 路由）")
    p_new.add_argument("--blueprint", choices=BLUEPRINT_CHOICES, default=None, help="场景蓝图")
    p_new.add_argument("--archetype", choices=ARCHETYPE_CHOICES, default=None, help="审美原型")
    p_new.add_argument("--title", default=None, help="站点标题")
    p_new.add_argument("--fullstack", action="store_true", help="生成标准 oc-site server/api.ts（SQLite）")
    p_new.add_argument("--font-subset", choices=FONT_SUBSET_CHOICES, default="auto", help="中文字体子集预设")
    p_new.add_argument("--no-link-deps", action="store_true", help="不挂载容器共享 node_modules 依赖池")
    p_new.add_argument("--force", action="store_true", help="允许写入已有非空目录")
    p_new.add_argument("--json", action="store_true", help="输出结构化 JSON")

    # Subcommand 2: inspect
    p_ins = sub.add_parser("inspect", help="改造已有站点前的无损盘点与风险扫描")
    p_ins.add_argument("existing_dir", help="已有站点目录或单 HTML 文件")
    p_ins.add_argument("--json", action="store_true", help="输出结构化 JSON")

    # Subcommand 3: retrofit
    p_ret = sub.add_parser("retrofit", help="改造已有站点（支持 in-place 原地无损升级与 migrate 平滑迁移）")
    p_ret.add_argument("existing_dir", help="已有站点目录或单 HTML 文件")
    p_ret.add_argument("--strategy", choices=("auto", "in-place", "migrate"), default="auto", help="改造策略")
    p_ret.add_argument("--out", default=None, help="migrate 策略的目标新目录（不可与源目录重合或互为父子）")
    p_ret.add_argument("--prompt", default="", help="改版目标需求描述（用于语义色板与 DESIGN.md）")
    p_ret.add_argument("--blueprint", choices=BLUEPRINT_CHOICES, default=None, help="migrate 策略下的目标蓝图")
    p_ret.add_argument("--archetype", choices=ARCHETYPE_CHOICES, default=None, help="审美原型")
    p_ret.add_argument("--title", default=None, help="站点标题覆写")
    p_ret.add_argument("--strip-external-fonts", action="store_true", help="安全移除 Google Fonts / Typekit 等墙外字体链接")
    p_ret.add_argument("--font-subset", choices=FONT_SUBSET_CHOICES, default="auto", help="本地中文字体子集化预设")
    p_ret.add_argument("--no-link-deps", action="store_true", help="不挂载容器共享 node_modules 依赖池")
    p_ret.add_argument("--dry-run", action="store_true", help="仅预演输出计划，不修改磁盘文件")
    p_ret.add_argument("--force", action="store_true", help="允许 migrate 写入已存在的非空目标目录")
    p_ret.add_argument("--json", action="store_true", help="输出结构化 JSON")

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    ns = parser.parse_args(argv)

    if ns.command == "new":
        res = create_golden_project(
            Path(ns.target_dir),
            prompt=ns.prompt,
            blueprint_arg=ns.blueprint,
            archetype_arg=ns.archetype,
            title_arg=ns.title,
            fullstack=ns.fullstack,
            font_subset_arg=ns.font_subset,
            no_link_deps=ns.no_link_deps,
            force=ns.force,
        )
    elif ns.command == "inspect":
        res = inspect_site(Path(ns.existing_dir))
    else:
        res = retrofit_site(
            Path(ns.existing_dir),
            strategy_arg=ns.strategy,
            out_raw=Path(ns.out) if ns.out else None,
            prompt=ns.prompt,
            blueprint_arg=ns.blueprint,
            archetype_arg=ns.archetype,
            title_arg=ns.title,
            strip_external_fonts=ns.strip_external_fonts,
            font_subset_arg=ns.font_subset,
            no_link_deps=ns.no_link_deps,
            dry_run=ns.dry_run,
            force=ns.force,
        )

    if ns.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        _print_human(res)
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
