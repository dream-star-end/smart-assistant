import type { ReactNode } from "react";
import { NativeSelectAdapter } from "../../components/NativeSelectAdapter";

/** 表单字段包裹(egressProxies 页本地副本,避免跨 page 目录耦合)。 */
export function Field({
  label,
  hint,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: label 经 children 隐式关联表单控件(Input/Select/Textarea)
    <label className="flex flex-col gap-1.5">
      <span className="text-meta font-medium text-fg">{label}</span>
      {children}
      {hint && <span className="text-[11.5px] leading-snug text-faint">{hint}</span>}
    </label>
  );
}

/** 表单下拉选择，底层统一走平台自定义 ui/Select。 */
export const Select = NativeSelectAdapter;
