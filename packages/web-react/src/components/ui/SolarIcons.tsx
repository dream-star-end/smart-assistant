import type { JSX } from "react";
import { cn } from "../../lib/utils";

/**
 * 全站 P0 高频功能图标统一 Solar Bold Duotone 柔彩双色体系（来源：Iconify Solar Icons, CC BY 4.0）。
 * 颜色由 src/styles.css 中的 `.oc-solar-*` 语义类统一控制（浅/深双主题自适应，组件内零硬编码色值）；
 * 在已有强调色底胶囊/选中态徽章内使用 `tone="inherit"` 继承父级 `currentColor`，保持高对比度与双色 0.5 层次。
 */
export type SolarIconName =
  | "newChat"
  | "library"
  | "tasks"
  | "plugins"
  | "skills"
  | "sites"
  | "experts"
  | "subscription"
  | "quickAsk"
  | "workbench"
  | "swarm"
  | "team"
  | "advisor"
  | "goal"
  | "recent";

export type SolarIconTone = "semantic" | "inherit";

/** [实心主层路径, 0.5 透明度双色底路径] */
export type SolarDuotoneSpec = readonly [solid: string, soft: string];

export const SOLAR_CIRCLE_BG = "M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20Z";
const SQ = "M2 7a5 5 0 0 1 5-5h10a5 5 0 0 1 5 5v10a5 5 0 0 1-5 5H7a5 5 0 0 1-5-5V7Z";

