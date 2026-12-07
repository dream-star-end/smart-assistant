# -*- coding: utf-8 -*-
"""_scaffold_blocks.py — MIT 原语组件、交互区块、6 蓝图初始页面与改造升级 CSS 模板库。"""

from __future__ import annotations

import json
from typing import Any, Dict, List

def _mk_arch(label: str, grp: str, mode: str, fp: str, rad: str, cols: tuple) -> Dict[str, Any]:
    keys = ("--bg", "--surface", "--elevated", "--fg", "--muted", "--faint", "--accent", "--on-accent", "--border")
    return {"label": label, "diversity_group": grp, "mode": mode, "font_preset": fp, "radius": rad, "palette": dict(zip(keys, cols))}


ARCHETYPE_DEFAULTS: Dict[str, Dict[str, Any]] = {
    "botanical": _mk_arch("Botanical / Craft Commerce（自然手作）", "botanical-green-light", "light", "craft-humanist", "10px", ("#f5f2eb", "#fffdf9", "#eae4d7", "#1b211c", "#4c544d", "#545c55", "#2e5238", "#f8faf8", "rgba(27,33,28,0.13)")),
    "editorial": _mk_arch("Warm Editorial Atelier（墨绿石纸编辑）", "editorial-stone-green", "light", "editorial-serif", "10px", ("#f7f6f2", "#ffffff", "#eceae2", "#18191b", "#4b4e52", "#575b60", "#1d5c4b", "#ffffff", "rgba(24,25,27,0.12)")),
    "swiss": _mk_arch("Swiss Precision Grid（瑞士网格工程）", "swiss-signal-light", "light", "swiss-precision", "6px", ("#f7f7f5", "#ffffff", "#ecece8", "#111113", "#505058", "#595962", "#c2410c", "#ffffff", "rgba(17,17,19,0.13)")),
    "obsidian": _mk_arch("Obsidian Instrument Panel（黑曜石仪表）", "obsidian-instrument-dark", "dark", "instrument-mono", "8px", ("#121418", "#191c22", "#232730", "#f2f4f7", "#a4aab6", "#949ca9", "#34d399", "#091310", "rgba(242,244,247,0.13)")),
    "monograph": _mk_arch("Museum Monograph（美术馆画册）", "monograph-darkroom", "dark", "gallery-minimal", "4px", ("#0d0e10", "#15171a", "#1f2227", "#f3f2ee", "#a3a6ad", "#92969f", "#e85d4a", "#0d0e10", "rgba(243,242,238,0.14)")),
    "tactile": _mk_arch("Tactile Paper Utility（纸感效率工具）", "tactile-blue-light", "light", "tactile-utility", "8px", ("#f5f7fa", "#ffffff", "#e9eef5", "#111827", "#4b5563", "#555e6d", "#1d4ed8", "#ffffff", "rgba(17,24,39,0.13)")),
}

def _mk_bp(sk: str, bid: str, arch: str, title: str, desc: str) -> Dict[str, str]:
    return {"site_kind": sk, "blueprint_id": bid, "default_archetype": arch, "default_title": title, "default_desc": desc}

BLUEPRINT_DEFAULTS: Dict[str, Dict[str, str]] = {
    "cafe": _mk_bp("place", "local-shop", "botanical", "巷口慢焙咖啡馆", "社区手冲咖啡馆官网，浏览豆单并预约手冲体验。"),
    "portfolio": _mk_bp("portfolio", "portfolio-showcase", "monograph", "光影纪实作品集", "摄影与设计作品集，支持筛选与全屏 Lightbox。"),
    "landing": _mk_bp("software", "product-landing", "swiss", "轻舟桌面工作台", "现代软件官网，含实时界面预览与规格对比。"),
    "event": _mk_bp("event", "event-signup", "editorial", "周末手冲工作坊", "小班制线下工作坊，统一透明日程与在线报名。"),
    "personal": _mk_bp("service", "personal-home", "editorial", "林深独立设计顾问", "独立设计师个人主页，展示代表作与合作方式。"),
    "utility": _mk_bp("utility", "interactive-utility", "tactile", "清晰分期计算器", "首屏直达的在线计算工具，支持预设与结果复制。"),
}

_CN_SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "HarmonyOS Sans SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif'
_CN_MONO = '"SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace'

def _mk_fs(disp: str, sz: str, lh: str, ms: str, tr: str) -> Dict[str, str]:
    return {"display_stack": disp, "body_stack": _CN_SANS, "mono_stack": _CN_MONO, "body_size_px": sz, "line_height": lh, "measure": ms, "display_tracking": tr}

FONT_STACK_DEFAULTS: Dict[str, Dict[str, str]] = {
    "editorial-serif": _mk_fs('Georgia, "Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", serif', "17px", "1.75", "36em", "-0.015em"),
    "craft-humanist": _mk_fs('"Hiragino Sans GB", "PingFang SC", "Songti SC", "Noto Serif SC", Georgia, serif', "16px", "1.75", "34em", "0em"),
    "gallery-minimal": _mk_fs('"Helvetica Neue", Arial, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif', "16px", "1.7", "34em", "-0.02em"),
    "swiss-precision": _mk_fs('"SF Pro Display", ' + _CN_SANS, "16px", "1.65", "36em", "-0.02em"),
    "instrument-mono": _mk_fs('"SF Pro Display", ' + _CN_SANS, "15px", "1.6", "36em", "-0.015em"),
    "tactile-utility": _mk_fs(_CN_SANS, "17px", "1.7", "34em", "0em"),
}


def render_package_json(pkg_name: str, font_subset_cmd: str) -> str:
    return json.dumps({
        "name": pkg_name, "private": True, "version": "0.1.0", "type": "module",
        "scripts": {"dev": "vite", "build": "vite build", "preview": "vite preview", "font:subset": font_subset_cmd},
        "dependencies": {"class-variance-authority": "^0.7.1", "clsx": "^2.1.1", "lucide-react": "^1.23.0", "react": "^19.2.7", "react-dom": "^19.2.7", "tailwind-merge": "^3.6.0"},
        "devDependencies": {"@tailwindcss/vite": "^4.3.2", "@vitejs/plugin-react": "^6.0.3", "tailwindcss": "^4.3.2", "typescript": "^5.9.3", "vite": "^8.1.3"},
    }, ensure_ascii=False, indent=2) + "\n"


VITE_CONFIG_MJS = "import { defineConfig } from 'vite'\nimport react from '@vitejs/plugin-react'\nimport tailwindcss from '@tailwindcss/vite'\nexport default defineConfig({ base: './', cacheDir: '.vite-cache', plugins: [react(), tailwindcss()] })\n"
TSCONFIG_JSON = '{"compilerOptions":{"target":"ES2022","useDefineForClassFields":true,"lib":["ES2022","DOM","DOM.Iterable"],"module":"ESNext","skipLibCheck":true,"moduleResolution":"bundler","allowImportingTsExtensions":true,"isolatedModules":true,"moduleDetection":"force","noEmit":true,"jsx":"react-jsx","strict":true},"include":["src"]}\n'
GITIGNORE = "node_modules/\ndist/\n.vite-cache/\n.oc-site-dev/\n.env\n.env.*\n.DS_Store\n"


def render_index_html(title: str, description: str) -> str:
    st = title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    sd = description.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;")
    return f'<!doctype html>\n<html lang="zh-CN">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>{st}</title>\n    <meta name="description" content="{sd}" />\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.tsx"></script>\n  </body>\n</html>\n'


_EASE_CSS = "--ease-out:cubic-bezier(0.23,1,0.32,1);--ease-in-out:cubic-bezier(0.77,0,0.175,1)"
_PRESS_TR = "transition:transform 140ms var(--ease-out),background-color 160ms var(--ease-out),border-color 160ms var(--ease-out),color 160ms var(--ease-out),opacity 160ms var(--ease-out)"
_REDUCED_MOTION_CSS = "@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}.oc-reveal{opacity:1;transform:none}}\n"


