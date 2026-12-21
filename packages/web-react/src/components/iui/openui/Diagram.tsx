import { useId, type ReactNode } from "react";
import { annotate } from "./diagramLabels";
import { throughPoint, type Obstacle, type Segment } from "./diagramGeometry";

// This is not an SVG interpreter. Models supply positional scalar data; every
// element, style, text node and arrowhead is constructed here by the host.
const colors = {
  accent: "var(--accent-strong)", ink: "var(--fg)", muted: "var(--faint)",
  green: "var(--success)", amber: "var(--warning)", red: "var(--danger)",
};
const arity = { line: 4, dash: 4, arrow: 4, tri: 6, box: 4, dot: 3, ring: 3, label: 3, curve: 6, measure: 5 };
type Mark = keyof typeof arity;
type Label = { x: number; y: number; text: string; color: string };
type Scene = { glyphs: ReactNode[]; labels: Label[]; obstacles: Obstacle[] };
type Props = {
  title: string; marks: unknown[]; note?: string;
  // Host-only sibling controls; SVG role=img keeps its original semantics.
  control?: { x: number; y: number; handle: ReactNode; tools: ReactNode };
};

function inside(x: number, y: number) {
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 320 && y >= 0 && y <= 200;
}

function label(scene: Scene, x: number, y: number, value: unknown, color: string) {
  if (scene.labels.length === 8 || !(typeof value === "string" || Number.isFinite(value))) return false;
  const text = String(value).trim();
  if (!text || text.length > 240) return false;
  scene.labels.push({ x, y, text, color });
  return true;
}

function shape(scene: Scene, input: unknown, key: number): boolean {
  if (!Array.isArray(input) || typeof input[0] !== "string" || !Object.hasOwn(arity, input[0])) return false;
  const mark = input[0] as Mark;
  const size = arity[mark] + 1;
  if (input.length !== size && input.length !== size + 1) return false;
  const tone = input.length === size ? (mark === "label" ? "ink" : "accent") : input[size];
  if (typeof tone !== "string" || !Object.hasOwn(colors, tone)) return false;
  const color = colors[tone as keyof typeof colors];
  const [, x, y, a, b, c, d] = input;
  if (!inside(x, y)) return false;
  if (mark === "label") return label(scene, x, y, a, color);
  if (mark === "dot" || mark === "ring") {
    if (!Number.isFinite(a) || a < 0 || !inside(x - a, y - a) || !inside(x + a, y + a)) return false;
    scene.obstacles.push({ x, y, r: a, filled: mark === "dot" });
    scene.glyphs.push(<circle key={key} cx={x} cy={y} r={a} stroke={color} strokeWidth="1.75"
      fill={mark === "dot" ? color : "none"} />);
    return true;
  }
  if (mark === "box") {
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0 || !inside(x + a, y + b)) return false;
    scene.obstacles.push([x, y, x + a, y], [x + a, y, x + a, y + b],
      [x + a, y + b, x, y + b], [x, y + b, x, y]);
    scene.glyphs.push(<rect key={key} x={x} y={y} width={a} height={b}
      fill={color} fillOpacity=".13" stroke={color} strokeWidth="1.75" />);
    return true;
  }
  if (!inside(a, b)) return false;
  if (mark === "curve") {
    if (!inside(c, d)) return false;
    const curve = throughPoint(x, y, a, b, c, d);
    if (!curve) return false;
    scene.obstacles.push(...curve.chords);
    scene.glyphs.push(<path key={key} d={curve.path} fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" />);
    return true;
  }
  scene.obstacles.push([x, y, a, b]);
  if (mark === "tri") {
    if (!inside(c, d)) return false;
    scene.obstacles.push([a, b, c, d], [c, d, x, y]);
    scene.glyphs.push(<polygon key={key} points={[x, y, a, b, c, d].join(" ")}
      fill={color} fillOpacity=".11" stroke={color} strokeWidth="2" strokeLinejoin="round" />);
    return true;
  }
  const distance = Math.hypot(a - x, b - y);
  if (mark === "measure") {
    if (!distance || !label(scene, (x + a) / 2, (y + b) / 2, c, color)) return false;
    const dx = ((b - y) / distance) * 4;
    const dy = ((x - a) / distance) * 4;
    const ticks: Segment[] = [[x - dx, y - dy, x + dx, y + dy], [a - dx, b - dy, a + dx, b + dy]];
    if (ticks.some(([u, v, p, q]) => !inside(u, v) || !inside(p, q))) return false;
    scene.obstacles.push(...ticks);
    scene.glyphs.push(
      <g key={key} fill="none" stroke={color} strokeWidth="1.25">
        <line x1={x} y1={y} x2={a} y2={b} />
        {ticks.map(([u, v, p, q], i) => <line key={i} x1={u} y1={v} x2={p} y2={q} />)}
      </g>,
    );
    return true;
  }
  if (mark === "arrow") scene.obstacles.push({ x: a, y: b, r: Math.min(8, distance), filled: true });
  const angle = Math.atan2(b - y, a - x) * 180 / Math.PI;
  scene.glyphs.push(
    <g key={key} stroke={color} strokeLinecap="round" strokeLinejoin="round" fill="none"
      strokeWidth={mark === "dash" ? 1.25 : 2}>
      <line x1={x} y1={y} x2={a} y2={b} strokeDasharray={mark === "dash" ? "4 4" : undefined} />
      {mark === "arrow" && distance > 0 && (
        <path d="M-7 -3.5 0 0 -7 3.5" transform={"translate(" + a + " " + b + ") rotate(" + angle + ") scale(" + Math.min(distance / 10, 1) + ")"} />
      )}
    </g>,
  );
  return true;
}

