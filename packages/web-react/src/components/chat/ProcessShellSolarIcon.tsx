import type { JSX } from "react";
import { cn } from "../../lib/utils";
import { SOLAR_CIRCLE_BG, SolarDuotoneSvg, type SolarDuotoneSpec } from "../ui/SolarIcons";

/**
 * 响应过程外壳状态专用 Solar Bold Duotone 柔彩双色矢量图标（来源：Iconify Solar Icons, CC BY 4.0）。
 * 极轻量首屏组件，仅包含 4 枚外壳状态图标；颜色与呼吸动效由 src/styles.css 中的
 * `.oc-shell-solar-*` 语义类统一控制（浅/深双主题自适应，组件内零硬编码色值）。
 */
export type ProcessShellSolarIconName = "running" | "done" | "stopped" | "failed";

const SHELL_SOLAR_PATHS: Record<ProcessShellSolarIconName, SolarDuotoneSpec> = {
  running: ["M12 7.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 1 0 0-9Z", SOLAR_CIRCLE_BG],
  done: ["M16 9a.7.7 0 0 1 0 1l-5 5a.7.7 0 0 1-1 0l-2-2a.7.7 0 1 1 1-1l1.5 1.4L15 9a.7.7 0 0 1 1 0Z", SOLAR_CIRCLE_BG],
  stopped: ["M8 10a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-4Z", SOLAR_CIRCLE_BG],
  failed: [
    "M12 7.3a.8.8 0 0 1 .8.7v5a.8.8 0 0 1-1.6 0V8a.8.8 0 0 1 .8-.7Zm0 7.7a1 1 0 1 1 0 2 1 1 0 1 1 0-2Z",
    "M10.5 4.2a1.7 1.7 0 0 1 3 0l8 13.8A1.7 1.7 0 0 1 20 20.5H4a1.7 1.7 0 0 1-1.5-2.5l8-13.8Z",
  ],
};

export function ProcessShellSolarIcon({
  name,
  size = 16,
  className,
}: {
  name: ProcessShellSolarIconName;
  size?: number;
  className?: string;
}): JSX.Element {
  return (
    <SolarDuotoneSvg
      spec={SHELL_SOLAR_PATHS[name]}
      size={size}
      shellName={name}
      className={cn("oc-shell-solar-icon shrink-0", `oc-shell-solar-${name}`, className)}
    />
  );
}