def render_tokens_css(palette: Dict[str, str], typo: Dict[str, str], radius: str, include_tailwind: bool = True) -> str:
    tw = '@import "tailwindcss" source("../src");\n\n' if include_tailwind else ""
    p = ";".join(f"{k}:{v}" for k, v in palette.items())
    return (
        f'{tw}:root{{{p};--radius:{radius};--font-display:{typo["display_stack"]};--font-body:{typo["body_stack"]};--font-mono:{typo["mono_stack"]};--body-size:{typo["body_size_px"]};--body-leading:{typo["line_height"]};--measure:{typo["measure"]};--display-tracking:{typo["display_tracking"]};{_EASE_CSS}}}\n'
        '*,*::before,*::after{box-sizing:border-box}html{scroll-behavior:smooth;overflow-x:clip;-webkit-text-size-adjust:100%}'
        'body{margin:0;background:var(--bg);color:var(--fg);font-family:var(--font-body);font-size:var(--body-size);line-height:var(--body-leading);line-break:strict;overflow-wrap:break-word;overflow-x:clip;text-rendering:optimizeLegibility}'
        'h1,h2,h3,h4{font-family:var(--font-display);letter-spacing:var(--display-tracking);text-wrap:balance;line-height:1.2}p{max-width:var(--measure)}code,pre,.oc-mono{font-family:var(--font-mono)}.tabular-nums{font-variant-numeric:tabular-nums}'
        '.oc-wrap{max-width:72rem;margin-inline:auto;padding-inline:1.25rem}.oc-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);color:var(--fg)}'
        '.oc-primary{display:inline-flex;min-height:44px;align-items:center;justify-content:center;gap:.5rem;border-radius:var(--radius);background:var(--accent);color:var(--on-accent);padding:0 1.25rem;font-weight:500;text-decoration:none;cursor:pointer}'
        '.oc-field{width:100%;min-height:44px;border-radius:var(--radius);border:1px solid var(--border);background:var(--surface);padding:.6rem .85rem;font-size:1rem;color:var(--fg);transition:border-color 160ms var(--ease-out)}'
        '.oc-field::placeholder{color:var(--faint)}.oc-field:focus-visible{border-color:var(--accent)}'
        '.oc-icon-btn{display:inline-flex;height:44px;min-width:44px;align-items:center;justify-content:center;gap:.25rem;border-radius:var(--radius);border:1px solid var(--border);background:var(--elevated);color:var(--fg);cursor:pointer}'
        '.oc-backdrop{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.78);padding:1rem}'
        '.oc-pill{min-height:44px;border-radius:9999px;border:1px solid var(--border);padding:.5rem 1.05rem;font-size:.875rem;cursor:pointer;background:var(--surface);color:var(--muted)}'
        '.oc-pill[aria-selected="true"]{border-color:var(--accent);background:var(--accent);color:var(--on-accent)}'
        '.oc-muted{color:var(--muted)}.oc-faint{color:var(--faint)}::selection{background:var(--accent);color:var(--on-accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}'
        f'.oc-press{{{_PRESS_TR}}}.oc-press:active{{transform:scale(.97)}}.oc-hover-card{{transition:transform 180ms var(--ease-out),border-color 180ms var(--ease-out)}}'
        '@media(hover:hover){.oc-hover-card:hover{transform:translateY(-2px);border-color:var(--accent)}}'
        '.oc-reveal{opacity:1;transform:translateY(6px);transition:transform 260ms var(--ease-out)}.oc-reveal[data-visible="true"]{transform:translateY(0)}\n'
        + _REDUCED_MOTION_CSS
    )


def render_retrofit_upgrade_css(palette: Dict[str, str], typo: Dict[str, str], radius: str) -> str:
    p = ";".join(f"--oc-{k[2:]}:{v}" for k, v in palette.items())
    return (
        '/* oc-craft-upgrade.css — 无损排印、语义变量与微交互升级层 */\n'
        f':root{{{p};--oc-radius:{radius};--oc-font-display:{typo["display_stack"]};--oc-font-body:{typo["body_stack"]};{_EASE_CSS}}}\n'
        f'html{{overflow-x:clip;scroll-behavior:smooth;-webkit-text-size-adjust:100%}}body{{overflow-x:clip;font-family:var(--oc-font-body);line-height:{typo["line_height"]};line-break:strict;overflow-wrap:break-word;text-rendering:optimizeLegibility}}\n'
        f'h1,h2,h3,h4{{font-family:var(--oc-font-display);text-wrap:balance;letter-spacing:{typo["display_tracking"]}}}\n'
        'img,video,picture{max-width:100%;height:auto}table{font-variant-numeric:tabular-nums}input,textarea,select{font-size:max(16px,1rem)}\n'
        f'button,[role="button"],a.btn,a.button,.oc-press{{{_PRESS_TR}}}button:active,[role="button"]:active,a.btn:active,a.button:active,.oc-press:active{{transform:scale(.97)}}\n'
        '::selection{background:var(--oc-accent);color:var(--oc-on-accent)}:focus-visible{outline:2px solid var(--oc-accent);outline-offset:2px}@media(hover:hover){a:hover{opacity:.88}}\n'
        + _REDUCED_MOTION_CSS
    )


SRC_MAIN_TSX = "import { StrictMode } from 'react'\nimport { createRoot } from 'react-dom/client'\nimport './index.css'\nimport App from './App'\n\ncreateRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)\n"
SRC_LIB_UTILS_TS = "import { clsx, type ClassValue } from 'clsx'\nimport { twMerge } from 'tailwind-merge'\n\nexport function cn(...inputs: ClassValue[]) { return twMerge(clsx(inputs)) }\n"

UI_BUTTON_TSX = """import type { ButtonHTMLAttributes } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'
const bv = cva('oc-press inline-flex items-center justify-center gap-2 font-medium rounded-[var(--radius)] cursor-pointer select-none disabled:opacity-50', {
  variants: {
    variant: { primary: 'bg-[var(--accent)] text-[var(--on-accent)] hover:opacity-92', secondary: 'bg-[var(--elevated)] border border-[var(--border)] hover:border-[var(--accent)]', outline: 'border border-[var(--border)] hover:bg-[var(--elevated)]', ghost: 'hover:bg-[var(--elevated)]' },
    size: { sm: 'min-h-[44px] px-3.5 text-sm', md: 'min-h-[44px] px-5', lg: 'min-h-[48px] px-6' },
  },
  defaultVariants: { variant: 'primary', size: 'md' },
})
export function Button({ className, variant, size, type = 'button', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof bv>) { return <button type={type} className={cn(bv({ variant, size }), className)} {...p} /> }
"""

UI_CARD_TSX = """import type { HTMLAttributes } from 'react'
import { cn } from '../../lib/utils'
type D = HTMLAttributes<HTMLDivElement>
export const Card = ({ className, ...p }: D) => <div className={cn('oc-card', className)} {...p} />
export const CardHeader = ({ className, ...p }: D) => <div className={cn('p-6 pb-3', className)} {...p} />
export const CardTitle = ({ className, ...p }: HTMLAttributes<HTMLHeadingElement>) => <h3 className={cn('text-lg font-semibold', className)} {...p} />
export const CardDescription = ({ className, ...p }: HTMLAttributes<HTMLParagraphElement>) => <p className={cn('mt-1.5 text-sm oc-muted', className)} {...p} />
export const CardContent = ({ className, ...p }: D) => <div className={cn('p-6 pt-3', className)} {...p} />
export const CardFooter = ({ className, ...p }: D) => <div className={cn('px-6 py-4 border-t border-[var(--border)] flex items-center justify-between gap-3', className)} {...p} />
"""

