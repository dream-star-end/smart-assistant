import {
  ChevronDown,
  ChevronRight,
  FileClock,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import type { AuthSession, OrgAuditEvent } from "../../lib/types";
import { cn, formatCentsYuan, formatCredits } from "../../lib/utils";
import { Alert, Avatar, Badge, Button, EmptyState, Input, Spinner } from "../ui";
import { orgErrText, orgInitials, orgRoleLabel } from "./orgShared";

export type OrgAuditCategory = "all" | "member" | "team" | "policy" | "skill" | "billing";

const AUDIT_CATEGORIES: ReadonlyArray<{ id: OrgAuditCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "member", label: "成员" },
  { id: "team", label: "团队" },
  { id: "policy", label: "策略" },
  { id: "skill", label: "能力" },
  { id: "billing", label: "账单" },
];

const ACTION_LABELS: Record<
  string,
  { label: string; tone: "neutral" | "accent" | "success" | "warning" | "danger" }
> = {
  "org.created": { label: "创建组织", tone: "success" },
  "org.settings.updated": { label: "更新组织设置", tone: "accent" },
  "org.owner.transferred": { label: "转让所有权", tone: "warning" },
  "member.invited": { label: "发送邮件邀请", tone: "accent" },
  "member.batch_invited": { label: "批量发送邀请", tone: "accent" },
  "member.invitation_revoked": { label: "撤销邮件邀请", tone: "neutral" },
  "member.joined": { label: "成员加入组织", tone: "success" },
  "member.updated": { label: "变更成员权限/配额", tone: "accent" },
  "member.removed": { label: "移除成员", tone: "danger" },
  "member.left": { label: "成员退出组织", tone: "warning" },
  "invite_link.created": { label: "创建分享邀请链接", tone: "accent" },
  "invite_link.revoked": { label: "撤销分享邀请链接", tone: "warning" },
  "team.created": { label: "新建部门团队", tone: "success" },
  "team.updated": { label: "更新团队设置", tone: "accent" },
  "team.deleted": { label: "删除部门团队", tone: "danger" },
  "team.members.updated": { label: "调整团队成员", tone: "accent" },
  "skill.installed": { label: "启用共享技能", tone: "success" },
  "skill.uninstalled": { label: "卸载共享技能", tone: "warning" },
  "billing.topup": { label: "组织钱包充值", tone: "success" },
  "billing.topup_order_created": { label: "发起组织充值", tone: "success" },
  "billing.subscribed": { label: "企业套餐订阅", tone: "success" },
  "billing.subscription_order_created": { label: "发起企业订阅", tone: "success" },
  "billing.seats_added": { label: "扩容企业席位", tone: "success" },
  "billing.seats_order_created": { label: "发起扩容加席", tone: "success" },
  "billing.org_provisioned": { label: "自助开通组织", tone: "success" },
  "billing.invoice_requested": { label: "提交发票申请", tone: "accent" },
  "invoice.profile_updated": { label: "更新发票抬头", tone: "accent" },
  "invoice.request_created": { label: "提交发票申请", tone: "accent" },
};

const TARGET_TYPE_LABELS: Record<string, string> = {
  org: "组织",
  organization: "组织",
  member: "成员",
  membership: "成员",
  team: "团队",
  invitation: "邮件邀请",
  invite_link: "邀请链接",
  skill: "共享技能",
  order: "支付订单",
  invoice: "发票申请",
  invoice_profile: "发票抬头",
  subscription: "企业订阅",
  settings: "组织设置",
  policy: "安全策略",
};

const METADATA_FIELD_LABELS: Record<string, string> = {
  name: "名称",
  org_name: "组织名称",
  team_name: "团队名称",
  slug: "短号",
  description: "简介",
  email: "邮箱",
  org_role: "组织角色",
  role: "角色",
  billing_enabled: "组织结算",
  billing_delegate: "财务委派",
  monthly_budget: "月度预算",
  monthly_org_budget: "月度组织预算",
  default_member_monthly_budget: "新成员默认月度预算",
  default_billing_enabled: "默认开启组织结算",
  low_balance_threshold: "低余额预警阈值",
  allowed_email_domains: "允许邮箱域名",
  allow_member_directory: "开放成员通讯录",
  amount_cents: "订单金额",
  credits: "积分数量",
  order_no: "订单号",
  plan_code: "套餐档位",
  seats: "席位数",
  provider: "支付渠道",
  max_uses: "使用次数上限",
  expires_at: "有效期至",
  count: "数量",
  member_count: "成员数",
  status: "状态",
  label: "备注标签",
};

