/**
 * Intelligent UI 交互类组件:随份数换算的食谱、本地判分的小测验、填完作为一条用户消息发出的表单。
 * 都在本机运行,不经模型;表单发送走与「后续建议」相同的发送通道。
 */
import { ArrowLeft, ArrowRight, Check, Minus, Plus, RotateCcw, Send, X } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { cn } from "../../lib/utils";
import { Select } from "../ui/Select";
import { chatInteractionUnavailableText, useChatInteraction } from "../../lib/chat/tool/context";
import type { FormField, FormSpec, QuizSpec, RecipeSpec } from "./schema";
import { Frame, Inline, useSendCardMessage } from "./shell";
import { formatNumber, kitchenRound, specToMarkdown } from "./toMarkdown";

type BlockProps<S> = { spec: S; notes: string[]; streaming: boolean; readOnly?: boolean; nested?: boolean };

// ── 食谱 ──────────────────────────────────────────────────────────────

export function scaleAmount(amount: number, base: number, servings: number): number {
  return kitchenRound((amount * servings) / (base || 1));
}

export function RecipeBlock({ spec, notes, streaming, nested }: BlockProps<RecipeSpec>) {
  const [servings, setServings] = useState(spec.servings);
  const step = spec.servings % 1 === 0 ? 1 : 0.5;
  const id = useId();
  const scaled = useMemo(
    () => spec.ingredients.map((g) => ({ ...g, shown: g.amount === undefined ? undefined : scaleAmount(g.amount, spec.servings, servings) })),
    [spec, servings],
  );
  return (
    <Frame
      kind="recipe"
      title={spec.title}
      subtitle={spec.subtitle}
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() => specToMarkdown(spec, { servings })}
    >
      <div className="oc-iui-recipe-bar">
        {/* biome-ignore lint/a11y/useSemanticElements: 胶囊步进器是一行按钮,fieldset 的默认边框和 legend 布局不适用 */}
        <div className="oc-iui-pill-stepper" role="group" aria-labelledby={`${id}-l`}>
          <span id={`${id}-l`} className="oc-iui-pill-stepper-label">
            份量
          </span>
          <button type="button" aria-label="减少份量" onClick={() => setServings((v) => Math.max(step, v - step))} disabled={streaming || servings <= step}>
            <Minus size={14} aria-hidden />
          </button>
          <output aria-live="polite" className="oc-iui-pill-stepper-value">
            {formatNumber(servings)} {spec.unit}
          </output>
          <button type="button" aria-label="增加份量" onClick={() => setServings((v) => Math.min(999, v + step))} disabled={streaming}>
            <Plus size={14} aria-hidden />
          </button>
        </div>
        {spec.meta.length > 0 && (
          <dl className="oc-iui-recipe-meta">
            {spec.meta.map((m) => (
              <div key={m.label}>
                <dt>{m.label}</dt>
                <dd>{m.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      <ul className="oc-iui-ingredients" aria-label="用料">
        {scaled.map((g, i) => (
          <li key={`${i}:${g.name}`}>
            <span className="oc-iui-ingredient-name">
              <Inline text={g.name} />
              {g.note && <span className="oc-iui-ingredient-note">{g.note}</span>}
            </span>
            <span className={cn("oc-iui-ingredient-amount", servings !== spec.servings && g.shown !== undefined && "is-changed")}>
              {g.shown === undefined ? "适量" : `${formatNumber(g.shown)}${g.unit ? ` ${g.unit}` : ""}`}
            </span>
          </li>
        ))}
      </ul>
      {spec.steps.length > 0 && (
        <ol className="oc-iui-recipe-steps" aria-label="做法">
          {spec.steps.map((s, i) => (
            <li key={`${i}:${s.slice(0, 12)}`}>
              <span className="oc-iui-step-num" aria-hidden>
                {i + 1}
              </span>
              <span className="min-w-0">
                <Inline text={s} />
              </span>
            </li>
          ))}
        </ol>
      )}
    </Frame>
  );
}

// ── 小测验 ────────────────────────────────────────────────────────────

export function QuizBlock({ spec, notes, streaming, nested }: BlockProps<QuizSpec>) {
  const [idx, setIdx] = useState(0);
  const [picks, setPicks] = useState<(number | null)[]>(() => spec.questions.map(() => null));
  const total = spec.questions.length;
  const done = idx >= total;
  const score = picks.filter((p, i) => p === spec.questions[i]?.answer).length;
  const q = spec.questions[Math.min(idx, total - 1)]!;
  const pick = picks[idx] ?? null;
  const answered = pick !== null;
  const restart = () => {
    setPicks(spec.questions.map(() => null));
    setIdx(0);
  };
  return (
    <Frame kind="quiz" title={spec.title} subtitle={spec.subtitle} notes={notes} streaming={streaming} nested={nested} copyText={() => specToMarkdown(spec)}>
      <div className="oc-iui-quiz">
        <div className="oc-iui-quiz-progress" aria-hidden>
          {spec.questions.map((qq, i) => (
            <span
              key={`${i}:${qq.question.slice(0, 8)}`}
              className={cn(
                i === idx && !done && "is-current",
                picks[i] !== null && (picks[i] === qq.answer ? "is-right" : "is-wrong"),
              )}
            />
          ))}
        </div>
        {done ? (
          <div className="oc-iui-quiz-result" aria-live="polite">
            <div className="oc-iui-quiz-score">
              {score}
              <span> / {total}</span>
            </div>
            <p>{score === total ? "全部答对。" : score >= total / 2 ? "答对了一多半,看看错的那几题。" : "再看一遍解析,然后重做一次。"}</p>
            {total > 0 && (
              <ul className="oc-iui-quiz-review" aria-label="逐题复盘">
                {spec.questions.map((qq, i) => {
                  const chosen = picks[i];
                  const right = chosen === qq.answer;
                  return (
                    <li key={`${i}:${qq.question}`} className={cn("oc-iui-quiz-review-item", right ? "is-right" : "is-wrong")}>
                      <div className="oc-iui-quiz-review-head">
                        <span className="oc-iui-quiz-review-q">
                          {i + 1}. <Inline text={qq.question} />
                        </span>
                        <span className={cn("oc-iui-quiz-review-badge", right ? "is-right" : "is-wrong")}>
                          {right ? "答对" : "答错"}
                        </span>
                      </div>
                      <p className="oc-iui-quiz-review-ans">
                        你的答案:{chosen !== null && chosen !== undefined ? `${String.fromCharCode(65 + chosen)}. ${qq.options[chosen] ?? ""}` : "未答"}
                        {!right && ` · 正确答案:${String.fromCharCode(65 + qq.answer)}. ${qq.options[qq.answer] ?? ""}`}
                      </p>
                      {qq.explain && (
                        <p className="oc-iui-quiz-review-explain">
                          <Inline text={qq.explain} />
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            <button type="button" className="oc-iui-btn" onClick={restart}>
              <RotateCcw size={14} aria-hidden />
              再做一次
            </button>
          </div>
        ) : (
          <>
            <p className="oc-iui-quiz-count">
              第 {idx + 1} 题 · 共 {total} 题
            </p>
            <p className="oc-iui-quiz-q">
              <Inline text={q.question} />
            </p>
            {/* biome-ignore lint/a11y/useSemanticElements: 选项是一组按钮,点了即判分,不是表单字段 */}
            <div className="oc-iui-quiz-options" role="group" aria-label="选项">
              {q.options.map((o, i) => {
                const state = !answered ? undefined : i === q.answer ? "right" : i === pick ? "wrong" : "dim";
                return (
                  <button
                    key={`${i}:${o}`}
                    type="button"
                    className={cn("oc-iui-quiz-option", state && `is-${state}`)}
                    disabled={answered || streaming}
                    aria-pressed={pick === i}
                    onClick={() => setPicks((p) => p.map((v, j) => (j === idx ? i : v)))}
                  >
                    <span className="oc-iui-quiz-letter" aria-hidden>
                      {state === "right" ? <Check size={13} strokeWidth={3} /> : state === "wrong" ? <X size={13} strokeWidth={3} /> : String.fromCharCode(65 + i)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <Inline text={o} />
                    </span>
                  </button>
                );
              })}
            </div>
            {(answered || idx > 0) && (
              <div className="oc-iui-quiz-explain" aria-live="polite">
                {answered && (
                  <>
                    <p className={cn("oc-iui-quiz-verdict", pick === q.answer ? "is-right" : "is-wrong")}>
                      {pick === q.answer ? "答对了" : `正确答案是 ${String.fromCharCode(65 + q.answer)}`}
                    </p>
                    {q.explain && (
                      <p>
                        <Inline text={q.explain} />
                      </p>
                    )}
                  </>
                )}
                <div className="oc-iui-quiz-nav">
                  {idx > 0 && (
                    <button type="button" className="oc-iui-btn" onClick={() => setIdx((v) => Math.max(0, v - 1))}>
                      <ArrowLeft size={14} aria-hidden />
                      上一题
                    </button>
                  )}
                  {answered && (
                    <button type="button" className="oc-iui-btn is-primary" onClick={() => setIdx((v) => v + 1)}>
                      {idx + 1 < total ? "下一题" : "看结果"}
                      <ArrowRight size={14} aria-hidden />
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Frame>
  );
}

// ── 表单 ──────────────────────────────────────────────────────────────

type FormValue = string | string[];

function initialValue(f: FormField): FormValue {
  if (f.kind === "chips" && f.multi) return f.value ? f.value.split(/[,,、]/).map((s) => s.trim()).filter((s) => f.options.includes(s)) : [];
  if (f.kind === "select" || f.kind === "chips") return f.value && f.options.includes(f.value) ? f.value : f.kind === "select" ? (f.options[0] ?? "") : "";
  return f.value ?? "";
}

function isFilled(v: FormValue): boolean {
  return Array.isArray(v) ? v.length > 0 : v.trim() !== "";
}

/** 表单 → 一条用户消息(纯文本,模型和人都读得懂)。 */
export function composeFormMessage(spec: FormSpec, values: Record<string, FormValue>): string {
  const lines = spec.fields
    .filter((f) => isFilled(values[f.id] ?? ""))
    .map((f) => {
      const v = values[f.id]!;
      const text = Array.isArray(v) ? v.join("、") : v.trim();
      return `- ${f.label}:${text}${f.unit && f.kind === "number" ? ` ${f.unit}` : ""}`;
    });
  return [spec.title ? `${spec.title}:` : "我的情况:", ...lines].join("\n");
}

function FormFieldControl({
  baseId,
  field: f,
  value: v,
  locked,
  onChange,
}: {
  baseId: string;
  field: FormSpec["fields"][number];
  value: FormValue;
  locked: boolean;
  onChange: (id: string, v: FormValue) => void;
}) {
  const fid = `${baseId}-${f.id}`;
  const label = (
    <span className="oc-iui-field-label">
      {f.label}
      {f.required && <span className="oc-iui-required"> *</span>}
    </span>
  );
  if (f.kind === "chips") {
    const arr = Array.isArray(v) ? v : v ? [v] : [];
    return (
      <fieldset className="oc-iui-field is-full" disabled={locked}>
        <legend className="contents">{label}</legend>
        <div className="oc-iui-chips">
          {f.options.map((o) => {
            const on = arr.includes(o);
            return (
              <button
                key={o}
                type="button"
                className={cn("oc-iui-chip-btn", on && "is-on")}
                aria-pressed={on}
                onClick={() => {
                  if (f.multi) onChange(f.id, on ? arr.filter((x) => x !== o) : [...arr, o]);
                  else onChange(f.id, on ? "" : o);
                }}
              >
                {on && <Check size={13} strokeWidth={2.75} aria-hidden />}
                {o}
              </button>
            );
          })}
        </div>
      </fieldset>
    );
  }
  const isFull = f.kind === "textarea" || f.kind === "text";
  return (
    <div className={cn("oc-iui-field", isFull && "is-full")}>
      <label htmlFor={fid}>{label}</label>
      {f.kind === "select" ? (
        <Select
          id={fid}
          selectClassName="oc-iui-select"
          value={v as string}
          disabled={locked}
          onValueChange={(next) => onChange(f.id, next)}
          options={f.options.map((o) => ({ value: o, label: o }))}
        />
      ) : f.kind === "textarea" ? (
        <textarea
          id={fid}
          className="oc-iui-textarea"
          rows={3}
          value={v as string}
          placeholder={f.placeholder}
          disabled={locked}
          required={f.required}
          onChange={(e) => onChange(f.id, e.target.value)}
        />
      ) : (
        <div className="oc-iui-input-wrap">
          <input
            id={fid}
            className="oc-iui-input"
            type={f.kind === "date" ? "date" : "text"}
            inputMode={f.kind === "number" ? "decimal" : undefined}
            value={v as string}
            placeholder={f.placeholder}
            disabled={locked}
            required={f.required}
            onChange={(e) => onChange(f.id, e.target.value)}
          />
          {f.unit && <span className="oc-iui-field-unit">{f.unit}</span>}
        </div>
      )}
    </div>
  );
}

function computeFormDisabledHint(opts: {
  locked: boolean;
  canSend: boolean;
  hasSend: boolean;
  reason?: Parameters<typeof chatInteractionUnavailableText>[0];
  busy?: boolean;
  missing: FormSpec["fields"];
  hasAnyFilled: boolean;
}): string | null {
  if (opts.locked || opts.canSend) return null;
  if (!opts.hasSend) return opts.reason ? chatInteractionUnavailableText(opts.reason) : null;
  if (opts.busy) return "等待当前回合结束后可提交";
  if (opts.missing.length > 0) {
    const names = opts.missing.slice(0, 3).map((f) => f.label).join("、");
    return `请先填写必填项：${names}${opts.missing.length > 3 ? ` 等 ${opts.missing.length} 项` : ""}`;
  }
  return !opts.hasAnyFilled ? "请至少填写一项内容后再提交" : null;
}

export function FormBlock({ spec, notes, streaming, readOnly, nested }: BlockProps<FormSpec>) {
  const { sendUserText, busy, reason } = useChatInteraction();
  const { sending, send: sendForm } = useSendCardMessage(sendUserText);
  const baseId = useId();
  const [values, setValues] = useState<Record<string, FormValue>>(() => Object.fromEntries(spec.fields.map((f) => [f.id, initialValue(f)])));
  const [sent, setSent] = useState(false);
  const locked = sent || sending || !!readOnly || streaming;
  const missing = spec.fields.filter((f) => f.required && !isFilled(values[f.id] ?? ""));
  const hasAnyFilled = spec.fields.some((f) => isFilled(values[f.id] ?? ""));
  const canSend = !locked && !!sendUserText && !busy && missing.length === 0 && hasAnyFilled;
  const disabledHint = computeFormDisabledHint({
    locked,
    canSend,
    hasSend: !!sendUserText,
    reason,
    busy,
    missing,
    hasAnyFilled,
  });
  const set = (id: string, v: FormValue) => setValues((s) => ({ ...s, [id]: v }));
  return (
    <Frame kind="form" title={spec.title} subtitle={spec.subtitle} notes={notes} streaming={streaming} nested={nested}>
      <form
        className="oc-iui-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!canSend || !sendUserText) return;
          setSent(true);
          void sendForm(composeFormMessage(spec, values), (ok) => {
            if (!ok) setSent(false);
          });
        }}
      >
        {spec.fields.map((f) => (
          <FormFieldControl
            key={f.id}
            baseId={baseId}
            field={f}
            value={values[f.id] ?? ""}
            locked={locked}
            onChange={set}
          />
        ))}
        <div className="oc-iui-form-foot">
          {sent ? (
            <>
              <span className="oc-iui-sent">
                <Check size={14} aria-hidden />
                已发送
              </span>
              {!readOnly && !streaming && !!sendUserText && (
                <button type="button" className="oc-iui-text-btn" onClick={() => setSent(false)}>
                  <RotateCcw size={13} aria-hidden />
                  修改重填
                </button>
              )}
            </>
          ) : (
            <button type="submit" className="oc-iui-btn is-primary" disabled={!canSend}>
              <Send size={14} aria-hidden />
              {spec.submit}
            </button>
          )}
          {disabledHint && <span className="oc-iui-hint">{disabledHint}</span>}
        </div>
      </form>
    </Frame>
  );
}
