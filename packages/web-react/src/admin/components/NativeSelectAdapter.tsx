import { type ChangeEvent, Children, Fragment, type ReactNode, type SelectHTMLAttributes, forwardRef, isValidElement, useMemo, useState } from "react";
import { Select } from "../../components/ui";
import type { SelectOption } from "../../components/ui/Select";

function extractText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

function extractOptionsFromChildren(children: ReactNode, group?: string): SelectOption[] {
  const out: SelectOption[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    if (child.type === Fragment) {
      out.push(
        ...extractOptionsFromChildren(
          (child.props as { children?: ReactNode }).children,
          group,
        ),
      );
      return;
    }
    if (child.type === "optgroup") {
      const props = child.props as { label?: string; children?: ReactNode };
      out.push(...extractOptionsFromChildren(props.children, props.label));
      return;
    }
    if (child.type === "option") {
      const props = child.props as {
        value?: string | number;
        disabled?: boolean;
        children?: ReactNode;
      };
      const label = extractText(props.children).trim();
      const value = props.value !== undefined ? String(props.value) : label;
      out.push({
        value,
        label: label || value,
        disabled: Boolean(props.disabled),
        ...(group ? { group } : {}),
      });
    }
  });
  return out;
}

export type NativeSelectAdapterProps = Omit<
  SelectHTMLAttributes<HTMLSelectElement>,
  "ref" | "multiple"
>;

/**
 * 兼容旧 `<option>` / `<optgroup>` children + `onChange(e)` 写法的适配器，
 * 内部完全由平台自定义 `ui/Select` 渲染，零侵入升级后台表单下拉框。
 */
export const NativeSelectAdapter = forwardRef<HTMLButtonElement, NativeSelectAdapterProps>(
  (
    {
      className,
      children,
      value,
      defaultValue,
      onChange,
      disabled,
      id,
      name,
      required,
      title,
      "aria-label": ariaLabel,
      "aria-labelledby": ariaLabelledBy,
      "aria-describedby": ariaDescribedBy,
      "aria-invalid": ariaInvalid,
      "aria-required": ariaRequired,
    },
    ref,
  ) => {
    const options = useMemo(() => extractOptionsFromChildren(children), [children]);
    const isControlled = value !== undefined;
    const [internalValue, setInternalValue] = useState<string>(() =>
      defaultValue !== undefined ? String(defaultValue) : (options[0]?.value ?? ""),
    );
    const uncontrolledValue =
      internalValue !== "" || options.some((o) => o.value === internalValue)
        ? internalValue
        : (options[0]?.value ?? "");
    const stringValue = isControlled ? String(value) : uncontrolledValue;

    return (
      <Select
        ref={ref}
        id={id}
        name={name}
        value={stringValue}
        disabled={disabled}
        required={required}
        title={title}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        aria-required={ariaRequired}
        selectClassName={className}
        options={options}
        onValueChange={(nextValue) => {
          if (!isControlled) setInternalValue(nextValue);
          onChange?.({
            target: { value: nextValue, name: name ?? "" },
            currentTarget: { value: nextValue, name: name ?? "" },
          } as ChangeEvent<HTMLSelectElement>);
        }}
      />
    );
  },
);
NativeSelectAdapter.displayName = "NativeSelectAdapter";
