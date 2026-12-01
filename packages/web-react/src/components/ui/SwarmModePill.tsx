/**
 * SwarmModePill — 蜂群编排粘滞状态外显雕塑胶囊与一键退出入口（Clarvy Atelier）。
 *
 * 作为 F2 共享 UI 基元供 Composer 与蜂群状态栏复用（零跨 F4 同层域导入）：
 *   - 悬停或点击胶囊主体可查看计费与分层策略说明（主控重推理 + 子成员按各自模型档位独立实扣积分）；
 *   - 点击右侧 `×` 一键退出蜂群模式并切回单兵对话，根除跨会话粘滞开启却毫不知情的隐形陷阱。
 */
import { X } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils";
import { Button, Popover, PopoverContent, PopoverTrigger } from "./index";
import { AtelierIcon } from "./AtelierIcons";

export const SWARM_MODE_BILLING_HINT =
  "主控重推理 + 子成员按各自模型档位独立实扣积分";

export function SwarmModePill({
  onDisable,
  disabled = false,
  className,
}: {
  onDisable: () => void;
  disabled?: boolean;
  className?: string;
}) {
  const [infoOpen, setInfoOpen] = useState(false);

  return (
    <span
      data-testid="swarm-mode-pill"
      title={SWARM_MODE_BILLING_HINT}
      className={cn(
        "oc-badge-craft inline-flex min-h-7 max-w-full items-center gap-0.5 rounded-full border border-accent/25 bg-accent-soft/80 pl-2 pr-1 py-0.5 text-caption font-medium text-accent transition-colors hover:border-accent/40 hover:bg-accent-soft [@media(hover:none)]:min-h-9",
        disabled && "pointer-events-none opacity-55",
        className,
      )}
    >
      <Popover open={infoOpen} onOpenChange={setInfoOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-product-control
            data-testid="swarm-mode-pill-info"
            aria-label={`蜂群编排已开启：${SWARM_MODE_BILLING_HINT}`}
            className="inline-flex min-w-0 items-center gap-1 rounded-full py-0.5 pr-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <AtelierIcon name="swarm" size={12} className="shrink-0" />
            <span className="truncate font-semibold">蜂群编排 · 异构多Agent</span>
          </button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="w-[min(19.5rem,calc(100vw-2rem))]">
          <div className="flex items-start gap-2.5">
            <span aria-hidden className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-7 shrink-0">
              <AtelierIcon name="swarm" size={14} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-body font-semibold text-fg">蜂群编排已开启</p>
              <p className="mt-1 text-meta leading-relaxed text-muted">
                {SWARM_MODE_BILLING_HINT}。侦察与校验角色自动分层轻量快模节省配额；简单单问将自动以单兵直答，不空转子成员。
              </p>
            </div>
          </div>
          <Button
            type="button"
            data-product-control
            size="sm"
            variant="secondary"
            className="mt-3 w-full"
            onClick={() => {
              setInfoOpen(false);
              onDisable();
            }}
          >
            退出蜂群模式（切回单兵）
          </Button>
        </PopoverContent>
      </Popover>

      <button
        type="button"
        data-product-control
        data-testid="swarm-mode-pill-close"
        aria-label="退出蜂群模式"
        title="关闭蜂群编排，切回单兵对话"
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onDisable();
        }}
        className="oc-spring-press inline-flex size-5 shrink-0 items-center justify-center rounded-full text-accent/80 outline-none transition-colors hover:bg-accent/15 hover:text-accent focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-7"
      >
        <X size={12} strokeWidth={2} />
      </button>
    </span>
  );
}
