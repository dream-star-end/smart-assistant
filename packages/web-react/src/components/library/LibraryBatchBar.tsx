import { FolderInput, Trash2 } from "lucide-react";
import { useMemo } from "react";
import { Button, Checkbox, Select, type SelectOption } from "../ui";
import type { LibraryProjectOption } from "./libraryUtils";

export function LibraryBatchBar({
  selectedCount,
  totalFilteredCount,
  allSelected,
  someSelected,
  projects,
  targetProjectId,
  assigning,
  deleting,
  onTargetProjectChange,
  onToggleSelectAll,
  onBatchAssign,
  onBatchDelete,
  onExit,
}: {
  selectedCount: number;
  totalFilteredCount: number;
  allSelected: boolean;
  someSelected: boolean;
  projects: ReadonlyArray<LibraryProjectOption>;
  targetProjectId: string;
  assigning: boolean;
  deleting: boolean;
  onTargetProjectChange: (value: string) => void;
  onToggleSelectAll: () => void;
  onBatchAssign: () => void;
  onBatchDelete: () => void;
  onExit: () => void;
}) {
  const mutating = assigning || deleting;

  const projectOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "归属到项目…" },
      ...projects.map((p) => ({ value: p.id, label: p.name })),
      { value: "none", label: "未归属" },
    ],
    [projects],
  );

  return (
    <section
      data-testid="library-batch-bar"
      aria-label="批量管理操作栏"
      className="sticky bottom-3 z-20 flex min-w-0 max-w-full flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-elevated px-4 py-3 shadow-float"
    >
      <div className="flex flex-wrap items-center gap-3">
        <Checkbox
          label="全选当前"
          checked={allSelected}
          indeterminate={someSelected && !allSelected}
          disabled={totalFilteredCount === 0 || mutating}
          onChange={onToggleSelectAll}
        />
        <span data-testid="library-batch-count" className="text-caption font-medium tabular-nums text-muted">
          已选 {selectedCount} 项
        </span>
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Select
          aria-label="批量归属目标项目"
          data-testid="library-batch-project-select"
          value={targetProjectId}
          onValueChange={onTargetProjectChange}
          options={projectOptions}
          disabled={mutating}
          inputSize="sm"
          className="w-auto min-w-[132px] max-w-[190px]"
          selectClassName="h-8 rounded-lg pl-2.5 pr-8 text-caption [@media(hover:none)]:min-h-11"
        />
        <Button
          variant="secondary"
          size="sm"
          loading={assigning}
          disabled={selectedCount === 0 || !targetProjectId || mutating}
          onClick={onBatchAssign}
        >
          {!assigning && <FolderInput size={14} className="mr-1.5" aria-hidden="true" />}
          应用归属
        </Button>
        <Button
          variant="danger"
          size="sm"
          loading={deleting}
          disabled={selectedCount === 0 || mutating}
          onClick={onBatchDelete}
        >
          {!deleting && <Trash2 size={14} className="mr-1.5" aria-hidden="true" />}
          批量删除
        </Button>
        <Button variant="ghost" size="sm" disabled={mutating} onClick={onExit}>
          退出多选
        </Button>
      </div>
    </section>
  );
}
