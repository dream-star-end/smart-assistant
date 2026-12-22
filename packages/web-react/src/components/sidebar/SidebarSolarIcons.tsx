import type { JSX } from "react";
import { cn } from "../../lib/utils";

/**
 * 侧边栏导航专用 Solar Bold Duotone 柔彩双色矢量图标（来源：Iconify Solar Icons, CC BY 4.0）。
 * 独立内聚保留 7 枚侧边栏入口双色图标（不随主界面细线风改版联动），
 * 颜色由 src/styles.css 中的 `.oc-sb-solar-*` 语义类统一控制（浅/深双主题自适应，组件内零硬编码色值）。
 */
export type SidebarSolarIconName =
  | "newChat"
  | "library"
  | "tasks"
  | "automations"
  | "studio"
  | "plugins"
  | "skills"
  | "sites"
  | "experts";

/** [实心主层路径, 0.5 透明度双色底路径] */
type SolarDuotoneSpec = readonly [solid: string, soft: string];

const SQ = "M2 7a5 5 0 0 1 5-5h10a5 5 0 0 1 5 5v10a5 5 0 0 1-5 5H7a5 5 0 0 1-5-5V7Z";

const SIDEBAR_SOLAR_PATHS: Record<SidebarSolarIconName, SolarDuotoneSpec> = {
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
  automations: [
    "M12 7.2a.8.8 0 0 1 .8.8v3.6l2.4 1.6a.8.8 0 1 1-.9 1.3l-2.7-1.8a.8.8 0 0 1-.4-.7V8a.8.8 0 0 1 .8-.8Z",
    "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z",
  ],
  studio: [
    "M3.2 8.5h17.6V7a4 4 0 0 0-4-4h-.7l-2.3 4h-3l2.3-4H9.6L7.3 7h-3l2.1-3.6A4 4 0 0 0 3.2 7v1.5Zm7.3 3.2a.8.8 0 0 0-1.2.7v5.2a.8.8 0 0 0 1.2.7l4.6-2.6a.8.8 0 0 0 0-1.4l-4.6-2.6Z",
    "M3.2 8.5h17.6V17a4 4 0 0 1-4 4H7.2a4 4 0 0 1-4-4V8.5Z",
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
};

function SolarDuotoneSvg({
  spec,
  size,
  iconName,
  className,
}: {
  spec: SolarDuotoneSpec;
  size: number;
  iconName: SidebarSolarIconName;
  className?: string;
}): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      data-solar-icon={iconName}
      className={className}
    >
      <path fill="currentColor" d={spec[1]} opacity={0.5} />
      <path fill="currentColor" d={spec[0]} />
    </svg>
  );
}

export function SidebarSolarIcon({
  name,
  size = 18,
  className,
}: {
  name: SidebarSolarIconName;
  size?: number;
  className?: string;
}): JSX.Element {
  return (
    <SolarDuotoneSvg
      spec={SIDEBAR_SOLAR_PATHS[name]}
      size={size}
      iconName={name}
      className={cn(
        "oc-sb-solar-icon shrink-0",
        `oc-sb-solar-${name}`,
        name === "studio" && "text-accent",
        className,
      )}
    />
  );
}
