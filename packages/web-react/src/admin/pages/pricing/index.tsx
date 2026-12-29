import { Activity, EyeOff, Inbox, RotateCw, Server, Sparkles, Tag, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  EmptyState,
  Modal,
  Textarea,
  useConfirm,
  useToast,
} from "../../../components/ui";
import { cn } from "../../../lib/utils";
import { FilterBar, PageHeader, SearchInput, StatCard, StatCardRow } from "../../components";
import { adminGet, adminSend, ApiError, apiErrorMessage } from "../../lib/adminApi";
import { useAdminPoll } from "../../lib/useAdminPoll";
import { getAdminPage } from "../../routesMeta";
import { fmtYuanPerMtok } from "./helpers";
import { ModelRow, type PriceChange } from "./ModelRow";
import { ProviderCard } from "./ProviderCard";
import type { HealthMode, Inflight, ModelOpsResp, ModelRowData, ProviderData, StatsResp } from "./types";

type ModelVisibilityFilter = "all" | "public_enabled" | "admin" | "disabled";

const MODEL_VISIBILITY_PILLS: readonly { key: ModelVisibilityFilter; label: string }[] = [
  { key: "all", label: "全部模型" },
  { key: "public_enabled", label: "已上架对用户可见" },
  { key: "admin", label: "仅管理员可见" },
  { key: "disabled", label: "已停用" },
];

