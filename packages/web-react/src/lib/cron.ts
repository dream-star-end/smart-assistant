// 友好的定时任务排程 —— cron 人类可读 + 常用预设生成 cron。纯函数，便于测试。
//
// 后端按容器时区 Asia/Shanghai 解释 5 段式 cron（分 时 日 月 周），见
// packages/commercial/agent-sandbox/Dockerfile.openclaude-runtime（TZ=Asia/Shanghai）
// 与 packages/gateway/src/cron.ts。因此“几分钟后 / 某时一次”这类绝对时刻必须换算成
// 上海挂钟分量，绝不能直接用浏览器本地分量，否则跨时区用户会生成错误的小时/日。

const DAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];
/** 后端 cron 执行时区（容器 TZ）。Asia/Shanghai 固定 UTC+8、无 DST。 */
export const CRON_TZ = "Asia/Shanghai";

function isPlainInt(s: string): boolean {
  return /^\d+$/.test(s);
}
// 字段是否为 [lo,hi] 内的“简单值”：`*`、范围内整数、或（dow）范围内整数逗号列表。
// 含 step（*/n）/ range（n-m）等复杂语义、或越界数字 → 视为非简单，cronHuman 回退原串。
function okField(s: string, lo: number, hi: number, allowList = false): boolean {
  if (s === "*") return true;
  const vals = allowList ? s.split(",") : [s];
  return vals.every((x) => isPlainInt(x) && Number(x) >= lo && Number(x) <= hi);
}

// 步进（星号斜杠 N）解析：命中返回 1..max 内的步长 N；非步进或越界 → null（交由 cronHuman 回退原串）。
// 上界护栏避免把步长超过字段上限（cron 实际只命中首值）的形态误读成「每 N 分/时」。
function parseStep(s: string, max: number): number | null {
  const m = /^\*\/(\d+)$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= max ? n : null;
}

// 区间（a-b）解析：命中返回 [lo,hi] 内且 a < b 的两端；非区间、越界或倒序（cron 里倒序语义各实现不一）→ null。
function parseRange(s: string, lo: number, hi: number): [number, number] | null {
  const m = /^(\d+)-(\d+)$/.exec(s);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a >= lo && b <= hi && a < b ? [a, b] : null;
}

/**
 * 周字段 → 「每周一至五」「每周一、三、五」「每周一至三、六」；`*` → ""（不限星期）；
 * 含 step / 越界 / 倒序区间 → null（交由 cronHuman 回退原串）。
 * 巡检类排程「工作日 9–19 点每 30 分钟」（分位步进 30、时位 9-19、周位 1-5）此前因周区间整串回退，
 * taskboard / tools 审计各记了一笔（X-03）；区间语义在 5 段 cron 里是确定的，翻出来不算臆测。
 */
function dowHuman(dow: string): string | null {
  if (dow === "*") return "";
  const parts: string[] = [];
  for (const tok of dow.split(",")) {
    if (isPlainInt(tok) && Number(tok) <= 6) {
      parts.push(DAY_NAMES[Number(tok)]);
      continue;
    }
    const r = parseRange(tok, 0, 6);
    if (!r) return null;
    parts.push(`${DAY_NAMES[r[0]]}至${DAY_NAMES[r[1]]}`);
  }
  return `每周${parts.join("、")}`;
}

/**
 * 把 5 段式 cron 翻成中文人类可读；非 5 段、无法明确表达的复杂形态（日/月位 step、倒序区间、
 * 日与周同时限定等）回退原串。支持：整数、逗号列表、星号斜杠 N 步进（分/时位）、`a-b` 区间（时/周位）。
 */
