import { useId } from "react";
import { spatialScene } from "./spatialGeometry";

type SpatialProps = {
  title: string;
  shapes: unknown[];
  yaw: number;
  pitch: number;
  zoom: number;
  note?: string;
};

function mix(color: string, surface: number) {
  return "color-mix(in oklch, var(--surface) " + surface + "%, " + color + ")";
}

export function Spatial({ title, shapes, yaw, pitch, zoom, note }: SpatialProps) {
  const id = useId();
  const scene = spatialScene(shapes, { yaw, pitch, zoom });
  const heading = (typeof title === "string" && title.trim().slice(0, 240)) || "三维视图";
  if (!scene) {
    return <div className="text-meta text-muted" data-spatial-fallback="">{heading} · 三维数据无效或超出范围，请参考正文。</div>;
  }
  const { scale, layers, grid, axes } = scene;
  const sx = (x: number) => 190 + x * scale;
  const sy = (y: number) => 132 - y * scale;
  const points = (vertices: number[][]) => vertices.map(([x, y]) => sx(x).toFixed(2) + "," + sy(y).toFixed(2)).join(" ");
  const labels: [number, number][] = [];
  return (
    <figure className="m-0 grid min-w-0 grid-cols-1 content-start gap-2 wrap-anywhere" aria-labelledby={id} data-oui-spatial="">
      <figcaption id={id} className="text-section font-semibold">{heading}</figcaption>
      <div className="overflow-hidden rounded-xl border border-border bg-fg/[0.018]">
        <svg className="mx-auto block w-full max-w-xl select-none" viewBox="0 0 360 264" role="img"
          data-oui-viewport="" aria-label={heading + "，" + shapes.length + " 个图元，正交投影"}>
          <defs>
            {layers.map(layer => layer.kind === "ball" && (
              <radialGradient key={layer.index} id={id + "-orb-" + layer.index} cx="32%" cy="24%" r="80%">
                <stop offset="0%" stopColor={mix(layer.color, 74)} />
                <stop offset="35%" stopColor={mix(layer.color, 38)} />
                <stop offset="85%" stopColor={layer.color} />
                <stop offset="100%" stopColor={mix(layer.color, 18)} />
              </radialGradient>
            ))}
          </defs>
          <g fill="none" stroke="var(--faint)" aria-hidden="true">
            {grid.map((line, i) => (
              <polyline key={i} points={points(line)} strokeOpacity={i === 10 || i === 11 ? 0.35 : 0.14}
                strokeWidth={i === 10 || i === 11 ? 1 : 0.65} />
            ))}
          </g>
          {layers.map((layer, i) => {
            const { color, index } = layer;
            if (layer.kind === "ball") {
              return <circle key={i} data-spatial-shape={index} cx={sx(layer.center[0])} cy={sy(layer.center[1])}
                r={layer.radius * scale} fill={"url(#" + id + "-orb-" + index + ")"} stroke={color} strokeWidth="0.8" />;
            }
            if (layer.kind === "line") {
              return <polyline key={i} data-spatial-shape={index} points={points(layer.points)}
                fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" />;
            }
            return <polygon key={i} data-spatial-shape={index} points={points(layer.points)}
              fill={mix(color, layer.shade)} stroke={color} strokeWidth="0.95" strokeLinejoin="round" />;
          })}
          <g transform="translate(32 34)" aria-hidden="true">
            {axes.map(({ name, dir: [dx, dy], color }) => {
              const x = 24 * dx, y = -24 * dy;
              const visible = Math.hypot(x, y) > 10 && labels.every(([u, v]) => Math.hypot(u - x, v - y) > 13);
              if (visible) labels.push([x, y]);
              return (
                <g key={name}>
                  <line x2={16 * dx} y2={-16 * dy} stroke={color} strokeWidth="1.4" strokeLinecap="round" />
                  {visible && <text x={x} y={y} textAnchor="middle" dominantBaseline="central" fontSize="11"
                    fontWeight="600" fill={color}>{name}</text>}
                </g>
              );
            })}
            <circle r="2.25" fill="var(--muted)" />
          </g>
        </svg>
      </div>
      {typeof note === "string" && note.trim() && <span className="text-meta text-muted">{note.slice(0, 240)}</span>}
    </figure>
  );
}
