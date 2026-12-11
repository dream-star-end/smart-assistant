import "../../../styles/plugin-store.css";
import type { CSSProperties, JSX } from "react";
import { type PluginBrandKey, resolvePluginBrandKey } from "../../../lib/pluginStoreCatalog";
import { cn } from "../../../lib/utils";

export type PluginBrandIconSize = "xs" | "sm" | "md" | "lg" | "xl";

type BrandTileVars = CSSProperties & Record<`--${string}`, string>;

const BRAND_TILE_STYLE: Readonly<Record<PluginBrandKey, BrandTileVars>> = {
  github: { "--b1-l": "hsl(0 2% 9%)", "--bfg-l": "hsl(0 0% 100%)", "--bbd": "hsl(0 0% 0% / 0.14)", "--b1-d": "hsl(213 13% 16%)", "--bfg-d": "hsl(210 29% 97%)" },
  notion: { "--b1-l": "hsl(60 10% 96%)", "--bfg-l": "hsl(0 0% 10%)", "--bbd": "hsl(0 0% 0% / 0.09)", "--b1-d": "hsl(240 6% 17%)", "--bfg-d": "hsl(60 5% 96%)" },
  feishu: { "--b1-l": "hsl(195 100% 95%)", "--b2-l": "hsl(208 100% 95%)", "--bfg-l": "hsl(167 100% 33%)", "--bs-l": "hsl(221 83% 53%)", "--b1-d": "hsl(200 46% 14%)", "--b2-d": "hsl(217 45% 16%)", "--bfg-d": "hsl(164 78% 55%)", "--bs-d": "hsl(215 100% 70%)" },
  gmail: { "--b1-l": "hsl(4 100% 97%)", "--b2-l": "hsl(217 100% 96%)", "--bfg-l": "hsl(5 81% 56%)", "--bs-l": "hsl(217 89% 61%)", "--bt-l": "hsl(136 53% 43%)", "--b1-d": "hsl(358 34% 15%)", "--b2-d": "hsl(217 38% 15%)", "--bfg-d": "hsl(5 92% 68%)", "--bs-d": "hsl(217 95% 72%)", "--bt-d": "hsl(142 66% 56%)" },
  gdrive: { "--b1-l": "hsl(212 100% 96%)", "--b2-l": "hsl(142 62% 94%)", "--bfg-l": "hsl(217 89% 56%)", "--bs-l": "hsl(136 53% 43%)", "--bt-l": "hsl(45 96% 49%)", "--b1-d": "hsl(216 44% 15%)", "--b2-d": "hsl(150 38% 13%)", "--bfg-d": "hsl(217 95% 72%)", "--bs-d": "hsl(142 66% 56%)", "--bt-d": "hsl(45 96% 62%)" },
  mail: { "--b1-l": "hsl(0 100% 98%)", "--b2-l": "hsl(0 86% 94%)", "--bfg-l": "hsl(0 72% 51%)", "--bs-l": "hsl(221 83% 53%)", "--b1-d": "hsl(355 32% 15%)", "--b2-d": "hsl(348 29% 13%)", "--bfg-d": "hsl(3 100% 70%)", "--bs-d": "hsl(211 100% 72%)" },
  webdav: { "--b1-l": "hsl(210 100% 96%)", "--b2-l": "hsl(213 100% 93%)", "--bfg-l": "hsl(224 76% 48%)", "--bs-l": "hsl(200 98% 39%)", "--b1-d": "hsl(217 44% 15%)", "--b2-d": "hsl(205 51% 15%)", "--bfg-d": "hsl(213 100% 70%)", "--bs-d": "hsl(198 93% 60%)" },
  amap: { "--b1-l": "hsl(208 100% 95%)", "--b2-l": "hsl(209 100% 92%)", "--bfg-l": "hsl(215 100% 54%)", "--bs-l": "hsl(158 100% 33%)", "--b1-d": "hsl(214 52% 15%)", "--b2-d": "hsl(199 51% 15%)", "--bfg-d": "hsl(212 100% 70%)", "--bs-d": "hsl(158 64% 52%)" },
  baidu: { "--b1-l": "hsl(231 100% 96%)", "--b2-l": "hsl(228 100% 94%)", "--bfg-l": "hsl(237 75% 52%)", "--bs-l": "hsl(347 77% 50%)", "--b1-d": "hsl(230 42% 16%)", "--b2-d": "hsl(258 33% 15%)", "--bfg-d": "hsl(232 100% 75%)", "--bs-d": "hsl(351 95% 71%)" },
  tencent: { "--b1-l": "hsl(202 100% 95%)", "--b2-l": "hsl(151 49% 92%)", "--bfg-l": "hsl(217 100% 43%)", "--bs-l": "hsl(159 100% 31%)", "--b1-d": "hsl(214 51% 15%)", "--b2-d": "hsl(171 42% 12%)", "--bfg-d": "hsl(216 100% 71%)", "--bs-d": "hsl(158 64% 52%)" },
  bailian: { "--b1-l": "hsl(255 100% 96%)", "--b2-l": "hsl(221 100% 95%)", "--bfg-l": "hsl(243 76% 62%)", "--bs-l": "hsl(21 90% 48%)", "--b1-d": "hsl(249 36% 17%)", "--b2-d": "hsl(222 42% 17%)", "--bfg-d": "hsl(245 100% 82%)", "--bs-d": "hsl(24 100% 66%)" },
  bocha: { "--b1-l": "hsl(209 100% 95%)", "--b2-l": "hsl(224 100% 95%)", "--bfg-l": "hsl(224 76% 48%)", "--bs-l": "hsl(192 91% 36%)", "--b1-d": "hsl(219 48% 16%)", "--b2-d": "hsl(203 47% 15%)", "--bfg-d": "hsl(213 100% 70%)", "--bs-d": "hsl(188 86% 53%)" },
  dingtalk: { "--b1-l": "hsl(210 100% 95%)", "--b2-l": "hsl(211 100% 92%)", "--bfg-l": "hsl(212 100% 48%)", "--bs-l": "hsl(199 89% 48%)", "--b1-d": "hsl(212 54% 15%)", "--b2-d": "hsl(210 55% 17%)", "--bfg-d": "hsl(208 100% 68%)", "--bs-d": "hsl(199 95% 74%)" },
  wecom: { "--b1-l": "hsl(209 100% 95%)", "--b2-l": "hsl(149 57% 93%)", "--bfg-l": "hsl(212 76% 48%)", "--bs-l": "hsl(161 94% 30%)", "--b1-d": "hsl(215 49% 15%)", "--b2-d": "hsl(157 42% 12%)", "--bfg-d": "hsl(213 100% 70%)", "--bs-d": "hsl(158 64% 52%)" },
  modelscope: { "--b1-l": "hsl(258 100% 96%)", "--b2-l": "hsl(254 100% 94%)", "--bfg-l": "hsl(248 88% 61%)", "--bs-l": "hsl(271 81% 56%)", "--b1-d": "hsl(254 39% 17%)", "--b2-d": "hsl(264 36% 18%)", "--bfg-d": "hsl(255 92% 76%)", "--bs-d": "hsl(270 95% 75%)" },
  zsxq: { "--b1-l": "hsl(156 56% 93%)", "--b2-l": "hsl(155 53% 89%)", "--bfg-l": "hsl(168 83% 34%)", "--bs-l": "hsl(175 77% 26%)", "--b1-d": "hsl(167 43% 12%)", "--b2-d": "hsl(171 45% 11%)", "--bfg-d": "hsl(158 64% 52%)", "--bs-d": "hsl(171 77% 64%)" },
  weibo: { "--b1-l": "hsl(7 100% 97%)", "--b2-l": "hsl(13 100% 94%)", "--bfg-l": "hsl(354 83% 47%)", "--bs-l": "hsl(32 95% 44%)", "--b1-d": "hsl(356 38% 15%)", "--b2-d": "hsl(21 40% 14%)", "--bfg-d": "hsl(351 95% 71%)", "--bs-d": "hsl(43 96% 56%)" },
  zhihu: { "--b1-l": "hsl(213 100% 95%)", "--b2-l": "hsl(214 100% 92%)", "--bfg-l": "hsl(213 96% 46%)", "--bs-l": "hsl(221 83% 53%)", "--b1-d": "hsl(216 54% 15%)", "--b2-d": "hsl(215 51% 18%)", "--bfg-d": "hsl(213 100% 70%)", "--bs-d": "hsl(212 96% 78%)" },
  bili: { "--b1-l": "hsl(339 100% 96%)", "--b2-l": "hsl(205 100% 95%)", "--bfg-l": "hsl(342 76% 63%)", "--bs-l": "hsl(198 76% 47%)", "--b1-d": "hsl(335 33% 16%)", "--b2-d": "hsl(208 44% 15%)", "--bfg-d": "hsl(342 100% 78%)", "--bs-d": "hsl(197 89% 65%)" },
  douyin: { "--b1-l": "hsl(231 23% 11%)", "--bfg-l": "hsl(0 0% 100%)", "--bs-l": "hsl(348 99% 58%)", "--bt-l": "hsl(178 90% 55%)", "--bbd": "hsl(0 0% 0% / 0.16)", "--b1-d": "hsl(232 20% 16%)", "--bfg-d": "hsl(0 0% 100%)", "--bs-d": "hsl(348 100% 65%)", "--bt-d": "hsl(178 91% 63%)" },
  literature: { "--b1-l": "hsl(231 100% 96%)", "--b2-l": "hsl(157 42% 93%)", "--bfg-l": "hsl(245 58% 51%)", "--bs-l": "hsl(175 77% 26%)", "--b1-d": "hsl(238 36% 18%)", "--b2-d": "hsl(175 40% 12%)", "--bfg-d": "hsl(234 89% 74%)", "--bs-d": "hsl(172 66% 50%)" },
  finance: { "--b1-l": "hsl(23 100% 95%)", "--b2-l": "hsl(26 100% 91%)", "--bfg-l": "hsl(0 72% 51%)", "--bs-l": "hsl(21 90% 48%)", "--b1-d": "hsl(9 36% 15%)", "--b2-d": "hsl(23 37% 14%)", "--bfg-d": "hsl(0 91% 71%)", "--bs-d": "hsl(27 96% 61%)" },
  linear: { "--b1-l": "hsl(234 100% 96%)", "--b2-l": "hsl(232 100% 94%)", "--bfg-l": "hsl(234 51% 56%)", "--bs-l": "hsl(239 84% 67%)", "--b1-d": "hsl(236 33% 16%)", "--b2-d": "hsl(236 32% 20%)", "--bfg-d": "hsl(234 86% 77%)", "--bs-d": "hsl(230 94% 82%)" },
  context7: { "--b1-l": "hsl(150 50% 94%)", "--b2-l": "hsl(150 52% 91%)", "--bfg-l": "hsl(163 94% 24%)", "--bs-l": "hsl(175 77% 26%)", "--b1-d": "hsl(162 45% 11%)", "--b2-d": "hsl(168 43% 12%)", "--bfg-d": "hsl(158 64% 52%)", "--bs-d": "hsl(171 77% 64%)" },
  deepwiki: { "--b1-l": "hsl(246 100% 96%)", "--b2-l": "hsl(231 100% 95%)", "--bfg-l": "hsl(243 75% 59%)", "--bs-l": "hsl(200 98% 39%)", "--b1-d": "hsl(244 36% 17%)", "--b2-d": "hsl(221 41% 16%)", "--bfg-d": "hsl(230 94% 82%)", "--bs-d": "hsl(198 93% 60%)" },
  exa: { "--b1-l": "hsl(222 100% 95%)", "--b2-l": "hsl(223 100% 93%)", "--bfg-l": "hsl(224 76% 48%)", "--bs-l": "hsl(221 83% 53%)", "--b1-d": "hsl(222 49% 15%)", "--b2-d": "hsl(220 52% 18%)", "--bfg-d": "hsl(217 100% 74%)", "--bs-d": "hsl(212 96% 78%)" },
  jina: { "--b1-l": "hsl(180 52% 94%)", "--b2-l": "hsl(192 42% 95%)", "--bfg-l": "hsl(180 100% 25%)", "--bs-l": "hsl(0 71% 59%)", "--b1-d": "hsl(182 43% 12%)", "--b2-d": "hsl(198 29% 13%)", "--bfg-d": "hsl(172 66% 50%)", "--bs-d": "hsl(351 95% 71%)" },
  pubmed: { "--b1-l": "hsl(212 70% 95%)", "--b2-l": "hsl(213 74% 92%)", "--bfg-l": "hsl(215 64% 33%)", "--bs-l": "hsl(200 98% 39%)", "--b1-d": "hsl(216 49% 15%)", "--b2-d": "hsl(213 53% 17%)", "--bfg-d": "hsl(213 86% 72%)", "--bs-d": "hsl(198 93% 60%)" },
  huggingface: { "--b1-l": "hsl(43 100% 94%)", "--b2-l": "hsl(37 100% 91%)", "--bfg-l": "hsl(26 90% 37%)", "--bs-l": "hsl(32 95% 44%)", "--b1-d": "hsl(34 47% 13%)", "--b2-d": "hsl(26 48% 14%)", "--bfg-d": "hsl(43 96% 56%)", "--bs-d": "hsl(27 96% 61%)" },
  firecrawl: { "--b1-l": "hsl(26 100% 95%)", "--b2-l": "hsl(24 100% 92%)", "--bfg-l": "hsl(21 90% 48%)", "--bs-l": "hsl(38 92% 50%)", "--b1-d": "hsl(18 47% 14%)", "--b2-d": "hsl(25 46% 15%)", "--bfg-d": "hsl(27 96% 61%)", "--bs-d": "hsl(43 96% 56%)" },
  microsoft: { "--b1-l": "hsl(213 100% 96%)", "--b2-l": "hsl(218 48% 95%)", "--bfg-l": "hsl(206 100% 42%)", "--bs-l": "hsl(120 77% 27%)", "--bt-l": "hsl(16 99% 43%)", "--b1-d": "hsl(215 40% 14%)", "--b2-d": "hsl(218 32% 15%)", "--bfg-d": "hsl(209 100% 65%)", "--bs-d": "hsl(142 69% 58%)", "--bt-d": "hsl(27 96% 61%)" },
  aws: { "--b1-l": "hsl(216 24% 96%)", "--b2-l": "hsl(34 100% 95%)", "--bfg-l": "hsl(213 28% 19%)", "--bs-l": "hsl(32 95% 44%)", "--b1-d": "hsl(216 26% 15%)", "--b2-d": "hsl(35 28% 13%)", "--bfg-d": "hsl(214 32% 91%)", "--bs-d": "hsl(36 100% 50%)" },
  cloudflare: { "--b1-l": "hsl(31 100% 95%)", "--b2-l": "hsl(31 100% 92%)", "--bfg-l": "hsl(24 100% 44%)", "--bs-l": "hsl(38 92% 50%)", "--b1-d": "hsl(22 48% 14%)", "--b2-d": "hsl(28 44% 14%)", "--bfg-d": "hsl(27 96% 61%)", "--bs-d": "hsl(43 96% 56%)" },
  generic: { "--b1-l": "color-mix(in srgb, var(--fg) 6%, var(--surface))", "--b2-l": "color-mix(in srgb, var(--fg) 2.5%, var(--surface))", "--bfg-l": "var(--fg)", "--bs-l": "var(--accent)" },
};

