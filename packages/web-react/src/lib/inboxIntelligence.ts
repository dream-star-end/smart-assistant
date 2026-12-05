import type { InboxMessage } from "./types";

export type InboxSeverityKind =
  | "critical"
  | "warning"
  | "change"
  | "success"
  | "notice"
  | "promo"
  | "info";

export type InboxFilterKind = "all" | "unread" | "critical" | "warning" | "system";

export type InboxDateBucketKey = "today" | "yesterday" | "earlier";

export type InboxInlineSegment = {
  text: string;
  mono?: boolean;
};

export type InboxMetricHighlight = {
  kind: "disk_usage";
  percent: number;
  threshold?: number;
  deltaText?: string;
  mountPath?: string;
  hostName?: string;
  hostUuid?: string;
  hint?: string;
};

export type InboxKvEntry = {
  label: string;
  value: string;
  copyValue?: string;
  mono?: boolean;
  tone?: "default" | "danger" | "warning" | "success" | "info";
};

export type InboxDiagItem = {
  label: string;
  value: string;
  sub?: string;
  tone?: "default" | "danger" | "warning" | "info";
};

export type InboxDiffPreview = {
  title?: string;
  lines: Array<{ kind: "del" | "add" | "ctx"; text: string }>;
};

export type InboxCommandBlock = {
  label: string;
  commands: string[];
};

export type ParsedInboxMessage = {
  severity: InboxSeverityKind;
  categoryTag: string;
  secondaryTag?: string;
  displayTitle: string;
  summaryText: string;
  summarySegments: InboxInlineSegment[];
  cleanBodyMd: string;
  hasImage: boolean;
  hasChart: boolean;
  appealStrikeId: string | null;
  sourceLabel?: string;
  metric?: InboxMetricHighlight;
  kvEntries: InboxKvEntry[];
  diagItems: InboxDiagItem[];
  diffPreview?: InboxDiffPreview;
  commandBlocks: InboxCommandBlock[];
  hasStructuredView: boolean;
  clusterKey: string;
};

export type InboxTimelineEntry = {
  id: string;
  createdAt: string;
  read: boolean;
  label: string;
  highlightValue?: string;
  message: InboxMessage;
};

export type InboxGroup = {
  id: string;
  lead: InboxMessage;
  items: InboxMessage[];
  totalCount: number;
  unreadCount: number;
  unreadIds: string[];
  allRead: boolean;
  latestAt: string;
  severity: InboxSeverityKind;
  parsed: ParsedInboxMessage;
  timeline: InboxTimelineEntry[];
};

export type InboxDateBucket = {
  key: InboxDateBucketKey;
  label: "今天" | "昨天" | "更早";
  groups: InboxGroup[];
  unreadGroupCount: number;
  totalGroupCount: number;
};

const UUID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const UNIT_RE = /\b([A-Za-z0-9@._-]+\.(?:service|timer|socket))\b/i;

