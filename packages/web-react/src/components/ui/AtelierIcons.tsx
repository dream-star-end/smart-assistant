import type { JSX } from "react";
import { cn } from "../../lib/utils";

export type AtelierIconName = "sparkles" | "agent" | "terminal" | "shield";

/**
 * 现代双色调几何 SVG 数据规格（24×24 光学网格，零硬编码色，全部走 currentColor + fillOpacity）：
 * - o:  双色调描边路径 [d, fillOpacity?]
 * - f:  无描边柔光/实心填充路径 [d, fillOpacity?]
 * - s:  前景线框路径
 * - so: 次级柔线路径（strokeOpacity 0.55）
 * - r:  圆角矩形 [x, y, w, h, rx, fillOpacity?, rotateDeg?]
 * - e:  椭圆 [cx, cy, rx, ry, rotateDeg?, fillOpacity?]
 * - c:  圆点/圆环 [cx, cy, r, mode?]（0/省略=实心点, 1=柔光底圆, 2=双色调描边圆0.22, 3=双色调描边圆0.14）
 */
export type IconSpec = {
  o?: ReadonlyArray<readonly [string, number?]>;
  f?: ReadonlyArray<readonly [string, number?]>;
  s?: string;
  so?: string;
  r?: ReadonlyArray<readonly [number, number, number, number, number, number?, number?]>;
  e?: ReadonlyArray<readonly [number, number, number, number, number?, number?]>;
  c?: ReadonlyArray<readonly [number, number, number, number?]>;
};

const ATELIER_SPECS: Record<AtelierIconName, IconSpec> = {
  sparkles: {
    o: [["M10.5 3.6c.6 3.7 2.4 5.5 6.1 6.1-3.7.6-5.5 2.4-6.1 6.1-.6-3.7-2.4-5.5-6.1-6.1 3.7-.6 5.5-2.4 6.1-6.1Z", 0.2]],
    f: [["M17.6 14.4c.3 1.7 1.1 2.5 2.8 2.8-1.7.3-2.5 1.1-2.8 2.8-.3-1.7-1.1-2.5-2.8-2.8 1.7-.3 2.5-1.1 2.8-2.8Z", 1]],
  },
  agent: {
    r: [[4, 6.5, 16, 13, 4.5, 0.14]],
    so: "M2.4 11.8v2.4M21.6 11.8v2.4",
    s: "M12 4.3v2.2M9.6 16h4.8",
    c: [[12, 3.2, 1.1], [9.2, 12.2, 1.25], [14.8, 12.2, 1.25]],
  },
  terminal: {
    r: [[3.5, 4.5, 17, 15, 3.8, 0.13]],
    s: "M7.8 9.5l2.8 2.5-2.8 2.5M12.4 14.5h3.8",
  },
  shield: {
    o: [["M12 3.2l7.4 2.9v5.3c0 4.7-3.1 8.2-7.4 9.5-4.3-1.3-7.4-4.8-7.4-9.5V6.1Z", 0.12]],
    f: [["M12 6.1l4.8 1.9v3.4c0 3.1-2 5.4-4.8 6.3-2.8-.9-4.8-3.2-4.8-6.3V8Z", 0.14]],
    s: "M9.2 12.1l1.9 1.9 3.8-4",
  },
};

export const ATELIER_SHARED_SPECS: Pick<Record<AtelierIconName, IconSpec>, "agent" | "terminal" | "shield"> = {
  agent: ATELIER_SPECS.agent,
  terminal: ATELIER_SPECS.terminal,
  shield: ATELIER_SPECS.shield,
};

export function RenderIconSpec({
  spec,
  size = 16,
  className,
}: {
  spec: IconSpec;
  size?: number;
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
      className={cn("shrink-0", className)}
    >
      {spec.c?.map(([cx, cy, r, mode], i) =>
        mode === 1 ? (
          <circle key={`h${i}`} cx={cx} cy={cy} r={r} fill="currentColor" fillOpacity="0.14" stroke="none" />
        ) : null,
      )}
      {spec.e?.map(([cx, cy, rx, ry, rot, fo], i) => (
        <ellipse
          key={`e${i}`}
          cx={cx}
          cy={cy}
          rx={rx}
          ry={ry}
          transform={rot ? `rotate(${rot} ${cx} ${cy})` : undefined}
          fill={fo ? "currentColor" : undefined}
          fillOpacity={fo}
        />
      ))}
      {spec.r?.map(([x, y, w, h, rx, fo, rot], i) => (
        <rect
          key={`r${i}`}
          x={x}
          y={y}
          width={w}
          height={h}
          rx={rx}
          transform={rot ? `rotate(${rot} 12 12)` : undefined}
          fill={fo ? "currentColor" : undefined}
          fillOpacity={fo}
        />
      ))}
      {spec.o?.map(([d, fo], i) => (
        <path key={`o${i}`} d={d} fill="currentColor" fillOpacity={fo ?? 0.15} />
      ))}
      {spec.f?.map(([d, fo], i) => (
        <path key={`f${i}`} d={d} fill="currentColor" fillOpacity={fo ?? 0.14} stroke="none" />
      ))}
      {spec.so && <path d={spec.so} strokeOpacity="0.55" />}
      {spec.s && <path d={spec.s} />}
      {spec.c?.map(([cx, cy, r, mode], i) =>
        mode === 1 ? null : mode === 2 || mode === 3 ? (
          <circle key={`c${i}`} cx={cx} cy={cy} r={r} fill="currentColor" fillOpacity={mode === 2 ? 0.22 : 0.14} />
        ) : (
          <circle key={`c${i}`} cx={cx} cy={cy} r={r} fill="currentColor" stroke="none" />
        ),
      )}
    </svg>
  );
}

export function AtelierIcon({
  name,
  size = 16,
  className,
}: {
  name: AtelierIconName;
  size?: number;
  className?: string;
}): JSX.Element {
  return <RenderIconSpec spec={ATELIER_SPECS[name]} size={size} className={className} />;
}
