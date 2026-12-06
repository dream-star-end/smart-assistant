import { type JSX, useId } from "react";
import { cn } from "../../lib/utils";

/**
 * 响应过程外壳状态专用矢量图标（OCV5-1100）：
 * - running：繁星闪烁星云（纯 SVG + CSS 星河粒子微光动效，浅/深色双主题色板由 styles.css CSS 变量统一控制，零硬编码色值）；
 * - done / stopped / failed：极简 1.65px 细线状态图标。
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
  const gradId = useId();

  if (name === "running") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        data-solar-shell="running"
        data-galaxy-particles="constellation"
        className={cn("oc-shell-solar-icon oc-shell-solar-running shrink-0", className)}
      >
        <defs>
          <linearGradient id={gradId} x1="2" y1="20" x2="22" y2="4" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--oc-gx-4)" stopOpacity="0" />
            <stop offset="50%" stopColor="var(--oc-gx-3)" stopOpacity="0.18" />
            <stop offset="100%" stopColor="var(--oc-gx-2)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <ellipse
          cx="12"
          cy="12"
          rx="10.5"
          ry="4.4"
          transform="rotate(-34 12 12)"
          fill={`url(#${gradId})`}
        />
        <path
          d="M9.4 9.2c.26 1.35 1.15 2.24 2.5 2.5-1.35.26-2.24 1.15-2.5 2.5-.26-1.35-1.15-2.24-2.5-2.5 1.35-.26 2.24-1.15 2.5-2.5Z"
          fill="var(--oc-gx-core)"
          className="oc-gx-star oc-gx-star-1"
          style={{ transformOrigin: "9.4px 11.7px" }}
        />
        <path
          d="M16.2 6.1c.2 1.02.88 1.7 1.9 1.9-1.02.2-1.7.88-1.9 1.9-.2-1.02-.88-1.7-1.9-1.9 1.02-.2 1.7-.88 1.9-1.9Z"
          fill="var(--oc-gx-3)"
          className="oc-gx-star oc-gx-star-2"
          style={{ transformOrigin: "16.2px 8px" }}
        />
        <circle cx="5.2" cy="17.2" r="1.2" fill="var(--oc-gx-4)" className="oc-gx-dot oc-gx-d1" style={{ transformOrigin: "5.2px 17.2px" }} />
        <circle cx="8.4" cy="16.4" r="0.85" fill="var(--oc-gx-2)" className="oc-gx-dot oc-gx-d2" style={{ transformOrigin: "8.4px 16.4px" }} />
        <circle cx="13.5" cy="14.2" r="1.15" fill="var(--oc-gx-1)" className="oc-gx-dot oc-gx-d3" style={{ transformOrigin: "13.5px 14.2px" }} />
        <circle cx="18.6" cy="12.1" r="0.95" fill="var(--oc-gx-5)" className="oc-gx-dot oc-gx-d4" style={{ transformOrigin: "18.6px 12.1px" }} />
        <circle cx="12.2" cy="6.2" r="0.9" fill="var(--oc-gx-4)" className="oc-gx-dot oc-gx-d5" style={{ transformOrigin: "12.2px 6.2px" }} />
        <circle cx="5.8" cy="10.4" r="0.8" fill="var(--oc-gx-3)" className="oc-gx-dot oc-gx-d6" style={{ transformOrigin: "5.8px 10.4px" }} />
        <circle cx="14.8" cy="18.4" r="0.9" fill="var(--oc-gx-2)" className="oc-gx-dot oc-gx-d7" style={{ transformOrigin: "14.8px 18.4px" }} />
        <circle cx="19.6" cy="5.6" r="0.8" fill="var(--oc-gx-2)" className="oc-gx-dot oc-gx-d3" style={{ transformOrigin: "19.6px 5.6px" }} />
      </svg>
    );
  }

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
      data-solar-shell={name}
      className={cn("oc-shell-solar-icon shrink-0", `oc-shell-solar-${name}`, className)}
    >
      {name === "done" ? (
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