export function cronHuman(cron?: string): string {
  const raw = (cron || "").trim();
  const p = raw.split(/\s+/);
  if (p.length !== 5) return raw;
  const [min, hr, dom, mon, dow] = p;

  // 周字段先翻：翻不出来（step / 越界 / 倒序）整串回退，下面所有形态都不再臆测。
  const week = dowHuman(dow);
  if (week === null) return raw;
  const weekPrefix = week ? `${week} ` : "";

  // ── 步进（*/N）与时段（a-b）形态：仅当日/月均为 * 时翻译（星期可限定，语义仍确定）；
  //    dom/mon 上的 step / 区间不臆测，落到下方复杂字段回退。 ──
  if (dom === "*" && mon === "*") {
    const hrStep = parseStep(hr, 23);
    if (hrStep !== null) {
      // 时位步进：分位 * → 「每 N 小时」；分位整数 → 「每 N 小时的第 M 分」；分位复杂 → 回退。
      if (min === "*") return `${weekPrefix}每 ${hrStep} 小时`;
      if (isPlainInt(min) && Number(min) <= 59) return `${weekPrefix}每 ${hrStep} 小时的第 ${Number(min)} 分`;
      return raw;
    }
    const hrRange = parseRange(hr, 0, 23);
    if (hrRange !== null) {
      // 时段：「每天 / 每周X」+「9–19 点」+ 分位形态（步进 / 每分钟 / 每小时第 M 分）；分位复杂 → 回退。
      const span = `${week ? weekPrefix : "每天 "}${hrRange[0]}–${hrRange[1]} 点`;
      const minStep = parseStep(min, 59);
      if (minStep !== null) return `${span}每 ${minStep} 分钟`;
      if (min === "*") return `${span}每分钟`;
      if (isPlainInt(min) && Number(min) <= 59) return `${span}每小时第 ${Number(min)} 分`;
      return raw;
    }
    const minStep = parseStep(min, 59);
    // 分位步进且时位 * → 「每 N 分钟」（全天）；时位固定单值 → 歧义，回退不臆测。
    if (minStep !== null) return hr === "*" ? `${weekPrefix}每 ${minStep} 分钟` : raw;
  }

  if (!okField(min, 0, 59) || !okField(hr, 0, 23) || !okField(dom, 1, 31) || !okField(mon, 1, 12)) {
    return raw; // 复杂/越界字段 → 给原 cron，不臆测
  }
  // 日与周同时限定：cron 语义是「任一命中即执行」，一句中文说不清 → 回退原串。
  if (dom !== "*" && week) return raw;
  let when = "";
  if (dom !== "*" && mon !== "*") when = `${mon}月${dom}日 `;
  else if (week) when = weekPrefix;
  else if (dom !== "*") when = `每月${dom}日 `;
  else when = "每天 ";
  let time = "";
  if (hr !== "*" && min !== "*") time = `${hr.padStart(2, "0")}:${min.padStart(2, "0")}`;
  else if (hr !== "*") time = `${hr.padStart(2, "0")}:00`;
  else if (min !== "*") time = `每小时第 ${min} 分`;
  else time = "每分钟";
  return (when + time).trim();
}

export type ScheduleMode =
  | "daily"
  | "weekdays"
  | "weekly"
  | "monthly"
  | "hourly"
  | "after"
  | "once"
  | "advanced";

export type ScheduleInput = {
  time?: string; // "HH:mm"（daily/weekdays/weekly/monthly，按服务时区/北京时间）
  weekday?: number; // 0-6（weekly）
  monthday?: number; // 1-31（monthly）
  everyHours?: number; // 1-23（hourly）
  minute?: number; // 0-59（hourly，默认 0）
  minutes?: number; // （after）
  at?: string; // datetime-local 值（once，浏览器本地挂钟，转绝对时刻）
  cron?: string; // （advanced）
  oneshot?: boolean; // （advanced）
  now?: Date; // 测试可注入“现在”
};

export type BuiltSchedule = { schedule: string; oneshot: boolean };

export type RecoveredSchedulePreset =
  | { mode: "daily"; time: string; weekday: number }
  | { mode: "weekdays"; time: string }
  | { mode: "weekly"; time: string; weekday: number }
  | { mode: "monthly"; time: string; monthday: number }
  | { mode: "hourly"; everyHours: number; minute: number };

export interface LocalTimePreview {
  hm: string;
  dayOffset: -1 | 0 | 1;
  label: string;
}

export function getBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || CRON_TZ;
  } catch {
    return CRON_TZ;
  }
}

