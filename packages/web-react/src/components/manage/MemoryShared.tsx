import {
  Bookmark,
  Brain,
  ChevronRight,
  FolderKanban,
  MessageSquare,
  Sparkles,
  User,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { useMdViewport } from "../../hooks/useMdViewport";
import { ApiError, api, apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import type {
  AuthSession,
  AutoDreamLastReport,
  AutoDreamMemoryChange,
  AutoDreamReportResponse,
  MemoryContextRead,
  MemoryContextView,
  MemoryFileMeta,
  MemoryUsageDashboard,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  ListGroup,
  ListRow,
  ListSkeleton,
  MetaLine,
  SegmentedControl,
  Spinner,
  StatusDot,
  TimeAgo,
} from "../ui";

/** Only a verified detail response can supply a session link, never the editable index. */
export type MemoryFileMetaExt = MemoryFileMeta & {
  source?: string;
  paused?: boolean;
};

export type MemorySessionNavigation = {
  canOpen: (id: string) => boolean;
  open: (id: string) => void;
};

/** frontmatter type → 徽标语义（未知 type 原样展示，中性色）。 */
export const TYPE_META: Record<
  string,
  { label: string; shortLabel: string; tone: "info" | "warning" | "accent" | "neutral" }
> = {
  user: { label: "个人偏好", shortLabel: "偏好", tone: "info" },
  project: { label: "项目经验", shortLabel: "项目", tone: "accent" },
  feedback: { label: "做事习惯", shortLabel: "习惯", tone: "warning" },
  reference: { label: "参考资料", shortLabel: "资料", tone: "neutral" },
};

/** 分组与筛选胶囊展示顺序（按用户心智由近及远排）。 */
export const TYPE_ORDER = ["user", "project", "feedback", "reference"] as const;

/** 记忆文件名规则（与后端 MEMORY_FILE_RE 一致，防路径穿越）。仅在「高级·自定义存储标识」用。 */
export const MEMORY_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/;

// ── frontmatter ⇄ 表单字段（UI 侧唯一转换权威） ──────────────────────────────

export type MemoryFront = { name: string; description: string; type: string; extra: string[] };

export const EMPTY_FRONT: MemoryFront = { name: "", description: "", type: "project", extra: [] };

/** YAML 标量去引号（只处理自己会写出的两种形式）。 */
export function unquoteScalar(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2) {
    const q = t[0];
    if ((q === '"' || q === "'") && t.endsWith(q)) {
      const inner = t.slice(1, -1);
      return q === '"' ? inner.replace(/\\(["\\])/g, "$1") : inner.replace(/''/g, "'");
    }
  }
  return t;
}

/** 需要引号才安全的标量（首尾空白 / YAML 指示符开头 / 含 `: ` 或 ` #`）一律加双引号。 */
export function quoteScalar(v: string): string {
  if (v === "") return '""';
  if (/^\s|\s$/.test(v) || /^[-?:,[\]{}#&*!|>'"%@`]/.test(v) || /:\s|\s#/.test(v)) {
    return `"${v.replace(/([\\"])/g, "\\$1")}"`;
  }
  return v;
}

/**
 * 拆出前置块与正文。没有合法前置块时 front=null（正文即全文，不擅自造一个头）。
 * 正文只吃掉序列化时插入的那一个空行，用户自己在正文开头敲的换行原样保留。
 */
export function parseMemoryDoc(raw: string): { front: MemoryFront | null; body: string } {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return { front: null, body: raw };
  const close = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (close < 0) return { front: null, body: raw };

  const front: MemoryFront = { name: "", description: "", type: "", extra: [] };
  for (const line of lines.slice(1, close)) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (m && (m[1] === "name" || m[1] === "description" || m[1] === "type")) {
      front[m[1]] = unquoteScalar(m[2]);
    } else if (line.trim()) {
      front.extra.push(line);
    }
  }
  const bodyLines = lines.slice(close + 1);
  if (bodyLines[0] === "") bodyLines.shift();
  return { front, body: bodyLines.join("\n") };
}

/** 表单字段 → 完整 md（前置块 + 空行 + 正文）。 */
export function serializeMemoryDoc(front: MemoryFront, body: string): string {
  return [
    "---",
    `name: ${quoteScalar(front.name)}`,
    `description: ${quoteScalar(front.description)}`,
    `type: ${quoteScalar(front.type || "project")}`,
    ...front.extra,
    "---",
    "",
    body,
  ].join("\n");
}

/** 从正文首行/首句截取默认标题（新建时用户留空标题的友好兜底）。 */
export function deriveTitleFallback(body: string, maxChars = 28): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  for (const raw of lines) {
    const cleaned = raw
      .trim()
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) {
      return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
    }
  }
  return "未命名记忆";
}

/** 记忆名称 → ASCII 文件名词干。纯中文名时返回空串由调用方用时间戳兜底。 */
export function slugifyMemoryName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56)
    .replace(/-+$/g, "");
  return MEMORY_FILE_RE.test(`${slug}.md`) ? slug : "";
}