UI_BADGE_TSX = """import type { HTMLAttributes } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'
const bv = cva('inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium', {
  variants: { variant: { default: 'bg-[var(--elevated)] text-[var(--fg)] border border-[var(--border)]', accent: 'bg-[var(--accent)] text-[var(--on-accent)]', outline: 'oc-muted border border-[var(--border)]' } },
  defaultVariants: { variant: 'default' },
})
export function Badge({ className, variant, ...p }: HTMLAttributes<HTMLSpanElement> & VariantProps<typeof bv>) { return <span className={cn(bv({ variant }), className)} {...p} /> }
"""

UI_INPUT_TSX = """import type { InputHTMLAttributes, TextareaHTMLAttributes } from 'react'
import { cn } from '../../lib/utils'
export const Input = ({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) => <input className={cn('oc-field', className)} {...p} />
export const Textarea = ({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea className={cn('oc-field min-h-[100px] resize-y', className)} {...p} />
"""

UI_MODAL_TSX = """import { useEffect, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { cn } from '../../lib/utils'
export function Modal({ open, onClose, title, children, className }: { open: boolean; onClose: () => void; title: string; children: ReactNode; className?: string }) {
  useEffect(() => {
    if (!open) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    const prev = document.body.style.overflow; document.body.style.overflow = 'hidden'; window.addEventListener('keydown', k)
    return () => { document.body.style.overflow = prev; window.removeEventListener('keydown', k) }
  }, [open, onClose])
  if (!open) return null
  return (
    <div className="oc-backdrop" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className={cn('oc-card w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6', className)}>
        <div className="flex items-start justify-between gap-4 border-b border-[var(--border)] pb-4"><h2 className="text-xl font-semibold">{title}</h2><button type="button" onClick={onClose} aria-label="关闭" className="oc-press oc-icon-btn"><X className="h-5 w-5" /></button></div>
        <div className="pt-4">{children}</div>
      </div>
    </div>
  )
}
"""

BLOCK_SITE_HEADER_TSX = """import { useEffect, useState } from 'react'
import { Menu, X } from 'lucide-react'

export interface NavItem { label: string; href: string }
export function SiteHeader({ brand, tagline, navItems, ctaLabel, ctaHref }: { brand: string; tagline?: string; navItems: NavItem[]; ctaLabel?: string; ctaHref?: string }) {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (!open) return; const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k) }, [open])
  return (
    <header className="sticky top-0 z-40 border-b border-[var(--border)] bg-[var(--bg)]/95 backdrop-blur-sm">
      <div className="oc-wrap flex items-center justify-between gap-4 py-3">
        <a href="#top" className="flex items-baseline gap-2 text-[var(--fg)] no-underline"><span className="text-lg font-semibold">{brand}</span>{tagline ? <span className="hidden text-xs oc-muted sm:inline">{tagline}</span> : null}</a>
        <nav aria-label="主导航" className="hidden items-center gap-6 md:flex">
          {navItems.map((i) => <a key={i.href} href={i.href} className="text-sm oc-muted hover:text-[var(--fg)] no-underline">{i.label}</a>)}
          {ctaLabel && ctaHref ? <a href={ctaHref} className="oc-press oc-primary min-h-[44px] text-sm">{ctaLabel}</a> : null}
        </nav>
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls="mobile-nav" aria-label={open ? '收起菜单' : '展开菜单'} className="oc-card oc-press inline-flex h-11 w-11 items-center justify-center md:hidden cursor-pointer">{open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}</button>
      </div>
      {open ? <nav id="mobile-nav" aria-label="移动导航" className="border-t border-[var(--border)] bg-[var(--surface)] px-5 py-3 md:hidden"><div className="flex flex-col gap-1.5">{navItems.map((i) => <a key={i.href} href={i.href} onClick={() => setOpen(false)} className="flex min-h-[44px] items-center rounded-[var(--radius)] px-3 text-[var(--fg)] hover:bg-[var(--elevated)] no-underline">{i.label}</a>)}{ctaLabel && ctaHref ? <a href={ctaHref} onClick={() => setOpen(false)} className="oc-press oc-primary mt-2 w-full">{ctaLabel}</a> : null}</div></nav> : null}
    </header>
  )
}
"""

BLOCK_HERO_SECTION_TSX = """import type { ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import { Badge } from '../ui/Badge'

export interface HeroSectionProps { eyebrow?: string; title: string; subtitle: string; primaryLabel: string; primaryHref: string; secondaryLabel?: string; secondaryHref?: string; factLine?: string; visual?: ReactNode }
export function HeroSection({ eyebrow, title, subtitle, primaryLabel, primaryHref, secondaryLabel, secondaryHref, factLine, visual }: HeroSectionProps) {
  return (
    <section id="top" className="oc-wrap pb-10 pt-9 lg:py-14">
      <div className={visual ? 'grid items-center gap-8 lg:grid-cols-12' : 'max-w-3xl'}>
        <div className={visual ? 'lg:col-span-7' : ''}>
          {eyebrow ? <Badge className="mb-3">{eyebrow}</Badge> : null}
          <h1 className="text-[clamp(2rem,1.4rem+2.5vw,3.2rem)] font-semibold leading-[1.15]">{title}</h1>
          <p className="mt-4 text-base sm:text-lg oc-muted">{subtitle}</p>
          {factLine ? <p className="mt-3 border-l-2 border-[var(--accent)] pl-3 text-sm oc-muted">{factLine}</p> : null}
          <div className="mt-6 flex flex-wrap gap-3">
            <a href={primaryHref} className="oc-press oc-primary"><span>{primaryLabel}</span><ArrowRight className="h-4 w-4" /></a>
            {secondaryLabel && secondaryHref ? <a href={secondaryHref} className="oc-card oc-press inline-flex min-h-[44px] items-center px-5 font-medium no-underline hover:border-[var(--accent)]">{secondaryLabel}</a> : null}
          </div>
        </div>
        {visual ? <div className="lg:col-span-5">{visual}</div> : null}
      </div>
    </section>
  )
}
"""

