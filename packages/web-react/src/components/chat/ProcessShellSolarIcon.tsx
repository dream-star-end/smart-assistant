import { type JSX, useId } from "react";
import { cn } from "../../lib/utils";

/** 叠光 · 75%：运行、完成与展开的步骤同色系；停止及失败保留独立状态色。 */
export type ProcessShellSolarIconName = "running" | "done" | "stopped" | "failed";

export function ProcessShellSolarIcon({
  name,
  size = 16,
  className,
}: {
  name: ProcessShellSolarIconName;
  size?: number;
  className?: string;
}): JSX.Element {
  const gradId = useId();

  const prism = name === "running" || name === "done";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={prism ? "none" : "currentColor"}
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-solar-shell={name}
      className={cn("oc-shell-solar-icon shrink-0", prism && "oc-process-prism", `oc-shell-solar-${name}`, className)}
    >
      {name === "running" ? (
        <>
          <defs>
            <linearGradient id={gradId} x2=".4" y2="1">
              <stop stopColor="var(--oc-prism-sky)" />
              <stop offset="1" stopColor="var(--oc-prism-blue)" />
            </linearGradient>
            <linearGradient id={`${gradId}-fold`} x2=".5" y2="1">
              <stop stopColor="var(--oc-prism-lilac)" />
              <stop offset="1" stopColor="var(--oc-prism-purple)" />
            </linearGradient>
          </defs>
          <path fill={`url(#${gradId})`} d="M2 20Q.7 20 1.3 18.6L6.4 7.4Q7 5.6 9 5.6H14L7 20Z" />
          <path fill={`url(#${gradId}-fold)`} d="M6 20 13.6 3.7Q14.6 1.5 15.7 3.9L23 18.7Q23.5 20 22 20H18Q16.6 20 16 18.4L13.3 12.3 10.6 18.4Q10 20 8.5 20Z" />
          <path fill="var(--oc-prism-indigo)" d="M5.2 20 11.6 6Q12.4 4 14 3Q14 6 15.1 8.2L10.7 18.4Q10 20 8.5 20Z" />
        </>
      ) : name === "done" ? (
        <>
          <defs>
            <linearGradient id={gradId} x2=".65" y2="1">
              <stop stopColor="var(--oc-prism-mint)" />
              <stop offset="1" stopColor="var(--oc-prism-green)" />
            </linearGradient>
          </defs>
          <circle fill={`url(#${gradId})`} cx="12" cy="12" r="10.9" />
          <path fill="var(--oc-prism-glint)" opacity=".46" d="M1.15 12.85Q11 14 20.8 5.55A10.9 10.9 0 0 0 1.15 12.85" />
          <path d="M7 12.4 10.5 15.7 17.4 8.6" stroke="var(--oc-prism-mark)" strokeWidth={2.4} />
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
