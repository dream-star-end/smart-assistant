/** Shared coercion and limits for IUI schemas. */
export const LIMITS = {
  text: 4000,
  short: 300,
  tableCols: 12,
  tableRows: 200,
  chartLabels: 60,
  chartSeries: 6,
  statsItems: 8,
  listItems: 30,
  compareItems: 6,
  compareList: 12,
  choiceOptions: 12,
  calcInputs: 12,
  calcOutputs: 12,
  tabs: 8,
  suggestions: 6,
  cards: 12,
  images: 12,
  swatches: 12,
  tiles: 16,
  ingredients: 40,
  quiz: 10,
  quizOptions: 6,
  progress: 12,
  kv: 30,
  formFields: 10,
  stops: 12,
  trend: 60,
  sources: 12,
  outlineDepth: 4,
  outlineNodes: 80,
  outlineChildren: 20,
  draftVariants: 3,
} as const;

export type Ctx = { notes: string[]; partial: boolean };

export function str(v: unknown, max: number = LIMITS.short): string | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const cleaned = v.replace(/[,\s_]/g, "");
    if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(cleaned)) {
      const n = Number(cleaned);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function cap<T>(items: T[], max: number, ctx: Ctx, what: string): T[] {
  if (items.length <= max) return items;
  ctx.notes.push(`${what}超过 ${max} 项,已省略其余`);
  return items.slice(0, max);
}

export function strList(v: unknown, max: number, ctx: Ctx, what: string, len: number = LIMITS.short): string[] {
  const out: string[] = [];
  for (const item of arr(v)) {
    const s = str(item, len);
    if (s) out.push(s);
  }
  return cap(out, max, ctx, what);
}

export function pickOne<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

export function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

export function numList(v: unknown, max: number): number[] | undefined {
  const out = arr(v)
    .map((x) => num(x))
    .filter((x): x is number => x !== undefined)
    .slice(0, max);
  return out.length >= 2 ? out : undefined;
}