BLOCK_LIGHTBOX_GALLERY_TSX = """import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Expand, X } from 'lucide-react'

export interface GalleryItem { id: string; title: string; category: string; caption: string; meta: string; image?: string; tone?: string }
export function LightboxGallery({ items, showFilter = true }: { items: GalleryItem[]; showFilter?: boolean }) {
  const cats = useMemo(() => ['全部', ...Array.from(new Set(items.map((i) => i.category)))], [items])
  const [cat, setCat] = useState('全部'); const [idx, setIdx] = useState<number | null>(null)
  const list = useMemo(() => (cat === '全部' ? items : items.filter((i) => i.category === cat)), [items, cat])
  useEffect(() => {
    if (idx === null) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setIdx(null); if (e.key === 'ArrowRight') setIdx((n) => (n === null ? null : (n + 1) % list.length)); if (e.key === 'ArrowLeft') setIdx((n) => (n === null ? null : (n - 1 + list.length) % list.length)) }
    const prev = document.body.style.overflow; document.body.style.overflow = 'hidden'; window.addEventListener('keydown', k)
    return () => { document.body.style.overflow = prev; window.removeEventListener('keydown', k) }
  }, [idx, list.length])
  const cur = idx !== null ? list[idx] : null
  return (
    <div>
      {showFilter && cats.length > 2 ? <div className="mb-5 flex flex-wrap gap-2" role="tablist">{cats.map((c) => <button key={c} type="button" role="tab" aria-selected={c === cat} onClick={() => { setCat(c); setIdx(null) }} className="oc-press oc-pill">{c}</button>)}</div> : null}
      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {list.map((it, i) => (
          <button key={it.id} type="button" onClick={() => setIdx(i)} className="oc-card oc-hover-card flex flex-col overflow-hidden text-left cursor-pointer">
            <div className="relative aspect-[4/3] w-full overflow-hidden border-b border-[var(--border)]" style={{ backgroundColor: it.tone || 'var(--elevated)' }}>
              {it.image ? <img src={it.image} alt={it.title} loading="lazy" className="h-full w-full object-cover" /> : <div className="flex h-full flex-col justify-between p-4"><span className="oc-mono text-xs oc-muted">{it.category}</span><div><div className="font-semibold">{it.title}</div><div className="oc-mono text-xs oc-muted">{it.meta}</div></div></div>}
              <span className="absolute right-3 top-3 inline-flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--bg)]/85"><Expand className="h-4 w-4" /></span>
            </div>
            <div className="p-4"><div className="flex justify-between gap-2"><span className="font-medium">{it.title}</span><span className="oc-mono text-xs oc-faint">{it.meta}</span></div><p className="mt-1 text-sm oc-muted">{it.caption}</p></div>
          </button>
        ))}
      </div>
      {cur && idx !== null ? (
        <div className="oc-backdrop" role="dialog" aria-modal="true" aria-label={cur.title} onClick={(e) => { if (e.target === e.currentTarget) setIdx(null) }}>
          <div className="oc-card w-full max-w-4xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3"><div><h3 className="font-semibold">{cur.title}</h3><p className="oc-mono text-xs oc-muted">{cur.meta} · {idx + 1}/{list.length}</p></div><button type="button" onClick={() => setIdx(null)} aria-label="关闭" className="oc-press oc-icon-btn"><X className="h-5 w-5" /></button></div>
            <div className="flex aspect-[16/10] items-center justify-center overflow-hidden" style={{ backgroundColor: cur.tone || 'var(--elevated)' }}>{cur.image ? <img src={cur.image} alt={cur.title} className="h-full w-full object-contain" /> : <div className="px-6 text-center"><div className="text-2xl font-semibold">{cur.title}</div><p className="mt-2 text-sm oc-muted">{cur.caption}</p></div>}</div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] px-5 py-3"><p className="text-sm oc-muted">{cur.caption}</p><div className="flex gap-2"><button type="button" onClick={() => setIdx((idx - 1 + list.length) % list.length)} className="oc-press oc-icon-btn px-3 text-sm"><ChevronLeft className="h-4 w-4" />上一张</button><button type="button" onClick={() => setIdx((idx + 1) % list.length)} className="oc-press oc-icon-btn px-3 text-sm">下一张<ChevronRight className="h-4 w-4" /></button></div></div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
"""

BLOCK_ACTION_FORM_TSX = """import { useState, type FormEvent } from 'react'
import { CheckCircle2 } from 'lucide-react'
import { Button } from '../ui/Button'
import { Input, Textarea } from '../ui/Input'

export interface ActionFormProps { title: string; subtitle: string; submitLabel: string; optionLabel?: string; options?: string[]; endpoint?: string }
export function ActionForm({ title, subtitle, submitLabel, optionLabel, options, endpoint }: ActionFormProps) {
  const [name, setName] = useState(''); const [contact, setContact] = useState(''); const [option, setOption] = useState(options?.[0] ?? '')
  const [note, setNote] = useState(''); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false)
  const [rc, setRc] = useState<{ n: string; c: string; o: string; synced: boolean; code: string } | null>(null)
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const n = name.trim(), c = contact.trim()
    if (n.length < 2) return setErr('请填写称呼（至少 2 字）。')
    if (c.length < 4) return setErr('请填写微信号或常用邮箱。')
    setErr(''); setBusy(true); let synced = false, code = `OC-${Date.now().toString(36).slice(-5).toUpperCase()}`
    if (endpoint) { try { const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: n, contact: c, option, note: note.trim() }) }); if (res.ok) { const d = (await res.json()) as { id?: number | string }; synced = true; if (d?.id !== undefined) code = `OC-${String(d.id).padStart(4, '0')}` } } catch { synced = false } }
    setBusy(false); setRc({ n, c, o: option, synced, code })
  }
  return (
    <div className="oc-card p-6 sm:p-8">
      <h2 className="text-2xl font-semibold">{title}</h2><p className="mt-1.5 text-sm oc-muted">{subtitle}</p>
      {rc ? (
        <div role="status" aria-live="polite" className="mt-5 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--elevated)] p-5">
          <div className="flex items-center gap-2 font-semibold"><CheckCircle2 className="h-5 w-5 text-[var(--accent)]" /><span>已登记 · {rc.code}</span></div>
          <p className="mt-2 text-sm oc-muted">{rc.n} · {rc.c}{rc.o ? ` · ${rc.o}` : ''}</p>
          <p className="mt-1 text-xs oc-faint">{rc.synced ? '已写入 SQLite。' : '预览回执模式；部署后端后入库。'}</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => { setRc(null); setNote('') }}>重新填写</Button>
        </div>
      ) : (
        <form onSubmit={onSubmit} className="mt-5 grid gap-4" noValidate>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block text-sm font-medium">称呼<Input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：陈默" required className="mt-1" /></label>
            <label className="block text-sm font-medium">微信号或邮箱<Input value={contact} onChange={(e) => setContact(e.target.value)} placeholder="便于联系的微信号或邮箱" required className="mt-1" /></label>
          </div>
          {options?.length ? <label className="block text-sm font-medium">{optionLabel || '项目'}<select value={option} onChange={(e) => setOption(e.target.value)} className="oc-field mt-1">{options.map((o) => <option key={o} value={o}>{o}</option>)}</select></label> : null}
          <label className="block text-sm font-medium">补充说明<Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="需求或时间偏好（选填）" className="mt-1" /></label>
          {err ? <p role="alert" className="text-sm font-medium text-[var(--accent)]">{err}</p> : null}
          <div><Button type="submit" size="lg" disabled={busy}>{busy ? '提交中…' : submitLabel}</Button></div>
        </form>
      )}
    </div>
  )
}
"""

BLOCK_REVEAL_TSX = """import { useEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '../../lib/utils'
export function Reveal({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement | null>(null); const [vis, setVis] = useState(false)
  useEffect(() => {
    const el = ref.current; if (!el || typeof IntersectionObserver === 'undefined') { setVis(true); return }
    const ob = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { setVis(true); ob.disconnect() } }, { rootMargin: '0px 0px -20px 0px', threshold: 0.05 })
    ob.observe(el); return () => ob.disconnect()
  }, [])
  return <div ref={ref} data-visible={vis ? 'true' : 'false'} className={cn('oc-reveal', className)}>{children}</div>
}
"""

BLOCK_SITE_FOOTER_TSX = """export interface FooterLink { label: string; href: string }
export function SiteFooter({ brand, notice, links }: { brand: string; notice: string; links: FooterLink[] }) {
  return <footer className="mt-14 border-t border-[var(--border)] bg-[var(--surface)]"><div className="oc-wrap flex flex-col gap-4 py-8 md:flex-row md:items-end md:justify-between"><div><div className="font-semibold">{brand}</div><p className="mt-1 text-sm oc-muted">{notice}</p></div><div className="flex flex-wrap gap-5 text-sm oc-muted">{links.map((i) => <a key={i.href} href={i.href} className="hover:text-[var(--fg)] no-underline">{i.label}</a>)}</div></div></footer>
}
"""

SERVER_API_TS = """export const config = { timeoutMs: 30_000 }
interface ApiCtx {
  req: { method: string; pathname: string; json(): Record<string, unknown> | null }
  db: { run(s: string, ...p: unknown[]): { lastInsertRowid: number | string }; all(s: string, ...p: unknown[]): Array<Record<string, unknown>> }
  site: { slug: string; revision: number }
  json(d: unknown, st?: number): unknown
}
export default async function handler(ctx: ApiCtx) {
  const { req, db, json } = ctx
  db.run('CREATE TABLE IF NOT EXISTS submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, contact TEXT NOT NULL, option_label TEXT DEFAULT "", note TEXT DEFAULT "", created_at TEXT DEFAULT CURRENT_TIMESTAMP)')
  if (req.pathname === '/api/health' && req.method === 'GET') return json({ ok: true, slug: ctx.site.slug, revision: ctx.site.revision })
  if (req.pathname === '/api/submissions' && req.method === 'GET') return json({ ok: true, items: db.all('SELECT id, name, contact, option_label AS option, note, created_at FROM submissions ORDER BY id DESC LIMIT 50') })
  if (req.pathname === '/api/submissions' && req.method === 'POST') {
    const b = req.json() ?? {}, n = String(b.name ?? '').trim().slice(0, 80), c = String(b.contact ?? '').trim().slice(0, 120)
    if (n.length < 2 || c.length < 4) return json({ ok: false, error: '请填写称呼与联系方式' }, 400)
    const r = db.run('INSERT INTO submissions (name, contact, option_label, note) VALUES (?, ?, ?, ?)', [n, c, String(b.option ?? '').trim().slice(0, 120), String(b.note ?? '').trim().slice(0, 600)])
    return json({ ok: true, id: r.lastInsertRowid }, 201)
  }
  return json({ ok: false, error: 'Not found' }, 404)
}
"""


