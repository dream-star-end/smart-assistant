import { CheckCircle2, Inbox, Lock, Search, ShieldCheck, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, EmptyState, Input, Spinner, useConfirm, useToast } from "../../../components/ui";
import { type Column, DataTable, FilterBar, PageHeader, StatCard, StatCardRow } from "../../components";
import { adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";
import { useAdminRoute } from "../../router";
import { getAdminPage } from "../../routesMeta";

type PricingRow = {
  model_id: string;
  display_name: string | null;
  visibility: string;
  enabled: boolean;
};
type GrantRow = { model_id: string };
type UserCandidate = { id: string; email: string | null };

const VISIBILITY_LABELS: Record<string, string> = {
  admin: "仅管理员",
  hidden: "已隐藏",
  public: "公开",
};

function UserCandidatesSection({
  candidates,
  onSelect,
}: {
  candidates: UserCandidate[];
  onSelect: (uid: string, email: string) => void;
}) {
  return (
    <section
      aria-label="匹配用户候选列表"
      className="oc-surface-card flex flex-col gap-2.5 rounded-xl p-4"
    >
      <div className="flex items-center gap-2 text-section font-semibold text-fg">
        <Users size={15} className="text-accent" />
        <span>找到 {candidates.length} 名匹配用户，请点击选择目标用户</span>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {candidates.map((u) => (
          <button
            key={u.id}
            type="button"
            onClick={() => onSelect(String(u.id), u.email || "")}
            className="oc-surface-recessed oc-btn-tactile flex items-center justify-between gap-3 rounded-lg px-3.5 py-2.5 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <div className="min-w-0">
              <div className="truncate text-body font-medium text-fg">{u.email || "未填写邮箱"}</div>
              <div className="font-mono text-caption text-faint">UID {u.id}</div>
            </div>
            <Badge tone="accent" size="sm">
              选择
            </Badge>
          </button>
        ))}
      </div>
    </section>
  );
}

export default function ModelGrantsPage() {
  const meta = getAdminPage("modelGrants");
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const { params } = useAdminRoute();

  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<{ uid: string; email: string } | null>(null);
  const [candidates, setCandidates] = useState<UserCandidate[]>([]);
  const [searching, setSearching] = useState(false);

  const pricingCache = useRef<PricingRow[] | null>(null);
  const lastAutoUserRef = useRef<string | null>(null);
  const [restricted, setRestricted] = useState<PricingRow[]>([]);
  const [grantedSet, setGrantedSet] = useState<Set<string>>(new Set());
  const [loadingGrants, setLoadingGrants] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [togglingModel, setTogglingModel] = useState<string | null>(null);

  const loadGrants = useCallback(async (uid: string) => {
    setLoadingGrants(true);
    setError(null);
    try {
      if (!pricingCache.current) {
        const pr = await adminGet<{ rows: PricingRow[] }>("/pricing");
        pricingCache.current = pr.rows ?? [];
      }
      const grantsResp = await adminGet<{ rows: GrantRow[] }>(
        `/users/${encodeURIComponent(uid)}/model-grants`,
      );
      setGrantedSet(new Set((grantsResp.rows ?? []).map((g) => g.model_id)));
      // 只列需要授权的受限模型。
      setRestricted(
        (pricingCache.current ?? []).filter((p) => (p.visibility || "public") !== "public"),
      );
    } catch (e) {
      setError(apiErrorMessage(e, "加载失败"));
    } finally {
      setLoadingGrants(false);
    }
  }, []);

  const selectUser = useCallback(
    async (uid: string, email: string) => {
      setCandidates([]);
      setSelected({ uid, email });
      await loadGrants(uid);
    },
    [loadGrants],
  );

  const runSearch = useCallback(
    async (raw?: string) => {
      const q = (raw ?? query).trim();
      if (!q) {
        toast("请输入用户邮箱或 UID", "info");
        return;
      }
      setSearching(true);
      setCandidates([]);
      try {
        if (/^\d+$/.test(q)) {
          const detail = await adminGet<{ user?: { id: string; email: string } }>(
            `/users/${encodeURIComponent(q)}/detail`,
          );
          const uid = String(detail.user?.id ?? q);
          const email = detail.user?.email ?? "";
          await selectUser(uid, email);
          return;
        }
        const data = await adminGet<{ rows: UserCandidate[] }>("/users", {
          q,
          limit: 8,
        });
        const rows = data.rows ?? [];
        if (rows.length === 0) {
          toast("未找到匹配的用户", "info");
          return;
        }
        const exact = rows.find((r) => (r.email || "").toLowerCase() === q.toLowerCase());
        if (exact) {
          await selectUser(String(exact.id), exact.email || "");
          return;
        }
        if (rows.length === 1) {
          await selectUser(String(rows[0].id), rows[0].email || "");
          return;
        }
        setSelected(null);
        setCandidates(rows);
      } catch (e) {
        toast(`查询失败：${apiErrorMessage(e, "请求失败")}`, "error");
      } finally {
        setSearching(false);
      }
    },
    [query, selectUser, toast],
  );

  // 支持 URL 深链 #tab=modelGrants&user=... 自动预查。
  useEffect(() => {
    const deepUser = params.user?.trim();
    if (!deepUser || deepUser === lastAutoUserRef.current) return;
    lastAutoUserRef.current = deepUser;
    setQuery(deepUser);
    void runSearch(deepUser);
  }, [params.user, runSearch]);

  const toggleGrant = async (modelId: string, grant: boolean) => {
    if (!selected) return;
    if (!grant) {
      const ok = await confirm({
        title: `撤销模型授权 ${modelId}？`,
        body: `撤销后，用户 ${selected.email || `UID ${selected.uid}`} 将立即无法继续使用受限模型 ${modelId}，可能影响其正在进行的选模与对话。`,
        danger: true,
        confirmText: "确认撤销",
      });
      if (!ok) return;
    }
    setTogglingModel(modelId);
    try {
      if (grant) {
        await adminSend("POST", `/users/${encodeURIComponent(selected.uid)}/model-grants`, {
          model_id: modelId,
        });
        toast(`已授权 ${modelId}`, "success");
      } else {
        await adminSend(
          "DELETE",
          `/users/${encodeURIComponent(selected.uid)}/model-grants/${encodeURIComponent(modelId)}`,
        );
        toast(`已撤销 ${modelId}`, "success");
      }
      await loadGrants(selected.uid);
    } catch (e) {
      toast(`失败：${apiErrorMessage(e, "请求失败")}`, "error");
    } finally {
      setTogglingModel(null);
    }
  };

  const grantedCount = restricted.filter((m) => grantedSet.has(m.model_id)).length;

  const columns: Column<PricingRow>[] = [
    { key: "model_id", title: "模型 ID", cellClassName: "font-mono text-meta", render: (r) => r.model_id },
    { key: "display_name", title: "显示名", render: (r) => r.display_name || "—" },
    {
      key: "visibility",
      title: "可见范围",
      render: (r) => (
        <Badge tone={r.visibility === "hidden" ? "warning" : "neutral"}>
          {VISIBILITY_LABELS[r.visibility] ?? r.visibility}
        </Badge>
      ),
    },
    {
      key: "enabled",
      title: "模型状态",
      render: (r) => <Badge tone={r.enabled ? "success" : "neutral"}>{r.enabled ? "已上线" : "已停用"}</Badge>,
    },
    {
      key: "grant_status",
      title: "授权状态",
      render: (r) => {
        const isGranted = grantedSet.has(r.model_id);
        return <Badge tone={isGranted ? "success" : "neutral"}>{isGranted ? "已授权" : "未授权"}</Badge>;
      },
    },
    {
      key: "actions",
      title: "操作",
      align: "right",
      render: (r) => {
        const isGranted = grantedSet.has(r.model_id);
        return (
          <Button
            variant={isGranted ? "danger" : "secondary"}
            size="sm"
            disabled={togglingModel === r.model_id}
            onClick={() => toggleGrant(r.model_id, !isGranted)}
          >
            {isGranted ? "撤销" : "授权"}
          </Button>
        );
      },
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      {confirmEl}
      <PageHeader icon={ShieldCheck} title={meta.title} desc={meta.desc} />

      <FilterBar
        activeCount={query.trim() || selected ? 1 : 0}
        onReset={() => {
          setQuery("");
          setSelected(null);
          setCandidates([]);
        }}
      >
        <div className="group relative">
          <Search
            size={15}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint transition-colors group-focus-within:text-accent"
          />
          <Input
            data-admin-search="true"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void runSearch();
            }}
            placeholder="用户邮箱 或 UID"
            className="oc-field-control h-9 w-full pl-9 sm:w-64"
          />
        </div>
        <Button variant="primary" size="sm" onClick={() => void runSearch()} disabled={searching}>
          {searching ? "查询中…" : "查询"}
        </Button>
        {selected && (
          <span className="oc-badge-craft inline-flex items-center gap-1.5 rounded-lg bg-accent-soft/75 px-2.5 py-1 text-meta text-fg">
            当前用户：<span className="font-medium">{selected.email || "—"}</span>{" "}
            <span className="font-mono text-muted">(UID {selected.uid})</span>
          </span>
        )}
      </FilterBar>

      {candidates.length > 1 && (
        <UserCandidatesSection
          candidates={candidates}
          onSelect={(uid, email) => void selectUser(uid, email)}
        />
      )}

      {selected && !loadingGrants && !error && (
        <StatCardRow cols={2}>
          <StatCard
            label="受限模型总数"
            value={restricted.length.toLocaleString()}
            hint="仅管理员可见或已隐藏的模型"
            icon={Lock}
            tone="accent"
          />
          <StatCard
            label="该用户已授权"
            value={grantedCount.toLocaleString()}
            hint={
              restricted.length > 0
                ? `已授权 ${grantedCount} / ${restricted.length} 个受限模型`
                : "暂无受限模型"
            }
            icon={CheckCircle2}
            tone={grantedCount > 0 ? "success" : "neutral"}
          />
        </StatCardRow>
      )}

      {!selected && candidates.length === 0 ? (
        <div className="oc-surface-card rounded-xl">
          <EmptyState
            icon={ShieldCheck}
            title="输入用户邮箱或 UID 开始"
            hint="仅管理员可见或已隐藏的模型支持按用户单独灰度授权"
          />
        </div>
      ) : !selected ? null : loadingGrants ? (
        <div className="oc-surface-card flex items-center justify-center rounded-xl py-16">
          <Spinner />
        </div>
      ) : error ? (
        <div className="oc-surface-card rounded-xl">
          <EmptyState
            icon={Inbox}
            title="加载失败"
            hint={error}
            action={
              <Button variant="secondary" size="sm" onClick={() => void loadGrants(selected.uid)}>
                重试
              </Button>
            }
          />
        </div>
      ) : restricted.length === 0 ? (
        <div className="oc-surface-card rounded-xl">
          <EmptyState
            icon={ShieldCheck}
            title="无受限模型"
            hint="当前所有模型均对全部用户公开，无需单独授权"
          />
        </div>
      ) : (
        <DataTable columns={columns} rows={restricted} rowKey={(r) => r.model_id} />
      )}
    </div>
  );
}
