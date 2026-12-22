import { ArrowUpRight, Bot, Send, ShieldCheck, Sparkles } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { Badge, Button, Sheet, Textarea } from "../../components/ui";
import { cn } from "../../lib/utils";
import { ADMIN_COPILOT_PLAYBOOKS, launchAdminOpsExpert } from "../lib/adminCopilotLaunch";
import { ADMIN_TAB_ALIASES } from "../routesMeta";

/** 当前页面域 → 优先置顶的运维剧本 ID。 */
const TAB_RECOMMENDED_PLAYBOOKS: Readonly<Record<string, readonly string[]>> = {
  dashboard: ["daily-health-patrol"],
  statusWall: ["daily-health-patrol"],
  pools: ["recover-cooldown-pools"],
  remotePools: ["recover-cooldown-pools"],
  accountGroups: ["recover-cooldown-pools"],
  egressProxies: ["recover-cooldown-pools"],
  users: ["lookup-adjust-user"],
  org: ["lookup-adjust-user"],
  orders: ["lookup-adjust-user"],
  ledger: ["lookup-adjust-user"],
  plans: ["lookup-adjust-user"],
  sitePay: ["lookup-adjust-user"],
  alerts: ["triage-alerts-incidents"],
  health: ["triage-alerts-incidents"],
  selfheal: ["triage-alerts-incidents"],
  containers: ["triage-alerts-incidents"],
  hosts: ["triage-alerts-incidents"],
  siteDbHosts: ["triage-alerts-incidents"],
  productFriction: ["triage-alerts-incidents"],
  pricing: ["review-models-settings"],
  modelGrants: ["review-models-settings"],
  settings: ["review-models-settings"],
  literature: ["review-models-settings"],
};

/**
 * 「AI 运维专家」右侧抽屉：5 个高频一键运维剧本 + 白话自定义指令。
 * 支持按 `activeTab` 自动置顶当前页域相关剧本；关闭抽屉保留未提交草稿（仅成功提交后清空）。
 */
export function AdminCopilotDrawer({
  open,
  onOpenChange,
  activeTab,
  onLaunch = launchAdminOpsExpert,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 当前所在管理页 key，用于置顶同域运维剧本。 */
  activeTab?: string;
  onLaunch?: (prompt: string) => void;
}) {
  const [draft, setDraft] = useState("");

  const orderedPlaybooks = useMemo(() => {
    const resolvedTab = activeTab ? (ADMIN_TAB_ALIASES[activeTab] ?? activeTab) : undefined;
    const recommendedIds = new Set(resolvedTab ? (TAB_RECOMMENDED_PLAYBOOKS[resolvedTab] ?? []) : []);
    if (recommendedIds.size === 0) {
      return ADMIN_COPILOT_PLAYBOOKS.map((pb) => ({ pb, recommended: false }));
    }
    const pinned = ADMIN_COPILOT_PLAYBOOKS.filter((pb) => recommendedIds.has(pb.id)).map((pb) => ({
      pb,
      recommended: true,
    }));
    const rest = ADMIN_COPILOT_PLAYBOOKS.filter((pb) => !recommendedIds.has(pb.id)).map((pb) => ({
      pb,
      recommended: false,
    }));
    return [...pinned, ...rest];
  }, [activeTab]);

  const launch = (prompt: string) => {
    const clean = prompt.trim();
    if (!clean) return;
    onOpenChange(false);
    onLaunch(clean);
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const clean = draft.trim();
    if (!clean) return;
    setDraft("");
    launch(clean);
  };

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="right"
      srTitle="AI 运维专家"
      closeButton
      closeLabel="关闭 AI 运维专家"
      className="w-[26rem] max-w-[92vw] bg-bg"
    >
      <div className="flex shrink-0 items-start gap-3 border-b border-border/70 px-4 pb-4 pr-14 pt-4">
        <span className="oc-icon-badge oc-icon-badge-accent flex size-10 shrink-0 items-center justify-center rounded-xl">
          <Bot size={19} strokeWidth={1.9} />
        </span>
        <div className="min-w-0">
          <p className="text-title font-semibold tracking-tight text-fg">AI 运维专家</p>
          <p className="mt-0.5 text-meta leading-relaxed text-muted">
            用白话说要办的事，「平台运维专家」在工作台帮你查数据、给建议、准备确认卡。
          </p>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <p className="pb-2 text-caption font-semibold uppercase tracking-wider text-faint">一键运维剧本</p>
        <ul className="flex flex-col gap-2.5">
          {orderedPlaybooks.map(({ pb, recommended }) => (
            <li key={pb.id}>
              <button
                type="button"
                data-testid={`admin-copilot-playbook-${pb.id}`}
                onClick={() => launch(pb.prompt)}
                className={cn(
                  "oc-surface-card oc-btn-tactile group flex min-h-11 w-full items-start gap-3 rounded-xl p-3.5 text-left outline-none transition-colors hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring",
                  recommended && "border-accent/40",
                )}
              >
                <span className="oc-icon-badge oc-icon-badge-accent mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg">
                  <Sparkles size={15} strokeWidth={1.9} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="text-body font-semibold text-fg">{pb.title}</span>
                    {recommended && (
                      <Badge tone="accent" size="sm">
                        当前页推荐
                      </Badge>
                    )}
                    {pb.badge && (
                      <Badge tone={recommended ? "neutral" : "accent"} size="sm">
                        {pb.badge}
                      </Badge>
                    )}
                  </span>
                  <span className="mt-1 block text-meta leading-relaxed text-muted">{pb.subtitle}</span>
                </span>
                <ArrowUpRight
                  size={15}
                  aria-hidden="true"
                  className="mt-1 shrink-0 text-faint transition-colors group-hover:text-accent"
                />
              </button>
            </li>
          ))}
        </ul>
      </div>

      <form onSubmit={submit} className="shrink-0 border-t border-border/70 px-4 pb-4 pt-3">
        <label htmlFor="admin-copilot-custom" className="text-caption font-semibold text-faint">
          自定义运维指令
        </label>
        <Textarea
          id="admin-copilot-custom"
          rows={3}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="例如：帮我看看昨天哪些用户充值失败了，原因是什么"
          className="mt-1.5 resize-none"
        />
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1 text-caption text-faint">
            <ShieldCheck size={12} className="shrink-0" aria-hidden="true" />
            <span className="truncate">只带入不自动发送，改动需你确认</span>
          </span>
          <Button type="submit" variant="accent" size="sm" disabled={!draft.trim()} className="shrink-0 max-sm:min-h-11">
            <Send size={14} />
            交给专家处理
          </Button>
        </div>
      </form>
    </Sheet>
  );
}