function resolveTargetTypeLabel(targetType: string): string {
  return TARGET_TYPE_LABELS[targetType] ?? "关联对象";
}

function resolveActionMeta(
  action: string,
  developerMode: boolean,
): {
  label: string;
  tone: "neutral" | "accent" | "success" | "warning" | "danger";
} {
  const exact = ACTION_LABELS[action];
  if (exact) return exact;
  if (developerMode) {
    if (action.startsWith("member.") || action.startsWith("invite_link.")) {
      return { label: action, tone: "accent" };
    }
    if (action.startsWith("team.")) return { label: action, tone: "accent" };
    if (action.startsWith("skill.")) return { label: action, tone: "success" };
    if (action.startsWith("billing.") || action.startsWith("subscription.")) {
      return { label: action, tone: "success" };
    }
    if (action.startsWith("invoice.")) return { label: action, tone: "accent" };
    return { label: action, tone: "neutral" };
  }
  if (action.startsWith("member.") || action.startsWith("invite_link.")) {
    return { label: "成员与邀请变更", tone: "accent" };
  }
  if (action.startsWith("team.")) return { label: "团队架构变更", tone: "accent" };
  if (action.startsWith("skill.")) return { label: "共享能力变更", tone: "success" };
  if (action.startsWith("billing.") || action.startsWith("subscription.")) {
    return { label: "账单与套餐操作", tone: "success" };
  }
  if (action.startsWith("invoice.")) return { label: "发票相关操作", tone: "accent" };
  if (action.startsWith("org.")) return { label: "组织配置变更", tone: "accent" };
  return { label: "组织管理操作", tone: "neutral" };
}

function formatAuditTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function hasMetadataKeys(meta: Record<string, unknown> | null | undefined): boolean {
  return Boolean(meta && typeof meta === "object" && Object.keys(meta).length > 0);
}

const CREDIT_METADATA_KEYS = new Set([
  "credits",
  "monthly_budget",
  "monthly_org_budget",
  "default_member_monthly_budget",
  "low_balance_threshold",
]);

const ROLE_METADATA_KEYS = new Set(["org_role", "role"]);

function isOrgRoleValue(s: string): s is "owner" | "admin" | "member" {
  return s === "owner" || s === "admin" || s === "member";
}

function formatMetadataValue(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "无";
  if (typeof value === "boolean") return value ? "已开启" : "已关闭";
  if (Array.isArray(value)) {
    return value.length === 0 ? "无" : value.map((item) => formatMetadataValue("", item)).join("、");
  }
  if (typeof value === "object") return "已更新";
  const str = String(value);
  if (key === "amount_cents" && /^\d+$/.test(str)) return formatCentsYuan(str);
  if (CREDIT_METADATA_KEYS.has(key) && /^\d+$/.test(str)) return `${formatCredits(str)} 积分`;
  if (ROLE_METADATA_KEYS.has(key) && isOrgRoleValue(str)) return orgRoleLabel(str);
  return str;
}

function humanizeMetadataEntries(
  meta: Record<string, unknown> | null | undefined,
): Array<{ key: string; label: string; value: string }> {
  if (!meta || typeof meta !== "object") return [];
  const entries: Array<{ key: string; label: string; value: string }> = [];
  for (const [key, val] of Object.entries(meta)) {
    const label = METADATA_FIELD_LABELS[key];
    if (!label) continue;
    entries.push({ key, label, value: formatMetadataValue(key, val) });
  }
  return entries;
}

