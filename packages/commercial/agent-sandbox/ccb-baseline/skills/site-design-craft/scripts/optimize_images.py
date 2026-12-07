#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
optimize_images.py — 基于 Pillow (PIL) 的本地视觉资产自动缩放、WebP 压缩与体积预算校验脚本。

目标：
  - 将构建期生成的图片或本地化开放许可摄影图统一转码为轻量化 WebP，落盘至 `public/images/`（或 `images/`）；
  - 严控体积预算（遵守 oc-site 25 MiB 总包上限与国内首屏秒开体验）：
      hero    -> 最大宽度 1600px，单张 ≤ 250 KB
      gallery -> 最大宽度 1600px，单张 ≤ 220 KB（作品集 Lightbox 高清大图）
      card    -> 最大宽度 1000px，单张 ≤ 120 KB
      thumb   -> 最大宽度  640px，单张 ≤  60 KB
  - 自动处理 EXIF 方向、可选统一长宽比居中裁切（--aspect 4:3 / 16:9 / 3:2 / 1:1 / 4:5）；
  - 输出结构化清单 JSON（含路径、尺寸、压缩前后体积、是否达标），便于审计与页面引用。

用法：
  python3 scripts/optimize_images.py raw-images/ --output public/images/ --json
  python3 scripts/optimize_images.py raw-images/hero.png --output public/images/ --role hero --aspect 16:9
  python3 scripts/optimize_images.py raw-images/ --output public/images/ --manifest public/images/manifest.json --strict