export const SOLAR_ICON_PATHS: Record<SolarIconName, SolarDuotoneSpec> = {
  newChat: [
    "M15.8 5.2l3 3-6.7 6.7-3.4.9.9-3.4 6.2-7.2Zm1.4-1.4a2.1 2.1 0 0 1 3 3l-.7.7-3-3 .7-.7Z",
    SQ,
  ],
  library: [
    "M20 18v1.2H8a.8.8 0 1 0 0 1.6h11.6A4 4 0 0 1 16 22H7.5a3.5 3.5 0 1 1 0-7H20ZM8 6.2a.8.8 0 1 0 0 1.6h8a.8.8 0 1 0 0-1.6H8Zm0 3.6a.8.8 0 1 0 0 1.5h5a.8.8 0 1 0 0-1.5H8Z",
    "M4 6a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v12H7.5A3.5 3.5 0 0 0 4 20.5V6Z",
  ],
  tasks: [
    "M10.5 7.5a.7.7 0 0 0-1-1L7.1 8.9l-.6-.6a.7.7 0 0 0-1 1l1.1 1.2a.8.8 0 0 0 1.1 0l2.8-3ZM13 8.2a.8.8 0 1 0 0 1.6h5a.8.8 0 1 0 0-1.6h-5Zm-2.5 6.3a.7.7 0 0 0-1-1l-2.4 2.4-.6-.6a.7.7 0 0 0-1 1l1.1 1.2a.8.8 0 0 0 1.1 0l2.8-3ZM13 15.2a.8.8 0 1 0 0 1.6h5a.8.8 0 1 0 0-1.6h-5Z",
    SQ,
  ],
  plugins: [
    "M13 16a3 3 0 0 1 3-3h3a3 3 0 0 1 3 3v3a3 3 0 0 1-3 3h-3a3 3 0 0 1-3-3v-3ZM2 5a3 3 0 0 1 3-3h3a3 3 0 0 1 3 3v3a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V5Zm15.5-2.2a.7.7 0 0 1 .7.7v2.3h2.3a.7.7 0 1 1 0 1.4h-2.3v2.3a.7.7 0 1 1-1.4 0V7.2h-2.3a.7.7 0 1 1 0-1.4h2.3V3.5a.7.7 0 0 1 .7-.7Z",
    "M2 16a3 3 0 0 1 3-3h3a3 3 0 0 1 3 3v3a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-3Z",
  ],
  skills: [
    "M12.5 5c.9 0 1.6 1.5 2.6 3.2.4.7.9 1.1 2.2 1.4 2 .5 3 .8 3.2 1.7.2.8-.6 1.7-2 3.3-.6.7-.8 1.2-.7 2.4.2 2 .3 3.1-.4 3.6s-1.7 0-3.6-.9c-.8-.4-1.3-.4-2.1 0-1.9.9-2.9 1.4-3.6.9s-.6-1.6-.4-3.6c.1-1.2-.1-1.7-.7-2.4-1.4-1.6-2.2-2.5-2-3.3.2-.9 1.2-1.2 3.2-1.7 1.3-.3 1.8-.7 2.2-1.4C11 6.5 11.6 5 12.5 5Z",
    "M5 2.5C5.3 3.8 6.2 4.7 7.5 5 6.2 5.3 5.3 6.2 5 7.5 4.7 6.2 3.8 5.3 2.5 5 3.8 4.7 4.7 3.8 5 2.5ZM19 3.2a.8.8 0 0 1 .8.8v.2h.2a.8.8 0 0 1 0 1.5h-.2V6a.8.8 0 0 1-1.5 0v-.3H18a.8.8 0 0 1 0-1.5h.2V4a.8.8 0 0 1 .8-.8Z",
  ],
  sites: [
    "M2 11.2A10 10 0 0 1 12 2c-2.6 0-4.7 4-5 9.2H2Zm0 1.6h5c.3 5.2 2.4 9.2 5 9.2a10 10 0 0 1-10-9.2ZM12 2c2.6 0 4.7 4 5 9.2h5A10 10 0 0 0 12 2Zm5 10.8c-.3 5.2-2.4 9.2-5 9.2a10 10 0 0 0 10-9.2h-5Z",
    "M12 3.4c-1.8 0-3.2 3.4-3.4 7.8h6.8c-.2-4.4-1.6-7.8-3.4-7.8Zm-3.4 9.4c.2 4.4 1.6 7.8 3.4 7.8s3.2-3.4 3.4-7.8H8.6Z",
  ],
  experts: [
    "M9 13c3.9 0 7 1.8 7 4s-3.1 4-7 4-7-1.8-7-4 3.1-4 7-4ZM9 2a4 4 0 1 1 0 8 4 4 0 1 1 0-8Z",
    "M16 14c2.8 0 5 1.3 5 3s-2.2 3-5 3-5-1.3-5-3 2.2-3 5-3Zm-1-11a3 3 0 1 1 0 6 3 3 0 1 1 0-6Z",
  ],
  subscription: [
    "M12 11.2l1 2 2.2.4-1.6 1.6.4 2.2-2-1-2 1 .4-2.2-1.6-1.6 2.2-.4 1-2Z",
    "M2.2 11.1c-.3-3.6.6-4.3 3-1.6 1.1 1.2 1.8 1.3 2.8-.5L10.2 4.5c.8-1.7 1.2-2.5 1.8-2.5s1 .8 1.8 2.5L16 9c1 1.8 1.7 1.7 2.8.5 2.4-2.7 3.3-2 3 1.6l-.2 2.5C21.2 19.6 20 22 13.4 22h-2.8C4 22 2.8 19.6 2.4 13.6l-.2-2.5Z",
  ],
  quickAsk: [
    "M12 10.9a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 1 1 0-2.2Zm-4.4 0a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 1 1 0-2.2Zm8.8 0a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 1 1 0-2.2Z",
    "M12 23a11 11 0 1 0-9.9-6.1c.2.4.3.8.2 1.3l-.7 2.4c-.2 1.1.7 2 1.8 1.8l2.4-.7c.5-.1.9 0 1.3.2 1.5.7 3.1 1.1 4.9 1.1Z",
  ],
  workbench: [
    "M5.5 9.3a.8.8 0 0 0 0 1.5h6a.8.8 0 0 0 0-1.5h-6Zm1 4a.8.8 0 0 0 0 1.5h4a.8.8 0 0 0 0-1.5h-4ZM15 3h3a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4h-3V3Z",
    "M2 7a4 4 0 0 1 4-4h9v18H6a4 4 0 0 1-4-4V7Z",
  ],
  swarm: [
    "M12 9.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 1 1 0-5Z",
    "M7.5 7.5C12.5 2.6 18.5.6 20.9 3.1s.5 8.4-4.4 13.4S5.5 23.4 3.1 20.9s-.5-8.4 4.4-13.4ZM3.1 3.1C5.5.6 11.5 2.6 16.5 7.5s6.9 11 4.4 13.4-8.4.5-13.4-4.4S.6 5.5 3.1 3.1Z",
  ],
  team: [
    "M12 13c3.3 0 6 1.6 6 3.5S15.3 20 12 20s-6-1.6-6-3.5 2.7-3.5 6-3.5ZM12 4a3.5 3.5 0 1 1 0 7 3.5 3.5 0 1 1 0-7Z",
    "M6 14c2.2 0 4 1.1 4 2.5S8.2 19 6 19s-4-1.1-4-2.5S3.8 14 6 14Zm12 0c2.2 0 4 1.1 4 2.5S20.2 19 18 19s-4-1.1-4-2.5 1.8-2.5 4-2.5ZM7 5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 1 1 0-5Zm10 0a2.5 2.5 0 1 1 0 5 2.5 2.5 0 1 1 0-5Z",
  ],
  advisor: [
    "M12 7.2l1.3 2.6 2.9.4-2.1 2 .5 2.9-2.6-1.4-2.6 1.4.5-2.9-2.1-2 2.9-.4L12 7.2Z",
    "M3 10.4c0-3.2 0-4.8.4-5.3S5.3 4 8.3 3L12 2l3.7 1c3 1 4.5 1.5 4.9 2.1.4.5.4 2.1.4 5.3V12c0 5.6-4.2 8.4-6.9 9.5-1.4.6-2.8.6-4.2 0C7.2 20.4 3 17.6 3 12v-1.6Z",
  ],
  goal: [
    "M12 18.3a.8.8 0 0 1 .8.7v3h-1.6v-3a.8.8 0 0 1 .8-.7Zm0-16.3h.8v3a.8.8 0 0 1-1.6 0V2h.8Zm-7 9.3a.8.8 0 0 1 0 1.5H2v-1.5h3Zm17 0v1.5h-3a.8.8 0 0 1 0-1.5h3ZM12 9.3a.8.8 0 0 1 .8.7v1.3H14a.8.8 0 0 1 0 1.5h-1.2V14a.8.8 0 0 1-1.6 0v-1.2H10a.8.8 0 0 1 0-1.5h1.2V10a.8.8 0 0 1 .8-.7Z",
    SOLAR_CIRCLE_BG,
  ],
  recent: [
    "M12 7.3a.8.8 0 0 1 .8.7v3.7L15 14a.7.7 0 0 1-1 1l-2.5-2.5a.8.8 0 0 1-.2-.5V8a.8.8 0 0 1 .7-.7Z",
    SOLAR_CIRCLE_BG,
  ],
};

export const SOLAR_ICON_NAMES = Object.keys(SOLAR_ICON_PATHS) as readonly SolarIconName[];

export function SolarDuotoneSvg({
  spec,
  size,
  className,
  iconName,
  shellName,
}: {
  spec: SolarDuotoneSpec;
  size: number;
  className?: string;
  iconName?: string;
  shellName?: string;
}): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      data-solar-icon={iconName}
      data-solar-shell={shellName}
      className={className}
    >
      <path fill="currentColor" d={spec[1]} opacity={0.5} />
      <path fill="currentColor" d={spec[0]} />
    </svg>
  );
}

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
    <SolarDuotoneSvg
      spec={SOLAR_ICON_PATHS[name]}
      size={size}
      iconName={name}
      className={cn(
        "oc-solar-icon shrink-0",
        tone === "semantic" && `oc-solar-${name}`,
        className,
      )}
    />
  );
}