/** 词干 → 未占用的文件名（撞名加 -2 / -3…）。 */
export function uniqueMemoryFile(stem: string, existing: string[]): string {
  const base = stem || `memory-${Date.now()}`;
  let candidate = `${base}.md`;
  for (let n = 2; existing.includes(candidate); n += 1) candidate = `${base}-${n}.md`;
  return candidate;
}

const COLD_START_RETRY_DELAYS_MS = [3_000, 7_000] as const;
const MAX_RETRY_AFTER_MS = 30_000;

export async function loadWithColdStartRetry<T>(
  load: () => Promise<T>,
  isActive: () => boolean,
  onColdStart?: () => void,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await load();
    } catch (error) {
      const fallbackMs = COLD_START_RETRY_DELAYS_MS[attempt];
      if (
        fallbackMs === undefined ||
        !(error instanceof ApiError) ||
        (error.status !== 502 && error.status !== 503)
      ) {
        throw error;
      }
      const retryAfterMs = Number.isFinite(error.retryAfterSec)
        ? Math.min(Math.max(0, error.retryAfterSec! * 1_000), MAX_RETRY_AFTER_MS)
        : 0;
      if (isActive()) onColdStart?.();
      await new Promise((resolve) => window.setTimeout(resolve, Math.max(fallbackMs, retryAfterMs)));
      if (!isActive()) throw new DOMException("aborted", "AbortError");
    }
  }
}

/** 长期记忆统一归属标识（取消按专家分库，所有专家共享同一长期记忆库）。 */
export const UNIFIED_MEMORY_AGENT_ID = "main";

/** 记忆来源枚举/原值 → 用户可读文案。 */
export function formatMemorySource(source?: string | null): string {
  const s = (source ?? "").trim().toLowerCase();
  if (!s) return "专家记录";
  if (s === "manual" || s === "ui" || s === "user") return "手动创建";
  if (s === "auto_dream" || s === "auto-dream" || s === "autodream" || s === "auto") return "自动学习记忆";
  // A marker in the index may originate in editable frontmatter, not from a verified conversation.
  return "已保存的记忆";
}

/** Internal file identifiers are not display names; use the summary when available. */
export function memoryTitle(file: MemoryFileMetaExt): string {
  const name = file.name?.trim();
  if (name && name !== file.file && name !== file.file.replace(/\.md$/i, "")) return name;
  return file.description?.trim() || "未命名记忆";
}

/** 按时间分组（今天 / 近 7 天 / 更早），组内保持当前顺序。 */
export function groupMemoriesByTime(
  files: MemoryFileMetaExt[],
  nowMs = Date.now(),
): Array<{ key: string; label: string; items: MemoryFileMetaExt[] }> {
  const startOfToday = new Date(nowMs);
  startOfToday.setHours(0, 0, 0, 0);
  const todayCutoff = startOfToday.getTime();
  const weekCutoff = todayCutoff - 6 * 86_400_000;

  const today: MemoryFileMetaExt[] = [];
  const week: MemoryFileMetaExt[] = [];
  const earlier: MemoryFileMetaExt[] = [];

  for (const f of files) {
    if (f.mtimeMs >= todayCutoff) today.push(f);
    else if (f.mtimeMs >= weekCutoff) week.push(f);
    else earlier.push(f);
  }

  const out: Array<{ key: string; label: string; items: MemoryFileMetaExt[] }> = [];
  if (today.length > 0) out.push({ key: "today", label: "今天", items: today });
  if (week.length > 0) out.push({ key: "week", label: "近 7 天", items: week });
  if (earlier.length > 0) out.push({ key: "earlier", label: "更早", items: earlier });
  return out;
}

