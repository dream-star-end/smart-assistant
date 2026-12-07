import { ArrowUpRight, Rocket, Send, ShieldCheck, Sparkles } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import {
  type WorkspaceAiAssistMode,
  buildAgentAiPrompt,
  buildSkillAiPrompt,
} from "../../lib/chatCreateTemplates";
import { Button, Modal, Textarea } from "../ui";

export type WorkspaceAiAssistKind = "skill" | "agent";
export type { WorkspaceAiAssistMode };

export interface WorkspaceAiAssistModalProps {
  open: boolean;
  kind: WorkspaceAiAssistKind;
  mode: WorkspaceAiAssistMode;
  onClose: () => void;
  onSubmitPrompt: (prompt: string) => void;
  /** 左下角快捷切换：直接打开手动创建表单（create 模式） */
  onSwitchToManualCreate?: () => void;
  /** 左下角快捷切换：直接打开手动发布表单（publish 模式） */
  onSwitchToManualPublish?: () => void;
}

interface AssistCopyConfig {
  title: string;
  description: string;
  inputLabel: string;
  placeholder: string;
  examplesLabel: string;
  examples: readonly string[];
  reassurance: string;
  submitLabel: string;
  switchManualLabel: string;
}

const ASSIST_CONFIG: Record<WorkspaceAiAssistKind, Record<WorkspaceAiAssistMode, AssistCopyConfig>> =
  {
    skill: {
      create: {
        title: "让 AI 帮我创建技能",
        description: "用一句话说清想沉淀的工作流，助手会用简单选择题帮你定稿并配好验收评测。",
        inputLabel: "描述你想要的技能",
        placeholder:
          "例如：把每周零散的会议纪要整理成结构化周报，突出进展、风险与下周计划…",
        examplesLabel: "试试点一个常见需求",
        examples: [
          "把中文论文摘要翻译成地道英文并保留专业术语",
          "把会议录音或杂乱笔记整理成带责任人与截止日期的纪要",
          "按团队代码规范自动审查 PR 并输出逐条修改建议",
        ],
        reassurance:
          "助手会先给出一份清晰的创建确认单，经你确认后自动写入技能与评测用例，全程不用手写格式。",
        submitLabel: "交给 AI 帮我创建",
        switchManualLabel: "直接从零手动新建",
      },
      publish: {
        title: "让 AI 帮我发布技能到社区",
        description: "告诉我已有技能名或想分享的能力，助手自动打磨说明、排查隐私并准备发布确认单。",
        inputLabel: "描述要发布的技能名称或用途",
        placeholder:
          "例如：把我已经建好的 weekly-writer 周报技能整理完善并发布到社区…",
        examplesLabel: "快速开始示例",
        examples: [
          "把我的自建技能整理成标准说明、补充示例问句并准备发布",
          "把一段常用工作流打包成新技能，检查安全后再提交社区审核",
          "帮我优化上次被驳回的技能描述与适用场景，准备重新提交",
        ],
        reassurance:
          "提交前会自动检查是否混入个人隐私或密钥，并展示白话发布确认单，经你同意后才提交审核。",
        submitLabel: "交给 AI 帮我发布",
        switchManualLabel: "手动填写发布表单",
      },
    },
    agent: {
      create: {
        title: "让 AI 帮我定制专家",
        description: "说清希望这位专家帮你做什么，助手会通过简单选择题一起定好称呼、风格与能力。",
        inputLabel: "描述你想要的专家定位",
        placeholder:
          "例如：帮我审阅商务合同条款、提示潜在风险并给出修改建议的法务顾问…",
        examplesLabel: "试试点一个常见需求",
        examples: [
          "帮我审阅合同条款、解答日常合规疑问的法律顾问",
          "陪我精读顶会论文、拆解实验设计与公式推导的科研搭档",
          "按资深前端架构师标准做代码评审与性能排查的技术专家",
        ],
        reassurance:
          "助手会先整理清晰的专家方案确认单，确认后再生成易懂的人设规范，让你轻松保存自用或继续微调。",
        submitLabel: "交给 AI 帮我定制",
        switchManualLabel: "直接手动新建私用专家",
      },
      publish: {
        title: "让 AI 帮我发布专家到社区",
        description: "说明已有私用专家或想分享的角色定位，助手自动完善人设、示例场景与能力清单。",
        inputLabel: "描述要发布的专家名称或定位",
        placeholder:
          "例如：把我的私用「周报整理专家」打磨成通用版本并发布到社区…",
        examplesLabel: "快速开始示例",
        examples: [
          "把我的私用专家去掉个人隐私后整理成社区公开版本",
          "从零设计一位垂直领域专家，补齐典型场景并准备提交审核",
          "根据审核意见优化已有专家的简介与使用示例，准备重发",
        ],
        reassurance:
          "全程无需从头填复杂字段；提交前会给你白话确认单并排查隐私与权限边界，确认后再提交审核。",
        submitLabel: "交给 AI 帮我发布",
        switchManualLabel: "手动填写发布表单",
      },
    },
  };

/**
 * 技能 / 专家工作区共用的 AI 轻引导弹窗（与插件页 AiPluginAssistModal 视觉与交互 1:1 统一）。
 */
export function WorkspaceAiAssistModal({
  open,
  kind,
  mode,
  onClose,
  onSubmitPrompt,
  onSwitchToManualCreate,
  onSwitchToManualPublish,
}: WorkspaceAiAssistModalProps) {
  const [idea, setIdea] = useState("");
  const cfg = ASSIST_CONFIG[kind][mode];

  useEffect(() => {
    if (open && kind && mode) {
      setIdea("");
    }
  }, [open, kind, mode]);

  const handleSubmit = (e?: FormEvent) => {
    e?.preventDefault();
    const prompt =
      kind === "skill" ? buildSkillAiPrompt(mode, idea) : buildAgentAiPrompt(mode, idea);
    onClose();
    onSubmitPrompt(prompt);
  };

  const switchAction = mode === "create" ? onSwitchToManualCreate : onSwitchToManualPublish;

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
            {switchAction && (
              <button
                type="button"
                data-testid={`ai-${kind}-assist-switch-manual`}
                onClick={() => {
                  onClose();
                  switchAction();
                }}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>{cfg.switchManualLabel}</span>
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
              data-testid={`ai-${kind}-assist-submit`}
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
        data-testid={`ai-${kind}-assist-modal`}
        data-mode={mode}
        onSubmit={handleSubmit}
        className="flex flex-col gap-4"
      >
        <div className="flex flex-col gap-1.5">
          <Textarea
            data-testid={`ai-${kind}-assist-input`}
            aria-label={cfg.inputLabel}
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
                  data-testid={`ai-${kind}-assist-example-${idx}`}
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