function AuditTechDetails({
  ev,
  targetSuffix,
  hasRawMeta,
  expanded,
  onToggle,
}: {
  ev: OrgAuditEvent;
  targetSuffix: string;
  hasRawMeta: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
      >
        {expanded ? (
          <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
        ) : (
          <ChevronRight size={13} strokeWidth={1.75} aria-hidden="true" />
        )}
        {expanded ? "收起技术详情" : "查看技术详情"}
      </button>

      {expanded && (
        <div
          className="oc-surface-recessed mt-2 flex flex-col gap-2 rounded-xl p-3 text-caption text-muted"
          data-testid="audit-tech-details"
        >
          <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-faint">
            <span>事件键：{ev.action}</span>
            {ev.target_type && (
              <span>
                对象标识：{ev.target_type}
                {targetSuffix}
              </span>
            )}
          </div>
          {hasRawMeta && (
            <pre className="overflow-x-auto font-mono text-caption leading-relaxed tabular-nums text-muted">
              {JSON.stringify(ev.metadata, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function AuditEventItem({
  ev,
  developerMode,
  expanded,
  onToggleExpanded,
}: {
  ev: OrgAuditEvent;
  developerMode: boolean;
  expanded: boolean;
  onToggleExpanded: (id: string) => void;
}) {
  const actorLabel = ev.actor_name?.trim() || ev.actor_email?.trim() || "系统";
  const actionMeta = resolveActionMeta(ev.action, developerMode);
  const humanFields = humanizeMetadataEntries(ev.metadata);
  const hasRawMeta = hasMetadataKeys(ev.metadata);
  const hasTechDetails = hasRawMeta || Boolean(ev.target_type) || Boolean(ev.action);
  const targetSuffix = ev.target_id ? `:${ev.target_id}` : "";

  return (
    <li className="px-4 py-3.5 transition-colors hover:bg-hover/40 sm:px-5">
      <div className="flex items-start gap-3">
        <Avatar size="sm" tone="ink" className="mt-0.5 shrink-0 text-caption font-semibold">
          {orgInitials(actorLabel)}
        </Avatar>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="truncate text-body font-semibold text-fg">{actorLabel}</span>
              {ev.actor_name && ev.actor_email && (
                <span className="truncate text-caption text-faint">{ev.actor_email}</span>
              )}
              <Badge tone={actionMeta.tone} size="sm">
                {actionMeta.label}
              </Badge>
              {ev.target_type &&
                (developerMode ? (
                  <span
                    className="rounded-md bg-hover px-1.5 py-0.5 font-mono text-caption text-muted"
                    data-testid="audit-raw-target"
                  >
                    {ev.target_type}
                    {targetSuffix}
                  </span>
                ) : (
                  <span className="rounded-md bg-hover px-1.5 py-0.5 text-caption text-muted">
                    {resolveTargetTypeLabel(ev.target_type)}
                  </span>
                ))}
            </div>

            <time
              dateTime={ev.created_at}
              className="shrink-0 font-mono text-caption tabular-nums text-faint"
            >
              {formatAuditTime(ev.created_at)}
            </time>
          </div>

          <p className="mt-1 text-body leading-relaxed text-muted">
            {ev.summary || (developerMode ? `${actionMeta.label}（${ev.action}）` : actionMeta.label)}
          </p>

          {humanFields.length > 0 && (
            <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-caption text-muted">
              {humanFields.map((item) => (
                <div key={item.key} className="inline-flex items-baseline gap-1">
                  <dt className="text-faint">{item.label}：</dt>
                  <dd className="font-medium text-fg">{item.value}</dd>
                </div>
              ))}
            </dl>
          )}

          {hasTechDetails && (
            <AuditTechDetails
              ev={ev}
              targetSuffix={targetSuffix}
              hasRawMeta={hasRawMeta}
              expanded={expanded}
              onToggle={() => onToggleExpanded(ev.id)}
            />
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * 企业级操作审计时间线（`owner` / `admin` 可见）：
 * - 支持分类胶囊筛选（全部 | 成员 | 团队 | 策略 | 能力 | 账单）与关键词防抖搜索；
 * - 接入 `useDeveloperMode()`：默认展示人话化实体类型、动作与变更摘要，
 *   原始 `target_type:target_id` 与 JSON 收进「查看技术详情」折叠区。
 */
export function AuditTab({ auth }: { auth: AuthSession }) {
  const [developerMode] = useDeveloperMode();
  const [category, setCategory] = useState<OrgAuditCategory>("all");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [events, setEvents] = useState<OrgAuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadTick triggers manual refresh
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .listOrgAuditEvents(auth, {
        limit: 50,
        category,
        ...(debouncedQuery ? { q: debouncedQuery } : {}),
      })
      .then((rows) => {
        if (alive) setEvents(rows);
      })
      .catch((e) => {
        if (alive) setErr(orgErrText(e, "加载组织审计日志失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, category, debouncedQuery, reloadTick]);

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  return (
    <div className="flex flex-col gap-4" data-testid="org-audit-tab">
      {/* 顶栏筛选与搜索面板 */}
      <section className="oc-surface-card rounded-2xl p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg" aria-hidden="true">
              <FileClock size={15} strokeWidth={1.75} />
            </span>
            <div>
              <h2 className="text-section font-semibold text-fg">安全与操作审计日志</h2>
              <p className="text-caption text-faint">
                记录组织成员变更、团队调整、邀请链接、共享能力与策略配置全链路事件
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setReloadTick((n) => n + 1)}
            disabled={loading}
            aria-label="刷新审计日志"
            className="gap-1.5 [@media(hover:none)]:min-h-11"
          >
            <RefreshCw size={13} strokeWidth={1.75} className={cn(loading && "animate-spin")} />
            刷新
          </Button>
        </div>

        <div className="mt-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          {/* 分类筛选胶囊 */}
          <div
            role="radiogroup"
            aria-label="审计日志分类"
            className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5"
          >
            {AUDIT_CATEGORIES.map((cat) => {
              const active = category === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA radiogroup pill button
                  role="radio"
                  aria-checked={active}
                  onClick={() => setCategory(cat.id)}
                  className={cn(
                    "oc-btn-tactile shrink-0 rounded-full border px-3 py-1 text-caption font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                    active
                      ? "border-primary bg-primary text-primary-fg"
                      : "border-border bg-surface text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>

          {/* 关键词搜索框 */}
          <div className="relative min-w-0 lg:w-72">
            <Search
              size={14}
              strokeWidth={1.75}
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
            />
            <Input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="搜索操作人、动作或摘要…"
              aria-label="搜索审计日志"
              inputSize="sm"
              className="pl-8 pr-8"
            />
            {searchInput && (
              <button
                type="button"
                aria-label="清空审计搜索"
                onClick={() => setSearchInput("")}
                className="absolute right-1.5 top-1/2 inline-flex -translate-y-1/2 items-center justify-center rounded p-1 text-faint hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
              >
                <X size={13} strokeWidth={2} />
              </button>
            )}
          </div>
        </div>
      </section>

      {/* 时间线主体 */}
      {err ? (
        <Alert
          tone="danger"
          className="text-meta"
          action={
            <Button size="sm" variant="secondary" onClick={() => setReloadTick((n) => n + 1)}>
              重试
            </Button>
          }
        >
          {err}
        </Alert>
      ) : loading ? (
        <div className="flex items-center justify-center gap-2 py-14 text-body text-faint">
          <Spinner /> 正在加载审计记录…
        </div>
      ) : events.length === 0 ? (
        <div className="oc-surface-card rounded-2xl py-10">
          <EmptyState
            icon={FileClock}
            title={
              debouncedQuery || category !== "all"
                ? "没有匹配的审计记录"
                : "暂无组织审计记录"
            }
            hint={
              debouncedQuery || category !== "all"
                ? "可尝试切换分类胶囊或清空搜索关键词后重新查看。"
                : "当管理员邀请成员、调整团队、修改预算护栏或安装共享技能时，操作轨迹将实时记录于此。"
            }
          />
        </div>
      ) : (
        <section className="oc-surface-card overflow-hidden rounded-2xl">
          <ul className="divide-y divide-border/70" aria-label="审计事件时间线">
            {events.map((ev) => (
              <AuditEventItem
                key={ev.id}
                ev={ev}
                developerMode={developerMode}
                expanded={expandedIds.has(ev.id)}
                onToggleExpanded={toggleExpanded}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
