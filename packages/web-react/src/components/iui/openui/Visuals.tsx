const block = "oc-oui-v-block m-0 grid min-w-0 grid-cols-1 gap-1.5 text-body text-fg [overflow-wrap:anywhere]";
const pair = "flex items-baseline justify-between gap-2";
const row = `oc-oui-v-row flex-wrap ${pair}`;
const sub = "oc-oui-v-sub text-meta text-muted";
const num = "oc-oui-v-num font-mono tabular-nums";

type Series = { title: string; labels: string[]; values: number[]; unit?: string };
type Reading = { label: string; value: number; unit?: string };

const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const scientific = new Intl.NumberFormat("zh-CN", { notation: "scientific", maximumFractionDigits: 5 });

function text(input: unknown, limit = 120) {
  if (typeof input !== "string") return "";
  return input.length > limit ? `${input.slice(0, limit)}…` : input;
}

function display(value: number | string, unit?: string) {
  const magnitude = typeof value === "number" ? Math.abs(value) : 0;
  const fmt = magnitude >= 1e12 || (magnitude > 0 && magnitude < 1e-5) ? scientific : decimal;
  const body = Number.isFinite(value) ? fmt.format(Number(value) || 0) : text(value);
  if (!body) return "—";
  const suffix = text(unit, 24);
  if (/^(?:[¥￥$€£]|HK\$|US\$)$/.test(suffix)) return suffix + body;
  return body + (/^[a-zA-Z]/.test(suffix) ? " " : "") + suffix;
}

export function Metric({ label, value, unit, note }: Omit<Reading, "value"> & { value: string | number; note?: string }) {
  return (
    <div className={block}>
      <span className={sub}>{text(label)}</span>
      <span className={`oc-oui-v-key text-title font-semibold ${num}`}>{display(value, unit)}</span>
      {text(note) && <span className={sub}>{text(note, 240)}</span>}
    </div>
  );
}

export function Meter({ label, value, max, unit }: Reading & { max: number }) {
  const valid = Number.isFinite(max) && max > 0 && Number.isFinite(value);
  const reading = valid ? `${display(value, unit)} / ${display(max, unit)}` : display(value, unit);
  return (
    <div className={block}>
      <div className={row}>
        <span>{text(label)}</span>
        <span className={`ms-auto ${num}`}>{reading}</span>
      </div>
      {valid && (
        <meter className="oc-oui-v-meter block h-3 w-full min-w-0 accent-accent" aria-label={text(label) || "进度"} aria-valuetext={reading}
          min={0} max={max} value={Math.min(max, Math.max(0, value))} />
      )}
    </div>
  );
}

function series({ labels, values, unit }: Series, limit: number) {
  const data = Array.isArray(values) ? values : [];
  const rows = Array.from(data.slice(0, limit), (value, index) => ({
    index, value,
    label: (Array.isArray(labels) && text(labels[index], 64)) || String(index + 1),
    reading: Number.isFinite(value) ? display(value, unit) : "—",
  }));
  const valid = rows.map((row) => row.value).filter(Number.isFinite);
  const hint = data.length > limit ? `仅显示前 ${limit} 项` : "";
  return { rows, valid, hint };
}

// Scaling by halves only when the span overflows also preserves very small ranges.
function scale(min: number, max: number) {
  const k = Number.isFinite(max - min) ? 1 : 0.5;
  return (value: number) => min === max ? 50 : ((value * k - min * k) / (max * k - min * k)) * 100;
}

export function Bars(props: Series) {
  const { rows, valid, hint } = series(props, 16);
  const position = scale(Math.min(0, ...valid), Math.max(0, ...valid));
  const zero = position(0);
  return (
    <figure className={block}>
      <figcaption className="text-section font-semibold">{text(props.title)}</figcaption>
      {rows.map(({ index, label, reading, value }) => {
        const end = Number.isFinite(value) ? position(value) : zero;
        return (
          <div key={index} className="oc-oui-v-bar grid items-center gap-2" style={{ gridTemplateColumns: "minmax(0,25%) minmax(0,1fr) minmax(0,30%)" }}>
            <span>{label}</span>
            <span className="oc-oui-v-rail relative block h-1.5 min-w-0 rounded-xs bg-border" aria-hidden="true">
              <span className="absolute h-full rounded-xs bg-accent" style={{ left: `${Math.min(zero, end)}%`, width: `${Math.abs(end - zero)}%` }} />
              {zero > 0 && zero < 100 && <i className="absolute -top-0.5 h-2.5 w-px bg-muted" style={{ left: `${zero}%` }} />}
            </span>
            <span className={`text-right ${num}`}>{reading}</span>
          </div>
        );
      })}
      {hint && <span className={sub}>{hint}</span>}
    </figure>
  );
}

export function Trend(props: Series) {
  const { rows, valid, hint } = series(props, 64);
  const title = text(props.title);
  if (!valid.length) return <div className={block}>{title}</div>;
  const position = scale(Math.min(...valid), Math.max(...valid));
  const points = rows.map(({ index, value }) => ({
    x: rows.length === 1 ? 50 : 2 + (96 * index) / (rows.length - 1),
    y: Number.isFinite(value) ? 92 - 0.84 * position(value) : null,
  }));
  // Missing samples leave a gap rather than implying a measured zero or a continuous line.
  const path = points.map(({ x, y }, i) => y === null ? "" : `${points[i - 1]?.y == null ? "M" : "L"}${x},${y}`).join(" ");
  const ends = rows.length === 1 ? rows : [rows[0], rows[rows.length - 1]];
  return (
    <figure className={block}>
      <figcaption className="text-section font-semibold">{title}</figcaption>
      <svg className="oc-oui-v-trend block h-28 w-full text-accent" role="img" aria-label={title || "趋势"}>
        <title>{title || "趋势"}</title>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" fill="none">
          <path d="M2 8H98 M2 50H98 M2 92H98" stroke="var(--border)" vectorEffect="non-scaling-stroke" />
          <path d={path} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        {points.map(({ x, y }, i) => y !== null && (
          <circle key={rows[i].index} cx={`${x}%`} cy={`${y}%`} r={rows.length > 16 ? 1.5 : 3} fill="currentColor">
            <title>{`${rows[i].label}：${rows[i].reading}`}</title>
          </circle>
        ))}
      </svg>
      <div className={`oc-oui-v-axis ${pair}`}>
        {ends.map(({ index, label, reading }) => (
          <span key={index} className={ends.length === 1 ? "mx-auto text-center" : index ? "text-right" : "text-left"}
            style={{ maxWidth: "47%" }}>
            <span className={sub}>{label}</span><br />
            <span className={num}>{reading}</span>
          </span>
        ))}
      </div>
      {rows.length > 2 && (
        <details>
          <summary className="cursor-pointer border-t border-border py-3.5 text-meta text-muted">数据明细</summary>
          {rows.map(({ index, label, reading }) => (
            <div key={index} className={`py-1 ${row}`}>
              <span>{label}</span>
              <span className={`ms-auto ${num}`}>{reading}</span>
            </div>
          ))}
        </details>
      )}
      {hint && <span className={sub}>{hint}</span>}
    </figure>
  );
}