def _page_shell(extra_imports: str, consts: str, state_code: str, header_props: str, hero_props: str, body: str, form_id: str, form_props: str, notice: str, links: str, after: str = "") -> str:
    return (
        f"{extra_imports}import {{ SiteHeader }} from './components/blocks/SiteHeader'\n"
        "import { HeroSection } from './components/blocks/HeroSection'\nimport { ActionForm } from './components/blocks/ActionForm'\n"
        "import { Reveal } from './components/blocks/Reveal'\nimport { SiteFooter } from './components/blocks/SiteFooter'\n\n"
        f"{consts}\n\nexport default function App() {{\n{state_code}"
        '  return (<div className="min-h-screen bg-[var(--bg)] text-[var(--fg)]">\n'
        f"    <SiteHeader brand={{BRAND}} {header_props} />\n    <main><HeroSection {hero_props} />\n{body}"
        f'    <Reveal><section id="{form_id}" className="mx-auto max-w-4xl px-5 py-10"><ActionForm {form_props} /></section></Reveal></main>\n'
        f'{after}    <SiteFooter brand={{BRAND}} notice={json.dumps(notice, ensure_ascii=False)} links={{{links}}} />\n  </div>)\n}}\n'
    )


def _info_strip(sec_id: str, items: List[tuple]) -> str:
    cols = "".join(f'<div className="flex gap-3"><{ic} className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" /><div><div className="text-sm font-semibold">{k}</div><p className="text-sm oc-muted">{v}</p></div></div>' for ic, k, v in items)
    return f'    <section id="{sec_id}" className="oc-wrap py-4"><div className="oc-card grid gap-4 p-5 sm:grid-cols-3">{cols}</div></section>\n'