/** 判断一条记忆是否属于「即将过期」（已过期或 7 天内过期）。 */
export function isMemoryExpiringSoon(file: MemoryFileMetaExt, nowMs = Date.now()): boolean {
  if (file.expired) return true;
  if (!file.expiresAt) return false;
  const parsed = Date.parse(file.expiresAt);
  if (!Number.isFinite(parsed)) return false;
  return parsed <= nowMs + 7 * 86_400_000;
}

/**
 * 合并可见专家列表与本实例已登记的运行手册资源。
 */
export function mergeMemoryAgentResources(
  agents: { id: string; name: string }[],
  profiles?: ReadonlyArray<{
    profile: { canonicalAgentId: string };
    readiness: string;
  }>,
): { id: string; name: string }[] {
  const resources = [...agents];
  for (const { profile, readiness } of profiles ?? []) {
    if (!resources.some((a) => a.id === profile.canonicalAgentId)) {
      resources.push({
        id: profile.canonicalAgentId,
        name: `${profile.canonicalAgentId}（${readiness === "unavailable" ? "仅管理手册" : "本实例手册"}）`,
      });
    }
  }
  return resources;
}

export function memoryTypeVisual(type: string) {
  switch (type) {
    case "user":
      return { Icon: User, badgeClass: "oc-icon-badge-info" };
    case "project":
      return { Icon: FolderKanban, badgeClass: "oc-icon-badge-accent" };
    case "feedback":
      return { Icon: MessageSquare, badgeClass: "oc-icon-badge-warning" };
    case "reference":
      return { Icon: Bookmark, badgeClass: "" };
    default:
      return { Icon: Brain, badgeClass: "" };
  }
}

export function TypeChips({
  value,
  onChange,
  legend = "分类",
}: {
  value: string;
  onChange: (v: string) => void;
  legend?: string;
}) {
  const known = TYPE_ORDER.map((t) => ({ value: t as string, label: TYPE_META[t].label }));
  const options = value && !TYPE_META[value] ? [...known, { value, label: value }] : known;
  return (
    <fieldset>
      <legend className="text-meta font-medium text-muted">{legend}</legend>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {options.map((o) => {
          const active = o.value === value;
          return (
            <Button
              key={o.value}
              size="sm"
              shape="pill"
              variant={active ? "primary" : "secondary"}
              className={cn(
                "oc-btn-tactile",
                active ? "oc-btn-primary-craft" : "oc-btn-secondary-craft",
              )}
              aria-pressed={active}
              onClick={() => onChange(o.value)}
            >
              {o.label}
            </Button>
          );
        })}
      </div>
    </fieldset>
  );
}

/** 待确认条目正文：默认压到 3 行，超过时给「展开全文」。 */
export function LeftoverBody({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 40 || text.split("\n").length > 3;
  return (
    <>
      <p
        className={cn(
          "mt-0.5 whitespace-pre-line break-words text-body text-muted",
          open ? "max-h-60 overflow-y-auto" : "line-clamp-3",
        )}
      >
        {text}
      </p>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="mt-1 rounded-xs text-meta font-medium text-accent outline-none transition-colors hover:text-accent-strong focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          {open ? "收起" : "展开全文"}
        </button>
      )}
    </>
  );
}

export function SectionHeading({
  title,
  count,
  hint,
  action,
  className,
  hideHintOnMobile,
  as: Tag = "h4",
}: {
  title: string;
  count?: number;
  hint?: string;
  action?: ReactNode;
  hideHintOnMobile?: boolean;
  className?: string;
  as?: "h3" | "h4";
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-end justify-between gap-x-4 gap-y-2 pb-1",
        hideHintOnMobile && "max-md:items-center",
        className,
      )}
    >
      <div className="min-w-0 flex-1 basis-40">
        <Tag className="flex items-center gap-2 text-section font-semibold leading-5 tracking-tight tabular-nums text-fg">
          <span>{title}</span>
          {count !== undefined && (
            <span className="oc-surface-recessed rounded-full px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
              {count}
            </span>
          )}
        </Tag>
        {hint && (
          <p className={cn("mt-0.5 text-meta text-muted", hideHintOnMobile && "max-md:hidden")}>
            {hint}
          </p>
        )}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}

