import { BellRing, GitBranch, MessageSquarePlus, Send } from "lucide-react";
import type { WebhookFormSeed } from "./WebhookFormModal";

export interface WebhookTemplateItem {
  id: string;
  title: string;
  sourceTag: string;
  description: string;
  icon: typeof GitBranch;
  kind: "seed" | "chat";
  seed?: WebhookFormSeed;
}

const WEBHOOK_TEMPLATES: ReadonlyArray<WebhookTemplateItem> = [
  {
    id: "github-push",
    title: "GitHub 代码推送 / PR 通知",
    sourceTag: "GitHub Webhook",
    description: "代码推送或 Pull Request 触发时，自动汇总改动仓库、分支与提交摘要。",
    icon: GitBranch,
    kind: "seed",
    seed: {
      label: "GitHub 代码推送总结",
      description: "接收 GitHub push / PR 事件并输出简明变更摘要",
      prompt: `收到 GitHub 代码推送事件：
- 仓库：{{repository.full_name}}
- 分支：{{ref}}
- 推送人：{{pusher.name}}
- 提交数：{{commits.length}}

请用简洁要点总结本次推送的主要变更，并指出值得关注的风险或待办。`,
      deliver: "webchat",
      requireSignature: true,
    },
  },
  {
    id: "monitor-alert",
    title: "监控告警 / 服务异常响应",
    sourceTag: "告警回调",
    description: "监控系统发出异常 Webhook 时，自动分析告警级别与根因并给排查建议。",
    icon: BellRing,
    kind: "seed",
    seed: {
      label: "监控告警自动响应",
      description: "接收监控告警 JSON 并快速输出排查建议",
      prompt: `收到服务监控告警：
- 服务：{{service}}
- 级别：{{level}}
- 详情：{{message}}

请快速判断告警严重程度、列举最可能的 2-3 个根因，并给出优先排查步骤。`,
      deliver: "webchat",
      requireSignature: false,
    },
  },
  {
    id: "generic-json",
    title: "通用 JSON 推送 / 快捷指令",
    sourceTag: "iOS 快捷指令 / n8n",
    description: "任意脚本、iOS 快捷指令或自动化流程 POST 一段 JSON 即可驱动专家。",
    icon: Send,
    kind: "seed",
    seed: {
      label: "通用事件推送处理",
      description: "兼容 iOS 快捷指令、n8n 与自定义脚本的通用 JSON Webhook",
      prompt: `收到外部推送事件：
- 标题：{{title}}
- 内容：{{content}}

请根据以上内容提炼核心信息，给出清晰结论或下一步行动建议。`,
      deliver: "webchat",
      requireSignature: false,
    },
  },
  {
    id: "natural-event",
    title: "对话编排触发器",
    sourceTag: "自然语言配置",
    description: "用日常白话说明接入来源与处理要求，在对话中一步梳理出触发方案。",
    icon: MessageSquarePlus,
    kind: "chat",
  },
];

export function WebhookTemplateStrip({
  compact = false,
  onSelect,
}: {
  compact?: boolean;
  onSelect: (tpl: WebhookTemplateItem) => void;
}) {
  return (
    <div data-testid="event-quick-templates" className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-meta font-semibold text-muted">
          {compact ? "从常用场景快速新建" : "选择常见事件场景，一键预填配置"}
        </h3>
        <span className="text-caption text-faint">点击直接预填</span>
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {WEBHOOK_TEMPLATES.map((tpl) => {
          const Icon = tpl.icon;
          return (
            <button
              key={tpl.id}
              type="button"
              data-testid={`event-template-${tpl.id}`}
              onClick={() => onSelect(tpl)}
              className="oc-surface-card oc-surface-card-hover flex flex-col gap-1.5 rounded-xl p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="oc-icon-badge size-7 shrink-0 rounded-lg" aria-hidden="true">
                  <Icon size={14} strokeWidth={1.75} />
                </span>
                <span className="truncate rounded-md bg-hover px-1.5 py-0.5 text-caption font-medium text-muted">
                  {tpl.sourceTag}
                </span>
              </div>
              <div className="mt-0.5 text-body font-semibold text-fg">{tpl.title}</div>
              {!compact && (
                <p className="line-clamp-2 text-caption leading-relaxed text-muted">
                  {tpl.description}
                </p>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
