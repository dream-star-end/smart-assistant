import { type ReactNode, useCallback, useRef, useState } from "react";
import { Button, Field, Modal, Textarea } from "../../../../components/ui";
import { QUICK_REJECT_REASONS } from "./types";

export type RejectReasonOpts = {
  title: string;
  /** 给审核员看的提示，同时经 Field 接成输入框的 aria-describedby。 */
  body?: ReactNode;
  placeholder?: string;
  confirmText?: string;
  maxLength?: number;
};

/**
 * 改进版退回/拒绝弹窗（单条 / 批量共用）：
 * - 提供高频快捷退回原因标签点击一键填充；
 * - 必填自定义原因输入框，常驻可见标签「拒绝原因」+ aria-required + aria-describedby；
 * - 实时预览「发布者将看到这条说明」，保证退回理由清晰可操作。
 */
export function useRejectReasonPrompt(): [
  (opts: RejectReasonOpts) => Promise<string | null>,
  ReactNode,
] {
  const [opts, setOpts] = useState<RejectReasonOpts | null>(null);
  const [value, setValue] = useState("");
  const resolverRef = useRef<((v: string | null) => void) | null>(null);

  const promptReason = useCallback((o: RejectReasonOpts) => {
    return new Promise<string | null>((resolve) => {
      resolverRef.current?.(null);
      resolverRef.current = resolve;
      setValue("");
      setOpts(o);
    });
  }, []);

  const settle = (v: string | null) => {
    resolverRef.current?.(v);
    resolverRef.current = null;
    setOpts(null);
  };

  const submit = () => {
    const t = value.trim();
    if (t.length === 0) return;
    settle(t);
  };

  const trimmed = value.trim();

  const element = (
    <Modal
      open={opts !== null}
      onOpenChange={(open) => {
        if (!open) settle(null);
      }}
      title={opts?.title}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={() => settle(null)}>
            取消
          </Button>
          <Button variant="danger" onClick={submit} disabled={trimmed.length === 0}>
            {opts?.confirmText ?? "确认退回"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {/* 快捷退回原因标签 */}
        <div className="flex flex-col gap-1.5">
          <span className="text-caption font-medium text-muted">快捷填充常用原因</span>
          <div className="flex flex-wrap gap-1.5">
            {QUICK_REJECT_REASONS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => setValue(preset.text)}
                className="oc-btn-tactile inline-flex min-h-8 items-center rounded-lg border border-border bg-surface px-2.5 py-1 text-caption text-muted outline-none transition-colors hover:border-accent/45 hover:bg-accent-soft/35 hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        <Field label="拒绝原因" hint={opts?.body} required>
          <Textarea
            rows={4}
            value={value}
            maxLength={opts?.maxLength ?? 500}
            placeholder={opts?.placeholder}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            // biome-ignore lint/a11y/noAutofocus: 退回弹窗打开即聚焦输入框是预期交互
            autoFocus
            className="resize-y"
          />
        </Field>

        {/* 发布者视角实时预览 */}
        <div className="flex flex-col gap-1.5">
          <span className="text-caption font-medium text-faint">发布者将看到这条说明</span>
          <div className="oc-callout oc-callout-danger rounded-xl px-3.5 py-2.5 text-meta leading-relaxed text-fg">
            <span className="font-semibold text-danger">审核退回原因：</span>
            {trimmed || (
              <span className="text-faint">（填写原因后，此处将预览发布者看到的完整提示）</span>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );

  return [promptReason, element];
}