/** 折叠的只读原文块（索引 / 冲突正文）。 */
export function Disclosure({
  label,
  srLabel,
  text,
}: {
  label: string;
  srLabel: string;
  text: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="-ml-3 gap-1 font-normal text-muted"
      >
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn("transition-transform", open && "rotate-90")}
        />
        {label}
      </Button>
      {open && (
        <section
          // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable read-only region must be keyboard focusable (WCAG 2.1.1)
          tabIndex={0}
          aria-label={srLabel}
          className="oc-code-shell mt-1.5 max-h-52 overflow-auto rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <pre className="whitespace-pre-wrap break-words px-3.5 py-3 font-mono text-caption leading-relaxed text-fg">
            {text}
          </pre>
        </section>
      )}
    </div>
  );
}

const MEMORY_POLICY_LABEL: Record<string, string> = {
  on_demand_session: "需要时查阅记忆",
  on_demand_core: "只查阅核心记忆",
  explicit_continuity: "按你的要求延续之前的内容",
  explicit_ignore: "按你的要求不参考历史记忆",
  trusted_cron: "定时任务，可以查阅记忆",
  inherited_parent_allow: "沿用上级对话的设置，可以查阅记忆",
  inherited_parent_core: "沿用上级对话的设置，只查阅核心记忆",
  inherited_parent_deny: "沿用上级对话的设置，不参考历史记忆",
  clean_default: "不参考历史记忆",
};

const CONTEXT_REASON_LABEL: Record<string, string> = {
  disabled: "未开启",
  policy_denied: "这一轮不读取记忆",
  authority_unavailable: "对话已结束或设置刚变化，请刷新",
  scope_changed: "范围刚变化，请刷新",
  source_changed: "记忆刚更新，请刷新",
  source_unavailable: "暂时读不到",
  expired: "记忆已过期",
  unsafe: "内容未通过安全检查",
};

function contextReadText(read: MemoryContextRead): string {
  if (read.status !== "ready") return CONTEXT_REASON_LABEL[read.reason] ?? "暂时读不到";
  if (!read.sources.length) return "还没有可用的记忆";
  return read.sources
    .map((s) => (s.kind === "core-index" ? "记忆索引" : "项目记忆"))
    .join("、");
}

