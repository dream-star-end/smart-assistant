import * as RP from "@radix-ui/react-popover";
import { Check, ChevronDown } from "lucide-react";
import {
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../../lib/utils";
import { controlHeightClass } from "./Input";
export {
  SELECT_CONTENT_ATTR,
  isWithinSelectPortal,
  isWithinSelectPortalEvent,
} from "./selectPortal";

export interface SelectOption {
  value: string;
  label: string;
  /** 可选左侧图标（如模型家族图标、状态圆点等） */
  icon?: ReactNode;
  /** 可选第二行精致副标题说明 */
  description?: string;
  /** 可选右侧微标签（如引擎/推荐徽章） */
  badge?: ReactNode;
  disabled?: boolean;
  /** 可选分组名称 */
  group?: string;
}

export type SelectVariant = "default" | "ghost" | "subtle";

export interface SelectProps
  extends Omit<
    ButtonHTMLAttributes<HTMLButtonElement>,
    "value" | "defaultValue" | "onChange" | "children" | "type"
  > {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  /** 未选中时的占位文案。 */
  placeholder?: string;
  /** 高度档位，与 Input 同轴：sm=h-9 / md=h-10（默认）。 */
  inputSize?: "sm" | "md";
  /** 视觉变体：default 表单/顾问卡片；ghost 行内轻量胶囊；subtle 管理工具栏紧凑筛选。 */
  variant?: SelectVariant;
  /** 下拉浮层相对触发器的水平对齐方式。 */
  align?: "start" | "center" | "end";
  /** 控件触发器本体的附加类；外层容器类请用 className。 */
  selectClassName?: string;
  /** 下拉浮层容器的附加类。 */
  contentClassName?: string;
  /** 无可选项时的占位提示。 */
  emptyText?: string;
  /** 自定义触发器内当前选中值的渲染。 */
  renderValue?: (option: SelectOption | undefined) => ReactNode;
  /** 传入 name 时同步输出隐藏 input，保持原生表单提交兼容。 */
  name?: string;
  /** 兼容表单 required 语义，映射到 aria-required。 */
  required?: boolean;
}

const triggerBaseClass =
  "group inline-flex w-full min-w-0 cursor-pointer select-none items-center justify-between rounded-lg border text-left outline-none transition-[border-color,box-shadow,background-color,color] duration-150 focus-visible:ring-2 focus-visible:ring-ring/35 focus-visible:ring-offset-1 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-55 [@media(hover:none)]:min-h-11";

const triggerBoxClass =
  "text-base md:text-sm text-fg data-[state=open]:border-accent/70 data-[state=open]:bg-surface data-[state=open]:ring-2 data-[state=open]:ring-ring/20 dark:data-[state=open]:bg-elevated focus-visible:border-accent/70 aria-[invalid=true]:border-danger/75";

const triggerVariantClasses: Record<SelectVariant, string> = {
  default: `${triggerBoxClass} border-border-control/35 bg-surface/90 shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:border-border-control/60 hover:bg-surface dark:bg-elevated/60 dark:hover:bg-elevated/85 aria-[invalid=true]:bg-danger-soft/30 aria-[invalid=true]:focus-visible:ring-danger/20`,
  ghost:
    "h-8 border-transparent bg-transparent px-2 text-meta font-medium text-fg shadow-none hover:bg-hover active:bg-active data-[state=open]:bg-hover max-md:text-base",
  subtle: `${triggerBoxClass} border-border/80 bg-surface/75 font-medium shadow-none hover:border-border-control/50 hover:bg-hover/70 dark:bg-elevated/45 dark:hover:bg-elevated/75`,
};

function findEnabledIndex(
  options: readonly SelectOption[],
  startIndex: number,
  step: 1 | -1,
): number {
  const len = options.length;
  if (len === 0) return -1;
  for (let i = 0; i < len; i += 1) {
    const idx = (startIndex + step * i + len * 2) % len;
    if (!options[idx]?.disabled) return idx;
  }
  return -1;
}

export const Select = /*#__PURE__*/ (() => {
  const SelectImpl = forwardRef<HTMLButtonElement, SelectProps>(
  (
    {
      className,
      selectClassName,
      contentClassName,
      value,
      onValueChange,
      options,
      placeholder,
      inputSize = "md",
      variant = "default",
      align = "start",
      emptyText = "暂无可选项",
      renderValue,
      disabled,
      id,
      name,
      required,
      title,
      onKeyDown,
      "aria-label": ariaLabel,
      "aria-labelledby": ariaLabelledBy,
      "aria-required": ariaRequired,
      ...props
    },
    ref,
  ) => {
    const [open, setOpen] = useState(false);
    const [activeIndex, setActiveIndex] = useState(-1);
    const uid = useId();
    const listboxId = `${uid}-listbox`;
    const optionId = (idx: number) => `${uid}-opt-${idx}`;

    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const closingByTabRef = useRef(false);
    const typeaheadRef = useRef<{ buffer: string; timer: ReturnType<typeof setTimeout> | null }>({
      buffer: "",
      timer: null,
    });

    const setMergedRef = useCallback(
      (node: HTMLButtonElement | null) => {
        triggerRef.current = node;
        if (typeof ref === "function") {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      },
      [ref],
    );

    const selectedIndex = useMemo(
      () => options.findIndex((o) => o.value === value),
      [options, value],
    );
    const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;

    const initialHighlightIndex = useCallback(
      (preferLast = false): number => {
        if (selectedIndex >= 0 && !options[selectedIndex]?.disabled) {
          return selectedIndex;
        }
        return preferLast
          ? findEnabledIndex(options, options.length - 1, -1)
          : findEnabledIndex(options, 0, 1);
      },
      [options, selectedIndex],
    );

    const handleOpenChange = useCallback(
      (nextOpen: boolean) => {
        if (disabled && nextOpen) return;
        setOpen(nextOpen);
        if (nextOpen) {
          setActiveIndex(initialHighlightIndex(false));
        }
      },
      [disabled, initialHighlightIndex],
    );

    const selectOption = useCallback(
      (opt: SelectOption) => {
        if (opt.disabled) return;
        setOpen(false);
        if (opt.value !== value) {
          onValueChange(opt.value);
        }
      },
      [onValueChange, value],
    );

    // Clear typeahead timer on unmount
    useEffect(() => {
      return () => {
        if (typeaheadRef.current.timer) {
          clearTimeout(typeaheadRef.current.timer);
        }
      };
    }, []);

    // Keep DOM button.value synced and support programmatic `change` events
    // (e.g. testing-library `fireEvent.change(el, { target: { value } })` from
    // legacy native `<select>` callers/tests).
    useEffect(() => {
      const el = triggerRef.current;
      if (!el) return;
      if (el.value !== value) {
        el.value = value;
      }
      const handleNativeChange = () => {
        if (disabled) return;
        const nextVal = el.value;
        const matched = options.find((opt) => opt.value === nextVal && !opt.disabled);
        if (matched) {
          selectOption(matched);
        } else {
          el.value = value;
        }
      };
      el.addEventListener("change", handleNativeChange);
      return () => {
        el.removeEventListener("change", handleNativeChange);
      };
    }, [disabled, options, selectOption, value]);

    // Close automatically if control becomes disabled
    useEffect(() => {
      if (disabled && open) {
        setOpen(false);
      }
    }, [disabled, open]);

    // Scroll active option into view smoothly
    useEffect(() => {
      if (!open || activeIndex < 0) return;
      const node = listRef.current?.querySelector<HTMLElement>(
        `[data-option-index="${activeIndex}"]`,
      );
      node?.scrollIntoView?.({ block: "nearest" });
    }, [open, activeIndex]);

    const runTypeahead = useCallback(
      (char: string) => {
        const state = typeaheadRef.current;
        if (state.timer) clearTimeout(state.timer);
        state.buffer = (state.buffer + char).toLowerCase();
        state.timer = setTimeout(() => {
          state.buffer = "";
          state.timer = null;
        }, 500);

        const len = options.length;
        if (len === 0) return;
        const start = activeIndex >= 0 ? (activeIndex + 1) % len : 0;
        const findMatch = (query: string) => {
          for (let i = 0; i < len; i += 1) {
            const idx = (start + i) % len;
            const opt = options[idx];
            if (opt && !opt.disabled && opt.label.toLowerCase().startsWith(query)) {
              return idx;
            }
          }
          return -1;
        };

        let found = findMatch(state.buffer);
        if (found === -1 && state.buffer.length > 1) {
          state.buffer = char.toLowerCase();
          found = findMatch(state.buffer);
        }
        if (found !== -1) {
          setActiveIndex(found);
        }
      },
      [activeIndex, options],
    );

    const handleTriggerKeyDown = useCallback(
      (e: KeyboardEvent<HTMLButtonElement>) => {
        onKeyDown?.(e);
        if (e.defaultPrevented || disabled) return;

        if (!open) {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            setOpen(true);
            setActiveIndex(initialHighlightIndex(e.key === "ArrowUp"));
            return;
          }
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            setOpen(true);
            setActiveIndex(initialHighlightIndex(false));
            return;
          }
          return;
        }

        const nextMap: Record<string, () => number> = {
          ArrowDown: () => findEnabledIndex(options, activeIndex < 0 ? 0 : activeIndex + 1, 1),
          ArrowUp: () =>
            findEnabledIndex(options, activeIndex < 0 ? options.length - 1 : activeIndex - 1, -1),
          Home: () => findEnabledIndex(options, 0, 1),
          End: () => findEnabledIndex(options, options.length - 1, -1),
        };
        const moveFn = nextMap[e.key];
        if (moveFn) {
          e.preventDefault();
          e.stopPropagation();
          setActiveIndex(moveFn());
          return;
        }
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          const opt = options[activeIndex];
          if (opt && !opt.disabled) selectOption(opt);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          return;
        }
        if (e.key === "Tab") {
          closingByTabRef.current = true;
          setOpen(false);
          return;
        }
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          runTypeahead(e.key);
        }
      },
      [
        activeIndex,
        disabled,
        initialHighlightIndex,
        onKeyDown,
        open,
        options,
        runTypeahead,
        selectOption,
      ],
    );

    const isPlaceholderActive =
      !selectedOption || (selectedOption.value === "" && Boolean(selectedOption.disabled));

    const paddingClass =
      variant === "ghost"
        ? "gap-1.5"
        : inputSize === "sm"
          ? "gap-2 pl-3 pr-2.5"
          : "gap-2 pl-3.5 pr-3";

    const heightClass = variant === "ghost" ? undefined : controlHeightClass[inputSize];

    return (
      <span
        className={cn(
          "relative inline-flex w-full",
          variant === "ghost" && "w-auto",
          className,
        )}
      >
        {name ? (
          <input type="hidden" name={name} value={value} disabled={disabled} />
        ) : null}
        <RP.Root open={open} onOpenChange={handleOpenChange}>
          <RP.Trigger asChild>
            <button
              ref={setMergedRef}
              id={id}
              type="button"
              // biome-ignore lint/a11y/useSemanticElements: 自定义 Popover 下拉替代原生 select，遵循 WAI-ARIA select-only combobox 规范
              role="combobox"
              aria-haspopup="listbox"
              aria-expanded={open}
              aria-controls={open ? listboxId : undefined}
              aria-activedescendant={
                open && activeIndex >= 0 ? optionId(activeIndex) : undefined
              }
              aria-label={ariaLabel}
              aria-labelledby={ariaLabelledBy}
              aria-required={ariaRequired ?? (required ? true : undefined)}
              disabled={disabled}
              title={title ?? selectedOption?.label}
              data-oc-select-trigger=""
              data-variant={variant}
              data-value={value}
              value={value}
              onKeyDown={handleTriggerKeyDown}
              className={cn(
                triggerBaseClass,
                triggerVariantClasses[variant],
                heightClass,
                paddingClass,
                selectClassName,
              )}
              {...props}
            >
              <span className="flex min-w-0 flex-1 items-center gap-2 text-left">
                {renderValue ? (
                  renderValue(selectedOption)
                ) : selectedOption && !isPlaceholderActive ? (
                  <>
                    {selectedOption.icon ? (
                      <span className="inline-flex shrink-0 items-center justify-center">
                        {selectedOption.icon}
                      </span>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate">
                      {selectedOption.label}
                    </span>
                    {selectedOption.badge ? (
                      <span className="shrink-0">{selectedOption.badge}</span>
                    ) : null}
                  </>
                ) : (
                  <span className="min-w-0 flex-1 truncate text-fg/45">
                    {selectedOption?.label ?? placeholder ?? ""}
                  </span>
                )}
              </span>
              <ChevronDown
                size={14}
                strokeWidth={1.85}
                aria-hidden="true"
                className="shrink-0 text-faint/90 transition-[transform,color] duration-200 ease-out group-hover:text-fg/75 group-data-[state=open]:rotate-180 group-data-[state=open]:text-accent group-disabled:opacity-45"
              />
            </button>
          </RP.Trigger>

          <RP.Portal>
            <RP.Content
              align={align}
              sideOffset={6}
              collisionPadding={8}
              data-oc-select-content=""
              data-sheet-no-drag=""
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                if (!closingByTabRef.current) {
                  triggerRef.current?.focus();
                }
                closingByTabRef.current = false;
              }}
              onEscapeKeyDown={(e) => {
                e.stopPropagation();
              }}
              className={cn(
                "oc-surface-popover pointer-events-auto z-[var(--z-select-portal)] min-w-[var(--radix-popover-trigger-width)] max-w-[min(24rem,calc(100vw-1rem))] overflow-hidden rounded-xl text-fg outline-none",
                "ring-1 ring-inset ring-white/40 dark:ring-white/[0.06]",
                "origin-[var(--radix-popover-content-transform-origin)] data-[state=open]:animate-pop data-[state=closed]:oc-pop-out",
                contentClassName,
              )}
            >
              <div
                ref={listRef}
                id={listboxId}
                // biome-ignore lint/a11y/useSemanticElements: 自定义 Popover 列表容器，配合 aria-activedescendant 与 combobox 协作
                role="listbox"
                tabIndex={-1}
                aria-label={ariaLabel}
                aria-labelledby={ariaLabelledBy}
                onWheel={(e) => e.stopPropagation()}
                onTouchMove={(e) => e.stopPropagation()}
                className="max-h-[min(19rem,var(--radix-popover-content-available-height,19rem))] overflow-y-auto overscroll-contain p-1.5 outline-none"
              >
                {options.length === 0 ? (
                  <div className="px-3 py-4 text-center text-caption text-faint">
                    {emptyText}
                  </div>
                ) : (
                  options.map((opt, idx) => {
                    const isSelected = opt.value === value;
                    const isHighlighted = idx === activeIndex;
                    const prevGroup = idx > 0 ? options[idx - 1]?.group : undefined;
                    const showGroupHeader = Boolean(opt.group && opt.group !== prevGroup);

                    return (
                      <div key={`${opt.value}::${idx}`}>
                        {showGroupHeader ? (
                          <div
                            role="presentation"
                            className={cn(
                              "select-none px-2.5 pb-1 text-micro font-semibold uppercase tracking-wider text-faint",
                              idx > 0 ? "mt-1.5 border-t border-border/60 pt-2" : "pt-1",
                            )}
                          >
                            {opt.group}
                          </div>
                        ) : null}
                        <button
                          type="button"
                          id={optionId(idx)}
                          // biome-ignore lint/a11y/useSemanticElements: 富内容下拉选项（含图标/描述/徽标）无法使用原生 option 元素
                          role="option"
                          tabIndex={-1}
                          aria-selected={isSelected}
                          aria-disabled={opt.disabled || undefined}
                          data-option-index={idx}
                          data-value={opt.value}
                          data-selected={isSelected ? "true" : undefined}
                          data-highlighted={isHighlighted ? "true" : undefined}
                          data-disabled={opt.disabled ? "true" : undefined}
                          onMouseEnter={() => {
                            if (!opt.disabled) setActiveIndex(idx);
                          }}
                          onMouseDown={(e) => {
                            e.preventDefault();
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (opt.disabled) return;
                            selectOption(opt);
                          }}
                          className={cn(
                            "flex w-full cursor-pointer select-none gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-body outline-none transition-[background-color,color] duration-120 [@media(hover:none)]:min-h-11",
                            opt.description ? "items-start" : "items-center",
                            opt.disabled && "pointer-events-none cursor-not-allowed opacity-45",
                            !opt.disabled &&
                              isSelected &&
                              (isHighlighted
                                ? "bg-accent-soft font-medium text-fg"
                                : "bg-accent-soft/85 font-medium text-fg"),
                            !opt.disabled && !isSelected && isHighlighted && "bg-hover text-fg",
                            !opt.disabled && !isSelected && !isHighlighted && "text-fg/90",
                          )}
                        >
                          {opt.icon ? (
                            <span
                              className={cn(
                                "inline-flex shrink-0 items-center justify-center",
                                opt.description ? "mt-0.5" : "",
                              )}
                            >
                              {opt.icon}
                            </span>
                          ) : null}
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="min-w-0 flex-1 truncate leading-snug">
                                {opt.label}
                              </span>
                              {opt.badge ? (
                                <span className="shrink-0">{opt.badge}</span>
                              ) : null}
                            </span>
                            {opt.description ? (
                              <span className="mt-0.5 text-caption font-normal leading-snug text-muted">
                                {opt.description}
                              </span>
                            ) : null}
                          </span>
                          <span
                            className={cn(
                              "inline-flex size-4 shrink-0 items-center justify-center",
                              opt.description ? "mt-0.5" : "",
                            )}
                          >
                            {isSelected ? (
                              <Check
                                size={14}
                                strokeWidth={2.25}
                                aria-hidden="true"
                                className="text-accent"
                              />
                            ) : null}
                          </span>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </RP.Content>
          </RP.Portal>
        </RP.Root>
      </span>
    );
  },
);
  SelectImpl.displayName = "Select";
  return SelectImpl;
})();
