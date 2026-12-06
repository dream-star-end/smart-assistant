import type { JSX } from "react";
import { cn } from "../../lib/utils";
import { SOLAR_ICON_PATHS, SolarDuotoneSvg } from "../ui/SolarIcons";

/**
 * 侧边栏导航专用 Solar Bold Duotone 柔彩双色矢量图标（来源：Iconify Solar Icons, CC BY 4.0）。
 * 颜色由 src/styles.css 中的 `.oc-solar-*` 语义类统一控制（浅/深双主题自适应，组件内零硬编码色值）。
 * 路径表与全站 `SolarIcons.tsx` 共享，保留 `.oc-sb-solar-*` 类以保持 100% 向后兼容。
 */
export type SidebarSolarIconName =
  | "newChat"
  | "library"
  | "tasks"
  | "plugins"
  | "skills"
  | "sites"
  | "experts";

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
      spec={SOLAR_ICON_PATHS[name]}
      size={size}
      iconName={name}
      className={cn("oc-sb-solar-icon shrink-0", `oc-sb-solar-${name}`, `oc-solar-${name}`, className)}
    />
  );
}
