import type { JSX, ReactNode } from "react";
import { cn } from "../../lib/utils";

/**
 * 全站主界面 P0 高频功能图标（Claude / Linear 极简细线风，OCV5-1092）。
 * 统一使用 1.65px `stroke="currentColor"` 几何细线，零实心色块、零 0.5 糊团、零硬编码色值，
 * 默认继承父级中性墨色，保留 `data-solar-icon` 与 `oc-solar-*` 类名以保持 100% 接口兼容。
 */
export type SolarIconName =
  | "newChat"
  | "library"
  | "tasks"
  | "plugins"
  | "skills"
  | "sites"
  | "experts"
  | "assistant"
  | "subscription"
  | "quickAsk"
  | "workbench"
  | "swarm"
  | "team"
  | "advisor"
  | "goal"
  | "recent";

export type SolarIconTone = "semantic" | "inherit";

const USERS_GLYPH: ReactNode = (
  <>
    <path d="M16 20.5v-2a3.8 3.8 0 0 0-3.8-3.8H6.8A3.8 3.8 0 0 0 3 18.5v2" />
    <circle cx="9.5" cy="7.5" r="3.5" />
    <path d="M21 20.5v-2a3.6 3.6 0 0 0-2.7-3.5" />
    <path d="M15.8 4.2a3.5 3.5 0 0 1 0 6.6" />
  </>
);

const SOLAR_ICON_GLYPHS: Record<SolarIconName, ReactNode> = {
  newChat: (
    <>
      <path d="M12 3.5H5.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2V12" />
      <path d="M18.4 3.6a2.12 2.12 0 1 1 3 3L12.5 15.5l-4 1 1-4 8.9-8.9Z" />
    </>
  ),
  library: (
    <>
      <path d="M12 7.5V20" />
      <path d="M3.5 18a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h4.8A3.7 3.7 0 0 1 12 7.7 3.7 3.7 0 0 1 15.7 4h4.8a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-5.8A2.7 2.7 0 0 0 12 20.5 2.7 2.7 0 0 0 9.3 18H3.5Z" />
    </>
  ),
  tasks: (
    <>
      <path d="M3 7l2 2 4-4" />
      <path d="M3 17l2 2 4-4" />
      <path d="M13 6h8" />
      <path d="M13 12h8" />
      <path d="M13 18h8" />
    </>
  ),
  plugins: (
    <>
      <rect x="14" y="2.5" width="7.5" height="7.5" rx="1.2" />
      <path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3" />
    </>
  ),
  skills: (
    <>
      <path d="M10.5 4.5C11.3 9.2 13.8 11.7 18.5 12.5C13.8 13.3 11.3 15.8 10.5 20.5C9.7 15.8 7.2 13.3 2.5 12.5C7.2 11.7 9.7 9.2 10.5 4.5Z" />
      <path d="M18.5 3v5M16 5.5h5" />
    </>
  ),
  sites: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3a13.5 13.5 0 0 1 3.6 9 13.5 13.5 0 0 1-3.6 9 13.5 13.5 0 0 1-3.6-9A13.5 13.5 0 0 1 12 3Z" />
    </>
  ),
  experts: USERS_GLYPH,
  assistant: (
    <>
      <path d="M10 4.5c.7 5.2 2.8 7.3 8 8-5.2.7-7.3 2.8-8 8-.7-5.2-2.8-7.3-8-8 5.2-.7 7.3-2.8 8-8Z" />
      <path d="M18.5 2.5v5m-2.5-2.5h5" />
    </>
  ),
  subscription: (
    <>
      <path d="M7 4.5h10a1.5 1.5 0 0 1 1.2.6l3.1 4.1a1.2 1.2 0 0 1-.1 1.5l-8.3 9.1a1.2 1.2 0 0 1-1.8 0l-8.3-9.1a1.2 1.2 0 0 1-.1-1.5l3.1-4.1A1.5 1.5 0 0 1 7 4.5Z" />
      <path d="M3 9.5h18" />
      <path d="m9 9.5 3 10 3-10" />
    </>
  ),
  quickAsk: (
    <>
      <path d="M7.9 20A9 9 0 1 0 4 16.1L2.5 21.5l5.4-1.5Z" />
      <path d="M8.5 12h.01M12 12h.01M15.5 12h.01" />
    </>
  ),
  workbench: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2.5" />
      <path d="M15 3v18" />
    </>
  ),
  swarm: (
    <>
      <circle cx="12" cy="13.4" r="2.3" />
      <circle cx="12" cy="5.8" r="1.6" />
      <circle cx="18.6" cy="17.2" r="1.6" />
      <circle cx="5.4" cy="17.2" r="1.6" />
      <path d="M12 11.1V7.4M14 14.55l3.2 1.85M10 14.55l-3.2 1.85" />
    </>
  ),
  team: USERS_GLYPH,
  advisor: (
    <>
      <path d="M12 2.8l7.5 3v5.4c0 4.9-3.2 8.4-7.5 10-4.3-1.6-7.5-5.1-7.5-10V5.8l7.5-3Z" />
      <path d="M9 12.2l2 2 4.2-4.2" />
    </>
  ),
  goal: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5" />
      <circle cx="12" cy="12" r="1" />
    </>
  ),
  recent: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5V12l3 1.8" />
    </>
  ),
};

export const SOLAR_ICON_NAMES = Object.keys(SOLAR_ICON_GLYPHS) as readonly SolarIconName[];

export function SolarIcon({
  name,
  size = 16,
  tone = "semantic",
  className,
}: {
  name: SolarIconName;
  size?: number;
  tone?: SolarIconTone;
  className?: string;
}): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-solar-icon={name}
      className={cn(
        "oc-solar-icon shrink-0",
        tone === "semantic" && `oc-solar-${name}`,
        className,
      )}
    >
      {SOLAR_ICON_GLYPHS[name]}
    </svg>
  );
}
