import { ArrowRight, CheckCircle2, Plus, Sparkles, X } from "lucide-react";
import { useState } from "react";
import {
  type HumanMetaDraft,
  OUTCOME_MAX_LEN,
  OUTCOMES_MAX,
  USE_CASE_MAX_LEN,
  USE_CASE_MIN_LEN,
  USE_CASES_MAX,
} from "../../../lib/marketplace";
import { Markdown } from "../../Markdown";
import { Badge, Button, IconButton, Input, SegmentedControl, Textarea } from "../../ui";
import type { MetaErrors, MissingFieldItem, PublishKind } from "./types";

export function StepShowcaseAndSubmit({
  idPrefix,
  meta,
  onChange,
  errors,
  missing,
  onJumpToField,
}: {
  idPrefix: string;
  meta: HumanMetaDraft;
  onChange: (next: HumanMetaDraft) => void;
  errors: MetaErrors;
  missing: MissingFieldItem[];
  onJumpToField: (item: MissingFieldItem) => void;
}) {
  const [mdTab, setMdTab] = useState<"write" | "preview">("write");

  const setUseCase = (i: number, v: string) =>
    onChange({ ...meta, useCases: meta.useCases.map((x, j) => (j === i ? v : x)) });
  const setOutcome = (i: number, v: string) =>
    onChange({ ...meta, outcomeExamples: meta.outcomeExamples.map((x, j) => (j === i ? v : x)) });

  return (
    <div className="flex flex-col gap-5">
      {/* 适用场景 */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-meta font-medium text-fg/85">
            适用场景
            <span aria-hidden="true" className="ml-0.5 text-danger">
              *
            </span>
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={meta.useCases.length >= USE_CASES_MAX}
            onClick={() => onChange({ ...meta, useCases: [...meta.useCases, ""] })}
          >
            <Plus size={13} aria-hidden="true" /> 添加场景
          </Button>
        </div>
        <ul className="flex flex-col gap-2">
          {meta.useCases.map((u, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: ordered mutable string array inputs
            <li key={i} className="flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Input
                  id={`${idPrefix}-usecase-${i}`}
                  aria-label={`适用场景 ${i + 1}`}
                  value={u}
                  onChange={(e) => setUseCase(i, e.target.value)}
                  placeholder="例：把中文论文摘要翻译成地道英文并保留术语"
                  className="pr-14"
                />
                <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 font-mono text-caption tabular-nums text-faint">
                  {u.trim().length}/{USE_CASE_MAX_LEN}
                </span>
              </div>
              {meta.useCases.length > 1 && (
                <IconButton
                  variant="muted"
                  shape="square"
                  aria-label={`删除适用场景 ${i + 1}`}
                  onClick={() =>
                    onChange({ ...meta, useCases: meta.useCases.filter((_, j) => j !== i) })
                  }
                >
                  <X size={15} />
                </IconButton>
              )}
            </li>
          ))}
        </ul>
        <p className="text-caption text-faint">
          必填 1–{USE_CASES_MAX} 条，每条 {USE_CASE_MIN_LEN}–{USE_CASE_MAX_LEN} 字，帮用户快速判断“适不适合我”。
        </p>
        {errors.useCases && (
          <p className="text-caption font-medium text-danger">{errors.useCases}</p>
        )}
      </div>

      {/* 效果示例 */}
      <div className="flex flex-col gap-2 border-t border-border/80 pt-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-meta font-medium text-fg/85">效果示例（选填）</span>
            <Badge tone="neutral" size="sm">
              输入 → 输出
            </Badge>
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={meta.outcomeExamples.length >= OUTCOMES_MAX}
            onClick={() => onChange({ ...meta, outcomeExamples: [...meta.outcomeExamples, ""] })}
          >
            <Plus size={13} aria-hidden="true" /> 添加效果示例
          </Button>
        </div>
        {meta.outcomeExamples.length > 0 ? (
          <ul className="flex flex-col gap-2">
            {meta.outcomeExamples.map((o, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered mutable string array inputs
              <li key={i} className="flex items-center gap-2">
                <Input
                  id={`${idPrefix}-outcome-${i}`}
                  aria-label={`效果示例 ${i + 1}`}
                  value={o}
                  onChange={(e) => setOutcome(i, e.target.value)}
                  placeholder="给它 X → 得到 Y，例：给一段乱码日志 → 得到定位到根因的排查结论"
                />
                <IconButton
                  variant="muted"
                  shape="square"
                  aria-label={`删除效果示例 ${i + 1}`}
                  onClick={() =>
                    onChange({
                      ...meta,
                      outcomeExamples: meta.outcomeExamples.filter((_, j) => j !== i),
                    })
                  }
                >
                  <X size={15} />
                </IconButton>
              </li>
            ))}
          </ul>
        ) : (
          <p className="oc-surface-recessed rounded-xl px-3.5 py-2.5 text-caption text-faint">
            选填 0–{OUTCOMES_MAX} 条，每条不超过 {OUTCOME_MAX_LEN} 字。用“输入 → 输出”格式展示真实产出效果。
          </p>
        )}
        {errors.outcomes && (
          <p className="text-caption font-medium text-danger">{errors.outcomes}</p>
        )}
      </div>

      {/* 详细介绍（写 / 预览切换） */}
      <div className="flex flex-col gap-2 border-t border-border/80 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={`${idPrefix}-humanmd`} className="text-meta font-medium text-fg/85">
            详细介绍（选填，支持 Markdown）
          </label>
          <SegmentedControl
            aria-label="详细介绍编辑模式"
            size="sm"
            value={mdTab}
            onValueChange={setMdTab}
            options={[
              { value: "write", label: "编写" },
              { value: "preview", label: "预览" },
            ]}
          />
        </div>
        {mdTab === "write" ? (
          <Textarea
            id={`${idPrefix}-humanmd`}
            value={meta.humanMd}
            onChange={(e) => onChange({ ...meta, humanMd: e.target.value })}
            rows={6}
            className="resize-y"
            placeholder="向用户介绍它的亮点、适合的人群、使用建议、注意事项……"
          />
        ) : (
          <div className="oc-surface-recessed min-h-36 rounded-xl px-4 py-3 text-body text-fg">
            {meta.humanMd.trim() ? (
              <Markdown>{meta.humanMd}</Markdown>
            ) : (
              <p className="text-meta text-faint">还没有填写详细介绍，切回「编写」即可补充。</p>
            )}
          </div>
        )}
        {errors.humanMd && <p className="text-caption font-medium text-danger">{errors.humanMd}</p>}
      </div>

      {/* 提交前核对清单 */}
      <div className="oc-surface-recessed rounded-xl border border-border/80 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-meta font-semibold text-fg">
            <Sparkles size={14} strokeWidth={1.85} aria-hidden="true" className="text-accent" />
            提交前核对
          </span>
          {missing.length === 0 ? (
            <Badge tone="success" size="sm">
              全部就绪
            </Badge>
          ) : (
            <Badge tone="warning" size="sm">
              还差 {missing.length} 项
            </Badge>
          )}
        </div>
        {missing.length === 0 ? (
          <p className="mt-1.5 text-caption text-muted">
            基本信息、能力内容与展示说明均已完善，点击下方「提交发布」即可进入平台审核。
          </p>
        ) : (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {missing.map((item) => (
              <button
                key={`${item.step}-${item.fieldId}`}
                type="button"
                onClick={() => onJumpToField(item)}
                className="oc-btn-tactile inline-flex min-h-8 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 py-1 text-caption font-medium text-fg outline-none hover:border-accent/45 hover:text-accent focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <span>{item.label}</span>
                <ArrowRight size={11} strokeWidth={2} aria-hidden="true" />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function DoneScreen({
  onAgain,
  onViewProgress,
  kind,
}: {
  onAgain: () => void;
  onViewProgress: () => void;
  kind: PublishKind;
}) {
  const isPlugin = kind === "connector";
  return (
    <div className="oc-surface-card mx-auto flex max-w-xl flex-col items-center gap-4 rounded-2xl px-6 py-14 text-center">
      <span aria-hidden="true" className="oc-icon-badge oc-icon-badge-success size-14 rounded-2xl">
        <CheckCircle2 size={26} strokeWidth={1.85} />
      </span>
      <div className="flex flex-col gap-1.5">
        <h3 className="text-title font-semibold tracking-tight text-fg">已提交，等待平台审核</h3>
        <p className="max-w-md text-body leading-relaxed text-muted">
          {isPlugin
            ? "插件会先由 AI 核对完整技术声明与安全决策；真实凭据在用户绑定时由身份探针验证，不确定或高风险项会转人工复核。审核进度会在市场内实时更新。"
            : "AI 审核通常几分钟内完成；通过后将自动上架并对其他用户可见，需要人工复核的会稍慢。"}
        </p>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
        <Button variant="primary" size="md" onClick={onViewProgress}>
          查看审核进度
        </Button>
        <Button variant="secondary" size="md" onClick={onAgain}>
          继续发布
        </Button>
      </div>
    </div>
  );
}
