import { ArrowUpRight, Bot, Send, ShieldCheck, Sparkles } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Badge, Button, Sheet, Textarea } from "../../components/ui";
import { cn } from "../../lib/utils";
import { ADMIN_COPILOT_PLAYBOOKS, launchAdminOpsExpert } from "../lib/adminCopilotLaunch";

/**
 * 「AI 运维专家」右侧抽屉：5 个高频一键运维剧本 + 白话自定义指令。
 * 点击后经 `launchAdminOpsExpert` 跳回工作台，由「平台运维专家」接手；
 * 指令只预填不自动发送，涉及变更的操作由专家生成确认卡，管理员核对后才执行。
 */
export function AdminCopilotDrawer({
  open,
  onOpenChange,
  onLaunch = launchAdminOpsExpert,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLaunch?: (prompt: string) => void;
}) {
  const [draft, setDraft] = useState("");

  useEffect(() => {
    if (!open) setDraft("");
  }, [open]);

  const launch = (prompt: string) => {
    const clean = prompt.trim();
    if (!clean) return;
    onOpenChange(false);
    onLaunch(clean);
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    launch(draft);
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
          {ADMIN_COPILOT_PLAYBOOKS.map((pb) => (
            <li key={pb.id}>
              <button
                type="button"
                data-testid={`admin-copilot-playbook-${pb.id}`}
                onClick={() => launch(pb.prompt)}
                className={cn(
                  "oc-surface-card oc-btn-tactile group flex min-h-11 w-full items-start gap-3 rounded-xl p-3.5 text-left outline-none transition-colors hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring",
                )}
              >
                <span className="oc-icon-badge oc-icon-badge-accent mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg">
                  <Sparkles size={15} strokeWidth={1.9} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="text-body font-semibold text-fg">{pb.title}</span>
                    {pb.badge && (
                      <Badge tone="accent" size="sm">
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