const SEVERITY_PRIORITY: Record<InboxSeverityKind, number> = {
  critical: 6,
  warning: 5,
  change: 4,
  notice: 3,
  promo: 2,
  success: 1,
  info: 0,
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function startOfLocalDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function localDayKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "invalid";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function truncateUuid(uuid: string): string {
  if (uuid.length <= 16) return uuid;
  return `${uuid.slice(0, 8)}…${uuid.slice(-6)}`;
}

function formatJsonValue(v: unknown): string {
  if (v === undefined) return "undefined";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean" || v === null) return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/**
 * 剥掉正文里的 HTML 注释（含 `<!-- ob:xxx -->` 防重发 marker 与 `<!-- oc-appeal:123 -->`）。
 */
export function stripHtmlComments(md: string): string {
  return (md || "").replace(/<!--[\s\S]*?-->/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 把 Markdown 正文压成纯文本摘要（列表预览用）。剥离标题/强调/列表/引用标记、
 * 图片与链接语法、行内代码与代码围栏、以及 HTML 注释，折叠空白后截断到 max 字。
 */
export function stripMarkdownSummary(md: string, max = 120): string {
  const text = (md || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^[ \t]*#{1,6}[ \t]*/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*([-*+]|\d+\.)[ \t]+/gm, "")
    .replace(/[*_~]/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 绝对时间（title 悬浮与详情时间用）：YYYY-MM-DD HH:mm。 */
export function fmtInboxAbsTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 钟表时间（时间线条目用）：HH:mm。 */
export function fmtInboxClockTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 相对时间：刚刚 / x 分钟前 / 今天 HH:mm / 昨天 HH:mm / 更早 YYYY-MM-DD HH:mm。
 */
export function fmtInboxRelativeTime(iso: string, now?: Date): string {
  const d = new Date(iso);
  const t = d.getTime();
  if (Number.isNaN(t)) return "";
  const ref = now ?? new Date();
  const diffMin = Math.floor((ref.getTime() - t) / 60000);
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const dayDiff = Math.round((startOfLocalDay(ref) - startOfLocalDay(d)) / 86400000);
  if (dayDiff <= 0) return `今天 ${hm}`;
  if (dayDiff === 1) return `昨天 ${hm}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
}

function extractShellCommandsFromBody(body: string): string[] {
  const commands: string[] = [];
  const seen = new Set<string>();
  const pushCmd = (cmd: string) => {
    const clean = cmd.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    commands.push(clean);
  };

  // Fenced shell code blocks
  const fenceRe = /```(?:bash|sh|shell|zsh)?\s*\n([\s\S]*?)```/gi;
  let fm: RegExpExecArray | null;
  while ((fm = fenceRe.exec(body)) !== null) {
    const langTag = fm[0].slice(3).split(/\s/)[0]?.toLowerCase() ?? "";
    if (langTag === "chart" || langTag === "mermaid" || langTag === "json" || langTag === "diff") {
      continue;
    }
    for (const line of (fm[1] ?? "").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (/^(?:sudo\s+)?(?:systemctl|journalctl|docker|df|du|psql|curl|tail|ls|cat|top|free)\b/.test(trimmed)) {
        pushCmd(trimmed);
      }
    }
  }

  // Inline systemctl / journalctl / docker commands
  const inlineCmdRe =
    /(?:^|[\s:：`])((?:sudo\s+)?(?:journalctl|systemctl|docker\s+system\s+df|df\s+-h)[^\n`。；;]*)/gm;
  let im: RegExpExecArray | null;
  while ((im = inlineCmdRe.exec(body)) !== null) {
    const raw = (im[1] ?? "").split("`")[0] ?? "";
    pushCmd(raw.replace(/[`'"]+$/g, ""));
  }

  return commands;
}

function isDiskAlert(title: string, body: string): boolean {
  const combined = `${title}\n${body}`;
  const hasDiskKeyword = /(?:compute_host[\s\S]{0,24}(?:磁盘|disk)|磁盘(?:告警|告急|使用率|超阈值|空间)|根分区\s*`?\/|disk[_\s]?high)/i.test(
    combined,
  );
  if (!hasDiskKeyword) return false;
  return /(\d{1,3}(?:\.\d+)?)\s*%/.test(combined);
}

function parseDiskAlert(
  message: InboxMessage,
  rawTitle: string,
  cleanBodyMd: string,
): {
  severity: InboxSeverityKind;
  categoryTag: string;
  secondaryTag: string;
  displayTitle: string;
  summaryText: string;
  summarySegments: InboxInlineSegment[];
  sourceLabel: string;
  metric: InboxMetricHighlight;
  kvEntries: InboxKvEntry[];
  commandBlocks: InboxCommandBlock[];
  clusterKey: string;
} | null {
  const combined = `${rawTitle}\n${cleanBodyMd}`;

  const pctMatch =
    /使用率\s*\*{0,2}(\d{1,3}(?:\.\d+)?)\s*%\*{0,2}/.exec(cleanBodyMd) ??
    /磁盘(?:告警|告急|使用率|已达|超阈值)?[^\d\n]{0,24}(\d{1,3}(?:\.\d+)?)\s*%/.exec(combined) ??
    /(\d{1,3}(?:\.\d+)?)\s*%/.exec(rawTitle) ??
    /(\d{1,3}(?:\.\d+)?)\s*%/.exec(cleanBodyMd);
  if (!pctMatch) return null;
  const percent = Math.min(100, Math.max(0, Number(pctMatch[1])));
  if (!Number.isFinite(percent)) return null;

  const warnMatch =
    /warn\s*=\s*(\d{1,3}(?:\.\d+)?)\s*%/i.exec(combined) ??
    /阈值\s*(?:warn\s*=\s*)?(\d{1,3}(?:\.\d+)?)\s*%/.exec(combined);
  const threshold = warnMatch ? Number(warnMatch[1]) : undefined;

  const critMatch = /critical\s*=\s*(\d{1,3}(?:\.\d+)?)\s*%/i.exec(combined);
  const criticalThreshold = critMatch ? Number(critMatch[1]) : 95;

  const hostWithIdMatch = /host\s*=\s*([^\s(（]+)\s*[（(]([^)）\s]+)[)）]/i.exec(cleanBodyMd);
  const titleHostMatch = /compute_host\s+磁盘(?:告警|告急|超阈值)?\s*[—–\-·]\s*([A-Za-z0-9._-]+)/i.exec(rawTitle);
  const nodeLabelMatch = /节点\s*`?([A-Za-z0-9._-]+)`?/.exec(cleanBodyMd);
  const hostName = hostWithIdMatch?.[1] ?? titleHostMatch?.[1] ?? nodeLabelMatch?.[1];

  const hostUuid =
    (hostWithIdMatch?.[2] && UUID_RE.test(hostWithIdMatch[2]) ? hostWithIdMatch[2] : undefined) ??
    UUID_RE.exec(combined)?.[1];

  const mountMatch =
    /(?:根分区|挂载点|挂载路径|分区)\s*`?(\/[A-Za-z0-9._/-]*)`?/.exec(cleanBodyMd) ??
    /mount\s*=\s*`?(\/[A-Za-z0-9._/-]*)`?/i.exec(cleanBodyMd) ??
    /(?:^|\s)(\/(?:var|data|home|opt|srv|tmp)?)\s+磁盘(?:使用率)?/m.exec(combined);
  const mountPath = mountMatch?.[1] ?? (/根分区/.test(combined) ? "/" : undefined);

  const hintMatch = /建议[:：]\s*([^\n]+)/.exec(cleanBodyMd);
  const hint = hintMatch
    ? stripMarkdownSummary(hintMatch[1] ?? "", 90)
    : "建议清理镜像缓存、大日志或扩容";

  const isCritical =
    /\bCRITICAL\b|磁盘告急/i.test(rawTitle) ||
    (Number.isFinite(criticalThreshold) && percent >= criticalThreshold);
  const severity: InboxSeverityKind = isCritical ? "critical" : "warning";

  const metric: InboxMetricHighlight = {
    kind: "disk_usage",
    percent,
    ...(threshold !== undefined && Number.isFinite(threshold) ? { threshold } : {}),
    ...(mountPath ? { mountPath } : {}),
    ...(hostName ? { hostName } : {}),
    ...(hostUuid ? { hostUuid } : {}),
    hint,
  };

  const kvEntries: InboxKvEntry[] = [];
  if (hostName) {
    kvEntries.push({
      label: "目标节点",
      value: hostName,
      copyValue: hostName,
      mono: true,
    });
  }
  if (hostUuid) {
    kvEntries.push({
      label: "Host UUID",
      value: truncateUuid(hostUuid),
      copyValue: hostUuid,
      mono: true,
    });
  }
  if (mountPath) {
    kvEntries.push({
      label: "挂载路径",
      value: mountPath === "/" ? "/ (根分区)" : mountPath,
      copyValue: mountPath,
      mono: true,
      tone: isCritical ? "danger" : "warning",
    });
  }

  let displayTitle = rawTitle;
  const diskTitleParts = /^compute_host\s+磁盘(告警|告急)\s*[—–-]\s*([^\s]+)\s+\d+(?:\.\d+)?%$/i.exec(
    rawTitle,
  );
  if (diskTitleParts) {
    displayTitle = `compute_host 磁盘${diskTitleParts[1]} · ${diskTitleParts[2]}`;
  } else {
    displayTitle = cleanTitleNoise(rawTitle);
  }

  const summarySegments: InboxInlineSegment[] = [];
  if (hostName) {
    summarySegments.push({ text: "节点 " }, { text: hostName, mono: true }, { text: " " });
  }
  if (mountPath) {
    summarySegments.push(
      { text: mountPath === "/" ? "根分区 " : "分区 " },
      { text: mountPath, mono: true },
      { text: ` 使用率 ${percent}%` },
    );
  } else {
    summarySegments.push({ text: `磁盘使用率 ${percent}%` });
  }
  if (threshold !== undefined && Number.isFinite(threshold)) {
    summarySegments.push({ text: `（阈值 ${threshold}%）` });
  }

  const extractedCmds = extractShellCommandsFromBody(cleanBodyMd);
  const commandBlocks: InboxCommandBlock[] =
    extractedCmds.length > 0 ? [{ label: "推荐排查命令", commands: extractedCmds }] : [];

  const threadKey = message.thread_key?.trim();
  const hostKey = (hostUuid || hostName || "host").toLowerCase();
  const clusterKey = threadKey ? `thread:${threadKey}` : `disk:${hostKey}:${mountPath ?? "/"}`;

  return {
    severity,
    categoryTag: isCritical ? "CRITICAL" : "提醒",
    secondaryTag: "磁盘容量",
    displayTitle,
    summaryText: summarySegments.map((s) => s.text).join(""),
    summarySegments,
    sourceLabel: message.source_type || "system-monitor",
    metric,
    kvEntries,
    commandBlocks,
    clusterKey,
  };
}

function inferUnitImpact(unit: string | undefined): { value: string; sub: string } {
  if (!unit) return { value: "看护守护进程", sub: "请检查服务状态与日志" };
  const lower = unit.toLowerCase();
  if (/backup|r2|pg[-_]?dump|snapshot/.test(lower)) {
    return { value: "数据备份任务", sub: "主站业务未中断" };
  }
  if (/watch|monitor|health|check/.test(lower)) {
    return { value: "看护巡检任务", sub: "自动巡检可能受影响" };
  }
  if (/gateway|master|commercial|web|nginx|caddy|postgres|redis/.test(lower)) {
    return { value: "核心线上服务", sub: "需立即确认可用性" };
  }
  return { value: "后台系统服务", sub: "systemd 守护单元" };
}

function isWatchdogAlert(title: string, body: string, sourceType?: string | null): boolean {
  const combined = `${title}\n${body}`;
  if (sourceType === "selfhost-watch") return true;
  if (/\b(?:watch_unit_failed|watchunitfailed)\b/i.test(combined)) return true;
  if (/selfhost\s*看护|看护单元/i.test(combined)) return true;
  if (UNIT_RE.test(combined) && /(?:CRITICAL|非\s*0\s*退出|异常退出|failed|crash|宕机)/i.test(combined)) {
    return true;
  }
  return false;
}

function parseWatchdogAlert(
  message: InboxMessage,
  rawTitle: string,
  cleanBodyMd: string,
): {
  severity: InboxSeverityKind;
  categoryTag: string;
  secondaryTag: string;
  displayTitle: string;
  summaryText: string;
  summarySegments: InboxInlineSegment[];
  sourceLabel: string;
  kvEntries: InboxKvEntry[];
  diagItems: InboxDiagItem[];
  commandBlocks: InboxCommandBlock[];
  clusterKey: string;
} {
  const combined = `${rawTitle}\n${cleanBodyMd}`;
  const unit = UNIT_RE.exec(combined)?.[1];
  const eventMatch =
    /\b(watch_unit_failed|watchunitfailed)\b/i.exec(combined) ??
    /\[selfhost\s*看护\]\s*(?:CRITICAL|WARNING|INFO)\s+([a-z0-9_-]+)/i.exec(rawTitle);
  const eventType = eventMatch?.[1] ?? (unit ? "watch_unit_failed" : "watchdog_alert");

  const hostMatch = /^[-*]\s*host:\s*([^\n]+)/im.exec(cleanBodyMd) ?? /\bhost\s*=\s*([^\s,，)]+)/i.exec(cleanBodyMd);
  const liveMatch = /^[-*]\s*live:\s*([^\n]+)/im.exec(cleanBodyMd);
  const host = hostMatch?.[1]?.trim();
  const live = liveMatch?.[1]?.trim();

  const isCritical =
    /\b(?:CRITICAL|watch_unit_failed|watchunitfailed|crash|failed)\b|非\s*0\s*退出|异常退出|宕机/i.test(
      combined,
    );
  const severity: InboxSeverityKind = isCritical ? "critical" : "warning";

  const diagItems: InboxDiagItem[] = [];
  if (unit) {
    diagItems.push({
      label: "异常服务单元",
      value: unit,
      sub: unit.endsWith(".timer") ? "systemd timer" : "systemd service",
      tone: isCritical ? "danger" : "warning",
    });
  }
  diagItems.push({
    label: "事件类型",
    value: eventType,
    sub: /非\s*0\s*退出/.test(combined) ? "退出状态非 0" : isCritical ? "严重异常触发" : "看护状态变更",
    tone: isCritical ? "danger" : "warning",
  });
  const impact = inferUnitImpact(unit);
  diagItems.push({
    label: "影响范围",
    value: impact.value,
    sub: impact.sub,
    tone: "info",
  });

  const kvEntries: InboxKvEntry[] = [];
  if (host) {
    kvEntries.push({ label: "目标主机", value: host, copyValue: host, mono: true });
  }
  if (live) {
    kvEntries.push({ label: "运行版本", value: live, copyValue: live, mono: true });
  }

  const extractedCmds = extractShellCommandsFromBody(cleanBodyMd);
  const commands: string[] = [];
  const cmdSeen = new Set<string>();
  const addCmd = (cmd: string) => {
    const trimmed = cmd.trim();
    if (!trimmed || cmdSeen.has(trimmed)) return;
    cmdSeen.add(trimmed);
    commands.push(trimmed);
  };
  if (unit?.endsWith(".service")) {
    addCmd(`systemctl status ${unit} --no-pager`);
    const existingJournal = extractedCmds.find((c) => c.startsWith("journalctl"));
    addCmd(existingJournal ?? `journalctl -u ${unit} -n 40 --no-pager`);
  }
  for (const c of extractedCmds) addCmd(c);

  const commandBlocks: InboxCommandBlock[] =
    commands.length > 0 ? [{ label: "推荐排查命令", commands }] : [];

  let displayTitle = cleanTitleNoise(rawTitle);
  const watchPrefixRe = /^\[selfhost\s*看护\]\s*(?:CRITICAL|WARNING|INFO)\s+([a-z0-9_-]+)$/i;
  if (watchPrefixRe.test(rawTitle)) {
    displayTitle = unit
      ? `selfhost 看护 · ${unit} 异常退出`
      : `selfhost 看护 · ${eventType}`;
  } else if (/^\[selfhost\s*看护\]\s*(?:CRITICAL|WARNING)\s+/i.test(rawTitle)) {
    displayTitle = rawTitle.replace(/^\[selfhost\s*看护\]\s*(?:CRITICAL|WARNING)\s+/i, "selfhost 看护 · ");
  }

  let summarySegments: InboxInlineSegment[];
  if (unit) {
    summarySegments = [
      { text: "单元 " },
      { text: unit, mono: true },
      { text: /非\s*0\s*退出/.test(combined) ? ` 非 0 退出（${eventType}）` : ` 异常（${eventType}）` },
    ];
  } else {
    const fallback = stripMarkdownSummary(cleanBodyMd);
    summarySegments = fallback ? [{ text: fallback }] : [];
  }

  const threadKey = message.thread_key?.trim();
  const clusterKey = threadKey
    ? `thread:${threadKey}`
    : `watch:${(unit || eventType).toLowerCase()}`;

  return {
    severity,
    categoryTag: isCritical ? "CRITICAL" : "提醒",
    secondaryTag: "看护巡检",
    displayTitle,
    summaryText: summarySegments.map((s) => s.text).join(""),
    summarySegments,
    sourceLabel: message.source_type || "systemd-watchdog",
    kvEntries,
    diagItems,
    commandBlocks,
    clusterKey,
  };
}

function isConfigChangeMessage(title: string, body: string): boolean {
  const combined = `${title}\n${body}`;
  return /(?:模型定价改动|定价改动|配置变更|套餐被修改|pricing_changed|before\s*=\s*\{[\s\S]*?\}\s*(?:→|->)\s*after\s*=\s*\{|visibility\s*[:：]\s*\S+\s*(?:→|->)|admin\s*#\d+\s*修改)/i.test(
    combined,
  );
}

function extractDiffPreview(
  cleanBodyMd: string,
): { diff?: InboxDiffPreview; firstChangeSummary?: string } {
  // 1) before={...} → after={...}
  const jsonDiffMatch = /before\s*=\s*(\{[\s\S]*?\})\s*(?:→|->)\s*after\s*=\s*(\{[\s\S]*?\})/i.exec(
    cleanBodyMd,
  );
  if (jsonDiffMatch) {
    try {
      const beforeObj = JSON.parse(jsonDiffMatch[1]!) as Record<string, unknown>;
      const afterObj = JSON.parse(jsonDiffMatch[2]!) as Record<string, unknown>;
      if (
        beforeObj &&
        afterObj &&
        typeof beforeObj === "object" &&
        typeof afterObj === "object" &&
        !Array.isArray(beforeObj) &&
        !Array.isArray(afterObj)
      ) {
        const keys = Array.from(new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]));
        const lines: InboxDiffPreview["lines"] = [];
        const changedSummaries: string[] = [];
        const ctxLines: InboxDiffPreview["lines"] = [];

        for (const k of keys) {
          const bv = beforeObj[k];
          const av = afterObj[k];
          if (JSON.stringify(bv) !== JSON.stringify(av)) {
            if (bv !== undefined) {
              lines.push({ kind: "del", text: `${k}: ${formatJsonValue(bv)}` });
            }
            if (av !== undefined) {
              lines.push({ kind: "add", text: `${k}: ${formatJsonValue(av)}` });
            }
            changedSummaries.push(
              `${k}: ${typeof bv === "string" ? bv : formatJsonValue(bv)} → ${typeof av === "string" ? av : formatJsonValue(av)}`,
            );
          } else {
            ctxLines.push({ kind: "ctx", text: `${k}: ${formatJsonValue(av)}` });
          }
        }

        if (lines.length > 0) {
          for (const ctx of ctxLines.slice(0, 2)) {
            lines.push(ctx);
          }
          return {
            diff: { title: "配置变更 Diff", lines },
            firstChangeSummary: changedSummaries.slice(0, 2).join("，"),
          };
        }
      }
    } catch {
      // Fall through to arrow / fenced diff parsing
    }
  }

  // 2) Fenced ```diff block
  const diffFence = /```diff\s*\n([\s\S]*?)```/i.exec(cleanBodyMd);
  if (diffFence) {
    const lines: InboxDiffPreview["lines"] = [];
    for (const rawLine of (diffFence[1] ?? "").split("\n")) {
      if (!rawLine.trim()) continue;
      if (rawLine.startsWith("-") && !rawLine.startsWith("---")) {
        lines.push({ kind: "del", text: rawLine.slice(1).trim() });
      } else if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
        lines.push({ kind: "add", text: rawLine.slice(1).trim() });
      } else {
        lines.push({ kind: "ctx", text: rawLine.trim() });
      }
    }
    if (lines.length > 0) {
      return { diff: { title: "配置变更 Diff", lines } };
    }
  }

  // 3) Inline key: old -> new (e.g., visibility: admin -> all)
  const arrowRe =
    /([A-Za-z0-9_.-]+)\s*[:：]\s*["']?([^"'\s,，;；→]+?)["']?\s*(?:→|->)\s*["']?([^"'\s,，;；。]+)["']?/g;
  const lines: InboxDiffPreview["lines"] = [];
  const changedSummaries: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = arrowRe.exec(cleanBodyMd)) !== null) {
    const k = m[1]!;
    const oldVal = m[2]!;
    const newVal = m[3]!;
    lines.push({ kind: "del", text: `${k}: ${oldVal}` });
    lines.push({ kind: "add", text: `${k}: ${newVal}` });
    changedSummaries.push(`${k}: ${oldVal} → ${newVal}`);
  }
  if (lines.length > 0) {
    return {
      diff: { title: "配置变更 Diff", lines },
      firstChangeSummary: changedSummaries.slice(0, 2).join("，"),
    };
  }

  return {};
}

function parseConfigChange(
  message: InboxMessage,
  rawTitle: string,
  cleanBodyMd: string,
): {
  severity: InboxSeverityKind;
  categoryTag: string;
  secondaryTag?: string;
  displayTitle: string;
  summaryText: string;
  summarySegments: InboxInlineSegment[];
  sourceLabel: string;
  kvEntries: InboxKvEntry[];
  diffPreview?: InboxDiffPreview;
  clusterKey: string;
} {
  const actorMatch = /(?:admin\s*#(\d+)|管理员\s*#?(\d+))/i.exec(cleanBodyMd);
  const actorId = actorMatch?.[1] ?? actorMatch?.[2];

  const modelMatch =
    /修改了\s*`([^`]+)`\s*的/.exec(cleanBodyMd) ??
    /模型定价改动\s*[·—–-]\s*([^\s]+)/.exec(rawTitle) ??
    /model(?:_id)?\s*[:=：]\s*`?([A-Za-z0-9._/-]+)`?/i.exec(cleanBodyMd);
  const modelId = modelMatch?.[1]?.trim();

  const { diff, firstChangeSummary } = extractDiffPreview(cleanBodyMd);

  const kvEntries: InboxKvEntry[] = [];
  if (modelId) {
    kvEntries.push({ label: "目标模型", value: modelId, copyValue: modelId, mono: true });
  }
  if (actorId) {
    kvEntries.push({ label: "操作管理员", value: `admin #${actorId}`, mono: true, tone: "info" });
  }

  let displayTitle = cleanTitleNoise(rawTitle);
  if (displayTitle === "模型定价改动" && modelId) {
    displayTitle = `模型定价改动 · ${modelId}`;
  }

  let summarySegments: InboxInlineSegment[];
  if (firstChangeSummary) {
    summarySegments = [];
    if (actorId) {
      summarySegments.push({ text: `admin #${actorId} · ` });
    }
    if (modelId && !displayTitle.includes(modelId)) {
      summarySegments.push({ text: modelId, mono: true }, { text: " · " });
    }
    summarySegments.push({ text: firstChangeSummary, mono: true });
  } else {
    const plain = stripMarkdownSummary(cleanBodyMd);
    summarySegments = plain ? [{ text: plain }] : [];
  }

  const threadKey = message.thread_key?.trim();
  const clusterKey = threadKey ? `thread:${threadKey}` : `msg:${message.id}`;

  return {
    severity: "change",
    categoryTag: "配置变更",
    secondaryTag: /定价/.test(rawTitle) ? "模型定价" : undefined,
    displayTitle,
    summaryText: summarySegments.map((s) => s.text).join(""),
    summarySegments,
    sourceLabel: message.source_type || "admin-audit",
    kvEntries,
    ...(diff ? { diffPreview: diff } : {}),
    clusterKey,
  };
}

function cleanTitleNoise(rawTitle: string): string {
  let title = rawTitle.trim();
  // Strip noisy trailing UUID in parentheses, e.g. "Node alert (592e72d4-....)"
  title = title.replace(/\s*[（(][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[)）]\s*$/i, "");
  // Clean `[scope] CRITICAL rest` prefix into `scope · rest`
  const bracketCrit = /^\[([^\]]+)\]\s*(?:CRITICAL|FATAL)\s+(.+)$/i.exec(title);
  if (bracketCrit) {
    title = `${bracketCrit[1]!.trim()} · ${bracketCrit[2]!.trim()}`;
  }
  return title;
}

function classifyGeneralSeverity(
  message: InboxMessage,
  rawTitle: string,
  cleanBodyMd: string,
): { severity: InboxSeverityKind; categoryTag: string; secondaryTag?: string } {
  const combined = `${rawTitle}\n${cleanBodyMd}`;

  // Avoid false positive on "0 failed" / "failed: 0" / "无失败"
  const sanitizedForFailureCheck = combined.replace(/\b0\s+failed\b|\bfailed\s*[:=]\s*0\b/gi, "");
  if (
    /\b(?:CRITICAL|watch_unit_failed|watchunitfailed|crash(?:ed)?|failed)\b|非\s*0\s*退出|宕机|异常退出|严重故障/i.test(
      sanitizedForFailureCheck,
    )
  ) {
    return { severity: "critical", categoryTag: "CRITICAL" };
  }

  if (
    /(?:发布完成|恢复正常|巡检正常|巡检日报\s*[·—–-]\s*全部正常|全部正常|健康检查通过|切流[\s\S]{0,12}通过)/.test(
      combined,
    )
  ) {
    const tag = /巡检|日报/.test(rawTitle)
      ? "巡检日报"
      : /发布/.test(rawTitle)
        ? "发布通知"
        : "系统公告";
    return { severity: "success", categoryTag: tag };
  }

  switch (message.level) {
    case "warning":
      return { severity: "warning", categoryTag: "提醒" };
    case "notice":
      return { severity: "notice", categoryTag: "公告" };
    case "promo":
      return { severity: "promo", categoryTag: "活动" };
    default:
      return { severity: "info", categoryTag: "通知" };
  }
}

function normalizeAlertSignature(title: string): string {
  return title
    .toLowerCase()
    .replace(UUID_RE, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?)?\b/gi, "<ts>")
    .replace(/\b\d+(?:\.\d+)?%\b/g, "<pct>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 解析单条站内信，提取语义严重级别、结构化指标/诊断/Diff/命令块与聚类键。
 * 对普通公告与富 Markdown 消息保持优雅降级，不破坏原标题与摘要。
 */
export function parseInboxMessage(message: InboxMessage): ParsedInboxMessage {
  const rawTitle = (message.title || "").trim();
  const rawBody = message.body_md || "";
  const cleanBodyMd = stripHtmlComments(rawBody);
  const hasImage = /!\[[^\]]*\]\([^)]*\)|\/api\/inbox-assets\//i.test(rawBody);
  const hasChart = /```(?:chart|mermaid)\b/i.test(rawBody);
  const appealStrikeId = /<!--\s*oc-appeal:(\d+)\s*-->/.exec(rawBody)?.[1] ?? null;

  // 1) Disk usage alerts
  if (isDiskAlert(rawTitle, cleanBodyMd)) {
    const disk = parseDiskAlert(message, rawTitle, cleanBodyMd);
    if (disk) {
      return {
        severity: disk.severity,
        categoryTag: disk.categoryTag,
        secondaryTag: disk.secondaryTag,
        displayTitle: disk.displayTitle,
        summaryText: disk.summaryText,
        summarySegments: disk.summarySegments,
        cleanBodyMd,
        hasImage,
        hasChart,
        appealStrikeId,
        sourceLabel: disk.sourceLabel,
        metric: disk.metric,
        kvEntries: disk.kvEntries,
        diagItems: [],
        commandBlocks: disk.commandBlocks,
        hasStructuredView: true,
        clusterKey: disk.clusterKey,
      };
    }
  }

  // 2) Watchdog / systemd unit alerts
  if (isWatchdogAlert(rawTitle, cleanBodyMd, message.source_type)) {
    const watch = parseWatchdogAlert(message, rawTitle, cleanBodyMd);
    return {
      severity: watch.severity,
      categoryTag: watch.categoryTag,
      secondaryTag: watch.secondaryTag,
      displayTitle: watch.displayTitle,
      summaryText: watch.summaryText,
      summarySegments: watch.summarySegments,
      cleanBodyMd,
      hasImage,
      hasChart,
      appealStrikeId,
      sourceLabel: watch.sourceLabel,
      kvEntries: watch.kvEntries,
      diagItems: watch.diagItems,
      commandBlocks: watch.commandBlocks,
      hasStructuredView:
        watch.diagItems.length > 0 ||
        watch.kvEntries.length > 0 ||
        watch.commandBlocks.length > 0,
      clusterKey: watch.clusterKey,
    };
  }

  // 3) Model pricing / config change audit
  if (isConfigChangeMessage(rawTitle, cleanBodyMd)) {
    const cfg = parseConfigChange(message, rawTitle, cleanBodyMd);
    return {
      severity: cfg.severity,
      categoryTag: cfg.categoryTag,
      ...(cfg.secondaryTag ? { secondaryTag: cfg.secondaryTag } : {}),
      displayTitle: cfg.displayTitle,
      summaryText: cfg.summaryText,
      summarySegments: cfg.summarySegments,
      cleanBodyMd,
      hasImage,
      hasChart,
      appealStrikeId,
      sourceLabel: cfg.sourceLabel,
      kvEntries: cfg.kvEntries,
      diagItems: [],
      ...(cfg.diffPreview ? { diffPreview: cfg.diffPreview } : {}),
      commandBlocks: [],
      hasStructuredView: cfg.kvEntries.length > 0 || Boolean(cfg.diffPreview),
      clusterKey: cfg.clusterKey,
    };
  }

  // 4) General / ordinary messages (graceful fallback)
  const { severity, categoryTag, secondaryTag } = classifyGeneralSeverity(
    message,
    rawTitle,
    cleanBodyMd,
  );
  const displayTitle = cleanTitleNoise(rawTitle);
  const summaryText = stripMarkdownSummary(rawBody);
  const summarySegments: InboxInlineSegment[] = summaryText ? [{ text: summaryText }] : [];

  const commandBlocks: InboxCommandBlock[] = [];
  if (severity === "critical" || severity === "warning") {
    const cmds = extractShellCommandsFromBody(cleanBodyMd);
    if (cmds.length > 0) {
      commandBlocks.push({ label: "推荐排查命令", commands: cmds });
    }
  }

  const threadKey = message.thread_key?.trim();
  let clusterKey: string;
  if (threadKey) {
    clusterKey = `thread:${threadKey}`;
  } else if (
    (severity === "critical" || severity === "warning") &&
    (/^\[[^\]]+\]/.test(rawTitle) ||
      message.source_type === "admin_alert" ||
      message.source_type === "selfhost-watch")
  ) {
    clusterKey = `alert:${normalizeAlertSignature(rawTitle)}`;
  } else {
    clusterKey = `msg:${message.id}`;
  }

  return {
    severity,
    categoryTag,
    ...(secondaryTag ? { secondaryTag } : {}),
    displayTitle,
    summaryText,
    summarySegments,
    cleanBodyMd,
    hasImage,
    hasChart,
    appealStrikeId,
    ...(message.source_type ? { sourceLabel: message.source_type } : {}),
    kvEntries: [],
    diagItems: [],
    commandBlocks,
    hasStructuredView: commandBlocks.length > 0,
    clusterKey,
  };
}

function buildTimeline(
  sortedItems: Array<{ message: InboxMessage; parsed: ParsedInboxMessage }>,
): InboxTimelineEntry[] {
  const total = sortedItems.length;
  return sortedItems.map(({ message, parsed }, idx) => {
    const isOldest = idx === total - 1;
    const prevOlder = idx + 1 < total ? sortedItems[idx + 1] : undefined;

    if (parsed.metric?.kind === "disk_usage") {
      const pct = parsed.metric.percent;
      const threshold = parsed.metric.threshold;
      const mountDesc = parsed.metric.mountPath === "/" || !parsed.metric.mountPath
        ? "根分区"
        : `分区 ${parsed.metric.mountPath}`;
      let label: string;
      if (prevOlder?.parsed.metric?.kind === "disk_usage") {
        const prevPct = prevOlder.parsed.metric.percent;
        if (pct > prevPct) {
          label = `${mountDesc}使用率升至 ${pct}%${threshold !== undefined ? `（超过阈值 ${threshold}%）` : ""}`;
        } else if (pct < prevPct) {
          label = `${mountDesc}使用率回落至 ${pct}%`;
        } else {
          label = `${mountDesc}使用率 ${pct}%（持续触发）`;
        }
      } else if (isOldest && total > 1) {
        label = `${mountDesc}使用率 ${pct}%（首次触达阈值）`;
      } else {
        label = `${mountDesc}使用率 ${pct}%${threshold !== undefined ? `（阈值 ${threshold}%）` : ""}`;
      }
      return {
        id: message.id,
        createdAt: message.created_at,
        read: message.read,
        label,
        highlightValue: `${pct}%`,
        message,
      };
    }

    return {
      id: message.id,
      createdAt: message.created_at,
      read: message.read,
      label: parsed.summaryText || parsed.displayTitle,
      ...(parsed.severity === "critical" ? { highlightValue: "CRITICAL" } : {}),
      message,
    };
  });
}

function formatDiskDelta(latestPct: number, earliestPct: number): string {
  const diff = Math.round((latestPct - earliestPct) * 10) / 10;
  if (diff > 0) return `↑ +${diff}%`;
  if (diff < 0) return `↓ ${diff}%`;
  return "→ 持平";
}

function buildGroup(
  entries: Array<{ message: InboxMessage; parsed: ParsedInboxMessage; originalIndex: number }>,
): InboxGroup {
  const sorted = [...entries].sort((a, b) => {
    const ta = Date.parse(a.message.created_at);
    const tb = Date.parse(b.message.created_at);
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && tb !== ta) {
      return tb - ta;
    }
    return a.originalIndex - b.originalIndex;
  });

  const leadEntry = sorted[0]!;
  const items = sorted.map((e) => e.message);
  const unreadIds = items.filter((m) => !m.read).map((m) => m.id);
  const unreadCount = unreadIds.length;

  let groupSeverity = leadEntry.parsed.severity;
  for (const e of sorted) {
    if (SEVERITY_PRIORITY[e.parsed.severity] > SEVERITY_PRIORITY[groupSeverity]) {
      groupSeverity = e.parsed.severity;
    }
  }

  let leadParsed = leadEntry.parsed;
  if (sorted.length > 1 && leadParsed.metric?.kind === "disk_usage") {
    const oldestEntry = sorted[sorted.length - 1]!;
    if (oldestEntry.parsed.metric?.kind === "disk_usage") {
      leadParsed = {
        ...leadParsed,
        metric: {
          ...leadParsed.metric,
          deltaText: formatDiskDelta(leadParsed.metric.percent, oldestEntry.parsed.metric.percent),
        },
      };
    }
  }

  const timeline = buildTimeline(sorted);

  return {
    id: leadEntry.message.id,
    lead: leadEntry.message,
    items,
    totalCount: items.length,
    unreadCount,
    unreadIds,
    allRead: unreadCount === 0,
    latestAt: leadEntry.message.created_at,
    severity: groupSeverity,
    parsed: leadParsed,
    timeline,
  };
}

/**
 * 将站内信列表按智能聚合开关分组：
 * - `smartMerge === false` 时每条消息单独成组，`mergedCount = 0`。
 * - `smartMerge === true` 时：有非空 `thread_key` 的消息跨自然日按 `thread:<thread_key>`
 *   合并为同一叠卡；其余消息按同自然日 + `clusterKey` 合并，并计算磁盘使用率变化 `deltaText`。
 */
export function groupInboxMessages(
  messages: InboxMessage[],
  smartMerge: boolean,
): { groups: InboxGroup[]; mergedCount: number } {
  if (messages.length === 0) {
    return { groups: [], mergedCount: 0 };
  }

  if (!smartMerge) {
    const groups = messages.map((message, idx) =>
      buildGroup([{ message, parsed: parseInboxMessage(message), originalIndex: idx }]),
    );
    return { groups, mergedCount: 0 };
  }

  const bucketMap = new Map<
    string,
    Array<{ message: InboxMessage; parsed: ParsedInboxMessage; originalIndex: number }>
  >();
  const bucketOrder: string[] = [];

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    const parsed = parseInboxMessage(message);
    const threadKey = message.thread_key?.trim();
    const key = threadKey
      ? `thread:${threadKey}`
      : `${localDayKey(message.created_at)}::${parsed.clusterKey}`;
    let list = bucketMap.get(key);
    if (!list) {
      list = [];
      bucketMap.set(key, list);
      bucketOrder.push(key);
    }
    list.push({ message, parsed, originalIndex: i });
  }

  const groups = bucketOrder.map((key) => buildGroup(bucketMap.get(key)!));
  return {
    groups,
    mergedCount: messages.length - groups.length,
  };
}

/**
 * 按筛选标签与空格多词 AND 搜索词过滤消息组。
 */
export function matchesInboxFilter(
  group: InboxGroup,
  filter: InboxFilterKind,
  searchQuery: string,
): boolean {
  switch (filter) {
    case "all":
      break;
    case "unread":
      if (group.unreadCount <= 0) return false;
      break;
    case "critical":
      if (group.severity !== "critical") return false;
      break;
    case "warning":
      if (group.severity !== "warning") return false;
      break;
    case "system":
      if (group.severity === "critical" || group.severity === "warning") return false;
      break;
  }

  const q = searchQuery.trim().toLowerCase();
  if (!q) return true;
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;

  const parts: string[] = [
    group.parsed.displayTitle,
    group.parsed.summaryText,
    group.parsed.categoryTag,
    group.parsed.secondaryTag ?? "",
    group.parsed.sourceLabel ?? "",
  ];
  for (const item of group.items) {
    parts.push(item.title, stripHtmlComments(item.body_md), item.source_type ?? "");
  }
  const haystack = parts.join("\n").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/**
 * 按自然日将消息组分桶为「今天 / 昨天 / 更早」，只返回非空桶。
 */
export function bucketInboxGroupsByDate(
  groups: InboxGroup[],
  now?: Date,
): InboxDateBucket[] {
  const ref = now ?? new Date();
  const refDayStart = startOfLocalDay(ref);

  const buckets: Record<InboxDateBucketKey, InboxGroup[]> = {
    today: [],
    yesterday: [],
    earlier: [],
  };

  for (const group of groups) {
    const d = new Date(group.latestAt);
    if (Number.isNaN(d.getTime())) {
      buckets.earlier.push(group);
      continue;
    }
    const dayDiff = Math.round((refDayStart - startOfLocalDay(d)) / 86400000);
    if (dayDiff <= 0) {
      buckets.today.push(group);
    } else if (dayDiff === 1) {
      buckets.yesterday.push(group);
    } else {
      buckets.earlier.push(group);
    }
  }

  const defs: Array<{ key: InboxDateBucketKey; label: "今天" | "昨天" | "更早" }> = [
    { key: "today", label: "今天" },
    { key: "yesterday", label: "昨天" },
    { key: "earlier", label: "更早" },
  ];

  const result: InboxDateBucket[] = [];
  for (const def of defs) {
    const list = buckets[def.key];
    if (list.length === 0) continue;
    result.push({
      key: def.key,
      label: def.label,
      groups: list,
      unreadGroupCount: list.filter((g) => g.unreadCount > 0).length,
      totalGroupCount: list.length,
    });
  }
  return result;
}

/**
 * 生成清晰、可直接发给 AI 助手排查的中文提示词（不含 HTML marker）。
 */
export function buildInboxAssistantPrompt(group: InboxGroup): string {
  const { parsed, lead, totalCount, latestAt } = group;
  const lines: string[] = [
    "请帮我排查这条站内信通知：",
    `- 标题：${parsed.displayTitle || lead.title}`,
    `- 级别：${parsed.categoryTag}${parsed.secondaryTag ? ` · ${parsed.secondaryTag}` : ""}`,
  ];

  const absTime = fmtInboxAbsTime(latestAt);
  if (absTime) {
    lines.push(`- 时间：${absTime}`);
  }
  if (totalCount > 1) {
    lines.push(`- 聚合次数：共 ${totalCount} 条同类通知`);
  }
  if (parsed.sourceLabel) {
    lines.push(`- 来源：${parsed.sourceLabel}`);
  }

  if (parsed.metric?.kind === "disk_usage") {
    const m = parsed.metric;
    const metricParts = [`磁盘使用率 ${m.percent}%`];
    if (m.threshold !== undefined) metricParts.push(`阈值 ${m.threshold}%`);
    if (m.deltaText) metricParts.push(`趋势 ${m.deltaText}`);
    if (m.hostName) metricParts.push(`节点 ${m.hostName}`);
    if (m.mountPath) metricParts.push(`挂载点 ${m.mountPath}`);
    lines.push(`- 关键指标：${metricParts.join("，")}`);
  }

  if (parsed.diagItems.length > 0) {
    lines.push(
      `- 诊断信息：${parsed.diagItems.map((d) => `${d.label}=${d.value}`).join("；")}`,
    );
  }

  if (parsed.kvEntries.length > 0) {
    lines.push(
      `- 关键字段：${parsed.kvEntries.map((kv) => `${kv.label}=${kv.copyValue ?? kv.value}`).join("；")}`,
    );
  }

  const body = parsed.cleanBodyMd.trim();
  if (body) {
    const excerpt = body.length > 1200 ? `${body.slice(0, 1200)}…` : body;
    lines.push("", "原始正文：", excerpt);
  }

  lines.push("", "请分析可能根因，并给出具体的排查步骤与修复建议。");
  return lines.join("\n");
}
