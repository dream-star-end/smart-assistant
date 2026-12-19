import { Copy, FolderInput, Trash2 } from "lucide-react";
import { useMemo } from "react";
import { formatBytes } from "../../lib/chat/download";
import type { ProjectAsset } from "../../lib/types";
import { tableToTsv } from "../iui/toMarkdown";
import { copyTextToClipboard } from "../manage/skillDetail/skillFileHelpers";
import { Button, Checkbox, Select, type SelectOption, useToast } from "../ui";
import { formatFileKindLabel } from "./LibraryFileVisual";
import { classifyAssetCategory, formatAssetSourceLabel, type LibraryProjectOption } from "./libraryUtils";

type ListAsset = Pick<ProjectAsset, "name" | "mime" | "source" | "sessionId" | "sizeBytes">;

function selectionSize(assets: readonly ListAsset[]) {
  let bytes = 0;
  let unknown = 0;
  for (const { sizeBytes } of assets) {
    if (sizeBytes == null || !Number.isFinite(sizeBytes) || sizeBytes < 0) unknown++;
    else bytes += sizeBytes;
  }
  if (!assets.length) return "";
  if (!unknown) return formatBytes(bytes);
  const known = unknown < assets.length ? `已知 ${formatBytes(bytes)} · ` : "";
  return `${known}${unknown} 项大小未知`;
}

function selectionTsv(assets: readonly ListAsset[]) {
  return tableToTsv({
    type: "table",
    columns: ["名称", "类型", "来源", "大小"].map((label) => ({ label, align: "left" as const, bar: false })),
    rows: assets.map((asset) => {
      // 名称字段本身也可能是路径或地址；类型同样只从文件名和 MIME 推断。
      const raw = asset.name.trim();
      const name = /^(?:[a-z][\w+.-]*:\/\/|\/\/|data:|blob:)/i.test(raw)
        ? "未命名文件"
        : raw.split(/[\\/]/).pop()?.trim() || "未命名文件";
      const file = { name, mime: asset.mime };
      return [
        name,
        formatFileKindLabel(file, classifyAssetCategory(file)),
        formatAssetSourceLabel(asset),
        formatBytes(asset.sizeBytes) || "未知",
      ];
    }),
  });
}

export function LibraryBatchBar({
  selectedAssets,
  totalFilteredCount,
  allSelected,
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
  selectedAssets: readonly ListAsset[];
  totalFilteredCount: number;
  allSelected: boolean;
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
  const selectedCount = selectedAssets.length;
  const sizeLabel = useMemo(() => selectionSize(selectedAssets), [selectedAssets]);
  const toast = useToast();

  async function copyList() {
    if (!selectedCount || mutating) return;
    const ok = await copyTextToClipboard(selectionTsv(selectedAssets));
    if (ok) toast(`已复制 ${selectedCount} 个文件的清单`, "success");
    else toast("复制清单失败，请检查剪贴板权限", "error");
  }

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
      className="sticky bottom-3 z-20 flex min-w-0 max-w-full flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-elevated px-2 py-3 shadow-float sm:px-4"
    >
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
        <Checkbox
          label="全选当前"
          checked={allSelected}
          indeterminate={selectedCount > 0 && !allSelected}
          disabled={totalFilteredCount === 0 || mutating}
          onChange={onToggleSelectAll}
        />
        <span data-testid="library-batch-count" className="text-caption font-medium tabular-nums text-muted">
          已选 {selectedCount} 项
          {sizeLabel && ` · ${sizeLabel}`}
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
          variant="secondary"
          size="sm"
          className="gap-1 px-2"
          title="复制名称、类型、来源和大小，可直接粘贴到表格"
          disabled={selectedCount === 0 || mutating}
          onClick={copyList}
        >
          <Copy size={14} className="hidden sm:block" aria-hidden="true" />
          复制清单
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
