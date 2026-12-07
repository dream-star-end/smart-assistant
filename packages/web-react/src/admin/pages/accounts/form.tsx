import type { ReactNode } from "react";
import { cn } from "../../../lib/utils";
import { NativeSelectAdapter } from "../../components/NativeSelectAdapter";

/**
 * 表单字段包裹:标签 + 控件 + 可选说明。account/proxy/group 表单共用排版。
 * (只在本页 accounts 目录内使用;egressProxies/accountGroups 各有同名轻拷贝,
 *  避免跨 page 目录耦合 —— 页面 agent 只拥有自己目录。)
 */
export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: label 经 children 隐式关联表单控件(Input/Select/Textarea)
    <label className={cn("flex flex-col gap-1.5", className)}>
      <span className="text-meta font-medium text-fg">{label}</span>
      {children}
      {hint && <span className="text-[11.5px] leading-snug text-faint">{hint}</span>}
    </label>
  );
}

/** 表单下拉选择，底层统一走平台自定义 ui/Select。 */
export const Select = NativeSelectAdapter;