def render_app_tsx(blueprint: str, title: str, fullstack: bool) -> str:
    t = json.dumps(title, ensure_ascii=False)
    ep = "'/api/submissions'" if fullstack else "undefined"

    if blueprint == "cafe":
        return _page_shell(
            "import { useMemo, useState } from 'react'\nimport { Clock, Coffee, MapPin } from 'lucide-react'\nimport { LightboxGallery, type GalleryItem } from './components/blocks/LightboxGallery'\nimport { Badge } from './components/ui/Badge'\nimport { Card, CardContent } from './components/ui/Card'\n",
            f"const BRAND = {t}\nconst MENU = [{{ id: 'y', g: '手冲', n: '耶加雪菲 · 沃卡水洗', d: '白桃、茉莉花与柑橘尾韵', p: 38 }}, {{ id: 'h', g: '手冲', n: '哥伦比亚 · 粉红波旁', d: '日晒浅烘 · 红莓甜感', p: 42 }}, {{ id: 'd', g: '特调', n: '冰博克黑糖 Dirty', d: '冷热分层 · 微苦回甘', p: 32 }}, {{ id: 's', g: '烘焙', n: '海盐黄油司康', d: '每日现烤 · 外酥内松', p: 24 }}]\nconst GALLERY: GalleryItem[] = [{{ id: 'b', title: '手冲吧台', category: '空间', caption: '三席开放吧台，观摩分段注水。', meta: '自然光' }}, {{ id: 'r', title: '小锅现烘', category: '工艺', caption: '当周现烘并标注烘焙日期。', meta: '1kg', tone: 'var(--surface)' }}, {{ id: 'w', title: '临窗席位', category: '空间', caption: '木质长桌，适合慢读。', meta: '安静席位' }}]",
            "  const [g, setG] = useState('全部'); const rows = useMemo(() => (g === '全部' ? MENU : MENU.filter((i) => i.g === g)), [g])\n",
            """tagline="社区手冲 · 现烘" ctaLabel="预约" ctaHref="#book" navItems={[{ label: '指引', href: '#visit' }, { label: '豆单', href: '#menu' }, { label: '空间', href: '#space' }]}""",
            """eyebrow="社区烘焙吧台" title={`${BRAND}：把一杯干净手冲留给街角`} subtitle="当周小锅现烘单品豆，提供吧台品鉴与熟豆自提。" factLine="开放吧台 · 当周现烘 · 预约品鉴" primaryLabel="预约手冲" primaryHref="#book" secondaryLabel="看豆单" secondaryHref="#menu" visual={<Card className="overflow-hidden"><div className="flex justify-between border-b border-[var(--border)] bg-[var(--elevated)] px-5 py-3 text-sm font-medium"><span>今日推荐</span><Badge variant="accent">现烘</Badge></div><CardContent className="space-y-3 pt-4"><div className="text-lg font-semibold">耶加雪菲 · 沃卡水洗</div><p className="text-sm oc-muted">白桃、茉莉花茶与柑橘尾韵。</p><dl className="grid grid-cols-3 gap-2 border-t border-[var(--border)] pt-3 text-sm oc-mono tabular-nums"><div><dt className="text-xs oc-faint">水温</dt><dd>91°C</dd></div><div><dt className="text-xs oc-faint">粉水比</dt><dd>1:15</dd></div><div><dt className="text-xs oc-faint">单杯</dt><dd>¥38</dd></div></dl></CardContent></Card>}""",
            _info_strip("visit", [("Clock", "时段", "周二至周日 09:30–19:30"), ("MapPin", "位置", "待替换为真实门牌"), ("Coffee", "体验", "堂食随到，品鉴可约")])
            + '    <Reveal><section id="menu" className="oc-wrap py-10"><div className="flex flex-wrap items-end justify-between gap-4"><h2 className="text-2xl font-semibold">当季豆单</h2><div className="flex flex-wrap gap-2" role="tablist">{[\'全部\', \'手冲\', \'特调\', \'烘焙\'].map((x) => <button key={x} type="button" role="tab" aria-selected={g === x} onClick={() => setG(x)} className="oc-press oc-pill">{x}</button>)}</div></div><div className="oc-card mt-5 divide-y divide-[var(--border)]">{rows.map((i) => <div key={i.id} className="flex justify-between gap-3 px-5 py-4 items-center"><div><span className="font-semibold mr-2">{i.n}</span><Badge variant="outline">{i.g}</Badge><p className="mt-1 text-sm oc-muted">{i.d}</p></div><div className="oc-mono tabular-nums text-lg font-semibold">¥{i.p}</div></div>)}</div></section></Reveal>\n'
            + '    <Reveal><section id="space" className="oc-wrap py-8"><h2 className="mb-5 text-2xl font-semibold">空间氛围</h2><LightboxGallery items={GALLERY} showFilter={false} /></section></Reveal>\n',
            "book", f"""title="预约手冲体验" subtitle="提交后主理人与你核对时段。" submitLabel="提交预约" optionLabel="项目" options={{['单人品鉴', '双人对比体验', '熟豆自提']}} endpoint={{{ep}}}""",
            "门牌与联系方式可在上线前替换。", "[{ label: '顶部', href: '#top' }, { label: '豆单', href: '#menu' }, { label: '预约', href: '#book' }]",
        )

    if blueprint == "portfolio":
        return _page_shell(
            "import { LightboxGallery, type GalleryItem } from './components/blocks/LightboxGallery'\n",
            f"const BRAND = {t}\nconst WORKS: GalleryItem[] = [{{ id: 'w1', title: '雨后巷口霓虹', category: '街拍', caption: '湿润石板路的街角微光。', meta: '35mm · f/2', tone: '#1a1d24' }}, {{ id: 'w2', title: '清晨渡轮', category: '街拍', caption: '首班轮渡薄雾里的身影。', meta: '50mm · f/2.8', tone: '#1b2226' }}, {{ id: 'w3', title: '北窗肖像', category: '人像', caption: '自然光下的手作人停顿。', meta: '85mm · f/1.8', tone: '#241e1b' }}, {{ id: 'w4', title: '美术馆中庭', category: '建筑', caption: '漫射天光切割清水几何。', meta: '28mm · f/5.6', tone: '#1e2022' }}]",
            "",
            """tagline="纪实摄影" ctaLabel="约拍" ctaHref="#contact" navItems={[{ label: '作品', href: '#works' }, { label: '方法', href: '#about' }, { label: '约拍', href: '#contact' }]}""",
            """eyebrow="2022–2026 档案" title={`${BRAND}：把呼吸留给每一帧光线`} subtitle="点击作品进入全屏 Lightbox，支持键盘 Esc 与左右翻页。" factLine="分类筛选 · 统一画幅 · 全屏 Lightbox" primaryLabel="看作品" primaryHref="#works" secondaryLabel="约拍" secondaryHref="#contact" """,
            '    <section id="works" className="oc-wrap py-6"><LightboxGallery items={WORKS} showFilter /></section>\n    <Reveal><section id="about" className="oc-wrap py-10"><div className="grid gap-6 border-t border-[var(--border)] pt-8 md:grid-cols-12"><h2 className="text-2xl font-semibold md:col-span-4">创作方法</h2><p className="oc-muted md:col-span-8">坚持自然光与现场纪实，承接空间摄影、肖像与展览记录，交付 WebP 与印刷原图。</p></div></section></Reveal>\n',
            "contact", f"""title="合作约拍登记" subtitle="简述主题、城市与档期。" submitLabel="发送意向" optionLabel="类型" options={{['空间门店摄影', '人物肖像', '活动记录']}} endpoint={{{ep}}}""",
            "图板可在上线前替换为 public/images/ 本地 WebP。", "[{ label: '顶部', href: '#top' }, { label: '作品', href: '#works' }, { label: '约拍', href: '#contact' }]",
        )

    if blueprint == "landing":
        return _page_shell(
            "import { useState } from 'react'\nimport { Check, ChevronDown, Terminal } from 'lucide-react'\nimport { Badge } from './components/ui/Badge'\n",
            f"const BRAND = {t}\nconst TABS = [{{ id: 'c', l: '标注', cmd: 'capture --active --webp', s: '识别窗口边界，标注直达剪贴板。', m: [['体积', '142 KB'], ['启动', '180 ms'], ['隐私', '本地']] }}, {{ id: 'd', l: '对比', cmd: 'diff v1.png v2.png', s: '并排对齐改版前后界面差异。', m: [['精度', '1 px'], ['导出', 'PNG'], ['离线', '支持']] }}, {{ id: 'a', l: '归档', cmd: 'archive ./shots', s: '按日期重命名并无损压图。', m: [['吞吐', '40张/秒'], ['省空间', '68%'], ['备份', '内置']] }}]\nconst FAQS = [['离线能用吗？', '引擎完全本地运行，断网可用。'], ['支持哪些系统？', '支持 macOS 与 Windows 11。']]",
            "  const [tid, setTid] = useState('c'); const [faq, setFaq] = useState<number | null>(0); const cur = TABS.find((i) => i.id === tid) ?? TABS[0]\n",
            """tagline="本地效率工具" ctaLabel="试用" ctaHref="#trial" navItems={[{ label: '演示', href: '#demo' }, { label: '规格', href: '#specs' }, { label: '问答', href: '#faq' }]}""",
            """eyebrow="v2.4 · 本地优先" title={`${BRAND}：把重复动作缩成一步`} subtitle="窗口识别、对比批注与批量压缩，离线即用。" factLine="离线运行 · 小于 28 MB · 无强制弹窗" primaryLabel="申请试用" primaryHref="#trial" secondaryLabel="看演示" secondaryHref="#demo" visual={<div className="oc-card overflow-hidden"><div className="border-b border-[var(--border)] bg-[var(--elevated)] px-4 py-2 oc-mono text-xs oc-muted">workspace · local</div><div className="space-y-3 p-4"><div className="oc-mono flex items-center gap-2 text-xs oc-muted"><Terminal className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" /><span>{cur.cmd}</span></div><p className="text-sm">{cur.s}</p><div className="grid grid-cols-3 gap-2 border-t border-[var(--border)] pt-3">{cur.m.map(([k, v]) => <div key={k} className="rounded-[var(--radius)] bg-[var(--elevated)] p-2"><div className="text-xs oc-faint">{k}</div><div className="oc-mono tabular-nums text-sm font-semibold">{v}</div></div>)}</div></div></div>}""",
            '    <section id="demo" className="oc-wrap py-8"><div className="oc-card p-6"><div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] pb-4"><h2 className="text-2xl font-semibold">工作流预览</h2><div className="flex flex-wrap gap-2" role="tablist">{TABS.map((i) => <button key={i.id} type="button" role="tab" aria-selected={i.id === tid} onClick={() => setTid(i.id)} className="oc-press oc-pill">{i.l}</button>)}</div></div><div className="mt-4 grid gap-4 md:grid-cols-12"><div className="md:col-span-7"><Badge>{cur.l}</Badge><p className="mt-2">{cur.s}</p><pre className="oc-mono mt-3 overflow-x-auto rounded-[var(--radius)] bg-[var(--elevated)] p-3 text-xs">$ {cur.cmd}</pre></div><div className="grid gap-2 md:col-span-5">{cur.m.map(([k, v]) => <div key={k} className="flex justify-between rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm"><span className="oc-muted">{k}</span><span className="oc-mono tabular-nums font-semibold">{v}</span></div>)}</div></div></div></section>\n'
            '    <Reveal><section id="specs" className="oc-wrap py-6"><h2 className="text-2xl font-semibold">版本规格</h2><div className="oc-card mt-4 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr className="border-b border-[var(--border)] bg-[var(--elevated)]"><th className="px-4 py-3">方案</th><th className="px-4 py-3">能力</th><th className="px-4 py-3 text-right">价格</th></tr></thead><tbody className="divide-y divide-[var(--border)]"><tr><td className="px-4 py-3 font-medium">个人版</td><td className="px-4 py-3 oc-muted"><Check className="mr-1 inline h-4 w-4 text-[var(--accent)]" aria-hidden="true" />本地标注与压图</td><td className="oc-mono tabular-nums px-4 py-3 text-right font-semibold">¥98</td></tr><tr><td className="px-4 py-3 font-medium">团队版</td><td className="px-4 py-3 oc-muted"><Check className="mr-1 inline h-4 w-4 text-[var(--accent)]" aria-hidden="true" />5 席位共享模板</td><td className="oc-mono tabular-nums px-4 py-3 text-right font-semibold">¥390</td></tr></tbody></table></div></section></Reveal>\n'
            '    <Reveal><section id="faq" className="mx-auto max-w-4xl px-5 py-6"><h2 className="text-2xl font-semibold">常见问题</h2><div className="oc-card mt-4 divide-y divide-[var(--border)]">{FAQS.map(([q, a], i) => <div key={q}><button type="button" onClick={() => setFaq(faq === i ? null : i)} aria-expanded={faq === i} className="flex min-h-[48px] w-full items-center justify-between px-5 py-3 text-left font-medium cursor-pointer"><span>{q}</span><ChevronDown className={`h-4 w-4 oc-muted transition-transform ${faq === i ? \'rotate-180\' : \'\'}`} aria-hidden="true" /></button>{faq === i ? <p className="px-5 pb-4 text-sm oc-muted">{a}</p> : null}</div>)}</div></section></Reveal>\n',
            "trial", f"""title="获取体验版" subtitle="提交后获取下载指引。" submitLabel="登记试用" optionLabel="平台" options={{['macOS Apple Silicon', 'macOS Intel', 'Windows 11']}} endpoint={{{ep}}}""",
            "规格与下载链接可在上线前更新。", "[{ label: '顶部', href: '#top' }, { label: '演示', href: '#demo' }, { label: '规格', href: '#specs' }]",
        )

    if blueprint == "event":
        return _page_shell(
            "import { Calendar, MapPin, Users } from 'lucide-react'\n",
            f"const BRAND = {t}\nconst EVENT_INFO = {{ date: '本月周六 14:00–17:00', city: '待替换为具体城市空间', seats: '限额 12 人', fee: '¥168/人' }}\nconst AGENDA = [['14:00', '器具认识', '对照滤杯与水温。'], ['14:40', '实操盲测', '分组冲煮记录风味。'], ['16:10', '复盘带走', '一对一调参带走熟豆。']]",
            "",
            """tagline="小班工作坊" ctaLabel="报名" ctaHref="#signup" navItems={[{ label: '信息', href: '#facts' }, { label: '日程', href: '#agenda' }, { label: '报名', href: '#signup' }]}""",
            """eyebrow="小班实操" title={BRAND} subtitle="一下午完成从选豆到冲煮练习。" factLine={`${EVENT_INFO.date} · ${EVENT_INFO.seats} · ${EVENT_INFO.fee}`} primaryLabel="报名" primaryHref="#signup" secondaryLabel="日程" secondaryHref="#agenda" """,
            _info_strip("facts", [("Calendar", "时间", "{EVENT_INFO.date}"), ("MapPin", "地点", "{EVENT_INFO.city}"), ("Users", "费用", "{EVENT_INFO.seats} · {EVENT_INFO.fee}")])
            + '    <Reveal><section id="agenda" className="mx-auto max-w-4xl px-5 py-10"><h2 className="text-2xl font-semibold">议程</h2><ol className="mt-5 space-y-3">{AGENDA.map(([time, title, detail]) => <li key={time} className="oc-card flex flex-col gap-2 p-5 sm:flex-row sm:gap-6"><span className="oc-mono tabular-nums text-sm font-semibold text-[var(--accent)]">{time}</span><div><h3 className="font-semibold">{title}</h3><p className="mt-1 text-sm oc-muted">{detail}</p></div></li>)}</ol></section></Reveal>\n',
            "signup", f"""title="席位报名" subtitle={{`${{EVENT_INFO.date}} · ${{EVENT_INFO.fee}}`}} submitLabel="确认报名" optionLabel="场次" options={{[`周六场（${{EVENT_INFO.date}}）`, '候补下期']}} endpoint={{{ep}}}""",
            "日期与门牌可在 EVENT_INFO 更新。", "[{ label: '顶部', href: '#top' }, { label: '日程', href: '#agenda' }]",
        )

    if blueprint == "personal":
        return _page_shell(
            "import { useState } from 'react'\nimport { Check, Copy } from 'lucide-react'\nimport { Button } from './components/ui/Button'\nimport { Card, CardContent, CardDescription, CardHeader, CardTitle } from './components/ui/Card'\nimport { Modal } from './components/ui/Modal'\n",
            f"const BRAND = {t}\nconst CONTACT = '待替换为你的微信号或联系邮箱'\nconst CASES = [{{ id: 'c1', t: '烘焙官网改版', r: '架构 · 前端', s: '梳理菜单与到店指引。', d: '建立自然光色阶系统，收束为清晰单页动线。' }}, {{ id: 'c2', t: '效率应用发布页', r: '叙事 · 原型', s: '用交互视窗替代抽象宣传语。', d: '配套规格表并剔除墙外字体阻塞。' }}]",
            "  const [copied, setCopied] = useState(false); const [picked, setPicked] = useState<(typeof CASES)[number] | null>(null)\n  async function copyIt() { try { await navigator.clipboard.writeText(CONTACT) } catch {} setCopied(true); window.setTimeout(() => setCopied(false), 2000) }\n",
            """tagline="独立顾问" ctaLabel="沟通" ctaHref="#contact" navItems={[{ label: '作品', href: '#cases' }, { label: '流程', href: '#process' }, { label: '联系', href: '#contact' }]}""",
            """eyebrow="独立执业" title={`你好，这里是 ${BRAND}`} subtitle="帮助独立品牌把想法落地成清晰耐看的网站。" factLine="本人直连 · 明确清单 · 透明协作" primaryLabel="沟通需求" primaryHref="#contact" secondaryLabel="代表作" secondaryHref="#cases" """,
            '    <section id="cases" className="oc-wrap py-8"><h2 className="text-2xl font-semibold">代表作</h2><div className="mt-5 grid gap-5 md:grid-cols-2">{CASES.map((i) => <Card key={i.id} className="oc-hover-card flex flex-col justify-between"><CardHeader><div className="text-xs oc-muted">{i.r}</div><CardTitle className="mt-1">{i.t}</CardTitle><CardDescription>{i.s}</CardDescription></CardHeader><CardContent><Button variant="secondary" size="sm" onClick={() => setPicked(i)}>查看拆解</Button></CardContent></Card>)}</div></section>\n'
            '    <Reveal><section id="process" className="oc-wrap py-6"><div className="oc-card grid gap-5 p-6 sm:grid-cols-3">{[[\'A\', \'边界梳理\', \'明确动作与素材。\'], [\'B\', \'视觉落地\', \'规范与响应式代码。\'], [\'C\', \'部署交接\', \'移交源码与文档。\']].map(([k, h, p]) => <div key={k}><div className="oc-mono text-xs text-[var(--accent)]">阶段 {k}</div><h3 className="mt-1 font-semibold">{h}</h3><p className="mt-1 text-sm oc-muted">{p}</p></div>)}</div></section></Reveal>\n'
            '    <section className="mx-auto max-w-4xl px-5 pt-4"><div className="oc-card flex flex-wrap items-center justify-between gap-4 p-5"><div><div className="text-sm font-semibold">直连方式</div><p className="mt-1 text-sm oc-muted">{CONTACT}</p></div><Button variant="secondary" size="sm" onClick={copyIt}>{copied ? <Check className="h-4 w-4 text-[var(--accent)]" /> : <Copy className="h-4 w-4" />}<span>{copied ? \'已复制\' : \'复制\'}</span></Button></div></section>\n',
            "contact", f"""title="合作意向" subtitle="简述项目阶段与上线时间。" submitLabel="提交" optionLabel="类型" options={{['官网建设', '旧站改版', '设计咨询']}} endpoint={{{ep}}}""",
            "个人资料与联系方式可在上线前替换。", "[{ label: '顶部', href: '#top' }, { label: '作品', href: '#cases' }]",
            '    <Modal open={picked !== null} onClose={() => setPicked(null)} title={picked?.t ?? \'\'}>{picked ? <div className="space-y-2 text-sm oc-muted"><div className="font-medium text-[var(--fg)]">{picked.r}</div><p>{picked.d}</p></div> : null}</Modal>\n',
        )

    return f"""import {{ useMemo, useState }} from 'react'
import {{ Check, Copy, RotateCcw }} from 'lucide-react'
import {{ Button }} from './components/ui/Button'
import {{ Input }} from './components/ui/Input'
import {{ SiteFooter }} from './components/blocks/SiteFooter'

const BRAND = {t}
const PRESETS = [['50万·15年·3.2%', '50', '15', '3.2'], ['100万·20年·3.3%', '100', '20', '3.3'], ['20万·5年·3.6%', '20', '5', '3.6']]
const pos = (s: string, m: number) => {{ const n = Number(s); return !Number.isFinite(n) || n < 0 ? 0 : Math.min(n, m) }}
const cny = (v: number) => (Number.isFinite(v) ? `¥${{v.toLocaleString('zh-CN', {{ minimumFractionDigits: 2, maximumFractionDigits: 2 }})}}` : '¥0.00')

export default function App() {{
  const [wan, setWan] = useState('50'); const [yrs, setYrs] = useState('15'); const [rate, setRate] = useState('3.2'); const [copied, setCopied] = useState(false)
  const c = useMemo(() => {{
    const p = pos(wan, 1e4) * 1e4, m = Math.max(1, Math.round(pos(yrs, 50) * 12)), mr = pos(rate, 36) / 1200
    if (p <= 0) return {{ m, eq: 0, eqI: 0, d1: 0, dI: 0, diff: 0 }}
    const eq = mr === 0 ? p / m : (p * mr * (1 + mr) ** m) / ((1 + mr) ** m - 1)
    const eqI = Math.max(0, eq * m - p), d1 = p / m + p * mr, dI = Math.max(0, ((m + 1) * p * mr) / 2)
    return {{ m, eq, eqI, d1, dI, diff: Math.max(0, eqI - dI) }}
  }}, [wan, yrs, rate])
  async function copyRes() {{ try {{ await navigator.clipboard.writeText(`${{BRAND}} ${{wan||0}}万/${{yrs||0}}年/${{rate||0}}% 等额本息${{cny(c.eq)}} 等额本金首月${{cny(c.d1)}}`) }} catch {{}} setCopied(true); window.setTimeout(() => setCopied(false), 2000) }}
  return (
    <div id="top" className="min-h-screen bg-[var(--bg)] text-[var(--fg)]">
      <header className="border-b border-[var(--border)] bg-[var(--surface)]"><div className="oc-wrap flex flex-wrap items-center justify-between gap-3 py-4">
        <div><h1 className="text-xl font-semibold">{{BRAND}}</h1><p className="text-sm oc-muted">首屏即时对照等额本息与等额本金。</p></div>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" onClick={{copyRes}}>{{copied ? <Check className="h-4 w-4 text-[var(--accent)]" /> : <Copy className="h-4 w-4" />}}<span>{{copied ? '已复制' : '复制'}}</span></Button>
          <Button variant="outline" size="sm" onClick={{() => {{ setWan('50'); setYrs('15'); setRate('3.2') }}}}><RotateCcw className="h-4 w-4" /><span>重置</span></Button>
        </div>
      </div></header>
      <main className="oc-wrap py-7">
        <div className="mb-5 flex flex-wrap gap-2">{{PRESETS.map(([l, a, y, r]) => <button key={{l}} type="button" onClick={{() => {{ setWan(a); setYrs(y); setRate(r) }}}} className="oc-card oc-press min-h-[44px] px-3.5 text-sm cursor-pointer">{{l}}</button>)}}</div>
        <div className="grid gap-6 lg:grid-cols-12">
          <section aria-label="参数" className="oc-card space-y-4 p-6 lg:col-span-5">
            <label className="block text-sm font-medium">本金（万元）<Input type="number" inputMode="decimal" value={{wan}} onChange={{(e) => setWan(e.target.value)}} className="oc-mono tabular-nums mt-1" /></label>
            <label className="block text-sm font-medium">年限（年）<Input type="number" inputMode="numeric" value={{yrs}} onChange={{(e) => setYrs(e.target.value)}} className="oc-mono tabular-nums mt-1" /></label>
            <label className="block text-sm font-medium">年化利率（%）<Input type="number" inputMode="decimal" step="0.05" value={{rate}} onChange={{(e) => setRate(e.target.value)}} className="oc-mono tabular-nums mt-1" /></label>
          </section>
          <section aria-label="结果" className="space-y-4 lg:col-span-7">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="oc-card border-[var(--accent)] p-5"><div className="text-sm oc-muted">等额本息 · 月供</div><div className="oc-mono tabular-nums mt-2 text-3xl font-semibold">{{cny(c.eq)}}</div><div className="mt-1 text-xs oc-muted">总利息 {{cny(c.eqI)}}</div></div>
              <div className="oc-card p-5"><div className="text-sm oc-muted">等额本金 · 首月</div><div className="oc-mono tabular-nums mt-2 text-3xl font-semibold">{{cny(c.d1)}}</div><div className="mt-1 text-xs oc-muted">总利息 {{cny(c.dI)}}</div></div>
            </div>
            <div className="oc-card overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b border-[var(--border)] bg-[var(--elevated)] text-left"><th className="px-4 py-3">指标</th><th className="px-4 py-3 text-right">等额本息</th><th className="px-4 py-3 text-right">等额本金</th></tr></thead><tbody className="divide-y divide-[var(--border)]"><tr><td className="px-4 py-3 oc-muted">期数</td><td className="oc-mono tabular-nums px-4 py-3 text-right">{{c.m}} 期</td><td className="oc-mono tabular-nums px-4 py-3 text-right">{{c.m}} 期</td></tr><tr><td className="px-4 py-3 oc-muted">利息差</td><td className="oc-mono tabular-nums px-4 py-3 text-right">基准</td><td className="oc-mono tabular-nums px-4 py-3 text-right font-semibold text-[var(--accent)]">省 {{cny(c.diff)}}</td></tr></tbody></table></div>
            <details className="oc-card p-4 text-sm oc-muted"><summary className="cursor-pointer font-medium text-[var(--fg)]">计算口径</summary><p className="mt-2">按月复利，自动约束空值、负数与超大数，仅供参考。</p></details>
          </section>
        </div>
      </main>
      <SiteFooter brand={{BRAND}} notice="纯本地计算，不上传数据。" links={{[{{ label: '顶部', href: '#top' }}]}} />
    </div>
  )
}}
"""


