import type { LucideIcon } from "lucide-react";
import { cn } from "../../lib/utils";
import { Select, type SelectOption } from "./Select";

/**
 * 行内取值选择器:「图标/标签 + 值 ⌄」,无填充框、按内容取宽、44px 触控高(窄屏)。
 * 与「作用范围」同一语法 —— 管理中心里所有"在当前视图里换一个对象"的选择都长这样。
 * 使用自定义 Select 的 ghost 变体，触屏下保持 44px 触控高与 ≥16px 字号。
 */
export function InlineSelect({
  id,
  icon: Icon,
  label,
  value,
  onValueChange,
  options,
  className,
  "aria-label": ariaLabel,
}: {
  id?: string;
  icon?: LucideIcon;
  /** 可见标签(真 <label>)。省略时必须给 aria-label。 */
  label?: string;
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  className?: string;
  "aria-label"?: string;
}) {
  const selected = options.find((o) => o.value === value)?.label;
  return (
    <span className={cn("oc-inline-select flex min-w-0 items-center gap-1", className)}>
      {Icon && <Icon size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-faint" />}
      {label && id && (
        <label htmlFor={id} className="shrink-0 cursor-pointer text-meta text-faint max-md:text-body max-md:text-muted">
          {label}
        </label>
      )}
      <Select
        id={id}
        aria-label={label ? undefined : ariaLabel}
        title={selected}
        value={value}
        onValueChange={onValueChange}
        options={options}
        variant="ghost"
        inputSize="sm"
        className="w-auto min-w-0 max-w-full"
      />
    </span>
  );
}
