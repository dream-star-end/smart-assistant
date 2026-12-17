import { Select } from "./Select";

export function ProjectScopeSelect({
  scope,
  id,
  className,
  disabled,
  variant = "full",
}: {
  scope: {
    token: string;
    setToken: (value: string) => void;
    selectOptions: { value: string; label: string; disabled?: boolean }[];
    workProjects: readonly { id: string }[];
    loading: boolean;
  };
  id?: string;
  className?: string;
  disabled?: boolean;
  /** Taskboard/Cost/Weekly: work/all/none only — never unbound chat ids. */
  variant?: "full" | "work";
}) {
  const { token, setToken, selectOptions, workProjects, loading } = scope;
  const options =
    variant === "work"
      ? selectOptions.filter(
          (o) => o.value === "all" || o.value === "none" || workProjects.some((w) => w.id === o.value),
        )
      : selectOptions;
  const value = options.some((o) => o.value === token) ? token : "all";
  const selectedLabel = options.find((o) => o.value === value)?.label;
  return (
    <Select
      id={id}
      aria-label="项目范围"
      data-testid={variant === "work" ? "project-scope-select-work" : "project-scope-select"}
      value={value}
      title={selectedLabel}
      onValueChange={setToken}
      options={options}
      inputSize="sm"
      disabled={disabled || loading}
      className={className ?? "w-56"}
    />
  );
}