export function Diagram({ title, marks, note, control }: Props) {
  const id = useId();
  const scene: Scene = { glyphs: [], labels: [], obstacles: [] };
  const heading = typeof title === "string" ? title.slice(0, 240) : "";
  // A malformed part can change the meaning of the whole drawing. Leave
  // sibling controls mounted: moving back into range must restore the scene.
  if (!Array.isArray(marks) || !marks.length || marks.length > 24 ||
      !marks.every((value, i) => shape(scene, value, i)) || !scene.glyphs.length) {
    return <div className="text-meta text-muted" data-diagram-fallback="">{heading} · 图形数据不完整或超出画布，请参考正文。</div>;
  }
  const { labels, glyphs } = scene;
  if (control) scene.obstacles.push({ x: control.x, y: control.y, r: 15, filled: true });
  const { placed, legend } = annotate(labels, scene.obstacles);
  const graphic = (
    <svg className="mx-auto block w-full max-w-md" viewBox="0 0 320 200" role="img"
      aria-label={heading || "图解"} aria-describedby={id + "-labels"}>
      {placed.map((p, i) => {
        const from = labels[i];
        if (Math.hypot(from.x - p.x, from.y - p.y) <= 24) return null;
        return <path key={i} d={["M", from.x, from.y, "L", p.x, p.y].join(" ")}
          stroke="var(--muted)" strokeWidth="1" strokeDasharray="2 3" fill="none" />;
      })}
      {glyphs}
      {placed.map(({ x, y, text }, i) => (
        <text key={i} x={x} y={y} fill={labels[i].color === colors.muted ? "var(--muted)" : labels[i].color} fontSize={12} fontWeight={550} textAnchor="middle"
          dominantBaseline="central" paintOrder="stroke" stroke="var(--surface)" strokeLinejoin="round" strokeWidth="3">
          {text}
        </text>
      ))}
    </svg>
  );
  return (
    <figure className="m-0 grid min-w-0 grid-cols-1 content-start gap-2 wrap-anywhere" aria-labelledby={id} data-oui-diagram="" data-label-mode={legend ? "legend" : "direct"}>
      <figcaption id={id} className="text-section font-semibold">{heading}</figcaption>
      <div className="rounded-xl border border-border bg-fg/[0.018]">
        {control ? <div className="relative mx-auto w-full max-w-md">{graphic}{control.handle}</div> : graphic}
      </div>
      {control?.tools}
      <div id={id + "-labels"} className={legend ? "flex flex-wrap gap-x-3 gap-y-1 text-meta" : "sr-only"}>
        {labels.map((l, i) => <span key={i}>{legend ? i + 1 + ". " : ""}{l.text} </span>)}
      </div>
      {typeof note === "string" && note && <span className="text-meta text-muted">{note.slice(0, 240)}</span>}
    </figure>
  );
}