def render_design_md(title: str, site_kind: str, blueprint_id: str, archetype_label: str, diversity_group: str, palette: Dict[str, str], typo: Dict[str, str], visual_vehicle: str, anti_patterns: List[str], prompt: str = "") -> str:
    pal_rows = "\n".join(f"| `{k}` | `{v}` |" for k, v in palette.items())
    ap = "\n".join(f"- {i}" for i in anti_patterns[:5]) if anti_patterns else "- 禁止暖奶油+陶土红千站一面撞车与紫蓝霓虹光球"
    pl = f"- **需求**：{prompt}\n" if prompt else ""
    return (
        f"# DESIGN.md — {title}\n\n## 1. 定位与原型\n{pl}- `site-kind`: `{site_kind}` | 蓝图: `{blueprint_id}`\n"
        f"- 原型: {archetype_label}（去重分组 `{diversity_group}`）\n- 视觉载具: {visual_vehicle}\n\n"
        f"## 2. 语义色彩 Token（WCAG AA，主强调色 <8%）\n| Token | 色值 |\n|---|---|\n{pal_rows}\n\n"
        f"## 3. 中文排印与微交互\n- Display: `{typo['display_stack']}`\n- Body: `{typo['body_stack']}`\n- Mono: `{typo['mono_stack']}`\n"
        f"- 标尺: {typo['body_size_px']} / 行高 {typo['line_height']} / 行长 {typo['measure']} / `line-break: strict` / `text-wrap: balance` / `tabular-nums`\n"
        "- 微交互: `--ease-out: cubic-bezier(0.23,1,0.32,1)` / `.oc-press:active` `scale(0.97)` / `@media (hover: hover)` / `prefers-reduced-motion`\n\n"
        "## 4. 硬禁令\n- 严禁墙外字体 CDN 与海外图床直连\n- 严禁关闭中文合成加粗、严禁全属性过渡、严禁通配导入 `lucide-react`\n"
        f"- 严禁死链（`href=\"#\"`）、假联系方式与 `Lorem ipsum`\n{ap}\n"
    )
