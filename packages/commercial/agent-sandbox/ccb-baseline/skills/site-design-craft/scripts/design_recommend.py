#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
design_recommend.py — 纯 Python stdlib (<100ms) 中英双语 BM25 行业设计推荐器。

将普通人的一句话需求（中文或英文）确定性路由到：
  - site-kind（place / service / product / portfolio / event / software / utility）
  - 6 类普通人零追问蓝图（含必选信息架构与防翻车铁律）
  - 差异化行业色板 Token（全 WCAG AA 校验，打破暖奶油+陶土红千站一面撞车）
  - 国内零墙外白屏字体栈与中文排印标尺
  - 核心视觉载具、板块节奏与行业禁忌清单

用法：
  python3 scripts/design_recommend.py "给我开的社区手冲咖啡馆「巷口慢焙」做个官网，能看招牌豆子和预约手冲体验"
  python3 scripts/design_recommend.py "帮我做个胶片街拍作品集网站，要高级一点，点开能看大图" --json
  python3 scripts/design_recommend.py "SaaS analytics dashboard" --top 3
"""

import argparse
import json
import math
import re
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Dict, List, Tuple

_SKILL_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = _SKILL_ROOT / "references" if (_SKILL_ROOT / "references" / "industries.json").is_file() else _SKILL_ROOT / "data"

_EN_STOPWORDS = frozenset({
    "a", "an", "the", "for", "of", "to", "in", "on", "with", "and", "or",
    "my", "our", "me", "make", "build", "create", "website", "site", "web",
    "page", "need", "want", "please", "good", "nice", "modern",
})

_ZH_STOPWORDS = frozenset({
    "的", "了", "和", "与", "是", "在", "做", "个", "一个", "帮", "我", "帮我",
    "给", "做个", "网站", "网页", "官网", "页面", "需要", "想要", "可以", "能",
    "要", "一点", "好看", "高级", "漂亮", "一下", "我们", "自己", "开", "开的",
})


def _luminance(hex_color: str) -> float:
    h = hex_color.strip().lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    rgb = [int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    lin = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb]
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]


def contrast_ratio(hex_a: str, hex_b: str) -> float:
    la, lb = _luminance(hex_a), _luminance(hex_b)
    return round((max(la, lb) + 0.05) / (min(la, lb) + 0.05), 2)


def tokenize(text: str) -> List[str]:
    """Bilingual tokenizer: English words + CJK unigrams & bigrams."""
    if not text:
        return []
    lowered = text.lower()
    tokens: List[str] = []

    # English alphanumeric terms
    for w in re.findall(r"[a-z0-9][a-z0-9\-]*", lowered):
        if w in _EN_STOPWORDS:
            continue
        tokens.append(w)
        if len(w) > 4 and w.endswith("s") and not w.endswith("ss"):
            tokens.append(w[:-1])

    # CJK runs -> unigrams + bigrams (fast and high recall for BM25)
    for run in re.findall(r"[\u4e00-\u9fff]+", lowered):
        n = len(run)
        for i in range(n):
            ch = run[i]
            if ch not in _ZH_STOPWORDS:
                tokens.append(ch)
            if i + 2 <= n:
                bg = run[i:i + 2]
                if bg not in _ZH_STOPWORDS:
                    tokens.append(bg)
    return tokens


class BM25Index:
    def __init__(self, docs: List[List[str]], k1: float = 1.5, b: float = 0.75):
        self.docs = docs
        self.k1 = k1
        self.b = b
        self.N = len(docs)
        self.avgdl = sum(len(d) for d in docs) / max(1, self.N)
        self.doc_freqs: List[Counter] = [Counter(d) for d in docs]
        df: Dict[str, int] = defaultdict(int)
        for c in self.doc_freqs:
            for term in c:
                df[term] += 1
        self.idf: Dict[str, float] = {
            term: math.log((self.N - freq + 0.5) / (freq + 0.5) + 1.0)
            for term, freq in df.items()
        }

    def score(self, query_tokens: List[str], doc_idx: int) -> float:
        tf_map = self.doc_freqs[doc_idx]
        dl = len(self.docs[doc_idx])
        s = 0.0
        for t in query_tokens:
            if t not in tf_map:
                continue
            tf = tf_map[t]
            idf = self.idf.get(t, 0.0)
            denom = tf + self.k1 * (1.0 - self.b + self.b * (dl / max(1.0, self.avgdl)))
            s += idf * (tf * (self.k1 + 1.0)) / denom
        return s


def load_data() -> Tuple[List[dict], dict, dict]:
    industries = json.loads((DATA_DIR / "industries.json").read_text(encoding="utf-8"))["industries"]
    blueprints = json.loads((DATA_DIR / "blueprints.json").read_text(encoding="utf-8"))
    fonts = json.loads((DATA_DIR / "cn-font-presets.json").read_text(encoding="utf-8"))
    return industries, blueprints, fonts


def recommend(query: str, top_k: int = 1, avoid_group: str = "") -> dict:
    t0 = time.perf_counter()
    industries, bp_data, font_data = load_data()

    corpus: List[List[str]] = []
    for ind in industries:
        # Weight explicit keywords higher by repeating them once
        text_parts = [
            ind["name_zh"],
            ind["name_en"],
            ind.get("source_category", ""),
            ind["site_kind"],
            " ".join(ind.get("keywords_zh", [])),
            " ".join(ind.get("keywords_zh", [])),
            " ".join(ind.get("keywords_en", [])),
            " ".join(ind.get("keywords_en", [])),
            ind.get("visual_vehicle", ""),
        ]
        corpus.append(tokenize(" ".join(text_parts)))

    bm25 = BM25Index(corpus)
    q_tokens = tokenize(query)
    q_lower = query.lower()
    q_padded = " " + re.sub(r"[^a-z0-9\-]+", " ", q_lower) + " "

    scored: List[Tuple[float, List[str], dict]] = []
    for idx, ind in enumerate(industries):
        if avoid_group and ind.get("diversity_group") == avoid_group:
            continue
        score = bm25.score(q_tokens, idx)
        matched_kw: List[str] = []

        # Exact phrase bonus for high-precision Chinese & English industry signals
        for kw in ind.get("keywords_zh", []):
            if kw and kw in query:
                score += 6.0 + len(kw) * 1.5
                matched_kw.append(kw)
        for kw in ind.get("keywords_en", []):
            kw_l = kw.lower()
            if kw_l and f" {kw_l} " in q_padded:
                score += 6.0 + len(kw_l) * 0.4
                matched_kw.append(kw)

        scored.append((score, matched_kw, ind))

    scored.sort(key=lambda x: x[0], reverse=True)

    # Graceful fallback if completely unclassifiable query
    if not scored or scored[0][0] <= 0.1:
        fallback_ind = next((x for x in industries if x["id"] == "personal-creator"), industries[0])
        scored = [(0.5, ["fallback"], fallback_ind)] + [x for x in scored if x[2]["id"] != fallback_ind["id"]]

    site_kinds = bp_data["site_kinds"]
    blueprints = bp_data["blueprints"]
    font_presets = font_data["presets"]

    def enrich(item: Tuple[float, List[str], dict]) -> dict:
        sc, kws, ind = item
        sk_id = ind["site_kind"]
        bp_id = ind["blueprint"]
        fp_id = ind["font_preset"]
        pal = ind["palette"]
        return {
            "id": ind["id"],
            "score": round(sc, 2),
            "matched_keywords": kws[:8],
            "industry_zh": ind["name_zh"],
            "industry_en": ind["name_en"],
            "site_kind": sk_id,
            "site_kind_meta": site_kinds[sk_id],
            "blueprint": blueprints[bp_id],
            "archetype": ind["archetype"],
            "diversity_group": ind["diversity_group"],
            "mode": ind["mode"],
            "palette": pal,
            "contrast_checks": {
                "fg_vs_bg": contrast_ratio(pal["--fg"], pal["--bg"]),
                "muted_vs_bg": contrast_ratio(pal["--muted"], pal["--bg"]),
                "faint_vs_bg": contrast_ratio(pal["--faint"], pal["--bg"]),
                "on_accent_vs_accent": contrast_ratio(pal["--on-accent"], pal["--accent"]),
                "accent_vs_bg": contrast_ratio(pal["--accent"], pal["--bg"]),
            },
            "cn_typography": {
                "preset_id": fp_id,
                **font_presets[fp_id],
                "policy": font_data["policy"],
            },
            "visual_vehicle": ind["visual_vehicle"],
            "section_rhythm": ind["section_rhythm"],
            "anti_patterns": ind["anti_patterns"],
            "motion_tokens": {
                "--ease-out": "cubic-bezier(0.23, 1, 0.32, 1)",
                "--ease-in-out": "cubic-bezier(0.77, 0, 0.175, 1)",
                "button_active_scale": "scale(0.97) 140ms var(--ease-out)",
                "ui_duration_cap": "< 300ms (高频操作零动画，严禁 transition: all)",
            },
        }

    primary = enrich(scored[0])
    alternatives = [
        {"id": x[2]["id"], "industry_zh": x[2]["name_zh"], "site_kind": x[2]["site_kind"], "score": round(x[0], 2)}
        for x in scored[1:max(3, top_k)]
    ]
    results = [enrich(x) for x in scored[:max(1, top_k)]]
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    return {
        "query": query,
        "elapsed_ms": elapsed_ms,
        "primary": primary,
        "results": results,
        "alternatives": alternatives,
    }


def format_markdown(payload: dict) -> str:
    p = payload["primary"]
    sk = p["site_kind_meta"]
    bp = p["blueprint"]
    pal = p["palette"]
    cr = p["contrast_checks"]
    ty = p["cn_typography"]
    mo = p["motion_tokens"]

    lines = [
        f"# 行业设计推荐结果（耗时 {payload['elapsed_ms']} ms）",
        "",
        f"- **用户需求**：{payload['query']}",
        f"- **匹配行业**：{p['industry_zh']}（`{p['id']}`，BM25 得分 `{p['score']}`，命中词：{', '.join(p['matched_keywords']) or '通用回退'}）",
        f"- **生意分类 (`site-kind`)**：`{p['site_kind']}` — {sk['label']}（暗黑模式：`{sk['dark_mode_allowed']}` ｜ Shader 特效：`{sk['shaders_allowed']}`）",
        f"- **场景蓝图**：{bp['name']}（`{bp['id']}`）",
        f"- **推荐审美原型**：{p['archetype']}（外观去重分组：`{p['diversity_group']}`，模式：`{p['mode']}`）",
        "",
        "## 1. 核心视觉载具（严禁用空洞文字卡片替代）",
        f"- {p['visual_vehicle']}",
        "",
        "## 2. 推荐语义色板 Token（已校验 WCAG AA，单主强调色 <8%）",
        "```css",
        ":root {",
    ]
    for k, v in pal.items():
        lines.append(f"  {k}: {v};")
    lines += [
        f"  --ease-out: {mo['--ease-out']};",
        f"  --ease-in-out: {mo['--ease-in-out']};",
        "}",
        "```",
        f"- 对比度实测：`--fg/--bg = {cr['fg_vs_bg']}:1` · `--muted/--bg = {cr['muted_vs_bg']}:1` · `--faint/--bg = {cr['faint_vs_bg']}:1` · `--on-accent/--accent = {cr['on_accent_vs_accent']}:1`",
        "",
        "## 3. 国内零白屏字体栈与中文排印标尺",
        f"- **字体预设**：{ty['name']}（`{ty['preset_id']}`）",
        f"- **Display**：`{ty['display_stack']}`",
        f"- **Body**：`{ty['body_stack']}`",
        f"- **Mono**：`{ty['mono_stack']}`",
        f"- **排印标尺**：正文 `{ty['body_size_px']}` ｜ 行高 `{ty['line_height']}` ｜ 长文行长 `max-width: {ty['measure']}`（28–34 汉字）｜ 标题字距 `{ty['display_tracking']}` ｜ `line-break: strict` ｜ `text-wrap: balance`",
        "- **红线**：严禁 `fonts.googleapis.com` / `fonts.gstatic.com` 外链，严禁 `font-synthesis-weight: none`。",
        "",
        "## 4. 推荐页面板块节奏（防首屏后退化为三栏文字卡片墙）",
    ]
    for sec in p["section_rhythm"]:
        lines.append(f"- {sec}")

    lines += [
        "",
        "## 5. 蓝图必选防翻车铁律 & 行业避雷禁忌",
    ]
    for rule in bp["failsafe_rules"]:
        lines.append(f"- [蓝图铁律] {rule}")
    for ap in p["anti_patterns"]:
        lines.append(f"- [行业避雷] {ap}")

    if payload["alternatives"]:
        alt_str = " / ".join(f"{a['industry_zh']}(`{a['site_kind']}`, {a['score']})" for a in payload["alternatives"][:2])
        lines += ["", f"> 备选相近行业：{alt_str}"]

    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="OpenClaude site-design-craft BM25 行业设计推荐器 (<100ms)")
    parser.add_argument("query", help="普通人的一句话建站需求（支持中文/英文）")
    parser.add_argument("--json", action="store_true", help="输出结构化 JSON")
    parser.add_argument("--top", type=int, default=1, help="返回前 N 条推荐（默认 1）")
    parser.add_argument("--avoid-group", type=str, default="", help="避开指定 diversity_group（连续建站防撞车）")
    args = parser.parse_args()

    res = recommend(args.query, top_k=args.top, avoid_group=args.avoid_group)
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(format_markdown(res))
    return 0


if __name__ == "__main__":
    sys.exit(main())