const SIZE_CONFIG: Readonly<Record<PluginBrandIconSize, { box: string; svg: number }>> = {
  xs: { box: "size-7 rounded-lg", svg: 15 },
  sm: { box: "size-9 rounded-lg", svg: 20 },
  md: { box: "size-12 rounded-xl", svg: 25 },
  lg: { box: "size-14 rounded-2xl", svg: 28 },
  xl: { box: "size-16 rounded-2xl", svg: 32 },
};

const SECONDARY = "var(--brand-secondary, currentColor)";
const TERTIARY = "var(--brand-tertiary, currentColor)";

function renderBrandArtwork(brand: PluginBrandKey): JSX.Element {
  switch (brand) {
    case "github":
      return (
        <path
          fill="currentColor"
          fillRule="evenodd"
          clipRule="evenodd"
          d="M12 2.25a9.75 9.75 0 0 0-3.08 19c.49.09.67-.21.67-.47v-1.66c-2.72.59-3.29-1.15-3.29-1.15-.44-1.13-1.08-1.43-1.08-1.43-.89-.61.07-.6.07-.6.98.07 1.5 1 1.5 1 .87 1.5 2.29 1.07 2.85.82.09-.63.34-1.07.62-1.31-2.17-.25-4.46-1.08-4.46-4.83 0-1.07.38-1.94 1.01-2.62-.1-.25-.44-1.24.1-2.59 0 0 .82-.26 2.68 1a9.35 9.35 0 0 1 4.88 0c1.86-1.26 2.68-1 2.68-1 .54 1.35.2 2.34.1 2.59.63.68 1.01 1.55 1.01 2.62 0 3.76-2.29 4.58-4.47 4.82.35.3.66.9.66 1.81v2.68c0 .26.18.57.68.47A9.75 9.75 0 0 0 12 2.25Z"
        />
      );

    case "notion":
      return (
        <>
          <path
            d="M5.2 4.6 15.6 3.5c.75-.08 1.4.12 1.92.54l1.62 1.28c.24.19.36.44.36.74v12.8c0 .72-.52 1.24-1.24 1.3l-11.1.68c-.68.04-1.22-.18-1.64-.72L4.2 18.4a1.2 1.2 0 0 1-.25-.74V6.05c0-.76.5-1.37 1.25-1.45Z"
            fill="currentColor"
            fillOpacity="0.08"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinejoin="round"
          />
          <path
            d="M8.8 16.5V9.1h1.55l3.35 5.05V9.1h1.5v7.4h-1.5l-3.4-5.15v5.15H8.8Z"
            fill="currentColor"
          />
        </>
      );

    case "feishu":
      return (
        <>
          <path
            d="M4.2 5.4c4.9 1.1 9.6 3.7 13.7 7.1l-4.4 2.4c-3.2-1.8-6.4-4.7-9.3-9.5Z"
            fill="currentColor"
          />
          <path
            d="M19.8 8.3c-2.6 4.7-6.3 8.4-11.2 10.6l-1.9-4.1c4.4-1.7 8.4-4.2 13.1-6.5Z"
            fill={SECONDARY}
          />
          <path
            d="M8.6 14.2 13.5 14.9 8.6 18.9l-1.9-4.1 1.9-.6Z"
            fill="currentColor"
            fillOpacity="0.72"
          />
        </>
      );

    case "gmail":
      return (
        <>
          <path
            d="M3.2 8.2v9a1.8 1.8 0 0 0 1.8 1.8h2.2V11.8L3.2 8.2Z"
            fill={SECONDARY}
          />
          <path
            d="M20.8 8.2v9a1.8 1.8 0 0 1-1.8 1.8h-2.2V11.8l4-3.6Z"
            fill={TERTIARY}
          />
          <path
            d="M3.2 8.2V7a2 2 0 0 1 3.2-1.6L12 9.6l5.6-4.2A2 2 0 0 1 20.8 7v1.2L12 14.8 3.2 8.2Z"
            fill="currentColor"
          />
        </>
      );

    case "gdrive":
      return (
        <>
          <path
            d="M8.6 4.4h6.8l5.4 9.3h-6.8L8.6 4.4Z"
            fill={TERTIARY}
          />
          <path
            d="M8.6 4.4 3.2 13.7l3.4 5.9L12 10.3 8.6 4.4Z"
            fill={SECONDARY}
          />
          <path
            d="M6.6 19.6h10.8l3.4-5.9H10l-3.4 5.9Z"
            fill="currentColor"
          />
        </>
      );

    case "mail":
      return (
        <>
          <rect
            x="3"
            y="5.5"
            width="18"
            height="13"
            rx="2.6"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M4.3 7.2 12 12.8l7.7-5.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="17.8" cy="14.9" r="1.4" fill={SECONDARY} />
        </>
      );

    case "webdav":
      return (
        <>
          <path
            d="M7.4 17.5h9.5a3.6 3.6 0 0 0 .55-7.16A5.25 5.25 0 0 0 7.2 8.9a3.9 3.9 0 0 0 .2 8.6Z"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <path
            d="M9.5 13.2h5M12 10.7v5"
            stroke={SECONDARY}
            strokeWidth="1.85"
            strokeLinecap="round"
          />
        </>
      );

    case "amap":
      return (
        <>
          <path
            d="M12 3.1a6.7 6.7 0 0 0-6.7 6.7c0 4.6 5.25 9.65 6.18 10.52a.76.76 0 0 0 1.04 0c.93-.87 6.18-5.92 6.18-10.52A6.7 6.7 0 0 0 12 3.1Z"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M12 6.8 14.9 13.1 12 11.7 9.1 13.1 12 6.8Z"
            fill={SECONDARY}
          />
        </>
      );

    case "baidu":
      return (
        <>
          <ellipse cx="7.4" cy="9.4" rx="1.45" ry="2.1" transform="rotate(-14 7.4 9.4)" fill="currentColor" />
          <ellipse cx="10.4" cy="6.8" rx="1.4" ry="2.15" transform="rotate(-4 10.4 6.8)" fill="currentColor" />
          <ellipse cx="13.8" cy="6.8" rx="1.4" ry="2.15" transform="rotate(6 13.8 6.8)" fill="currentColor" />
          <ellipse cx="16.7" cy="9.5" rx="1.45" ry="2.1" transform="rotate(16 16.7 9.5)" fill="currentColor" />
          <path
            d="M12 11.1c-2.65 0-4.7 1.95-4.7 4.2 0 1.75 1.35 3.1 3.1 3.1.68 0 1.18-.22 1.6-.42.42.2.92.42 1.6.42 1.75 0 3.1-1.35 3.1-3.1 0-2.25-2.05-4.2-4.7-4.2Z"
            fill={SECONDARY}
          />
        </>
      );

    case "tencent":
      return (
        <>
          <circle
            cx="12"
            cy="12"
            r="8.2"
            fill="currentColor"
            fillOpacity="0.12"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path d="M15.6 8.4 13.3 13.3 8.4 15.6 10.7 10.7 15.6 8.4Z" fill="currentColor" />
          <path d="M13.3 13.3 8.4 15.6 10.7 10.7 13.3 13.3Z" fill={SECONDARY} />
          <circle cx="12" cy="12" r="1.05" fill="currentColor" fillOpacity="0.25" />
        </>
      );

    case "bailian":
      return (
        <>
          <path
            d="M11 3.2 13.15 9.1 19 11.25 13.15 13.4 11 19.3 8.85 13.4 3 11.25 8.85 9.1 11 3.2Z"
            fill="currentColor"
          />
          <path
            d="M17.8 4.4 18.6 6.5 20.7 7.3 18.6 8.1 17.8 10.2 17 8.1 14.9 7.3 17 6.5 17.8 4.4Z"
            fill={SECONDARY}
          />
        </>
      );

    case "bocha":
      return (
        <>
          <circle
            cx="10.7"
            cy="10.7"
            r="6.4"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.85"
          />
          <path
            d="M10.7 7.2 13.5 10.7 10.7 14.2 7.9 10.7 10.7 7.2Z"
            fill={SECONDARY}
          />
          <path
            d="m15.6 15.6 4.1 4.1"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </>
      );

    case "dingtalk":
      return (
        <>
          <path
            d="M4.6 5.2c4.4 2.1 9.5 3.6 14.9 3.8-.9 2.2-2.7 3.7-5.2 4.3l2.9 1.1-5.8 5.4.8-4.1-3.3-1.1c-2.6-1-4.3-3.5-4.3-6.6V5.2Z"
            fill="currentColor"
          />
          <path
            d="M12.9 11.4 10.6 15.2l2.1.6-1.1 3.5 4.4-4.3-2-.7 1.4-2.3-2.5-.6Z"
            fill={SECONDARY}
          />
        </>
      );

    case "wecom":
      return (
        <>
          <path
            d="M5.4 6.2h13.2a2.4 2.4 0 0 1 2.4 2.4v7a2.4 2.4 0 0 1-2.4 2.4h-7.8l-3.7 2.6v-2.6H5.4A2.4 2.4 0 0 1 3 15.6v-7a2.4 2.4 0 0 1 2.4-2.4Z"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <path
            d="m8.3 12.1 2.5 2.5 5-5"
            fill="none"
            stroke={SECONDARY}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case "modelscope":
      return (
        <>
          <path d="M12 3.4 19.4 7.7 12 12 4.6 7.7 12 3.4Z" fill="currentColor" fillOpacity="0.34" />
          <path d="M4.6 7.7 12 12v8.6L4.6 16.3V7.7Z" fill="currentColor" />
          <path d="M19.4 7.7 12 12v8.6l7.4-4.3V7.7Z" fill={SECONDARY} />
        </>
      );

    case "zsxq":
      return (
        <>
          <circle cx="12" cy="12" r="5.3" fill="currentColor" />
          <ellipse
            cx="12"
            cy="12"
            rx="9.4"
            ry="3.3"
            transform="rotate(-24 12 12)"
            fill="none"
            stroke={SECONDARY}
            strokeWidth="1.85"
          />
          <circle cx="18.6" cy="7.5" r="1.25" fill={SECONDARY} />
        </>
      );

    case "weibo":
      return (
        <>
          <path
            d="M9.6 18.6c-3.55 0-6.2-1.82-6.2-4.25 0-2.05 1.85-3.9 4.5-4.75.82-.26 1.28.18 1.05.92-.16.52-.25.92-.05 1.1.24.22.88-.18 1.75-.46 2.55-.82 5.35.34 5.35 2.74 0 2.75-2.85 4.7-6.4 4.7Z"
            fill="currentColor"
          />
          <path
            d="M14.4 6.5a5.8 5.8 0 0 1 5.1 5.1"
            fill="none"
            stroke={SECONDARY}
            strokeWidth="1.9"
            strokeLinecap="round"
          />
          <path
            d="M14.2 9.4a3.1 3.1 0 0 1 2.6 2.6"
            fill="none"
            stroke={SECONDARY}
            strokeWidth="1.9"
            strokeLinecap="round"
          />
        </>
      );

    case "zhihu":
      return (
        <>
          <rect
            x="3.6"
            y="4"
            width="16.8"
            height="16"
            rx="3.4"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M8.1 8.5h7.8l-7.6 7h7.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="16.3" cy="15.5" r="1.2" fill={SECONDARY} />
        </>
      );

    case "bili":
      return (
        <>
          <path
            d="m8.2 4.4 2.4 2.6M15.8 4.4 13.4 7"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
          <rect
            x="3.4"
            y="7"
            width="17.2"
            height="12.2"
            rx="3.2"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path
            d="M8.2 12.1v1.8M15.8 12.1v1.8"
            stroke={SECONDARY}
            strokeWidth="2.1"
            strokeLinecap="round"
          />
          <path
            d="M10.4 15.6c.5.55 1.05.75 1.6.75s1.1-.2 1.6-.75"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      );

    case "douyin":
      return (
        <>
          <path
            d="M13.2 4.3v9.2a3.35 3.35 0 1 1-2.55-3.25v2.2a1.3 1.3 0 1 0 .8 1.2V4.3h1.75a3.7 3.7 0 0 0 3.45 3.1v1.95a5.5 5.5 0 0 1-3.45-1.15Z"
            fill={TERTIARY}
            transform="translate(-1.05 -0.8)"
          />
          <path
            d="M13.2 4.3v9.2a3.35 3.35 0 1 1-2.55-3.25v2.2a1.3 1.3 0 1 0 .8 1.2V4.3h1.75a3.7 3.7 0 0 0 3.45 3.1v1.95a5.5 5.5 0 0 1-3.45-1.15Z"
            fill={SECONDARY}
            transform="translate(1.05 0.8)"
          />
          <path
            d="M13.2 4.3v9.2a3.35 3.35 0 1 1-2.55-3.25v2.2a1.3 1.3 0 1 0 .8 1.2V4.3h1.75a3.7 3.7 0 0 0 3.45 3.1v1.95a5.5 5.5 0 0 1-3.45-1.15Z"
            fill="currentColor"
          />
        </>
      );

    case "literature":
      return (
        <>
          <path
            d="M12 6.4c-1.85-1.35-4.45-1.7-7.4-1.2v12.2c2.95-.5 5.55-.15 7.4 1.2 1.85-1.35 4.45-1.7 7.4-1.2V5.2c-2.95-.5-5.55-.15-7.4 1.2Z"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <path d="M12 6.4v12.2" stroke="currentColor" strokeWidth="1.65" />
          <path
            d="M15.4 5.4v4.7l1.35-.9 1.35.9V5.2"
            fill={SECONDARY}
          />
        </>
      );

    case "finance":
      return (
        <>
          <path d="M6.6 11.4v6.8M12 8.2v10M17.4 5.6v12.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <rect x="5" y="13.2" width="3.2" height="3.6" rx="0.8" fill={SECONDARY} />
          <rect x="10.4" y="10.2" width="3.2" height="5.4" rx="0.8" fill="currentColor" />
          <rect x="15.8" y="7.4" width="3.2" height="6.8" rx="0.8" fill={SECONDARY} />
        </>
      );

    case "linear":
      return (
        <>
          <path
            d="M4.6 14.3A8.25 8.25 0 0 0 9.7 19.4L4.6 14.3Z"
            fill={SECONDARY}
          />
          <path
            d="M4.1 11.2 12.8 19.9a8.2 8.2 0 0 0 2.3-.7L4.8 8.9a8.2 8.2 0 0 0-.7 2.3Z"
            fill="currentColor"
            fillOpacity="0.72"
          />
          <path
            d="M6.2 6.8 17.2 17.8a8.25 8.25 0 0 0-11-11Z"
            fill="currentColor"
          />
        </>
      );

    case "context7":
      return (
        <>
          <rect
            x="3.8"
            y="3.8"
            width="16.4"
            height="16.4"
            rx="3.4"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M8.5 8.3h7l-4.2 8.1"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.15"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="16.1" cy="15.8" r="1.45" fill={SECONDARY} />
        </>
      );

    case "deepwiki":
      return (
        <>
          <path
            d="M4.2 17.2V9.6c2.4-.7 5.2-.35 7.8 1.25 2.6-1.6 5.4-1.95 7.8-1.25v7.6c-2.4-.7-5.2-.3-7.8 1.3-2.6-1.6-5.4-2-7.8-1.3Z"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <path d="M12 10.85v7.65" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
          <path
            d="M8.4 6.6 12 4.8l3.6 1.8"
            fill="none"
            stroke={SECONDARY}
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="4.8" r="1.35" fill={SECONDARY} />
          <circle cx="8.1" cy="6.7" r="1.15" fill={SECONDARY} />
          <circle cx="15.9" cy="6.7" r="1.15" fill={SECONDARY} />
        </>
      );

    case "exa":
      return (
        <>
          <rect
            x="3.8"
            y="3.8"
            width="16.4"
            height="16.4"
            rx="3.2"
            fill="currentColor"
            fillOpacity="0.13"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M8.4 8.2h7.2M8.4 15.8h7.2M8.4 8.2v7.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.05"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M8.4 12h5.2" stroke={SECONDARY} strokeWidth="2.15" strokeLinecap="round" />
          <circle cx="16.1" cy="12" r="1.25" fill={SECONDARY} />
        </>
      );

    case "jina":
      return (
        <>
          <circle cx="7.6" cy="15.8" r="2.5" fill={SECONDARY} />
          <path
            d="M16.4 6.2v7.1a3.8 3.8 0 0 1-3.8 3.8h-.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="3.2"
            strokeLinecap="round"
          />
          <circle cx="7.6" cy="8.1" r="1.35" fill="currentColor" fillOpacity="0.35" />
        </>
      );

    case "pubmed":
      return (
        <>
          <rect
            x="4"
            y="3.6"
            width="16"
            height="16.8"
            rx="3.4"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M12 7.8v8.4M7.8 12h8.4"
            stroke="currentColor"
            strokeWidth="2.35"
            strokeLinecap="round"
          />
          <circle cx="16.3" cy="7.7" r="1.35" fill={SECONDARY} />
        </>
      );

    case "huggingface":
      return (
        <>
          <circle
            cx="12"
            cy="12"
            r="7.8"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M8.6 10.6c.4-.8 1.4-.8 1.8 0M13.6 10.6c.4-.8 1.4-.8 1.8 0"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
          <path
            d="M8.8 14c.85 1.35 2.05 2 3.2 2s2.35-.65 3.2-2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <circle cx="7.4" cy="13.2" r="1.15" fill={SECONDARY} />
          <circle cx="16.6" cy="13.2" r="1.15" fill={SECONDARY} />
        </>
      );

    case "firecrawl":
      return (
        <>
          <path
            d="M12.4 3.4c.55 2.8-1.45 4.5-1.1 6.6.2 1.15 1.15 1.8 2.05 1.35.95-.5 1.45-1.65 1.4-2.85 2.3 1.7 3.75 4.05 3.75 6.45a6.5 6.5 0 0 1-13 0c0-3.55 2.3-6.65 4.95-8.95.8-.7 1.55-1.5 1.95-2.6Z"
            fill="currentColor"
          />
          <path
            d="M12.1 13.1c1.3 1.05 2.15 2.2 2.15 3.45a2.45 2.45 0 0 1-4.9 0c0-1.35 1.05-2.4 2.75-3.45Z"
            fill={SECONDARY}
          />
        </>
      );

    case "microsoft":
      return (
        <>
          <rect x="4.2" y="4.2" width="7" height="7" rx="1.2" fill={TERTIARY} />
          <rect x="12.8" y="4.2" width="7" height="7" rx="1.2" fill={SECONDARY} />
          <rect x="4.2" y="12.8" width="7" height="7" rx="1.2" fill="currentColor" />
          <rect x="12.8" y="12.8" width="7" height="7" rx="1.2" fill="currentColor" fillOpacity="0.68" />
        </>
      );

    case "aws":
      return (
        <>
          <path
            d="M7.6 13.1h8.8a2.8 2.8 0 0 0 .35-5.58 4.25 4.25 0 0 0-8.15-1.02A3.3 3.3 0 0 0 7.6 13.1Z"
            fill="currentColor"
            fillOpacity="0.18"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <path
            d="M4.8 16.4c3.9 2.55 9.85 2.65 13.95.35"
            fill="none"
            stroke={SECONDARY}
            strokeWidth="2"
            strokeLinecap="round"
          />
          <path
            d="m16.9 15.65 2.35.45-.55 2.35"
            fill="none"
            stroke={SECONDARY}
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case "cloudflare":
      return (
        <>
          <path
            d="M6.6 16.5h10.5a3.2 3.2 0 0 0 .35-6.38A4.75 4.75 0 0 0 8.2 9.1a3.6 3.6 0 0 0-1.6 7.4Z"
            fill="currentColor"
          />
          <path
            d="M17.1 10.3a2.55 2.55 0 0 1 2.75 2.55c0 1.4-1.15 2.55-2.55 2.55h-1.6"
            fill="none"
            stroke={SECONDARY}
            strokeWidth="1.75"
            strokeLinecap="round"
          />
          <path
            d="M5.4 18.8h13.2"
            stroke={SECONDARY}
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeOpacity="0.85"
          />
        </>
      );

    case "generic":
      return (
        <>
          <rect x="4.4" y="4.4" width="6.2" height="6.2" rx="1.8" fill="currentColor" />
          <rect x="13.4" y="4.4" width="6.2" height="6.2" rx="1.8" fill={SECONDARY} />
          <rect x="4.4" y="13.4" width="6.2" height="6.2" rx="1.8" fill="currentColor" fillOpacity="0.55" />
          <rect x="13.4" y="13.4" width="6.2" height="6.2" rx="1.8" fill="currentColor" />
        </>
      );
  }
}

export function PluginBrandIcon({
  slug,
  name,
  brandKey,
  size = "md",
  className,
}: {
  slug: string;
  name: string;
  brandKey?: PluginBrandKey;
  size?: PluginBrandIconSize;
  className?: string;
}): JSX.Element {
  const resolvedBrand = brandKey ?? resolvePluginBrandKey(slug, name);
  const { box, svg } = SIZE_CONFIG[size];

  return (
    <span
      aria-hidden="true"
      data-brand-icon={resolvedBrand}
      style={BRAND_TILE_STYLE[resolvedBrand]}
      className={cn("oc-brand-tile", box, className)}
    >
      <svg
        width={svg}
        height={svg}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className="shrink-0"
      >
        {renderBrandArtwork(resolvedBrand)}
      </svg>
    </span>
  );
}
