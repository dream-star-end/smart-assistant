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
import type { AuthSession, OrgAuditEvent } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Avatar, Badge, Button, EmptyState, Input, Spinner } from "../ui";
import { orgErrText, orgInitials } from "./orgShared";

export type OrgAuditCategory = "all" | "member" | "team" | "policy" | "skill" | "billing";

const AUDIT_CATEGORIES: ReadonlyArray<{ id: OrgAuditCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "member", label: "成员" },
  { id: "team", label: "团队" },
  { id: "policy", label: "策略" },
  { id: "skill", label: "能力" },
  { id: "billing", label: "账单" },
];

const ACTION_LABELS: Record<string, { label: string; tone: "neutral" | "accent" | "success" | "warning" | "danger" }> = {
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

function resolveActionMeta(action: string): {
  label: string;
  tone: "neutral" | "accent" | "success" | "warning" | "danger";
} {
  const exact = ACTION_LABELS[action];
  if (exact) return exact;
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

function formatAuditTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function hasMetadataKeys(meta: Record<string, unknown> | null | undefined): boolean {
  return Boolean(meta && typeof meta === "object" && Object.keys(meta).length > 0);
}

/**
 * 企业级操作审计时间线（`owner` / `admin` 可见）：
 * - 支持分类胶囊筛选（全部 | 成员 | 团队 | 策略 | 能力 | 账单）
 * - 支持关键词防抖搜索
 * - 展示操作人头像、语义动作标签、目标实体胶囊、等宽时间戳及可展开 JSON 元数据详情
 */
export function AuditTab({ auth }: { auth: AuthSession }) {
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
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-faint hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
            {events.map((ev) => {
              const actorLabel = ev.actor_name?.trim() || ev.actor_email?.trim() || "系统";
              const actionMeta = resolveActionMeta(ev.action);
              const expandable = hasMetadataKeys(ev.metadata);
              const expanded = expandedIds.has(ev.id);

              return (
                <li key={ev.id} className="px-4 py-3.5 transition-colors hover:bg-hover/40 sm:px-5">
                  <div className="flex items-start gap-3">
                    <Avatar size="sm" tone="ink" className="mt-0.5 shrink-0 text-caption font-semibold">
                      {orgInitials(actorLabel)}
                    </Avatar>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="truncate text-body font-semibold text-fg">
                            {actorLabel}
                          </span>
                          {ev.actor_name && ev.actor_email && (
                            <span className="truncate text-caption text-faint">
                              {ev.actor_email}
                            </span>
                          )}
                          <Badge tone={actionMeta.tone} size="sm">
                            {actionMeta.label}
                          </Badge>
                          {ev.target_type && (
                            <span className="rounded-md bg-hover px-1.5 py-0.5 font-mono text-caption text-muted">
                              {ev.target_type}
                              {ev.target_id ? `:${ev.target_id}` : ""}
                            </span>
                          )}
                        </div>

                        <time
                          dateTime={ev.created_at}
                          className="shrink-0 font-mono text-caption tabular-nums text-faint"
                        >
                          {formatAuditTime(ev.created_at)}
                        </time>
                      </div>

                      <p className="mt-1 text-body leading-relaxed text-muted">
                        {ev.summary || `${actionMeta.label}（${ev.action}）`}
                      </p>

                      {expandable && (
                        <div className="mt-2">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            onClick={() => toggleExpanded(ev.id)}
                            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                          >
                            {expanded ? (
                              <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={13} strokeWidth={1.75} aria-hidden="true" />
                            )}
                            {expanded ? "收起元数据详情" : "展开元数据详情"}
                          </button>

                          {expanded && (
                            <pre className="oc-surface-recessed mt-2 overflow-x-auto rounded-xl p-3 font-mono text-caption leading-relaxed tabular-nums text-muted">
                              {JSON.stringify(ev.metadata, null, 2)}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