function PriceChangeTable({ changes }: { changes: PriceChange[] }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="oc-surface-recessed overflow-x-auto rounded-xl px-3 py-2">
        <table className="w-full text-body">
          <thead>
            <tr className="border-b border-border text-left text-caption font-semibold uppercase tracking-wide text-faint">
              <th className="py-1.5 pr-3">项</th>
              <th className="py-1.5 pr-3 text-right">修改前（分 / 百万 Token）</th>
              <th className="py-1.5 text-right">修改后（分 / 百万 Token）</th>
            </tr>
          </thead>
          <tbody>
            {changes.map((c) => (
              <tr key={c.field} className="border-b border-border/60 last:border-0">
                <td className="py-2 pr-3 font-medium text-fg">{c.label}</td>
                <td className="py-2 pr-3 text-right">
                  <div className="font-mono tabular-nums text-muted">{c.from}</div>
                  <div className="text-caption tabular-nums text-faint">{fmtYuanPerMtok(c.from)}</div>
                </td>
                <td className="py-2 text-right">
                  <div className="font-mono font-semibold tabular-nums text-fg">{c.to}</div>
                  <div className="text-caption font-medium tabular-nums text-accent">
                    {fmtYuanPerMtok(c.to)}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="oc-callout oc-callout-warning rounded-lg px-3 py-2 text-meta text-warning">
        保存后新价格立即生效，请核对上方人民币折算单价（100 分 = ¥1.00 / 百万 Token，1 元 = 100 积分）。
      </div>
    </div>
  );
}

function ExtraPromptModal({
  model,
  onClose,
  onSave,
}: {
  model: ModelRowData | null;
  onClose: () => void;
  onSave: (value: string | null) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setText(model?.extra_system_prompt ?? "");
  }, [model]);
  const submit = async () => {
    setSaving(true);
    try {
      await onSave(text.trim() === "" ? null : text);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      open={model !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={model ? `行为补丁 · ${model.model_id}` : "行为补丁"}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" onClick={submit} disabled={saving}>
            {saving ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <label className="text-meta font-medium text-fg">
          模型专属附加提示词
        </label>
        <Textarea
          className="oc-field-control font-mono"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={5}
          maxLength={4096}
          placeholder="留空则不附加。例如：遇到多步任务时请持续推进至全部目标完成并给出清晰结论"
        />
        <div className="oc-callout oc-callout-info rounded-xl px-3.5 py-2.5 text-caption leading-relaxed text-muted">
          将自动附加到该模型的系统提示词末尾。修改仅对<b>新开启的对话</b>生效，
          正在进行中的对话保持原有设定不变。上限 4096 字。
        </div>
      </div>
    </Modal>
  );
}

export default function PricingPage() {
  const meta = getAdminPage("pricing");
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();

  const [models, setModels] = useState<ModelRowData[]>([]);
  const [providers, setProviders] = useState<ProviderData[]>([]);
  const [inflight, setInflight] = useState<Record<string, Inflight | null>>({});
  const [provInflight, setProvInflight] = useState<Record<string, number>>({});
  const [statsMeta, setStatsMeta] = useState<{ source: string; started_at: string | null }>({
    source: "local",
    started_at: null,
  });
  const [rowNonce, setRowNonce] = useState<Record<string, number>>({});
  const [provNonce, setProvNonce] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [extraModel, setExtraModel] = useState<ModelRowData | null>(null);
  const [modelQuery, setModelQuery] = useState("");
  const [visFilter, setVisFilter] = useState<ModelVisibilityFilter>("all");

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (visFilter === "public_enabled" && !(m.enabled && m.visibility === "public")) {
        return false;
      }
      if (visFilter === "admin" && m.visibility !== "admin") {
        return false;
      }
      if (visFilter === "disabled" && m.enabled && m.visibility !== "hidden") {
        return false;
      }
      if (!q) return true;
      return (
        m.model_id.toLowerCase().includes(q) ||
        (m.display_name ?? "").toLowerCase().includes(q) ||
        (m.provider.id ?? "").toLowerCase().includes(q)
      );
    });
  }, [models, modelQuery, visFilter]);

  const summary = useMemo(() => {
    const healthyProv = providers.filter((p) => p.keyConfigured && p.health.effective !== "degraded").length;
    const degradedProv = providers.filter((p) => p.health.effective === "degraded").length;
    const missingKeyProv = providers.filter((p) => !p.keyConfigured).length;
    const publicEnabled = models.filter((m) => m.enabled && m.visibility === "public").length;
    const adminOnly = models.filter((m) => m.enabled && m.visibility === "admin").length;
    const disabledOrHidden = models.filter((m) => !m.enabled || m.visibility === "hidden").length;
    const totalInflight = Object.values(inflight).reduce((acc, fl) => acc + Number(fl?.current ?? 0), 0);
    return {
      healthyProv,
      degradedProv,
      missingKeyProv,
      publicEnabled,
      adminOnly,
      disabledOrHidden,
      restrictedOrDisabled: adminOnly + disabledOrHidden,
      totalInflight,
    };
  }, [providers, models, inflight]);

  const activeFilterCount = (modelQuery.trim() ? 1 : 0) + (visFilter !== "all" ? 1 : 0);

  const modelsRef = useRef<ModelRowData[]>(models);
  modelsRef.current = models;
  const inflightRef = useRef(inflight);
  inflightRef.current = inflight;

  // ── 全量加载(挂载 + 手动刷新)──
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const data = await adminGet<ModelOpsResp>("/model-ops");
        if (!alive) return;
        setModels(data.models ?? []);
        setProviders(data.providers ?? []);
        setInflight(
          Object.fromEntries((data.models ?? []).map((m) => [m.model_id, m.inflight ?? null])),
        );
        setProvInflight(
          Object.fromEntries((data.providers ?? []).map((p) => [p.id, p.inflight_current ?? 0])),
        );
        setStatsMeta({
          source: data.stats?.source ?? "local",
          started_at: data.stats?.started_at ?? null,
        });
      } catch (e) {
        if (alive) setError(e instanceof Error ? e : new Error(String(e)));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [reloadTick]);

  // ── 30s 并发快照轮询:只刷 inflight / provInflight / 提示,绝不重拉全量、不碰行内编辑 ──
  const statsPoll = useAdminPoll<StatsResp>(() => adminGet<StatsResp>("/model-ops/stats"), {
    intervalMs: 30_000,
    enabled: !loading && !error,
    deps: [loading, error],
  });
  useEffect(() => {
    const stats = statsPoll.data;
    if (!stats) return;
    const ms = modelsRef.current;
    const prev = inflightRef.current;
    const nextInflight: Record<string, Inflight | null> = {};
    for (const m of ms) {
      const fresh = stats.by_model?.[m.model_id];
      if (fresh) {
        nextInflight[m.model_id] = {
          current: fresh.current ?? 0,
          peak: fresh.peak ?? 0,
          peak_at: fresh.peak_at ?? null,
        };
      } else if (prev[m.model_id]) {
        // 快照无条目但历史有记录 → 当前归 0,峰值保留(峰值只由后端权威)。
        nextInflight[m.model_id] = { ...(prev[m.model_id] as Inflight), current: 0 };
      } else {
        nextInflight[m.model_id] = null;
      }
    }
    setInflight(nextInflight);
    const provSum: Record<string, number> = {};
    for (const m of ms) {
      provSum[m.provider.id] =
        (provSum[m.provider.id] ?? 0) + Number(nextInflight[m.model_id]?.current ?? 0);
    }
    setProvInflight(provSum);
    setStatsMeta({ source: stats.source, started_at: stats.started_at });
  }, [statsPoll.data]);

  // ── 局部刷新:重拉全量,只替换目标行/卡片(bump nonce → 仅它 remount,其余保留草稿)──
  const refreshModel = async (modelId: string) => {
    try {
      const data = await adminGet<ModelOpsResp>("/model-ops");
      const fresh = (data.models ?? []).find((m) => m.model_id === modelId);
      if (!fresh) {
        setReloadTick((t) => t + 1);
        return;
      }
      setModels((prev) => prev.map((m) => (m.model_id === modelId ? fresh : m)));
      setInflight((prev) => ({ ...prev, [modelId]: fresh.inflight ?? null }));
      setRowNonce((n) => ({ ...n, [modelId]: (n[modelId] ?? 0) + 1 }));
    } catch {
      setReloadTick((t) => t + 1);
    }
  };
  const refreshProvider = async (id: string) => {
    try {
      const data = await adminGet<ModelOpsResp>("/model-ops");
      const fresh = (data.providers ?? []).find((p) => p.id === id);
      if (!fresh) {
        setReloadTick((t) => t + 1);
        return;
      }
      setProviders((prev) => prev.map((p) => (p.id === id ? fresh : p)));
      setProvInflight((prev) => ({ ...prev, [id]: fresh.inflight_current ?? 0 }));
      setProvNonce((n) => ({ ...n, [id]: (n[id] ?? 0) + 1 }));
    } catch {
      setReloadTick((t) => t + 1);
    }
  };

  const errMsg = (e: unknown) => apiErrorMessage(e, "请求失败");

  // ── 写路径回调 ──
  const savePricing = async (
    model: ModelRowData,
    patch: Record<string, unknown>,
    changes: PriceChange[],
  ) => {
    if (changes.length > 0) {
      const ok = await confirm({
        title: `确认价格改动 · ${model.display_name || model.model_id}`,
        body: <PriceChangeTable changes={changes} />,
        confirmText: "确认保存",
      });
      if (!ok) return;
    }
    try {
      await adminSend("PATCH", `/pricing/${encodeURIComponent(model.model_id)}`, patch);
      toast(`${model.model_id} 已保存`, "success");
      await refreshModel(model.model_id);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) toast("数据已被他人修改,请刷新", "error");
      else toast(`保存失败：${errMsg(e)}`, "error");
    }
  };

  const toggleEnabled = async (model: ModelRowData, next: boolean) => {
    if (!next) {
      const ok = await confirm({
        title: `确认下线 ${model.display_name || model.model_id}?`,
        body: "现网用户立即不可选。",
        danger: true,
        confirmText: "确认下线",
      });
      if (!ok) return;
    }
    try {
      await adminSend("PATCH", `/pricing/${encodeURIComponent(model.model_id)}`, {
        enabled: next,
        if_match_lock_version: model.lock_version,
      });
      toast(next ? `${model.model_id} 已上线` : `${model.model_id} 已下线`, "success");
      await refreshModel(model.model_id);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) toast("数据已被他人修改,请刷新", "error");
      else toast(`操作失败：${errMsg(e)}`, "error");
    }
  };

  const saveExtra = async (value: string | null) => {
    if (!extraModel) return;
    try {
      await adminSend("PATCH", `/pricing/${encodeURIComponent(extraModel.model_id)}`, {
        extra_system_prompt: value,
        if_match_lock_version: extraModel.lock_version,
      });
      toast(`${extraModel.model_id} 行为补丁已保存`, "success");
      const id = extraModel.model_id;
      setExtraModel(null);
      await refreshModel(id);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) toast("数据已被他人修改,请刷新", "error");
      else toast(`保存失败：${errMsg(e)}`, "error");
    }
  };

  const saveProvider = async (id: string, body: Record<string, unknown>) => {
    try {
      await adminSend("PUT", `/providers/${encodeURIComponent(id)}`, body);
      toast(`${id} 已保存`, "success");
      await refreshProvider(id);
    } catch (e) {
      toast(`保存失败：${errMsg(e)}`, "error");
    }
  };

  const setHealthMode = async (provider: ProviderData, mode: HealthMode) => {
    const label = mode === "auto" ? "自动" : mode === "forced_degraded" ? "强制降级" : "强制健康";
    const ok = await confirm({
      title: `将「${provider.display_name || provider.id}」降级策略改为「${label}」?`,
      body:
        mode === "forced_healthy"
          ? "强制健康会压住实测降级,请确认服务确实可用。"
          : mode === "forced_degraded"
            ? "强制降级会让该服务商立即被调度回避。"
            : "恢复为自动:按实测健康度调度。",
      danger: mode === "forced_degraded",
    });
    if (!ok) return;
    try {
      await adminSend("PUT", `/providers/${encodeURIComponent(provider.id)}`, { health_mode: mode });
      toast(`${provider.display_name || provider.id} 降级策略 → ${label}`, "success");
      await refreshProvider(provider.id);
    } catch (e) {
      toast(`设置失败：${errMsg(e)}`, "error");
    }
  };

  if (error) {
    return (
      <div className="flex flex-col gap-5">
        <PageHeader icon={Tag} title={meta.title} desc={meta.desc} />
        <div className="oc-surface-card rounded-xl">
          <EmptyState
            icon={Inbox}
            title="加载模型与服务商失败"
            hint={apiErrorMessage(error, "加载失败")}
            action={
              <Button variant="secondary" size="sm" onClick={() => setReloadTick((t) => t + 1)}>
                重试
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={Tag}
        title={meta.title}
        desc={meta.desc}
        actions={
          <Button variant="secondary" size="sm" onClick={() => setReloadTick((t) => t + 1)}>
            <RotateCw size={15} />
            刷新
          </Button>
        }
      />

      <StatCardRow>
        <StatCard
          label="服务商健康"
          value={loading ? "—" : `${summary.healthyProv} / ${providers.length}`}
          hint={
            loading
              ? "加载中…"
              : summary.degradedProv > 0 || summary.missingKeyProv > 0
                ? `降级 ${summary.degradedProv} 家 · 缺 key ${summary.missingKeyProv} 家`
                : "全部健康可用"
          }
          tone={
            loading
              ? "neutral"
              : summary.degradedProv > 0
                ? "danger"
                : summary.missingKeyProv > 0
                  ? "warning"
                  : "success"
          }
          icon={Server}
          loading={loading}
        />
        <StatCard
          label="公开可用模型"
          value={loading ? "—" : summary.publicEnabled.toLocaleString()}
          hint={loading ? "加载中…" : `共 ${models.length} 个模型目录条目`}
          tone="accent"
          icon={Sparkles}
          loading={loading}
        />
        <StatCard
          label="受限 / 已停用"
          value={loading ? "—" : summary.restrictedOrDisabled.toLocaleString()}
          hint={loading ? "加载中…" : `仅管理员 ${summary.adminOnly} · 停用/隐藏 ${summary.disabledOrHidden}`}
          tone={summary.disabledOrHidden > 0 ? "warning" : "neutral"}
          icon={EyeOff}
          loading={loading}
        />
        <StatCard
          label="当前总并发"
          value={loading ? "—" : summary.totalInflight.toLocaleString()}
          hint={statsMeta.source === "local_fallback" ? "本地回退统计口径" : "所有模型实时聚合并发"}
          tone={summary.totalInflight > 0 ? "info" : "neutral"}
          icon={Activity}
          loading={loading}
        />
      </StatCardRow>

      {statsMeta.source === "local_fallback" && (
        <div className="oc-callout oc-callout-warning flex items-center gap-2.5 rounded-xl px-4 py-3 text-meta text-warning">
          <TriangleAlert size={15} className="shrink-0" />
          egress 统计不可达,并发数据可能不完整
        </div>
      )}

      {/* ── 服务商 ── */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
            <Server size={15} strokeWidth={1.9} />
          </span>
          <div className="flex flex-wrap items-baseline gap-2">
            <h2 className="text-title font-semibold tracking-tight text-fg">服务商</h2>
            <span className="text-meta text-faint tabular-nums">
              共 {providers.length} 家 · 点「配置」展开并发上限、订阅到期与备注
            </span>
          </div>
        </div>
        {loading ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="oc-surface-card h-36 animate-pulse rounded-xl" />
            ))}
          </div>
        ) : providers.length === 0 ? (
          <div className="oc-surface-card rounded-xl">
            <EmptyState icon={Inbox} title="无服务商" />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {providers.map((p) => (
              <ProviderCard
                key={`${p.id}:${reloadTick}:${provNonce[p.id] ?? 0}`}
                provider={p}
                inflightCurrent={provInflight[p.id] ?? 0}
                onSave={(body) => saveProvider(p.id, body)}
                onSetHealthMode={(mode) => setHealthMode(p, mode)}
              />
            ))}
          </div>
        )}
      </section>

      {/* ── 模型 ── */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-info size-8 rounded-lg">
            <Sparkles size={15} strokeWidth={1.9} />
          </span>
          <div>
            <div className="flex flex-wrap items-baseline gap-2">
              <h2 className="text-title font-semibold tracking-tight text-fg">模型与定价</h2>
              <span className="text-meta text-faint tabular-nums">
                共 {models.length} 个 · 行内编辑，逐行保存
              </span>
            </div>
            <p className="text-caption text-faint">
              单价按分 / 百万 Token 录入并自动折算人民币元（100 分 = ¥1.00 / 百万 Token，1 元 = 100 积分）；开关上下线与改价保存后立即生效
            </p>
          </div>
        </div>

        {!loading && models.length > 0 && (
          <FilterBar
            activeCount={activeFilterCount}
            onReset={() => {
              setModelQuery("");
              setVisFilter("all");
            }}
          >
            <SearchInput
              value={modelQuery}
              onChange={setModelQuery}
              debounceMs={0}
              placeholder="搜索模型名称、ID 或服务商…"
            />
            <fieldset
              aria-label="模型可见性快捷筛选"
              className="m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0"
            >
              {MODEL_VISIBILITY_PILLS.map((pill) => {
                const active = visFilter === pill.key;
                return (
                  <button
                    key={pill.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setVisFilter(pill.key)}
                    className={cn(
                      "oc-btn-tactile rounded-full px-3 py-1 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
                      active
                        ? "oc-surface-card font-semibold text-accent"
                        : "font-medium text-muted hover:bg-hover hover:text-fg",
                    )}
                  >
                    {pill.label}
                  </button>
                );
              })}
            </fieldset>
            <span className={cn("text-meta text-faint tabular-nums", activeFilterCount === 0 && "ml-auto")}>
              显示 {filteredModels.length} / {models.length} 个
            </span>
          </FilterBar>
        )}

        {loading ? (
          <div className="oc-surface-card h-64 animate-pulse rounded-xl" />
        ) : models.length === 0 ? (
          <div className="oc-surface-card rounded-xl">
            <EmptyState icon={Inbox} title="无模型" />
          </div>
        ) : filteredModels.length === 0 ? (
          <div className="oc-surface-card rounded-xl">
            <EmptyState
              icon={Inbox}
              title="没有符合筛选条件的模型"
              hint="可尝试清空搜索词或切换上方可见性胶囊"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setModelQuery("");
                    setVisFilter("all");
                  }}
                >
                  清除筛选
                </Button>
              }
            />
          </div>
        ) : (
          <div className="oc-surface-card overflow-hidden rounded-xl">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-sm">
                <thead className="sticky top-0 z-[var(--z-sticky)] bg-sidebar dark:bg-elevated">
                  <tr className="border-b border-border text-left text-caption font-semibold uppercase tracking-wide text-faint">
                    <th className="sticky left-0 z-[var(--z-sticky)] whitespace-nowrap border-r border-border/70 bg-sidebar px-3 py-2.5 dark:bg-elevated">
                      模型ID
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5">显示名</th>
                    <th className="whitespace-nowrap px-3 py-2.5">服务商</th>
                    <th className="whitespace-nowrap px-3 py-2.5" title="当前并发;峰值自 egress 启动累计,重启归零">
                      并发
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5">24h 用量</th>
                    <th className="whitespace-nowrap px-3 py-2.5">输入价</th>
                    <th className="whitespace-nowrap px-3 py-2.5">输出价</th>
                    <th className="whitespace-nowrap px-3 py-2.5">缓存读</th>
                    <th className="whitespace-nowrap px-3 py-2.5">缓存写</th>
                    <th className="whitespace-nowrap px-3 py-2.5" title="积分结算倍率（multiplier）">
                      计费倍率
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5">思考深度</th>
                    <th className="whitespace-nowrap px-3 py-2.5">可见性</th>
                    <th className="whitespace-nowrap px-3 py-2.5">状态</th>
                    <th className="sticky right-0 z-[var(--z-sticky)] whitespace-nowrap border-l border-border/70 bg-sidebar px-3 py-2.5 text-right dark:bg-elevated">
                      操作
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {filteredModels.map((m) => (
                    <ModelRow
                      key={`${m.model_id}:${reloadTick}:${rowNonce[m.model_id] ?? 0}`}
                      model={m}
                      inflight={inflight[m.model_id] ?? null}
                      startedAt={statsMeta.started_at}
                      onSavePricing={(patch, changes) => savePricing(m, patch, changes)}
                      onToggleEnabled={(next) => toggleEnabled(m, next)}
                      onOpenExtra={() => setExtraModel(m)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      <ExtraPromptModal model={extraModel} onClose={() => setExtraModel(null)} onSave={saveExtra} />
      {confirmEl}
    </div>
  );
}
