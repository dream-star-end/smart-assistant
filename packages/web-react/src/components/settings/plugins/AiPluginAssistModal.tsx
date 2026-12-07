import { ArrowUpRight, Rocket, Send, ShieldCheck, Sparkles } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import {
  type PluginAiAssistMode,
  buildPluginAiPrompt,
} from "../../../lib/chatCreateTemplates";
import { Button, Modal, Textarea } from "../../ui";

export type { PluginAiAssistMode };

export interface AiPluginAssistModalProps {
  open: boolean;
  mode: PluginAiAssistMode;
  onClose: () => void;
  onSubmitPrompt: (prompt: string) => void;
  /** Optional quick switch to paste MCP URL/JSON directly (connect mode). */
  onSwitchToPasteMcp?: () => void;
  /** Optional quick switch to manual / OpenAPI publish panel (publish mode). */
  onSwitchToManualPublish?: () => void;
}

const MODE_CONFIG: Record<
  PluginAiAssistMode,
  {
    title: string;
    description: string;
    placeholder: string;
    examplesLabel: string;
    examples: readonly string[];
    reassurance: string;
    submitLabel: string;
  }
> = {
  connect: {
    title: "让 AI 帮我接入插件",
    description: "用一句话告诉助手你想连接什么服务，助手会自动查找、实测并完成接入。",
    placeholder:
      "例如：帮我接上公司内部的工单 API，或者找一个好用的数据库 / 文档查询工具…",
    examplesLabel: "试试点一个常见需求",
    examples: [
      "接入公司内部 HTTP API，让助手可以帮我查业务数据",
      "帮我找一个好用的数据库或开源文档工具并直接接入",
      "帮我接上飞书或 Linear 的远程 MCP 服务",
    ],
    reassurance:
      "免密钥的公开工具会直接实测并一键装好；如需密钥，助手会生成配置引导你在页面安全填入，绝不在对话中索要密钥。",
    submitLabel: "交给 AI 帮我接入",
  },
  publish: {
    title: "让 AI 帮我发布插件到社区",
    description: "说明插件用途或贴上接口文档链接，助手自动编译配置、做安全校验并生成白话确认单。",
    placeholder:
      "例如：我想把天气预报 REST API 封装成公开插件，接口文档地址是 https://...",
    examplesLabel: "快速开始示例",
    examples: [
      "把一个公开的 REST API 封装成免登录查询插件并发布到社区",
      "我有 OpenAPI / Swagger 接口文档，帮我生成插件配置并提交审核",
      "帮我做一个需要 API Key 授权的第三方服务插件并完成权限校验",
    ],
    reassurance:
      "全程无需手写 JSON；提交前会列出清晰的白话权限确认单，经你确认后才会发起社区审核。",
    submitLabel: "交给 AI 帮我发布",
  },
};

export function AiPluginAssistModal({
  open,
  mode,
  onClose,
  onSubmitPrompt,
  onSwitchToPasteMcp,
  onSwitchToManualPublish,
}: AiPluginAssistModalProps) {
  const [idea, setIdea] = useState("");
  const cfg = MODE_CONFIG[mode];

  useEffect(() => {
    if (open && mode) {
      setIdea("");
    }
  }, [open, mode]);

  const handleSubmit = (e?: FormEvent) => {
    e?.preventDefault();
    const prompt = buildPluginAiPrompt(mode, idea);
    onClose();
    onSubmitPrompt(prompt);
  };

  return (
    <Modal
      open={open}
      size="md"
      mobile="sheet"
      onOpenChange={(isOpen) => !isOpen && onClose()}
      title={
        <span className="flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-hover text-accent"
          >
            {mode === "publish" ? (
              <Rocket size={16} strokeWidth={1.85} />
            ) : (
              <Sparkles size={16} strokeWidth={1.85} />
            )}
          </span>
          <span>{cfg.title}</span>
        </span>
      }
      description={cfg.description}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center">
            {mode === "connect" && onSwitchToPasteMcp && (
              <button
                type="button"
                data-testid="ai-plugin-assist-switch-mcp"
                onClick={() => {
                  onClose();
                  onSwitchToPasteMcp();
                }}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>已有 MCP 链接？直接粘贴</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            )}
            {mode === "publish" && onSwitchToManualPublish && (
              <button
                type="button"
                data-testid="ai-plugin-assist-switch-manual"
                onClick={() => {
                  onClose();
                  onSwitchToManualPublish();
                }}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>手动填写或导入 OpenAPI</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 max-sm:w-full max-sm:flex-col-reverse max-sm:[&>*]:w-full">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="ai-plugin-assist-submit"
              onClick={() => handleSubmit()}
            >
              <Send size={13} aria-hidden="true" />
              <span>{cfg.submitLabel}</span>
            </Button>
          </div>
        </div>
      }
    >
      <form
        data-testid="ai-plugin-assist-modal"
        data-mode={mode}
        onSubmit={handleSubmit}
        className="flex flex-col gap-4"
      >
        <div className="flex flex-col gap-1.5">
          <Textarea
            data-testid="ai-plugin-assist-input"
            aria-label={mode === "publish" ? "描述要发布的插件或贴上接口文档链接" : "描述你想接入的服务或工具"}
            rows={3}
            value={idea}
            placeholder={cfg.placeholder}
            onChange={(e) => setIdea(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                handleSubmit();
              }
            }}
          />
          <span className="text-caption text-faint">
            留空也可以直接发送，助手会先用选择题帮你梳理需求。
          </span>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-caption font-medium text-muted">{cfg.examplesLabel}</span>
          <div className="flex flex-col gap-1.5">
            {cfg.examples.map((example, idx) => {
              const selected = idea.trim() === example;
              return (
                <button
                  key={example}
                  type="button"
                  data-testid={`ai-plugin-assist-example-${idx}`}
                  onClick={() => setIdea(example)}
                  className={
                    selected
                      ? "flex items-center justify-between gap-2 rounded-xl border border-border-strong bg-hover px-3 py-2 text-left text-meta font-medium text-fg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      : "flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-surface px-3 py-2 text-left text-meta text-muted transition-colors hover:border-border-strong hover:bg-hover/60 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  }
                >
                  <span className="leading-snug">{example}</span>
                  <ArrowUpRight size={13} className="shrink-0 opacity-60" aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-start gap-2 rounded-xl bg-bg/70 px-3 py-2.5 text-caption leading-relaxed text-muted">
          <ShieldCheck size={14} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
          <span>{cfg.reassurance}</span>
        </div>
      </form>
    </Modal>
  );
}
