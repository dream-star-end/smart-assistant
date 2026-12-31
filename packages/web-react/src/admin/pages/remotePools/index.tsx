import { Activity, CheckCircle2, ChevronDown, Copy, Cpu, Plus, RefreshCw, Server, ShieldAlert, Sparkles, Trash2 } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  Field,
  Input,
  Modal,
  SegmentedControl,
  useConfirm,
  useToast,
} from "../../../components/ui";
import { cn } from "../../../lib/utils";
import {
  type Column,
  DataTable,
  FilterBar,
  PageHeader,
  SearchInput,
  StatCard,
  StatCardRow,
  TimeAgo,
} from "../../components";
import { adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";
import { useAdminPoll } from "../../lib/useAdminPoll";
import { getAdminPage } from "../../routesMeta";

type RemoteDiscoveredModel = {
  upstream_model_id: string;
  display_name: string;
  recommended_remote_slug?: string;
};

type RemoteQuotaWindow = {
  label: string;
  usedPct: number | null;
  resetsAt: string | null;
};

type RemoteNodeOs = "linux" | "darwin";

type RemoteAgentNode = {
  id: string;
  label: string;
  ssh_host: string;
  ssh_port: number;
  ssh_user: string;
  host_key_fp: string;
  key_id: string;
  controller_sha256: string;
  mux_cap_slots: number;
  max_hot_slots: number;
  max_active_slots: number;
  status: string;
  health_score: number;
  rtt_ms_p50: number | null;
  rtt_ms_p95: number | null;
  last_probe_at: string | null;
  last_error: string | null;
  install_command: string;
  v4_install_command?: string;
  node_os?: RemoteNodeOs;
  home_dir?: string | null;
  python_path?: string;
};

type CreateRemoteNodeResponse = {
  node?: RemoteAgentNode;
  initial_probe_status?: "ok" | "failed" | "skipped";
  initial_probe_error?: string | null;
};

type RemoteAgentProfile = {
  id: string;
  node_id: string;
  node_label?: string;
  engine: "cc" | "codex" | "antigravity" | "grok-build";
  profile_name: string;
  account_hint: string | null;
  plan_type: string | null;
  cli_version: string | null;
  runner_mode: "interactive";
  discovered_models: RemoteDiscoveredModel[];
  quota_windows: RemoteQuotaWindow[];
  status: string;
  execution_ready?: boolean;
  last_error?: string | null;
  health_score: number;
  weight: number;
  hot_slots: number;
  active_slots: number;
  max_hot_slots: number;
  max_active_slots: number;
};

type RemoteModelOffer = {
  id: string;
  profile_id: string;
  node_label?: string;
  engine?: string;
  profile_name?: string;
  upstream_model_id: string;
  canonical_model_id: string;
  base_display_name: string;
  remote_display_name: string;
  enabled: boolean;
  catalog_state: string | null;
  placement: "remote_pool";
};

type RemoteAgentBinding = {
  operation_id: string;
  uid: string;
  session_key: string;
  node_label?: string;
  profile_name?: string;
  engine?: string;
  canonical_model_id: string;
  state: string;
  generation: number;
  expires_at: string;
};

type RemotePoolResponse = {
  nodes: RemoteAgentNode[];
  profiles: RemoteAgentProfile[];
  offers: RemoteModelOffer[];
  bindings: RemoteAgentBinding[];
  controller_sha256: string;
  verification_probe_models?: Record<string, string>;
};

function isVerificationProbeModel(m: RemoteDiscoveredModel, target: string | undefined): boolean {
  if (!target) return false;
  const remoteSlug = m.recommended_remote_slug ?? `${m.upstream_model_id}-remote`;
  return m.recommended_remote_slug === target || m.upstream_model_id === target || remoteSlug === target;
}

function summarizeProbeError(err: string | null | undefined): string {
  const normalized = (err ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "远端连接或环境校验未就绪";
  return normalized.length > 160 ? `${normalized.slice(0, 160)}…` : normalized;
}

const ENGINE_LABELS: Record<string, string> = {
  cc: "Claude Code（交互终端）",
  codex: "OpenAI Codex",
  antigravity: "Google Antigravity",
  "grok-build": "xAI Grok Build",
};

const NODE_STATUS_LABELS: Record<string, string> = {
  active: "在线",
  pending_verify: "待验证",
  cooldown: "冷却中",
  degraded: "降级",
  offline: "离线",
  disabled: "已停用",
};

const NODE_OS_OPTIONS: readonly { value: RemoteNodeOs; label: string }[] = [
  { value: "linux", label: "Linux" },
  { value: "darwin", label: "macOS" },
];

const BINDING_STATE_LABELS: Record<string, string> = {
  active: "活跃",
  bound: "已绑定",
  idle: "空闲",
  isolated: "已隔离",
  revoked: "已隔离",
  expired: "已过期",
};

function profileStatusBadge(p: RemoteAgentProfile) {
  if (p.status === "active" && p.execution_ready === false) {
    return <Badge tone="warning">待重验</Badge>;
  }
  if (p.status === "active") {
    return <Badge tone="success">可用</Badge>;
  }
  if (p.status === "degraded") {
    return <Badge tone="warning">降级不可用</Badge>;
  }
  if (p.status === "needs_relogin") {
    return <Badge tone="danger">需重新登录</Badge>;
  }
  if (p.status === "disabled") {
    return <Badge tone="neutral">已停用</Badge>;
  }
  return <Badge tone="neutral">{p.status}</Badge>;
}

export default function RemotePoolsPage() {
  const meta = getAdminPage("remotePools");
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();

  const [showAddModal, setShowAddModal] = useState(false);
  const [nodeOs, setNodeOs] = useState<RemoteNodeOs>("linux");
  const [label, setLabel] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshUser, setSshUser] = useState("box");
  const [sshUserTouched, setSshUserTouched] = useState(false);
  const [sshPassword, setSshPassword] = useState("");
  const [hostKeyFp, setHostKeyFp] = useState("");
  const [pythonPath, setPythonPath] = useState("");
  const [homeDir, setHomeDir] = useState("");
  const [creatingNode, setCreatingNode] = useState(false);
  const [probingNodeId, setProbingNodeId] = useState<string | null>(null);

  const [selectedProfile, setSelectedProfile] = useState<RemoteAgentProfile | null>(null);
  const [checkedModels, setCheckedModels] = useState<Record<string, boolean>>({});
  const [publishingOffers, setPublishingOffers] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [showTechDetail, setShowTechDetail] = useState(false);

  const fetcher = useCallback(() => adminGet<RemotePoolResponse>("/api/admin/remote-pool"), []);
  const { data, loading, refresh: reload } = useAdminPoll(fetcher, { intervalMs: 30_000 });

  const nodes = data?.nodes ?? [];
  const profiles = data?.profiles ?? [];
  const offers = data?.offers ?? [];
  const bindings = data?.bindings ?? [];

  const kw = searchQuery.trim().toLowerCase();
  const filteredNodes = useMemo(
    () =>
      !kw
        ? nodes
        : nodes.filter((n) => {
            const osTags = n.node_os === "darwin" ? ["darwin", "macos"] : ["linux"];
            return (
              n.label.toLowerCase().includes(kw) ||
              n.ssh_host.toLowerCase().includes(kw) ||
              n.ssh_user.toLowerCase().includes(kw) ||
              n.key_id.toLowerCase().includes(kw) ||
              osTags.some((tag) => tag.includes(kw))
            );
          }),
    [nodes, kw],
  );
  const filteredProfiles = useMemo(
    () =>
      !kw
        ? profiles
        : profiles.filter(
            (p) =>
              p.id.toLowerCase().includes(kw) ||
              (p.node_label ?? "").toLowerCase().includes(kw) ||
              p.profile_name.toLowerCase().includes(kw) ||
              p.engine.toLowerCase().includes(kw) ||
              (p.account_hint ?? "").toLowerCase().includes(kw),
          ),
    [profiles, kw],
  );
  const filteredOffers = useMemo(
    () =>
      !kw
        ? offers
        : offers.filter(
            (o) =>
              o.remote_display_name.toLowerCase().includes(kw) ||
              o.canonical_model_id.toLowerCase().includes(kw) ||
              (o.node_label ?? "").toLowerCase().includes(kw) ||
              (o.engine ?? "").toLowerCase().includes(kw),
          ),
    [offers, kw],
  );
  const filteredBindings = useMemo(
    () =>
      !kw
        ? bindings
        : bindings.filter(
            (b) =>
              b.operation_id.toLowerCase().includes(kw) ||
              b.uid.toLowerCase().includes(kw) ||
              b.session_key.toLowerCase().includes(kw) ||
              (b.node_label ?? "").toLowerCase().includes(kw) ||
              b.canonical_model_id.toLowerCase().includes(kw),
          ),
    [bindings, kw],
  );

  function resetAddNodeForm() {
    setNodeOs("linux");
    setLabel("");
    setSshHost("");
    setSshPort("22");
    setSshUser("box");
    setSshUserTouched(false);
    setSshPassword("");
    setHostKeyFp("");
    setPythonPath("");
    setHomeDir("");
  }

  function handleNodeOsChange(nextOs: RemoteNodeOs) {
    setNodeOs(nextOs);
    if (!sshUserTouched) {
      if (nextOs === "darwin" && sshUser === "box") {
        setSshUser("");
      } else if (nextOs === "linux" && sshUser === "") {
        setSshUser("box");
      }
    }
  }

  function copyText(value: string, successMessage: string) {
    void navigator.clipboard?.writeText(value);
    toast(successMessage, "success");
  }

  async function handleCreateNode() {
    if (!label.trim() || !sshHost.trim()) {
      toast("请填写节点名称与 SSH 主机地址", "error");
      return;
    }
    if (nodeOs === "darwin" && !sshUser.trim()) {
      toast("请填写 Mac 节点的 SSH 用户名", "error");
      return;
    }
    setCreatingNode(true);
    try {
      const hadPwd = Boolean(sshPassword.trim());
      const trimmedPythonPath = pythonPath.trim();
      const trimmedHomeDir = homeDir.trim();
      const res = await adminSend<CreateRemoteNodeResponse>("POST", "/api/admin/remote-pool/nodes", {
        label: label.trim(),
        ssh_host: sshHost.trim(),
        ssh_port: Number(sshPort) || 22,
        ssh_user: sshUser.trim() || "box",
        host_key_fp: hostKeyFp.trim(),
        node_os: nodeOs,
        ...(trimmedPythonPath ? { python_path: trimmedPythonPath } : {}),
        ...(trimmedHomeDir ? { home_dir: trimmedHomeDir } : {}),
        ...(hadPwd ? { ssh_password: sshPassword } : {}),
      });
      const probeStatus = res?.initial_probe_status ?? (hadPwd ? "ok" : "skipped");
      if (probeStatus === "failed") {
        const errSummary = summarizeProbeError(res?.initial_probe_error);
        toast(`节点已添加，但首次探测未通过：${errSummary}，请检查下方节点报错后点击重试探测`, "info");
      } else if (probeStatus === "ok") {
        toast("远端节点已通过 SSH 密码自动下发受限密钥与守护脚本，并完成首次探测（密码已销毁不落库）", "success");
      } else {
        toast("远端节点已添加，已自动扫描锁定 HostKey 指纹，请复制下方安装命令完成部署或执行探测", "info");
      }
      setShowAddModal(false);
      resetAddNodeForm();
      reload();
    } catch (e) {
      toast(apiErrorMessage(e, "添加远端节点失败"), "error");
    } finally {
      setCreatingNode(false);
    }
  }

  async function handleProbeNode(node: RemoteAgentNode) {
    setProbingNodeId(node.id);
    try {
      await adminSend("POST", `/api/admin/remote-pool/nodes/${node.id}/probe`, {});
      toast(`已完成节点 ${node.label} 探测`, "success");
      reload();
    } catch (e) {
      toast(apiErrorMessage(e, "探测远端节点失败"), "error");
    } finally {
      setProbingNodeId(null);
    }
  }

  async function handleDeleteNode(node: RemoteAgentNode) {
    const ok = await confirm({
      title: `删除远端节点 ${node.label}`,
      body: "将同步移除该节点下的底座 Profile 与模型上架映射，确认继续？",
      confirmText: "删除节点",
      danger: true,
    });
    if (!ok) return;
    try {
      await adminSend("DELETE", `/api/admin/remote-pool/nodes/${node.id}`);
      toast("节点已删除", "success");
      reload();
    } catch (e) {
      toast(apiErrorMessage(e, "删除失败"), "error");
    }
  }

  function openPublishModal(profile: RemoteAgentProfile) {
    const existingByUpstream = new Map(
      offers.filter((o) => o.profile_id === profile.id).map((o) => [o.upstream_model_id, o.enabled]),
    );
    const nextChecked: Record<string, boolean> = {};
    for (const m of profile.discovered_models) {
      nextChecked[m.upstream_model_id] = existingByUpstream.get(m.upstream_model_id) ?? true;
    }
    setCheckedModels(nextChecked);
    setModelQuery("");
    setSelectedProfile(profile);
  }

  function closePublishModal() {
    setSelectedProfile(null);
    setModelQuery("");
  }

  async function handlePublishCheckedModels() {
    if (!selectedProfile) return;
    setPublishingOffers(true);
    try {
      const payloadOffers = selectedProfile.discovered_models.map((m) => ({
        upstream_model_id: m.upstream_model_id,
        base_display_name: m.display_name,
        enabled: Boolean(checkedModels[m.upstream_model_id]),
      }));
      await adminSend("POST", "/api/admin/remote-pool/offers", {
        profile_id: selectedProfile.id,
        offers: payloadOffers,
      });
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("openclaude:models-updated"));
      }
      toast("远端模型上架配置已同步至模型目录（前端自动带「远端」后缀）", "success");
      setSelectedProfile(null);
      reload();
    } catch (e) {
      toast(apiErrorMessage(e, "模型上架失败"), "error");
    } finally {
      setPublishingOffers(false);
    }
  }

  async function handleToggleProfileStatus(profile: RemoteAgentProfile) {
    const nextStatus = profile.status === "disabled" ? "active" : "disabled";
    try {
      await adminSend("PATCH", `/api/admin/remote-pool/profiles/${profile.id}`, {
        status: nextStatus,
      });
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("openclaude:models-updated"));
      }
      toast(nextStatus === "active" ? "已恢复参与调度" : "已暂停调度", "success");
      reload();
    } catch (e) {
      toast(apiErrorMessage(e, "状态更新失败"), "error");
    }
  }

  async function handleRevokeBinding(binding: RemoteAgentBinding) {
    const ok = await confirm({
      title: "隔离远端会话绑定",
      body: `确认将绑定记录 ${binding.session_key} (${binding.operation_id.slice(0, 8)}) 标记为隔离状态？仅隔离路由绑定，不宣称远端进程已销毁。`,
      confirmText: "确认隔离绑定",
      danger: true,
    });
    if (!ok) return;
    try {
      await adminSend("POST", `/api/admin/remote-pool/bindings/${binding.operation_id}/revoke`, {});
      toast("远端绑定已隔离", "success");
      reload();
    } catch (e) {
      toast(apiErrorMessage(e, "操作失败"), "error");
    }
  }

  const codeCls = "oc-surface-recessed rounded-md px-1.5 py-0.5 font-mono text-caption text-fg";

  const profileColumns: Column<RemoteAgentProfile>[] = [
    {
      key: "node",
      title: "节点 / 底座",
      render: (p) => {
        const shortProfileId = p.id.length > 12 ? `${p.id.slice(0, 8)}…` : p.id;
        return (
          <div className="min-w-[10rem]">
            <div className="font-semibold text-fg">{p.node_label ?? p.node_id.slice(0, 8)}</div>
            <div className="text-caption text-muted">
              {ENGINE_LABELS[p.engine] ?? p.engine} · <code className="font-mono">{p.profile_name}</code>
            </div>
            <div className="mt-1">
              <button
                type="button"
                onClick={() => copyText(p.id, `已复制底座 Profile ID：${p.id}`)}
                aria-label={`复制底座 ID ${p.id}`}
                title={`点击复制完整 Profile ID (${p.id})，用于 cutover --profile-id`}
                className={cn(
                  codeCls,
                  "inline-flex cursor-pointer items-center gap-1 transition-colors hover:bg-hover",
                )}
              >
                <span>ID: {shortProfileId}</span>
                <Copy size={11} className="text-muted" />
              </button>
            </div>
          </div>
        );
      },
    },
    {
      key: "account",
      title: "账号 / 套餐",
      render: (p) => (
        <div>
          <div>{p.account_hint ?? "—"}</div>
          <div className="text-caption text-muted">
            {p.plan_type ?? "pro"}
            {p.cli_version ? ` · ${p.cli_version}` : ""}
          </div>
        </div>
      ),
    },
    {
      key: "runner",
      title: "运行模式",
      width: 108,
      render: () => <Badge tone="success">交互终端</Badge>,
    },
    {
      key: "quota",
      title: "额度窗口",
      render: (p) =>
        p.quota_windows.length === 0 ? (
          <span className="text-meta text-muted">待上报</span>
        ) : (
          <div className="flex flex-wrap gap-2">
            {p.quota_windows.map((w) => {
              const fill = w.usedPct != null ? Math.max(0, Math.min(100, w.usedPct)) : null;
              const barTone =
                fill != null && fill >= 95 ? "bg-danger" : fill != null && fill >= 80 ? "bg-warning" : "bg-accent";
              return (
                <div key={w.label} className="flex flex-col gap-1">
                  <Badge tone="neutral" className="tabular-nums">
                    {w.label}: {w.usedPct != null ? `${w.usedPct}%` : "—"}
                  </Badge>
                  {fill != null && (
                    <div className="h-1 w-20 overflow-hidden rounded-full bg-hover/90">
                      <div className={`oc-progress-fill h-full rounded-full ${barTone}`} style={{ width: `${fill}%` }} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ),
    },
    {
      key: "slots",
      title: "槽位占用",
      render: (p) => (
        <span className="whitespace-nowrap text-meta tabular-nums text-muted">
          热驻留 <b className="text-fg">{p.hot_slots}/{p.max_hot_slots}</b> · 活跃{" "}
          <b className="text-fg">{p.active_slots}/{p.max_active_slots}</b>
        </span>
      ),
    },
    {
      key: "status",
      title: "状态",
      render: (p) => (
        <div>
          {profileStatusBadge(p)}
          {p.last_error ? (
            <div className="mt-1 max-w-[16rem] truncate text-caption text-danger" title={p.last_error}>
              {p.last_error}
            </div>
          ) : null}
        </div>
      ),
    },
    {
      key: "actions",
      title: "操作",
      align: "right",
      render: (p) => (
        <div className="flex justify-end gap-1.5 whitespace-nowrap">
          <Button variant="primary" size="sm" onClick={() => openPublishModal(p)}>
            勾选模型上架 ({p.discovered_models.length})
          </Button>
          <Button variant="secondary" size="sm" onClick={() => handleToggleProfileStatus(p)}>
            {p.status === "disabled" ? "启用" : "停用"}
          </Button>
        </div>
      ),
    },
  ];

  const bindingColumns: Column<RemoteAgentBinding>[] = [
    {
      key: "operation_id",
      title: "操作编号",
      width: 112,
      render: (b) => <code className="font-mono text-caption">{b.operation_id.slice(0, 8)}</code>,
    },
    {
      key: "session",
      title: "用户与会话",
      render: (b) => (
        <span className="text-meta">
          用户 #{b.uid} · <code className="font-mono text-caption">{b.session_key}</code>
        </span>
      ),
    },
    {
      key: "target",
      title: "节点与模型",
      render: (b) => (
        <span className="text-meta">
          {b.node_label ?? "—"} · <code className="font-mono text-caption">{b.canonical_model_id}</code>
        </span>
      ),
    },
    {
      key: "state",
      title: "状态与代次",
      width: 136,
      render: (b) => (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <Badge tone={b.state === "active" || b.state === "bound" ? "success" : "neutral"} size="sm">
            {BINDING_STATE_LABELS[b.state] ?? b.state}
          </Badge>
          <span className="text-caption tabular-nums text-muted">第 {b.generation} 代</span>
        </span>
      ),
    },
    {
      key: "expires_at",
      title: "租约到期",
      width: 120,
      render: (b) => <TimeAgo value={b.expires_at} className="text-meta tabular-nums" />,
    },
    {
      key: "actions",
      title: "操作",
      align: "right",
      width: 116,
      render: (b) => (
        <Button variant="secondary" size="sm" onClick={() => handleRevokeBinding(b)}>
          <ShieldAlert size={13} /> 隔离绑定
        </Button>
      ),
    },
  ];

  const existingEnabledByUpstream = new Map<string, boolean>(
    selectedProfile
      ? offers
          .filter((o) => o.profile_id === selectedProfile.id)
          .map((o) => [o.upstream_model_id, o.enabled] as [string, boolean])
      : [],
  );
  const allModels = selectedProfile?.discovered_models ?? [];
  const q = modelQuery.trim().toLowerCase();
  const filteredModels = q
    ? allModels.filter((m) => {
        const slug = m.recommended_remote_slug ?? `${m.upstream_model_id}-remote`;
        return (
          m.display_name.toLowerCase().includes(q) ||
          m.upstream_model_id.toLowerCase().includes(q) ||
          slug.toLowerCase().includes(q)
        );
      })
    : allModels;
  const checkedCount = allModels.filter((m) => checkedModels[m.upstream_model_id]).length;
  const requiredProbeModelId = selectedProfile
    ? data?.verification_probe_models?.[selectedProfile.engine]
    : undefined;
  const matchedProbeModel = allModels.find((m) => isVerificationProbeModel(m, requiredProbeModelId));
  const isProbeModelUnchecked =
    matchedProbeModel != null && !checkedModels[matchedProbeModel.upstream_model_id];

  function setManyChecked(models: RemoteDiscoveredModel[], value: boolean) {
    setCheckedModels((prev) => {
      const next = { ...prev };
      for (const m of models) next[m.upstream_model_id] = value;
      return next;
    });
  }

  return (
    <div className="flex flex-col gap-5">
      {confirmEl}
      <PageHeader
        icon={Server}
        title={meta.title}
        desc={meta.desc}
        actions={
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" onClick={() => reload()} disabled={loading}>
              <RefreshCw size={14} /> 刷新
            </Button>
            <Button variant="primary" size="sm" onClick={() => setShowAddModal(true)}>
              <Plus size={14} /> 添加远端节点
            </Button>
          </div>
        }
      />

      <StatCardRow>
        <StatCard
          icon={Server}
          tone="accent"
          label="在线远端节点"
          value={`${nodes.filter((n) => n.status === "active").length} / ${nodes.length}`}
          hint="常驻 SSH 隧道连通"
        />
        <StatCard
          icon={Cpu}
          tone="info"
          label="已探测远端底座"
          value={String(profiles.length)}
          hint="覆盖 Claude / Codex / Antigravity / Grok"
        />
        <StatCard
          icon={Sparkles}
          tone="success"
          label="已上架「远端」模型"
          value={String(offers.filter((o) => o.enabled).length)}
          hint="用户选择器自动附加「远端」标识"
        />
        <StatCard
          icon={Activity}
          tone="neutral"
          label="活跃热驻留会话"
          value={String(bindings.length)}
          hint="24h 滑动租约 · 停止仅中断当前回合"
        />
      </StatCardRow>

      <div className="oc-callout oc-callout-success flex flex-col gap-2 rounded-xl px-4 py-3 text-meta text-fg">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="oc-icon-badge oc-icon-badge-success size-6 shrink-0 rounded-md">
              <CheckCircle2 size={14} strokeWidth={2} />
            </span>
            <span className="leading-relaxed">
              支持接入 Linux 与 macOS（Darwin）远端节点，底座均以交互终端模式运行；勾选上架的模型会自动显示为<strong>「模型名 远端」</strong>。
            </span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={showTechDetail}
            onClick={() => setShowTechDetail((v) => !v)}
            className="gap-1 text-muted"
          >
            技术说明
            <ChevronDown size={13} className={cn("transition-transform duration-150", showTechDetail && "rotate-180")} />
          </Button>
        </div>
        {showTechDetail && (
          <p className="border-t border-border/60 pt-2 text-caption leading-relaxed text-muted">
            已原生支持 Linux 与 macOS（Darwin）主机节点：远端 <code className={codeCls}>cc</code>（Claude Code）等底座通过{" "}
            <code className={codeCls}>tmux PTY + oc-bridge Hook</code> 交互式终端会话驱动，不会退化为单次{" "}
            <code className={codeCls}>claude -p</code> 打印模式；模型勾选后统一写入模型目录并随热驻留租约调度。
          </p>
        )}
      </div>

      <FilterBar activeCount={kw ? 1 : 0} onReset={() => setSearchQuery("")}>
        <SearchInput
          value={searchQuery}
          onChange={setSearchQuery}
          debounceMs={0}
          placeholder="搜索节点、账号、底座、模型或会话…"
        />
        {kw && (
          <span className="text-meta tabular-nums text-faint">
            节点 {filteredNodes.length} · 底座 {filteredProfiles.length} · 绑定 {filteredBindings.length}
          </span>
        )}
      </FilterBar>

      {/* 1. 远端节点列表 */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg">
            <Server size={14} strokeWidth={2} />
          </span>
          <h3 className="text-section font-semibold tracking-tight text-fg tabular-nums">
            远端主机节点 ({filteredNodes.length})
          </h3>
        </div>
        {filteredNodes.length === 0 ? (
          <div className="oc-surface-card rounded-xl">
            <EmptyState
              icon={Server}
              title={kw ? "没有匹配的远端节点" : "暂无远端节点"}
              hint={kw ? "可尝试更换搜索关键词或清空筛选" : "点击右上角「添加远端节点」接入 Linux 或 macOS 远端主机。"}
              action={
                !kw ? (
                  <Button variant="primary" size="sm" onClick={() => setShowAddModal(true)}>
                    <Plus size={14} /> 添加远端节点
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="grid gap-3">
            {filteredNodes.map((n) => (
              <div key={n.id} className="oc-surface-card oc-surface-card-hover flex min-w-0 flex-col gap-3 rounded-xl p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                    <span className={cn("oc-icon-badge size-8 rounded-lg", n.status === "active" ? "oc-icon-badge-success" : "oc-icon-badge-warning")}>
                      <Server size={15} strokeWidth={1.9} />
                    </span>
                    <strong className="text-body font-semibold tracking-tight text-fg">{n.label}</strong>
                    <Badge tone="neutral" size="sm">
                      {n.node_os === "darwin" ? "macOS" : "Linux"}
                    </Badge>
                    <code className={cn(codeCls, "break-all")}>
                      {n.ssh_user}@{n.ssh_host}:{n.ssh_port}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText(n.key_id, `已复制 Key ID：${n.key_id}`)}
                      aria-label={`复制 Key ID ${n.key_id}`}
                      title="点击复制 Key ID"
                      className={cn(
                        codeCls,
                        "inline-flex cursor-pointer items-center gap-1 transition-colors hover:bg-hover",
                      )}
                    >
                      <span>Key ID: {n.key_id}</span>
                      <Copy size={11} className="text-muted" />
                    </button>
                    <Badge
                      tone={
                        n.status === "active"
                          ? "success"
                          : n.status === "disabled"
                            ? "neutral"
                            : n.status === "offline"
                              ? "danger"
                              : "warning"
                      }
                    >
                      {NODE_STATUS_LABELS[n.status] ?? n.status}
                    </Badge>
                    {n.rtt_ms_p50 != null && (
                      <span className="text-caption text-muted tabular-nums">
                        延迟 p50 {n.rtt_ms_p50}ms / p95 {n.rtt_ms_p95 ?? "—"}ms
                      </span>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={probingNodeId === n.id}
                      onClick={() => handleProbeNode(n)}
                    >
                      <Sparkles size={14} /> {probingNodeId === n.id ? "探测中…" : "自动探测底座与模型"}
                    </Button>
                    <Button variant="ghost" size="sm" aria-label="删除节点" onClick={() => handleDeleteNode(n)}>
                      <Trash2 size={14} />
                    </Button>
                  </div>
                </div>
                {n.last_error ? (
                  <div className="oc-callout oc-callout-warning flex items-start gap-2 rounded-lg px-3 py-2 text-caption leading-relaxed text-fg">
                    <ShieldAlert size={14} className="mt-0.5 shrink-0 text-warning" />
                    <span className="min-w-0 break-words">{n.last_error}</span>
                  </div>
                ) : null}
                {n.v4_install_command ? (
                  <div
                    className={cn(
                      "oc-code-shell flex flex-col gap-1.5 px-3 py-2.5 text-caption",
                      n.node_os === "darwin" && "border border-accent/30 bg-accent-soft/20",
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {n.node_os === "darwin" && (
                        <Badge tone="accent" size="sm">
                          macOS 推荐
                        </Badge>
                      )}
                      <span className="font-medium text-fg">v4 一键安装命令（含探测与执行组件）：</span>
                      <code className="min-w-0 max-w-full flex-1 truncate font-mono text-caption text-fg">
                        {n.v4_install_command}
                      </code>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="ml-auto"
                        onClick={() => copyText(n.v4_install_command!, "已复制 v4 一键安装命令")}
                      >
                        <Copy size={12} /> 复制 v4 安装命令
                      </Button>
                    </div>
                    <div className="text-caption text-muted">
                      异端口 SSH 反向隧道支持追加 <code className="font-mono text-fg">--guard-ssh-port 22</code>，无需在 Mac 另起 sshd。
                    </div>
                  </div>
                ) : null}
                <div className="oc-code-shell flex flex-wrap items-center gap-2 px-3 py-2 text-caption text-muted">
                  <span className="min-w-0 max-w-full">
                    主机指纹：<code className="break-all font-mono text-fg">{n.host_key_fp}</code>
                  </span>
                  <span className="text-faint">·</span>
                  <span>{n.v4_install_command ? "手动公钥部署命令：" : "公钥部署命令："}</span>
                  <code className="min-w-0 max-w-full truncate font-mono text-caption text-fg sm:max-w-[520px]">
                    {n.install_command}
                  </code>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto"
                    onClick={() => copyText(n.install_command, "已复制公钥安装命令")}
                  >
                    <Copy size={12} /> {n.v4_install_command ? "复制公钥命令" : "复制命令"}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2. 已探测的四大底座 Profile 与模型勾选上架 */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-info size-7 rounded-lg">
            <Cpu size={14} strokeWidth={2} />
          </span>
          <h3 className="text-section font-semibold tracking-tight text-fg tabular-nums">
            已探测远端底座与额度窗口 ({filteredProfiles.length})
          </h3>
        </div>
        <DataTable
          columns={profileColumns}
          rows={filteredProfiles}
          rowKey={(p) => p.id}
          loading={loading && !data}
          emptyTitle={kw ? "没有匹配的远端底座" : "尚未探测到远端底座"}
          emptyHint={
            kw
              ? "可尝试更换搜索关键词"
              : "添加节点后点击「自动探测底座与模型」，系统将自动识别节点上已登录的底座与可用模型。"
          }
        />
      </section>

      {/* 3. 已上架的过渡期远端模型预览 */}
      {filteredOffers.length > 0 && (
        <section className="flex flex-col gap-3">
          <div className="flex items-center gap-2.5">
            <span className="oc-icon-badge oc-icon-badge-success size-7 rounded-lg">
              <Sparkles size={14} strokeWidth={2} />
            </span>
            <h3 className="text-section font-semibold tracking-tight text-fg">
              已上架远端模型（前端选择器自动附加「远端」标识）
            </h3>
          </div>
          <div className="flex flex-wrap gap-2.5">
            {filteredOffers.map((o) => (
              <div key={o.id} className="oc-surface-card oc-surface-card-hover rounded-xl px-3.5 py-2.5 text-body">
                <div className="flex items-center gap-2">
                  <strong className="text-fg">{o.remote_display_name}</strong>
                  <Badge tone={o.enabled ? "success" : "neutral"} size="sm">
                    {o.enabled ? "已上架" : "已下架"}
                  </Badge>
                </div>
                <div className="mt-1 text-caption text-muted">
                  模型 ID：<code className="font-mono text-fg">{o.canonical_model_id}</code> · 节点：
                  {o.node_label ?? "—"}（{o.engine}）
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 4. 活跃会话绑定运维表 */}
      {bindings.length > 0 && (
        <section className="flex flex-col gap-3">
          <div className="flex items-center gap-2.5">
            <span className="oc-icon-badge oc-icon-badge-warning size-7 rounded-lg">
              <Activity size={14} strokeWidth={2} />
            </span>
            <h3 className="text-section font-semibold tracking-tight text-fg tabular-nums">
              活跃远端会话绑定 ({filteredBindings.length})
            </h3>
          </div>
          <DataTable
            columns={bindingColumns}
            rows={filteredBindings}
            rowKey={(b) => b.operation_id}
            loading={loading && !data}
            emptyTitle="没有匹配的会话绑定"
          />
        </section>
      )}

      {/* 添加远端节点弹窗 */}
      <Modal
        open={showAddModal}
        onOpenChange={(o) => {
          if (!creatingNode) {
            setShowAddModal(o);
            if (!o) resetAddNodeForm();
          }
        }}
        title="添加远端底座节点"
        description="支持 Linux 与 macOS（Darwin）主机；接入后可一键探测节点上已登录的底座与可用模型。"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setShowAddModal(false);
                resetAddNodeForm();
              }}
              disabled={creatingNode}
            >
              取消
            </Button>
            <Button variant="primary" size="sm" onClick={handleCreateNode} disabled={creatingNode}>
              {creatingNode ? "保存中…" : "确认添加"}
            </Button>
          </div>
        }
      >
        <div className="grid gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-meta font-medium text-fg/90">节点系统</span>
            <div>
              <SegmentedControl
                aria-label="节点系统"
                size="sm"
                value={nodeOs}
                onValueChange={handleNodeOsChange}
                options={NODE_OS_OPTIONS}
              />
            </div>
          </div>
          {nodeOs === "darwin" && (
            <div className="oc-surface-recessed rounded-xl border border-border/60 px-3.5 py-2.5 text-caption leading-relaxed text-muted">
              Mac 接入准备：需在系统设置开启<strong className="font-medium text-fg">「远程登录」</strong>，并安装{" "}
              <code className={codeCls}>tmux</code> 与 <code className={codeCls}>claude</code> CLI；内网 Mac 可通过
              Tailscale / WireGuard 或 SSH 反向隧道打通连接（异端口反向隧道支持 <code className={codeCls}>--guard-ssh-port 22</code>，无需在 Mac 另起 sshd）；SSH 环境下如遇 Keychain 锁定请先解锁或使用凭据文件。
            </div>
          )}
          <Field label="节点名称">
            <Input
              className="oc-field-control"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={nodeOs === "darwin" ? "例如：mac-studio-us-1" : "例如：cc5-us-gcp-1"}
            />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[2fr_1fr_1fr]">
            <Field label="SSH 主机 (IP / 域名)">
              <Input className="oc-field-control font-mono" value={sshHost} onChange={(e) => setSshHost(e.target.value)} placeholder="136.86.172.84" />
            </Field>
            <Field label="SSH 端口">
              <Input className="oc-field-control font-mono tabular-nums" value={sshPort} onChange={(e) => setSshPort(e.target.value)} placeholder="22" />
            </Field>
            <Field label="SSH 用户名">
              <Input
                className="oc-field-control font-mono"
                value={sshUser}
                onChange={(e) => {
                  setSshUserTouched(true);
                  setSshUser(e.target.value);
                }}
                placeholder={nodeOs === "darwin" ? "例如 alice" : "box"}
              />
            </Field>
          </div>
          {nodeOs === "darwin" && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                label="Python 3 路径（选填）"
                hint="Apple Silicon Homebrew 默认 /opt/homebrew/bin/python3；Intel/CLT 可填 /usr/local/bin/python3 或 /usr/bin/python3"
              >
                <Input
                  className="oc-field-control font-mono"
                  value={pythonPath}
                  onChange={(e) => setPythonPath(e.target.value)}
                  placeholder="/opt/homebrew/bin/python3"
                />
              </Field>
              <Field label="用户目录（选填）" hint="默认按 /Users/<用户名> 自动推导">
                <Input
                  className="oc-field-control font-mono"
                  value={homeDir}
                  onChange={(e) => setHomeDir(e.target.value)}
                  placeholder="/Users/<用户名>，留空自动推导"
                />
              </Field>
            </div>
          )}
          <Field label="SSH 登录密码（选填，推荐：一键自动部署受限密钥与守护脚本，密码用后即焚不落库）">
            <Input
              className="oc-field-control"
              type="password"
              value={sshPassword}
              onChange={(e) => setSshPassword(e.target.value)}
              placeholder="填写 SSH 密码可免手动贴公钥，首次连接自动完成部署并立即探测"
              autoComplete="new-password"
            />
          </Field>
          <Field label="SSH HostKey SHA256 指纹（选填，留空将自动通过 ssh-keyscan 扫描并锁定）">
            <Input
              className="oc-field-control font-mono"
              value={hostKeyFp}
              onChange={(e) => setHostKeyFp(e.target.value)}
              placeholder="选填：留空自动获取，或手动指定 SHA256:44charactersBase64HostKeyFingerprint="
            />
          </Field>
        </div>
      </Modal>

      {/* 勾选模型上架弹窗 */}
      <Modal
        open={selectedProfile != null}
        onOpenChange={(o) => {
          if (!o && !publishingOffers) closePublishModal();
        }}
        size="lg"
        title={
          selectedProfile
            ? `勾选模型上架 — ${selectedProfile.node_label ?? ""} (${selectedProfile.engine}/${selectedProfile.profile_name})`
            : "勾选模型上架"
        }
        description="勾选后将同步上架至模型目录，并在前端模型选择器中自动附加「远端」标识。"
        toolbar={
          <>
            <div className="oc-surface-recessed mx-1 mb-3 flex flex-col gap-2.5 rounded-xl p-3">
              <Input
                className="oc-field-control"
                value={modelQuery}
                onChange={(e) => setModelQuery(e.target.value)}
                placeholder="搜索模型名 / 上游 ID / 目录 ID"
                aria-label="搜索模型"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm text-muted tabular-nums">
                  已选 <strong className="text-fg">{checkedCount}</strong> / 共 {allModels.length} 个模型
                  {q && <> · 筛选出 {filteredModels.length} 个</>}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  <Button variant="secondary" size="sm" onClick={() => setManyChecked(filteredModels, true)}>
                    全选当前
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setManyChecked(allModels, false)}>
                    全不选
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      setCheckedModels(
                        Object.fromEntries(
                          allModels.map((m) => [m.upstream_model_id, existingEnabledByUpstream.get(m.upstream_model_id) === true]),
                        ),
                      )
                    }
                  >
                    仅选已上架
                  </Button>
                </div>
              </div>
            </div>
            {isProbeModelUnchecked && matchedProbeModel && (
              <div
                role="alert"
                className="oc-callout oc-callout-warning mx-1 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-caption leading-relaxed text-fg"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <ShieldAlert size={14} className="mt-0.5 shrink-0 text-warning" />
                  <span className="min-w-0 break-words">
                    未勾选验收模型 <code className="font-mono font-medium">{requiredProbeModelId}</code>：
                    <code className="mx-1 font-mono">cutover</code> 切换验收默认校验该模型，若仅勾选其它模型将导致验收被拒。
                  </span>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    setCheckedModels((prev) => ({
                      ...prev,
                      [matchedProbeModel.upstream_model_id]: true,
                    }))
                  }
                >
                  立即勾选
                </Button>
              </div>
            )}
          </>
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={closePublishModal} disabled={publishingOffers}>
              取消
            </Button>
            <Button variant="primary" size="sm" onClick={handlePublishCheckedModels} disabled={publishingOffers}>
              {publishingOffers ? "同步中…" : "确认上架所选模型"}
            </Button>
          </div>
        }
      >
        <div className="grid gap-2">
          {filteredModels.length === 0 && (
            <EmptyState
              icon={Sparkles}
              title={allModels.length === 0 ? "尚未探测到可用模型" : "没有匹配的模型"}
              hint={allModels.length === 0 ? "请先在节点卡片点击「自动探测底座与模型」。" : "换个关键词试试。"}
            />
          )}
          {filteredModels.map((m) => {
            const remoteSlug = m.recommended_remote_slug ?? `${m.upstream_model_id}-remote`;
            const previewName = m.display_name.endsWith(" 远端") ? m.display_name : `${m.display_name} 远端`;
            const checked = Boolean(checkedModels[m.upstream_model_id]);
            const wasEnabled = existingEnabledByUpstream.get(m.upstream_model_id) === true;
            const isProbeRequired = isVerificationProbeModel(m, requiredProbeModelId);
            return (
              <label
                key={m.upstream_model_id}
                className={cn(
                  "oc-surface-card oc-surface-card-hover flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 transition-colors",
                  checked && "border-accent/50 bg-accent-soft/35",
                )}
              >
                <div className="flex min-w-0 items-center gap-3">
                  <Checkbox
                    checked={checked}
                    aria-label={previewName}
                    onChange={(e) =>
                      setCheckedModels((prev) => ({ ...prev, [m.upstream_model_id]: e.target.checked }))
                    }
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-fg">{previewName}</span>
                      {isProbeRequired && (
                        <Badge tone="warning" size="sm">
                          验收必选
                        </Badge>
                      )}
                    </div>
                    <div className="truncate font-mono text-xs text-muted">
                      {m.upstream_model_id} → {remoteSlug}
                    </div>
                  </div>
                </div>
                <Badge tone={wasEnabled && checked ? "success" : checked ? "accent" : "neutral"} size="sm">
                  {wasEnabled && checked ? "已上架" : checked ? "待上架" : wasEnabled ? "将下架" : "未启用"}
                </Badge>
              </label>
            );
          })}
        </div>
      </Modal>
    </div>
  );
}
