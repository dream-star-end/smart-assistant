import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "../../lib/utils";
import { IconButton } from "./IconButton";
import { Select } from "./Select";

/**
 * offset/limit 分页条(与后端 `?offset=&limit=` 约定一致)。
 *  - 传 total → 精确页码（第 X / Y 页）+ 末页禁用;
 *  - 不传 total → 用本页 count 判末页(count < limit 即末页,keyset 分页常用);
 *  - 可选传 pageSizeOptions + onLimitChange → 紧凑每页条数切换。
 *
 * 触控靶不在这里补:两个箭头用的是 <IconButton/>,44px 命中面已经由该原语的 size 轴
 * 下沉(每档都带 `[@media(hover:none)]:size-11`)。
 */
export function Pagination({
  offset,
  limit,
  count,
  total,
  onChange,
  pageSizeOptions,
  onLimitChange,
  className,
}: {
  offset: number;
  limit: number;
  /** 当前页返回的行数(用于无 total 时判末页)。 */
  count: number;
  total?: number;
  onChange: (nextOffset: number) => void;
  /** 可选每页条数候选（如 `[20, 50, 100]`），需与 `onLimitChange` 配合。 */
  pageSizeOptions?: readonly number[];
  /** 每页条数变更回调（由调用方决定是否重置 offset=0）。 */
  onLimitChange?: (nextLimit: number) => void;
  className?: string;
}) {
  const safeLimit = Math.max(1, limit);
  const atStart = offset <= 0;
  const atEnd = total !== undefined ? offset + safeLimit >= total : count < safeLimit;
  const from = count === 0 ? 0 : offset + 1;
  const to = offset + count;
  const totalPages = total !== undefined ? Math.max(1, Math.ceil(total / safeLimit)) : undefined;
  const currentPage =
    totalPages !== undefined
      ? Math.min(totalPages, Math.floor(Math.max(0, offset) / safeLimit) + 1)
      : undefined;

  const sizeOptions =
    pageSizeOptions && pageSizeOptions.length > 0 && onLimitChange
      ? (pageSizeOptions.includes(limit) ? pageSizeOptions : [...pageSizeOptions, limit].sort((a, b) => a - b)).map(
          (n) => ({ value: String(n), label: `${n} 条/页` }),
        )
      : null;

  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-2.5 px-1 py-2", className)}>
      <p className="text-meta font-medium text-faint tabular-nums">
        {total !== undefined ? `${from}–${to} / 共 ${total}` : `${from}–${to}`}
      </p>
      <div className="flex items-center gap-2">
        {sizeOptions && onLimitChange && (
          <Select
            variant="subtle"
            inputSize="sm"
            aria-label="每页条数"
            value={String(limit)}
            options={sizeOptions}
            onValueChange={(v) => {
              const next = Number(v);
              if (Number.isFinite(next) && next > 0 && next !== limit) onLimitChange(next);
            }}
            className="w-auto"
            selectClassName="h-8 w-auto gap-1.5 px-2.5 text-meta tabular-nums"
          />
        )}
        <div className="oc-surface-recessed inline-flex items-center gap-0.5 rounded-lg p-0.5">
          <IconButton
            size="sm"
            shape="square"
            disabled={atStart}
            onClick={() => onChange(Math.max(0, offset - safeLimit))}
            title="上一页"
            aria-label="上一页"
            className="hover:bg-surface hover:shadow-soft"
          >
            <ChevronLeft size={16} />
          </IconButton>
          {currentPage !== undefined && totalPages !== undefined && (
            <span className="px-2 text-meta font-medium text-muted tabular-nums">
              第 {currentPage} / {totalPages} 页
            </span>
          )}
          <IconButton
            size="sm"
            shape="square"
            disabled={atEnd}
            onClick={() => onChange(offset + safeLimit)}
            title="下一页"
            aria-label="下一页"
            className="hover:bg-surface hover:shadow-soft"
          >
            <ChevronRight size={16} />
          </IconButton>
        </div>
      </div>
    </div>
  );
}
