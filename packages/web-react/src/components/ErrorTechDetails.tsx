import { Check, ChevronRight, Copy } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "../lib/utils";

/**
 * 「技术详情」的正文:错误码、请求 ID、消息 ID 这些排障信息,一行一项,带「复制」。
 * 放在 Notice 的 details 里时由 Notice 负责折叠;不在 Notice 里的地方(发送失败横幅、
 * 智能体出错面板)用 `collapsible` 自己折叠。默认视图里不出现这些号码；需要时可传
 * `defaultOpen` 默认展开便于排障。
 */
export function ErrorTechDetails({
  text,
  collapsible = false,
  defaultOpen = false,
}: {
  text: string;
  collapsible?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const userToggledRef = useRef(false);
  useEffect(() => {
    if (!userToggledRef.current) setOpen(defaultOpen);
  }, [defaultOpen]);
  const id = useId();
  const lines = text.split("\n");
  const body = (
    <span className="flex items-start gap-2">
      <span data-testid="error-tech-details" className="min-w-0 flex-1 select-text whitespace-pre-wrap break-all">
        {lines.length > 1
          ? lines.map((line, index) => (
              <span key={`${index}-${line}`} className="block">
                {line}
              </span>
            ))
          : text}
      </span>
      <CopyDetailsButton text={text} />
    </span>
  );
  if (!collapsible) return body;
  return (
    <div className="mt-1.5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          userToggledRef.current = true;
          setOpen((v) => !v);
        }}
        className="oc-btn-tactile inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-faint outline-none transition-colors hover:bg-hover hover:text-muted focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
      >
        技术详情
        <ChevronRight
          aria-hidden="true"
          size={12}
          strokeWidth={1.75}
          className={cn("transition-transform duration-200 ease-[var(--ease-spring)]", open && "rotate-90")}
        />
      </button>
      <div
        id={id}
        hidden={!open}
        className="oc-surface-recessed mt-1.5 max-h-48 overflow-auto rounded-lg border border-border/70 px-3 py-2 font-mono text-caption text-muted"
      >
        {body}
      </div>
    </div>
  );
}

/** 剪贴板不可用(非安全上下文、权限被拒)时提示手动选中,正文本身可选中。 */
function CopyDetailsButton({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setState("copied");
          } catch {
            setState("failed");
          }
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setState("idle"), 1600);
        }}
        className={cn(
          "oc-btn-tactile inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 font-sans text-caption font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
          state === "copied"
            ? "bg-success-soft text-success"
            : "text-faint hover:bg-hover hover:text-fg",
        )}
      >
        {state === "copied" ? (
          <Check size={11} strokeWidth={2} aria-hidden="true" />
        ) : (
          <Copy size={11} strokeWidth={1.75} aria-hidden="true" />
        )}
        {state === "copied" ? "已复制" : state === "failed" ? "请手动选中复制" : "复制"}
      </button>
      <span className="sr-only" aria-live="polite">
        {state === "copied" ? "已复制技术详情" : state === "failed" ? "复制失败，请手动选中复制" : ""}
      </span>
    </>
  );
}
