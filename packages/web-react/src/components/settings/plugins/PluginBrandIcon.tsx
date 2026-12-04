import type { JSX } from "react";
import { type PluginBrandKey, resolvePluginBrandKey } from "../../../lib/pluginStoreCatalog";
import { cn } from "../../../lib/utils";

export type PluginBrandIconSize = "xs" | "sm" | "md" | "lg" | "xl";

const BRAND_TILE_CLASS: Readonly<Record<PluginBrandKey, string>> = {
  github: "oc-brand-github",
  notion: "oc-brand-notion",
  feishu: "oc-brand-feishu",
  mail: "oc-brand-mail",
  webdav: "oc-brand-webdav",
  amap: "oc-brand-amap",
  baidu: "oc-brand-baidu",
  tencent: "oc-brand-tencent",
  bailian: "oc-brand-bailian",
  bocha: "oc-brand-bocha",
  dingtalk: "oc-brand-dingtalk",
  wecom: "oc-brand-wecom",
  modelscope: "oc-brand-modelscope",
  zsxq: "oc-brand-zsxq",
  weibo: "oc-brand-weibo",
  zhihu: "oc-brand-zhihu",
  bili: "oc-brand-bili",
  douyin: "oc-brand-douyin",
  literature: "oc-brand-literature",
  finance: "oc-brand-finance",
  linear: "oc-brand-linear",
  generic: "oc-brand-generic",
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
      className={cn("oc-brand-tile", BRAND_TILE_CLASS[resolvedBrand], box, className)}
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