function parseHm(time?: string): { h: number; m: number } {
  const mt = String(time || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!mt) throw new Error("请填写 HH:mm 时间");
  const h = Number(mt[1]);
  const m = Number(mt[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) throw new Error("时间超出范围");
  return { h, m };
}

/** 把一个绝对时刻换算成后端时区（上海）的挂钟分量。 */
function shanghaiParts(d: Date): { minute: number; hour: number; day: number; month: number; year: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CRON_TZ,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(d);
  const g = (t: string) => Number(parts.find((x) => x.type === t)?.value ?? "0");
  return { minute: g("minute"), hour: g("hour"), day: g("day"), month: g("month"), year: g("year") };
}

function cronForInstant(d: Date): string {
  const p = shanghaiParts(d);
  return `${p.minute} ${p.hour} ${p.day} ${p.month} *`;
}

/**
 * 一次性 cron 为（分 时 日 月 *），不含年份。验证从 now 起“下一次匹配”恰好是 target；
 * 否则（典型：跨年——明年的月日今年会先匹配）后端会提前触发，直接拒绝。
 * Asia/Shanghai 固定 UTC+8、无 DST → 上海挂钟 Y-M-D h:m 的绝对时刻 = Date.UTC(Y, M-1, D, h-8, m)。
 */
function guardOneshotNextMatch(target: Date, now: Date): void {
  const p = shanghaiParts(target);
  const nowMs = now.getTime();
  let next = Number.POSITIVE_INFINITY;
  for (let y = p.year - 1; y <= p.year + 1; y++) {
    const t = Date.UTC(y, p.month - 1, p.day, p.hour - 8, p.minute, 0);
    if (t > nowMs && t < next) next = t;
  }
  if (!Number.isFinite(next) || Math.abs(next - target.getTime()) >= 60_000) {
    throw new Error("该一次性时间无法用日程精确表达，请选择近一年内的日期时间");
  }
}

/** 把友好预设转成 { cron, 是否一次性 }。非法输入抛带中文消息的 Error。 */
export function buildSchedule(mode: ScheduleMode, v: ScheduleInput = {}): BuiltSchedule {
  const now = v.now ?? new Date();
  if (mode === "daily") {
    const { h, m } = parseHm(v.time);
    return { schedule: `${m} ${h} * * *`, oneshot: false };
  }
  if (mode === "weekdays") {
    const { h, m } = parseHm(v.time);
    return { schedule: `${m} ${h} * * 1-5`, oneshot: false };
  }
  if (mode === "weekly") {
    const { h, m } = parseHm(v.time);
    const wd = Number(v.weekday);
    if (!Number.isInteger(wd) || wd < 0 || wd > 6) throw new Error("请选择星期");
    return { schedule: `${m} ${h} * * ${wd}`, oneshot: false };
  }
  if (mode === "monthly") {
    const { h, m } = parseHm(v.time);
    const dom = Math.floor(Number(v.monthday));
    if (!Number.isFinite(dom) || dom < 1 || dom > 31) throw new Error("请选择每月几号（1–31）");
    return { schedule: `${m} ${h} ${dom} * *`, oneshot: false };
  }
  if (mode === "hourly") {
    const step = Math.floor(Number(v.everyHours));
    if (!Number.isFinite(step) || step < 1 || step > 23) throw new Error("请填写有效间隔小时数（1–23）");
    const min = v.minute === undefined ? 0 : Math.floor(Number(v.minute));
    if (!Number.isFinite(min) || min < 0 || min > 59) throw new Error("请填写有效分钟数（0–59）");
    return { schedule: `${min} */${step} * * *`, oneshot: false };
  }
  if (mode === "after") {
    const mins = Math.floor(Number(v.minutes));
    if (!Number.isFinite(mins) || mins < 1) throw new Error("请填写有效分钟数");
    const target = new Date(now.getTime() + mins * 60_000);
    guardOneshotNextMatch(target, now);
    return { schedule: cronForInstant(target), oneshot: true };
  }
  if (mode === "once") {
    const d = new Date(v.at ?? "");
    if (Number.isNaN(d.getTime())) throw new Error("请选择日期时间");
    if (d.getTime() <= now.getTime()) throw new Error("该时间已过去，请选择未来时间");
    guardOneshotNextMatch(d, now);
    return { schedule: cronForInstant(d), oneshot: true };
  }
  // advanced：用户手写 5 段式 cron（具体语义由后端校验；这里只挡明显非法）
  const schedule = String(v.cron || "").trim();
  if (!/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(schedule)) {
    throw new Error("Cron 必须是 5 段：分 时 日 月 周");
  }
  return { schedule, oneshot: v.oneshot !== false };
}

/**
 * 将北京时间 HH:mm 换算为用户浏览器本地时间 HH:mm（仅当浏览器时区 !== Asia/Shanghai 时返回）。
 */
export function formatShanghaiTimeInLocal(
  time: string,
  localTimeZone = getBrowserTimeZone(),
  referenceDate = new Date(),
): LocalTimePreview | null {
  if (!localTimeZone || localTimeZone === CRON_TZ) return null;
  const mt = String(time || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!mt) return null;
  const h = Number(mt[1]);
  const m = Number(mt[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  const refSh = shanghaiParts(referenceDate);
  const instant = new Date(Date.UTC(refSh.year, refSh.month - 1, refSh.day, h - 8, m, 0));
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: localTimeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(instant);
    const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
    const rawH = get("hour");
    const rawM = get("minute");
    if (!rawH || !rawM) return null;
    const hm = `${rawH.padStart(2, "0")}:${rawM.padStart(2, "0")}`;
    const localDayMs = Date.UTC(Number(get("year")), Number(get("month")) - 1, Number(get("day")));
    const shDayMs = Date.UTC(refSh.year, refSh.month - 1, refSh.day);
    const rawDiff = Math.round((localDayMs - shDayMs) / 86_400_000);
    const dayOffset: -1 | 0 | 1 = rawDiff > 0 ? 1 : rawDiff < 0 ? -1 : 0;
    const dayTag = dayOffset > 0 ? "（次日）" : dayOffset < 0 ? "（前一日）" : "";
    return {
      hm,
      dayOffset,
      label: `约合你本地时间 ${hm}${dayTag}`,
    };
  } catch {
    return null;
  }
}

/**
 * 尝试把 5 段 cron 还原成友好预设（每天 / 工作日 / 每周 / 每月 / 每 N 小时）。
 * 其余复杂形态返回 null，编辑表单回退到高级 Cron 模式，不臆测语义。
 */
export function scheduleToPreset(schedule?: string): RecoveredSchedulePreset | null {
  const p = (schedule || "").trim().split(/\s+/);
  if (p.length !== 5) return null;
  const [min, hr, dom, mon, dow] = p;
  if (mon !== "*") return null;

  // 每 N 小时：m */N * * *
  const hrStep = parseStep(hr, 23);
  if (hrStep !== null && dom === "*" && dow === "*" && isPlainInt(min) && Number(min) <= 59) {
    return { mode: "hourly", everyHours: hrStep, minute: Number(min) };
  }

  if (!isPlainInt(min) || !isPlainInt(hr)) return null;
  const m = Number(min);
  const h = Number(hr);
  if (m > 59 || h > 23) return null;
  const time = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

  // 每月几号：m h D * *
  if (dom !== "*" && dow === "*" && isPlainInt(dom)) {
    const d = Number(dom);
    if (d >= 1 && d <= 31) return { mode: "monthly", time, monthday: d };
    return null;
  }

  if (dom !== "*") return null;
  if (dow === "*") return { mode: "daily", time, weekday: 1 };
  if (dow === "1-5") return { mode: "weekdays", time };
  if (isPlainInt(dow) && Number(dow) <= 6) return { mode: "weekly", time, weekday: Number(dow) };
  return null;
}

export const FRIENDLY_SCHEDULE_MODE_LABELS: {
  value: Exclude<ScheduleMode, "advanced">;
  label: string;
}[] = [
  { value: "daily", label: "每天" },
  { value: "weekdays", label: "工作日（周一至周五）" },
  { value: "weekly", label: "每周" },
  { value: "monthly", label: "每月" },
  { value: "hourly", label: "每 N 小时" },
  { value: "after", label: "几分钟后" },
  { value: "once", label: "某时一次" },
];

export const SCHEDULE_MODE_LABELS: { value: ScheduleMode; label: string }[] = [
  ...FRIENDLY_SCHEDULE_MODE_LABELS,
  { value: "advanced", label: "高级 Cron" },
];

export const MONTHDAY_OPTIONS = Array.from({ length: 31 }, (_, i) => ({
  value: i + 1,
  label: `${i + 1} 号`,
}));

const WEEKDAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
/** 星期下拉项（值 0-6，周一在前更符合中文习惯，周日=0）。 */
export const WEEKDAY_OPTIONS = [1, 2, 3, 4, 5, 6, 0].map((v) => ({
  value: v,
  label: WEEKDAY_LABELS[v === 0 ? 6 : v - 1],
}));

const SOON_MS = 5 * 60 * 1000;

export type NextRunKind = "soon" | "overdue" | "future" | "unknown";

export type NextRunDescription = {
  kind: NextRunKind;
  label: string;
  title?: string;
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function absDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 启用中任务的下次执行文案：即将执行 / 已过点 / 相对未来 / 未知。 */
export function describeNextRun(
  nextRunAt: string | number | null | undefined,
  now: number,
): NextRunDescription {
  if (nextRunAt == null || nextRunAt === "") {
    return { kind: "unknown", label: "下次时间未知" };
  }
  const t = new Date(nextRunAt).getTime();
  if (!Number.isFinite(t)) return { kind: "unknown", label: "下次时间未知" };
  const d = new Date(t);
  const title = absDateTime(d);
  if (t > now) return { kind: "future", label: "下次", title };
  if (now - t < SOON_MS) return { kind: "soon", label: "即将执行", title };
  return {
    kind: "overdue",
    label: `已过点 · 原定 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
    title,
  };
}