"""

import argparse
import io
import json
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple

try:
    from PIL import Image, ImageOps
except ImportError as exc:
    print(json.dumps({"ok": False, "error": f"Pillow (PIL) 未安装: {exc}"}, ensure_ascii=False), file=sys.stderr)
    sys.exit(2)

SUPPORTED_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff", ".gif"}

ROLE_PRESETS: Dict[str, Dict[str, int]] = {
    "hero": {"max_width": 1600, "budget_kb": 250},
    "gallery": {"max_width": 1600, "budget_kb": 220},
    "card": {"max_width": 1000, "budget_kb": 120},
    "thumb": {"max_width": 640, "budget_kb": 60},
}

QUALITY_LADDER = (84, 78, 72, 66, 60, 54, 48)


def infer_role(path: Path) -> str:
    stem = path.stem.lower()
    if any(k in stem for k in ("hero", "banner", "cover", "masthead", "og")):
        return "hero"
    if any(k in stem for k in ("gallery", "lightbox", "work", "photo", "film", "shot")):
        return "gallery"
    if any(k in stem for k in ("thumb", "avatar", "mini", "icon")):
        return "thumb"
    return "card"


def parse_aspect(aspect_str: Optional[str]) -> Optional[float]:
    if not aspect_str:
        return None
    parts = aspect_str.strip().split(":")
    if len(parts) != 2:
        raise ValueError(f"无效的长宽比格式 '{aspect_str}'，应为 W:H（如 16:9 或 4:3）")
    w, h = float(parts[0]), float(parts[1])
    if w <= 0 or h <= 0:
        raise ValueError(f"长宽比必须为正数: {aspect_str}")
    return w / h


def center_crop_aspect(img: Image.Image, target_ratio: float) -> Image.Image:
    w, h = img.size
    current_ratio = w / h
    if abs(current_ratio - target_ratio) < 0.01:
        return img
    if current_ratio > target_ratio:
        new_w = max(1, int(round(h * target_ratio)))
        left = (w - new_w) // 2
        return img.crop((left, 0, left + new_w, h))
    new_h = max(1, int(round(w / target_ratio)))
    top = (h - new_h) // 2
    return img.crop((0, top, w, top + new_h))


def prepare_image(img: Image.Image) -> Image.Image:
    img = ImageOps.exif_transpose(img)
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        return img.convert("RGBA")
    return img.convert("RGB")


def encode_webp_bytes(img: Image.Image, quality: int) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="WEBP", quality=quality, method=4)
    return buf.getvalue()


def optimize_one(
    src: Path,
    out_dir: Path,
    role: Optional[str] = None,
    aspect_ratio: Optional[float] = None,
    max_width_override: Optional[int] = None,
    budget_kb_override: Optional[int] = None,
) -> dict:
    resolved_role = role or infer_role(src)
    preset = ROLE_PRESETS.get(resolved_role, ROLE_PRESETS["card"])
    max_width = max_width_override or preset["max_width"]
    budget_kb = budget_kb_override or preset["budget_kb"]
    budget_bytes = budget_kb * 1024

    src_bytes = src.stat().st_size
    with Image.open(src) as raw:
        img = prepare_image(raw)
        orig_w, orig_h = img.size

    if aspect_ratio is not None:
        img = center_crop_aspect(img, aspect_ratio)

    if img.width > max_width:
        scale = max_width / img.width
        img = img.resize((max_width, max(1, int(round(img.height * scale)))), Image.Resampling.LANCZOS)

    best_data: Optional[bytes] = None
    best_quality = QUALITY_LADDER[-1]
    working = img

    # Step 1: try quality ladder at target width
    for q in QUALITY_LADDER:
        data = encode_webp_bytes(working, q)
        best_data = data
        best_quality = q
        if len(data) <= budget_bytes:
            break

    # Step 2: if still over budget, step down width gently (up to 3 rounds)
    step = 0
    while best_data is not None and len(best_data) > budget_bytes and working.width > 480 and step < 3:
        step += 1
        new_w = max(480, int(round(working.width * 0.85)))
        new_h = max(1, int(round(working.height * (new_w / working.width))))
        working = working.resize((new_w, new_h), Image.Resampling.LANCZOS)
        for q in (72, 62, 54, 48):
            data = encode_webp_bytes(working, q)
            best_data = data
            best_quality = q
            if len(data) <= budget_bytes:
                break

    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{src.stem}.webp"
    assert best_data is not None
    out_path.write_bytes(best_data)

    out_bytes = len(best_data)
    return {
        "source": str(src),
        "output": str(out_path),
        "filename": out_path.name,
        "role": resolved_role,
        "orig_dimensions": [orig_w, orig_h],
        "dimensions": [working.width, working.height],
        "src_kb": round(src_bytes / 1024.0, 1),
        "out_kb": round(out_bytes / 1024.0, 1),
        "budget_kb": budget_kb,
        "quality": best_quality,
        "within_budget": out_bytes <= budget_bytes,
        "savings_pct": round((1.0 - out_bytes / max(1, src_bytes)) * 100.0, 1),
    }


def collect_inputs(input_path: Path) -> List[Path]:
    if input_path.is_file():
        return [input_path]
    if input_path.is_dir():
        files = [
            p for p in sorted(input_path.iterdir())
            if p.is_file() and p.suffix.lower() in SUPPORTED_EXTS
        ]
        return files
    raise FileNotFoundError(f"输入路径不存在: {input_path}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Pillow WebP 图片缩放、压缩与体积预算校验器")
    parser.add_argument("input", help="单张图片路径或原始图片目录")
    parser.add_argument("--output", "-o", required=True, help="输出 WebP 目录（如 public/images）")
    parser.add_argument("--role", choices=list(ROLE_PRESETS.keys()), default=None,
                        help="强制指定全部图片角色（默认按文件名自动识别 hero/gallery/card/thumb）")
    parser.add_argument("--aspect", type=str, default=None, help="可选居中裁切长宽比（如 16:9、4:3、3:2、1:1）")
    parser.add_argument("--max-width", type=int, default=None, help="覆盖最大宽度（像素）")
    parser.add_argument("--budget-kb", type=int, default=None, help="覆盖单张体积预算（KB）")
    parser.add_argument("--manifest", type=str, default=None, help="将清单 JSON 写入指定文件")
    parser.add_argument("--json", action="store_true", help="stdout 输出完整 JSON 清单")
    parser.add_argument("--strict", action="store_true", help="存在超预算图片时以非零退出码返回")
    args = parser.parse_args()

    try:
        aspect = parse_aspect(args.aspect)
        sources = collect_inputs(Path(args.input))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    if not sources:
        print(json.dumps({"ok": False, "error": f"未在 {args.input} 找到支持的图片文件"}, ensure_ascii=False), file=sys.stderr)
        return 2

    out_dir = Path(args.output)
    items: List[dict] = []
    for src in sources:
        items.append(
            optimize_one(
                src=src,
                out_dir=out_dir,
                role=args.role,
                aspect_ratio=aspect,
                max_width_override=args.max_width,
                budget_kb_override=args.budget_kb,
            )
        )

    over_budget = [it["filename"] for it in items if not it["within_budget"]]
    manifest = {
        "ok": len(over_budget) == 0,
        "count": len(items),
        "total_src_kb": round(sum(it["src_kb"] for it in items), 1),
        "total_out_kb": round(sum(it["out_kb"] for it in items), 1),
        "over_budget": over_budget,
        "items": items,
    }

    if args.manifest:
        mpath = Path(args.manifest)
        mpath.parent.mkdir(parents=True, exist_ok=True)
        mpath.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if args.json:
        print(json.dumps(manifest, ensure_ascii=False, indent=2))
    else:
        print(f"Optimized {manifest['count']} image(s): {manifest['total_src_kb']} KB -> {manifest['total_out_kb']} KB")
        for it in items:
            mark = "PASS" if it["within_budget"] else "OVER"
            print(
                f"  [{mark}] {it['filename']:<28} role={it['role']:<7} "
                f"{it['dimensions'][0]}x{it['dimensions'][1]}  "
                f"{it['src_kb']}KB -> {it['out_kb']}KB (<= {it['budget_kb']}KB, q={it['quality']})"
            )

    if args.strict and over_budget:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
