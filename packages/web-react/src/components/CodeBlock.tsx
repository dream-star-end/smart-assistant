import { Check, ChevronDown, ChevronUp, Code2, Copy, PanelRightOpen, Terminal, WrapText } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { dispatchWorkbenchProjection } from "../lib/chat/inspectorState";
import { cn } from "../lib/utils";
import { useToast } from "./ui";

/** 剪贴板不可用(http 非安全上下文 / 权限被拒)时的提示,与 chat/cards 的复制按钮同文案。 */
const COPY_FAILED_TOAST = "复制失败，请手动选中文本复制";

const WRAP_KEY = "oc_v5_code_wrap";

function readCodeWrap(): boolean {
  try {
    return localStorage.getItem(WRAP_KEY) === "1";
  } catch {
    return false;
  }
}

const WRAP_EVENT = "oc:code-wrap";

function writeCodeWrap(on: boolean): void {
  try {
    localStorage.setItem(WRAP_KEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
  // 同页其它代码块跟着切(偏好本来就是全局的,只是之前只在下次挂载时生效)。
  window.dispatchEvent(new CustomEvent(WRAP_EVENT, { detail: on }));
}

/** 超过这么多行的历史代码块默认折叠;流式中看着生成的块保持展开,结束时不跳动(OCV5-421)。 */
export const CODE_COLLAPSE_LINES = 40;
const COLLAPSED_LINES = 24;

export function CodeBlock({
  language,
  children,
  live = false,
  lineCount = 0,
  dockable = true,
}: {
  language?: string;
  children: ReactNode;
  /** 挂载时正文仍在流式生成:不折叠(用户正看着它长出来)。 */
  live?: boolean;
  lineCount?: number;
  /** 是否在顶栏展示「在工作台展开」投射按钮（只读站内信/教程预览关闭）。 */
  dockable?: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(readCodeWrap);
  const canCollapse = !live && lineCount > CODE_COLLAPSE_LINES;
  // 只在挂载时决定一次;之后行数增长 / live 翻转都不再收起。
  const [collapsed, setCollapsed] = useState(() => canCollapse);
  const toast = useToast();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const onWrap = (e: Event) => setWrap(!!(e as CustomEvent<boolean>).detail);
    const onStorage = (e: StorageEvent) => {
      if (e.key === null) {
        setWrap(false);
        return;
      }
      if (e.key !== WRAP_KEY) return;
      setWrap(e.newValue === "1");
    };
    window.addEventListener(WRAP_EVENT, onWrap);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(WRAP_EVENT, onWrap);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const copy = async () => {
    const text = ref.current?.textContent ?? "";
    try {
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      // 不再静默吞掉:用户得知道复制没成功(无 Provider 的子树里 useToast 是 no-op,不会抛)。
      toast(COPY_FAILED_TOAST, "error");
    }
  };

  const toggleWrap = () => {
    writeCodeWrap(!wrap);
  };

  const dockToWorkbench = () => {
    const raw = ref.current?.textContent ?? "";
    const code = raw.replace(/\n$/, "");
    const lines = lineCount > 0 ? lineCount : code ? code.split("\n").length : 1;
    dispatchWorkbenchProjection({
      kind: "code",
      language,
      code,
      lineCount: lines,
    });
  };

  const isShell = /^(?:sh|bash|zsh|shell|console|terminal|powershell|cmd)$/i.test(language || "");
  const LangIcon = isShell ? Terminal : Code2;
  const showLineNumbers = !wrap && lineCount > 1 && lineCount <= 500;
  const gutterCount = collapsed ? Math.min(lineCount, COLLAPSED_LINES + 2) : lineCount;

  return (
    // overflow-clip(而非 hidden)不建立滚动容器,表头才能 sticky 在聊天滚动区顶部:长代码块
    // 展开后滚到中段,「换行 / 工作台 / 复制」仍在手边。inline overflow:clip 覆盖 styles.css 里的 overflow:hidden。
    <div className="oc-code-shell my-4 overflow-clip rounded-xl" style={{ overflow: "clip" }}>
      {/* 极简代码顶栏:清淡浅雾/深炭底槽 + 严格走 --z-sticky（低于 --z-header）吸顶 + 一键投射与复制回执。 */}
      <div className="oc-code-shell-header sticky top-0 z-[var(--z-sticky)] flex items-center justify-between gap-2 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-caption font-medium tracking-wide text-muted">
            <LangIcon size={13} strokeWidth={1.65} aria-hidden="true" className="shrink-0 text-faint" />
            <span className="truncate">{language || "code"}</span>
          </span>
          {lineCount > 0 && (
            <span className="hidden shrink-0 font-mono text-micro tabular-nums text-faint sm:inline">
              {lineCount} 行
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canCollapse && !collapsed && (
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              aria-label="收起代码块"
              className="oc-btn-tactile flex items-center justify-center gap-1 rounded-md px-2 py-1 text-caption font-medium text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 max-sm:min-w-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11 [@media(hover:none)]:px-3"
            >
              <ChevronUp size={13} strokeWidth={1.65} />
              收起
            </button>
          )}
          <button
            type="button"
            onClick={toggleWrap}
            aria-label="换行"
            aria-pressed={wrap}
            title={wrap ? "取消换行" : "换行"}
            className={cn(
              "oc-btn-tactile flex items-center justify-center gap-1.5 rounded-md border px-2 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 max-sm:min-w-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11 [@media(hover:none)]:px-3",
              wrap
                ? "border-accent/30 bg-accent-soft text-accent"
                : "border-transparent text-faint hover:bg-hover hover:text-fg",
            )}
          >
            <WrapText size={13} strokeWidth={1.65} aria-hidden="true" />
            <span className="hidden sm:inline">换行</span>
          </button>
          {dockable && (
            <button
              type="button"
              onClick={dockToWorkbench}
              aria-label="在工作台展开"
              title="在工作台展开"
              data-testid="codeblock-dock-workbench"
              className="oc-btn-tactile flex items-center justify-center gap-1.5 rounded-md border border-transparent px-2 py-1 text-caption font-medium text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 max-sm:min-w-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11 [@media(hover:none)]:px-3"
            >
              <PanelRightOpen size={13} strokeWidth={1.65} aria-hidden="true" />
              <span className="hidden sm:inline">工作台</span>
            </button>
          )}
          <button
            type="button"
            onClick={copy}
            className={cn(
              "oc-btn-tactile flex min-w-[4.5rem] items-center justify-center gap-1.5 rounded-md border px-2 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3",
              copied
                ? "border-success/30 bg-success-soft text-success"
                : "border-transparent text-faint hover:bg-hover hover:text-fg",
            )}
          >
            {copied ? (
              <Check size={13} strokeWidth={2} className="oc-check-pop" aria-hidden="true" />
            ) : (
              <Copy size={13} strokeWidth={1.65} aria-hidden="true" />
            )}
            {copied ? "已复制" : "复制"}
          </button>
        </div>
      </div>
      <div className="relative">
        <pre
          data-code-collapsed={collapsed || undefined}
          style={collapsed ? { maxHeight: `calc(${COLLAPSED_LINES} * 1.7 * 13px + 1.5rem)` } : undefined}
          className={cn(
            "m-0 overflow-x-auto px-4 py-3.5 text-body leading-[1.7] [scrollbar-width:thin]",
            showLineNumbers && "flex items-start",
            collapsed && "overflow-y-hidden",
            wrap && "whitespace-pre-wrap break-words",
          )}
        >
          {showLineNumbers && (
            <span
              aria-hidden="true"
              data-testid="codeblock-line-numbers"
              className="oc-code-line-numbers sticky left-0 z-[1] -ml-4 mr-4 shrink-0 select-none border-r border-[var(--fg-6)] bg-code pl-4 pr-3.5 text-right font-mono text-body leading-[1.7] tabular-nums text-faint/55"
            >
              {Array.from({ length: gutterCount }, (_, i) => (
                <span key={i + 1} className="block">
                  {i + 1}
                </span>
              ))}
            </span>
          )}
          <code ref={ref} className="min-w-0 flex-1 font-mono">
            {children}
          </code>
        </pre>
        {collapsed && (
          <div className="absolute inset-x-0 bottom-0 flex h-24 items-end justify-center bg-gradient-to-b from-transparent via-code/80 to-code pb-3">
            <button
              type="button"
              onClick={() => setCollapsed(false)}
              className="oc-btn-tactile oc-btn-secondary-craft flex items-center gap-1.5 rounded-full border border-border bg-surface px-3.5 py-1.5 text-caption font-medium text-fg shadow-soft transition-colors hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-4"
            >
              <ChevronDown size={13} strokeWidth={1.65} />
              展开全部（{lineCount} 行）
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