export function MemoryContextDisclosure({ auth, agentId }: { auth: AuthSession; agentId: string }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<MemoryContextView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    void reloadKey;
    if (!open) return;
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .getMemoryContext(auth, agentId)
      .then((d) => {
        if (alive) setView(d);
      })
      .catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "暂时无法查看"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, auth, agentId, reloadKey]);

  return (
    <div>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="-ml-3 gap-1 font-normal text-muted"
      >
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn("transition-transform", open && "rotate-90")}
        />
        专家现在能用到哪些记忆
      </Button>
      {open && (
        <section
          aria-label="记忆使用情况"
          aria-busy={loading}
          className="oc-surface-recessed mt-1.5 flex flex-col gap-2 rounded-xl px-3.5 py-3 text-caption leading-relaxed text-fg"
        >
          {err ? (
            <p className="text-muted">{err}</p>
          ) : !view ? (
            <p className="text-muted">正在读取…</p>
          ) : view.facade === "disabled" ? (
            <p className="text-muted">这项查看功能没有开启。</p>
          ) : (
            <>
              <p className="font-medium text-fg">可读取：{contextReadText(view.panel)}</p>
              {view.turns.length === 0 ? (
                <p className="text-muted">现在没有进行中的对话。</p>
              ) : (
                <ul className="flex flex-col gap-1.5 border-t border-border/70 pt-2">
                  {view.turns.map((t, i) => (
                    <li key={`${t.startedAt}-${i}`} className="text-muted">
                      进行中的对话（<TimeAgo value={t.startedAt} />
                      开始{t.projectBound ? "，已绑定项目" : ""}）：
                      {MEMORY_POLICY_LABEL[t.memoryPolicy.reason] ??
                        (t.memoryPolicy.allowed ? "可以查阅记忆" : "不参考历史记忆")}
                      ；{contextReadText(t.context)}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          <div>
            <Button
              variant="secondary"
              size="sm"
              className="oc-btn-tactile oc-btn-secondary-craft"
              disabled={loading}
              onClick={() => setReloadKey((k) => k + 1)}
            >
              刷新
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}

const DREAM_ACTION_META: Record<AutoDreamMemoryChange["action"], { label: string }> = {
  created: { label: "新增" },
  updated: { label: "更新" },
  deleted: { label: "清理" },
};

export function hasDreamCard(
  dream: AutoDreamReportResponse | null,
): dream is AutoDreamReportResponse {
  return Boolean(
    dream && dream.mode !== "optimizer_v2" && (dream.lastReport || dream.status === "running"),
  );
}

function dreamChangeSentence(report: AutoDreamLastReport): string {
  const parts = [`新增 ${report.created.length} 条`];
  if (report.updated.length > 0) parts.push(`更新 ${report.updated.length} 条`);
  if (report.deleted.length > 0) parts.push(`清理 ${report.deleted.length} 条`);
  return `已${parts.join("、")}记忆。`;
}

function DreamReportResult({ report, total }: { report: AutoDreamLastReport; total: number }) {
  if (report.status === "failed") {
    const outcome =
      report.summary === "整理被中断，无法确认记忆是否发生变化，请查看记忆列表。"
        ? report.summary
        : "本次整理未完成，记忆没有改动。";
    return (
      <p className="mt-2 flex items-center gap-2 text-body text-warning">
        <StatusDot tone="warning" className="shrink-0" />
        {outcome}
      </p>
    );
  }
  return (
    <>
      <p className="mt-2 text-body font-medium text-fg">
        {total === 0
          ? "已完成检查，没有发现值得长期保存的新信息。"
          : dreamChangeSentence(report)}
      </p>
      {report.summary?.trim() && (
        <p className="mt-1 line-clamp-2 max-w-[68ch] text-body text-muted">{report.summary}</p>
      )}
    </>
  );
}

export function AutoDreamReportCard({
  value,
  files,
  onOpenMemory,
}: {
  value: AutoDreamReportResponse;
  files: MemoryFileMetaExt[];
  onOpenMemory?: (file: MemoryFileMetaExt) => void;
}) {
  const report = value.lastReport;
  const running = value.status === "running";
  const changes = report ? [...report.created, ...report.updated, ...report.deleted] : [];
  const total = changes.length;
  const md = useMdViewport();
  const [showChanges, setShowChanges] = useState<boolean | null>(null);
  const changesOpen = md || (showChanges ?? false);

  return (
    <section
      aria-label="最近自动学习记忆回执"
      aria-busy={running || undefined}
      className="oc-surface-card overflow-hidden rounded-xl"
    >
      <div className="px-4 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <h4 className="flex min-w-0 items-center gap-2.5 text-section font-semibold leading-5 tracking-tight text-fg">
            <span
              className={cn(
                "oc-icon-badge size-6 shrink-0 rounded-md",
                running ? "oc-icon-badge-accent" : "oc-icon-badge-info",
              )}
              aria-hidden="true"
            >
              {running ? <Spinner size={12} /> : <Sparkles size={13} strokeWidth={1.75} />}
            </span>
            <span className="truncate">最近一次自动学习记忆回执</span>
          </h4>
          {running ? (
            <Badge tone="accent" size="sm" className="oc-badge-craft shrink-0">
              正在整理近期对话
            </Badge>
          ) : report ? (
            <TimeAgo value={report.finishedAt} className="shrink-0 text-meta tabular-nums text-faint" />
          ) : null}
        </div>
        {running ? (
          <p className="mt-2 text-body text-muted">
            正在提炼值得长期保留的信息。完成后会在这里显示变化。
          </p>
        ) : report ? (
          <DreamReportResult report={report} total={total} />
        ) : null}
        {(report && !running) || (!running && value.pendingSessions > 0) ? (
          <p className="oc-surface-recessed mt-2.5 flex flex-wrap gap-x-1.5 gap-y-0.5 rounded-lg px-2.5 py-1.5 text-meta tabular-nums text-faint max-sm:flex-col">
            {report && !running && <span>已参考 {report.sessionsReviewed} 个近期会话</span>}
            {report && !running && value.pendingSessions > 0 && (
              <span aria-hidden="true" className="max-sm:hidden">
                ·
              </span>
            )}
            {!running && value.pendingSessions > 0 && (
              <span>
                下一次整理已积累 {value.pendingSessions >= 101 ? "至少 101" : value.pendingSessions} 个新会话
              </span>
            )}
          </p>
        ) : null}
      </div>

      {!running && changes.length > 0 && !md && (
        <button
          type="button"
          aria-expanded={changesOpen}
          onClick={() => setShowChanges(!changesOpen)}
          className="flex min-h-11 w-full items-center justify-between gap-3 border-t border-border/80 px-4 py-2.5 text-left text-body font-medium text-muted outline-none transition-colors duration-100 hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span>{changesOpen ? "收起变化" : `查看 ${total} 项变化`}</span>
          <ChevronRight
            size={15}
            strokeWidth={1.75}
            aria-hidden="true"
            className={cn("shrink-0 text-faint transition-transform duration-150", changesOpen && "rotate-90")}
          />
        </button>
      )}
      {!running && changes.length > 0 && changesOpen && (
        <ul className="oc-list border-t border-border/80">
          {changes.map((change, index) => {
            const meta =
              change.action === "deleted"
                ? undefined
                : files.find((file) => file.file === change.file);
            const action = DREAM_ACTION_META[change.action];
            const title = meta ? memoryTitle(meta) : change.action === "deleted" ? "已移除的记忆" : "已整理的记忆";
            const content = (
              <>
                <span className="oc-surface-recessed w-10 shrink-0 rounded-md py-0.5 text-center text-caption font-medium text-muted">
                  {action.label}
                </span>
                <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">{title}</span>
                {meta && onOpenMemory && (
                  <ChevronRight
                    size={15}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    className="shrink-0 text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-fg"
                  />
                )}
              </>
            );
            return (
              <li key={`${change.action}:${change.file}:${index}`} className="oc-list-row">
                {meta && onOpenMemory ? (
                  <button
                    type="button"
                    onClick={() => onOpenMemory(meta)}
                    className="group flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left outline-none transition-colors duration-100 hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    {content}
                  </button>
                ) : (
                  <div className="flex min-h-11 items-center gap-3 px-4 py-2.5">{content}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const OPERATION_LABELS: Record<string, string> = {
  index_injected: "索引注入",
  core_search: "核心检索",
  core_read: "正文读取",
  core_write: "新增长期记忆",
  core_update: "更新长期记忆",
  core_delete: "删除长期记忆",
  profile_write: "更新关于我",
  session_search: "历史会话召回",
  archival_add: "归档新增",
  archival_search: "归档检索",
  archival_delete: "归档删除",
  auto_add: "自动记忆新增",
  auto_skip: "自动记忆跳过",
  auto_refuse: "自动记忆拒绝",
};

/** 记忆命中统计与开发者诊断（统一收纳在顶栏 ⋯ 弹窗中）。 */
export function MemoryUsageSection({
  auth,
  agentId,
  className,
  showDiagnostics = false,
}: {
  auth: AuthSession;
  agentId: string;
  className?: string;
  showDiagnostics?: boolean;
}) {
  const [developerMode] = useDeveloperMode();
  const effectiveDiagnostics = showDiagnostics && developerMode;
  const [days, setDays] = useState(30);
  const [value, setValue] = useState<MemoryUsageDashboard | null>(null);
  const [indexText, setIndexText] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    void reloadKey;
    let alive = true;
    setLoading(true);
    setErr(null);
    loadWithColdStartRetry(() => api.getMemoryUsage(auth, agentId, days), () => alive)
      .then((d) => {
        if (alive) setValue(d);
      })
      .catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载记忆命中统计失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, agentId, days, reloadKey]);

  useEffect(() => {
    if (!effectiveDiagnostics) return;
    let alive = true;
    api
      .getMemoryIndex(auth, agentId)
      .then((d) => {
        if (alive) setIndexText((d.text ?? "").trim());
      })
      .catch(() => {
        if (alive) setIndexText("");
      });
    return () => {
      alive = false;
    };
  }, [auth, agentId, effectiveDiagnostics, reloadKey]);

  const totals = value?.totals;
  const searchAttempts = (totals?.hits ?? 0) + (totals?.noMatch ?? 0);
  const hitRate =
    searchAttempts > 0 ? `${Math.round(((totals?.hits ?? 0) / searchAttempts) * 100)}%` : "—";

  return (
    <div className={cn("flex flex-col gap-5 px-4 pb-6 pt-5", className)}>
      <SectionHeading
        title="记忆命中统计"
        hint="按记忆被检索、写入和注入的真实记录统计。"
        action={
          <SegmentedControl
            aria-label="统计时间窗"
            size="sm"
            value={String(days)}
            onValueChange={(v) => setDays(Number(v) || 30)}
            options={[
              { value: "7", label: "7 天" },
              { value: "30", label: "30 天" },
              { value: "90", label: "90 天" },
            ]}
          />
        }
      />

      {err && (
        <Alert
          tone="danger"
          density="compact"
          className="oc-callout oc-callout-danger rounded-xl"
          action={
            <Button
              size="sm"
              variant="secondary"
              className="oc-btn-tactile oc-btn-secondary-craft"
              onClick={reload}
            >
              重试
            </Button>
          }
        >
          {err}
        </Alert>
      )}

      {loading ? (
        <ListSkeleton rows={3} />
      ) : !value || totals?.events === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={Brain}
            title={`最近 ${days} 天还没有记忆使用记录`}
            hint="对话里触发检索、写入或自动提炼后，这里会汇总命中率与会话明细。"
          />
        </div>
      ) : (
        <>
          <div className="oc-surface-card overflow-hidden rounded-xl">
            <dl className="grid grid-cols-2 gap-px bg-border/80 sm:grid-cols-4">
              {[
                { label: "涉及会话", value: String(totals?.sessions ?? 0) },
                { label: "记忆事件", value: String(totals?.events ?? 0) },
                { label: "检索命中率", value: hitRate },
                { label: "时效性提醒", value: String(totals?.freshnessGaps ?? 0) },
              ].map((s) => (
                <div key={s.label} className="flex flex-col gap-1 bg-surface px-3.5 py-3">
                  <dt className="text-caption text-faint">{s.label}</dt>
                  <dd className="text-title font-semibold tabular-nums tracking-tight text-fg">
                    {s.value}
                  </dd>
                </div>
              ))}
            </dl>
          </div>

          {value.byOperation.length > 0 && (
            <div className="flex flex-col gap-2">
              <SectionHeading title="按操作类型" count={value.byOperation.length} />
              <ListGroup>
                {value.byOperation.map((op) => (
                  <ListRow
                    key={`${op.operation}:${op.memoryType}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="text-body font-medium text-fg">
                        {OPERATION_LABELS[op.operation] ?? op.operation}
                      </div>
                      <MetaLine className="mt-0.5">
                        <span className="tabular-nums">{op.sessions} 个会话</span>
                        {op.hits + op.noMatch > 0 && (
                          <span className="tabular-nums">
                            命中 {op.hits} / 未命中 {op.noMatch}
                          </span>
                        )}
                      </MetaLine>
                    </div>
                    <div className="flex items-center gap-2 text-caption tabular-nums text-muted">
                      <Badge tone="neutral" size="sm" className="oc-badge-craft">
                        {op.events} 次
                      </Badge>
                      {developerMode && (
                        <>
                          <span>p50 {op.p50Ms}ms</span>
                          <span className="text-faint">p95 {op.p95Ms}ms</span>
                        </>
                      )}
                    </div>
                  </ListRow>
                ))}
              </ListGroup>
            </div>
          )}

          {value.recentSessions.length > 0 && (
            <div className="flex flex-col gap-2">
              <SectionHeading title="最近涉及记忆的会话" count={value.recentSessions.length} />
              <ListGroup>
                {value.recentSessions.map((s) => (
                  <ListRow
                    key={s.sessionKey}
                    className="flex items-center justify-between gap-3 px-4 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-body font-medium text-fg">
                        {s.title || "未命名会话"}
                      </div>
                      <MetaLine className="mt-0.5">
                        <span className="tabular-nums">检索 {s.searches}</span>
                        <span className="tabular-nums">写入 {s.writes}</span>
                        {s.freshnessGaps > 0 && (
                          <span className="text-warning tabular-nums">
                            时效性提醒 {s.freshnessGaps}
                          </span>
                        )}
                        <TimeAgo value={s.lastAt} className="text-meta text-faint" />
                      </MetaLine>
                    </div>
                    <Badge tone="neutral" size="sm" className="oc-badge-craft shrink-0 tabular-nums">
                      {s.events} 次
                    </Badge>
                  </ListRow>
                ))}
              </ListGroup>
            </div>
          )}
        </>
      )}

      {effectiveDiagnostics && (
        <div className="flex flex-col gap-2 border-t border-border/80 pt-4">
          <SectionHeading
            title="高级诊断"
            hint="查看专家当前读取的记忆索引与上下文策略。"
          />
          {indexText && (
            <Disclosure
              label="专家看到的记忆索引（只读）"
              srLabel="记忆索引原文"
              text={indexText}
            />
          )}
          <MemoryContextDisclosure auth={auth} agentId={agentId} />
        </div>
      )}
    </div>
  );
}
