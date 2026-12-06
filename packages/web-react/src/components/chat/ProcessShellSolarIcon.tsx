import type { JSX } from "react";
import { cn } from "../../lib/utils";

/**
 * 响应过程外壳状态专用极简细线矢量图标（Claude / Linear / Codex 质感）。
 * 极轻量首屏组件，零外部图标库依赖，仅包含 4 枚外壳状态图标；
 * 颜色与旋转动效由 src/styles.css 中的 `.oc-shell-solar-*` 语义类统一控制（零硬编码色值）。
 */
export type ProcessShellSolarIconName = "running" | "done" | "stopped" | "failed";

export function ProcessShellSolarIcon({
  name,
  size = 15,
  className,
}: {
  name: ProcessShellSolarIconName;
  size?: number;
  className?: string;
}): JSX.Element {
  const strokeWidth = name === "running" ? 1.75 : 1.65;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-solar-shell={name}
      className={cn("oc-shell-solar-icon shrink-0", `oc-shell-solar-${name}`, className)}
    >
      {name === "running" ? (
        <>
          <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.75" opacity="0.2" />
          <path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
        </>
      ) : name === "done" ? (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M8.5 12.2l2.4 2.4 4.8-5.1" />
        </>
      ) : name === "stopped" ? (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <rect x="9" y="9" width="6" height="6" rx="1" />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 8.2v4.3" />
          <path d="M12 15.6h.01" />
        </>
      )}
    </svg>
  );
}
