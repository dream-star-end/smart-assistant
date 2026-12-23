import { Brain, Check, Copy, Eye, Play, RefreshCw, Search, Wrench, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DeveloperApiModel, DeveloperApiModelFamily } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { Alert, Badge, Button, Skeleton } from "../../ui";
import { formatContextWindow, formatCreditPrice, protocolMeta } from "./protocolUtils";

type FamilyFilter = "all" | DeveloperApiModelFamily;

const FAMILY_FILTERS: { id: FamilyFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "gpt", label: "GPT" },
  { id: "gemini", label: "Gemini" },
  { id: "claude", label: "Claude" },
  { id: "other", label: "其他" },
];

export function DeveloperModelsPanel({
  models,
  loading,
  error,
  onRetry,
  onTryInPlayground,
}: {
  models: readonly DeveloperApiModel[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onTryInPlayground: (model: DeveloperApiModel) => void;
}) {
  const [query, setQuery] = useState("");
  const [family, setFamily] = useState<FamilyFilter>("all");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const familyCounts = useMemo(() => {
    const counts: Record<FamilyFilter, number> = {
      all: models.length,
      gpt: 0,
      gemini: 0,
      claude: 0,
      other: 0,
    };
    for (const m of models) {
      if (m.family in counts) counts[m.family] += 1;
      else counts.other += 1;
    }
    return counts;
  }, [models]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (family !== "all" && m.family !== family) return false;
      if (!q) return true;
      if (m.id.toLowerCase().includes(q)) return true;
      if (m.display_name.toLowerCase().includes(q)) return true;
      if (m.canonical_id.toLowerCase().includes(q)) return true;
      if (m.aliases.some((a) => a.toLowerCase().includes(q))) return true;
      return false;
    });
  }, [models, family, query]);

  async function copyModelId(id: string) {
    try {
      await navigator.clipboard.writeText(id);
      if (!mountedRef.current) return;
      setCopiedId(id);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedId((curr) => (curr === id ? null : curr));
      }, 1600);
    } catch {
      if (mountedRef.current) setCopiedId(null);
    }
  }

  return (
    <div className="min-w-0 px-5 py-4 md:px-7" data-testid="developer-models-panel">
      {/* Search + Family Filter Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex w-full items-center sm:max-w-xs">
          <Search
            size={14}
            strokeWidth={1.75}
            aria-hidden
            className="pointer-events-none absolute left-2.5 text-faint"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索模型名称或 ID…"
            aria-label="搜索可用模型"
            className="oc-field-control h-8 w-full rounded-lg border border-border-control/35 bg-surface pl-8 pr-7 text-body text-fg outline-none placeholder:text-fg/40 focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 [&::-webkit-search-cancel-button]:hidden"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="清空模型搜索"
              className="absolute right-1.5 flex size-5 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
            >
              <X size={12} strokeWidth={2} />
            </button>
          )}
        </div>

        <fieldset
          className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
          aria-label="按模型家族筛选"
        >
          {FAMILY_FILTERS.map((item) => {
            const active = family === item.id;
            const count = familyCounts[item.id];
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFamily(item.id)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-border bg-surface text-muted hover:border-border-strong hover:text-fg",
                )}
              >
                <span>{item.label}</span>
                <span className="tabular-nums opacity-75">{count}</span>
              </button>
            );
          })}
        </fieldset>
      </div>

      <p className="mt-2.5 text-caption text-faint">
        所有可用模型均支持 OpenAI / Anthropic / Gemini 任一协议跨协议调用；单价单位为 积分 / 百万
        tokens（1M tokens）。
      </p>

      {loading ? (
        <div className="mt-4 space-y-2.5">
          {["sk-1", "sk-2", "sk-3", "sk-4"].map((k) => (
            <Skeleton key={k} className="h-[104px] rounded-xl" />
          ))}
        </div>
      ) : error ? (
        <div className="mt-4">
          <Alert tone="danger" className="text-meta">
            {error}
          </Alert>
          <Button type="button" size="sm" variant="secondary" className="mt-2.5" onClick={onRetry}>
            <RefreshCw size={13} strokeWidth={1.8} />
            重试
          </Button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="oc-surface-recessed mt-4 rounded-xl px-4 py-8 text-center text-meta text-muted">
          {models.length === 0
            ? "当前账号暂无可用的外部 API 模型。"
            : "没有匹配当前筛选条件的模型，试试清空搜索词或切换到「全部」。"}
        </div>
      ) : (
        <ul className="mt-4 flex flex-col gap-2.5" data-testid="developer-models-list">
          {filtered.map((model) => {
            const proto = protocolMeta(model.native_protocol);
            const ctxLabel = formatContextWindow(model.context_window);
            const extraAliases = model.aliases.filter((a) => a && a !== model.id);
            const isCopied = copiedId === model.id;

            return (
              <li
                key={model.id}
                data-model-id={model.id}
                className="oc-surface-card oc-surface-card-hover flex flex-col gap-3 rounded-xl p-3.5 sm:p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-section font-semibold text-fg">
                        {model.display_name}
                      </span>
                      <Badge tone={proto.tone} size="sm">
                        {proto.shortLabel}
                      </Badge>
                      {model.pricing.multiplier && model.pricing.multiplier !== "1x" && (
                        <Badge tone="neutral" size="sm">
                          {model.pricing.multiplier}
                        </Badge>
                      )}
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void copyModelId(model.id)}
                        aria-label={`复制模型 ID ${model.id}`}
                        title="点击复制模型 ID"
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-bg/70 px-2 py-0.5 font-mono text-caption text-fg transition-colors hover:border-border-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span>{model.id}</span>
                        {isCopied ? (
                          <Check size={11} strokeWidth={2.2} className="text-success" />
                        ) : (
                          <Copy size={11} strokeWidth={1.75} className="text-faint" />
                        )}
                      </button>
                      {extraAliases.length > 0 && (
                        <span className="truncate font-mono text-caption text-faint">
                          别名：{extraAliases.slice(0, 2).join(", ")}
                        </span>
                      )}
                    </div>
                  </div>

                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => onTryInPlayground(model)}
                    className="shrink-0"
                  >
                    <Play size={12} strokeWidth={2} />
                    在线调试
                  </Button>
                </div>

                {/* Capabilities + 4-dim Pricing */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {model.supports_thinking && (
                      <Badge
                        tone="info"
                        size="sm"
                        title={
                          model.reasoning_levels.length > 0
                            ? `支持思考档位：${model.reasoning_levels.join(" / ")}`
                            : "支持深度思考"
                        }
                      >
                        <Brain size={11} strokeWidth={1.8} />
                        思考
                      </Badge>
                    )}
                    {model.supports_vision && (
                      <Badge tone="neutral" size="sm">
                        <Eye size={11} strokeWidth={1.8} />
                        视觉
                      </Badge>
                    )}
                    {model.supports_tools && (
                      <Badge tone="neutral" size="sm">
                        <Wrench size={11} strokeWidth={1.8} />
                        工具
                      </Badge>
                    )}
                    {ctxLabel && (
                      <Badge tone="neutral" size="sm">
                        {ctxLabel} 上下文
                      </Badge>
                    )}
                  </div>

                  <dl className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-caption tabular-nums text-muted">
                    <div className="flex items-baseline gap-1">
                      <dt className="text-faint">输入</dt>
                      <dd className="font-mono font-medium text-fg">
                        {formatCreditPrice(model.pricing.input_per_mtok)}
                      </dd>
                    </div>
                    <div className="flex items-baseline gap-1">
                      <dt className="text-faint">输出</dt>
                      <dd className="font-mono font-medium text-fg">
                        {formatCreditPrice(model.pricing.output_per_mtok)}
                      </dd>
                    </div>
                    <div className="flex items-baseline gap-1">
                      <dt className="text-faint">缓存读</dt>
                      <dd className="font-mono text-muted">
                        {formatCreditPrice(model.pricing.cache_read_per_mtok)}
                      </dd>
                    </div>
                    <div className="flex items-baseline gap-1">
                      <dt className="text-faint">缓存写</dt>
                      <dd className="font-mono text-muted">
                        {formatCreditPrice(model.pricing.cache_write_per_mtok)}
                      </dd>
                    </div>
                  </dl>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
