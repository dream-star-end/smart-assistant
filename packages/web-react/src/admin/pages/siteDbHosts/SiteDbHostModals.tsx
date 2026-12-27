import { AlertTriangle, ArrowRightLeft, Database, RefreshCw } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { Badge, Button, EmptyState, Input, Modal, Spinner, useToast } from "../../../components/ui";
import { SelectFilter } from "../../components";
import { adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";
import {
  type SiteDatabaseRow,
  type SiteDbHostRow,
  formatBytesCompact,
  siteDatabaseStatusLabel,
} from "./types";

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label htmlFor={id} className="flex flex-col gap-1">
      <span className="text-meta font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="text-caption text-faint">{hint}</span>}
    </label>
  );
}

export function AddSiteDbHostModal({
  open,
  onClose,
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [region, setRegion] = useState("hk");
  const [agentUrl, setAgentUrl] = useState("");
  const [agentSecret, setAgentSecret] = useState("");
  const [tlsCertPem, setTlsCertPem] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [maxDatabases, setMaxDatabases] = useState("100");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      await adminSend("POST", "/v3/site-db-hosts/add", {
        name: name.trim(),
        region: region.trim() || "default",
        agentUrl: agentUrl.trim(),
        agentSecret: agentSecret.trim(),
        ...(tlsCertPem.trim() ? { tlsCertPem: tlsCertPem.trim() } : {}),
        ...(sshHost.trim() ? { sshHost: sshHost.trim() } : {}),
        maxDatabases: Number(maxDatabases) || 100,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      toast(`数据库节点 ${name.trim()} 已验证并入池`, "success");
      setName("");
      setAgentUrl("");
      setAgentSecret("");
      setTlsCertPem("");
      setSshHost("");
      setNote("");
      onAdded();
      onClose();
    } catch (error) {
      setErr(apiErrorMessage(error, "添加数据库节点失败"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
      title="新增数据库池节点"
      size="lg"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <p className="text-caption text-muted">
          在目标 Ubuntu/Debian 服务器执行{" "}
          <code className="rounded bg-hover px-1 py-0.5 font-mono text-fg">
            scripts/site-db-host-bootstrap.sh
          </code>{" "}
          后，填写节点地址与签名密钥；提交时会自动做 TLS + PostgreSQL + PgBouncer 实时探活。
        </p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field id="sitedb-name" label="节点名称 *" hint="唯一标识，例如 hk-bohe-01">
            <Input
              id="sitedb-name"
              required
              placeholder="hk-bohe-01"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field id="sitedb-region" label="地区标签" hint="用于就近调度，如 hk / sz / sg">
            <Input
              id="sitedb-region"
              placeholder="hk"
              value={region}
              onChange={(e) => setRegion(e.target.value)}
            />
          </Field>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field id="sitedb-url" label="Agent 地址 *" hint="例如 https://64.90.11.24:18990">
            <Input
              id="sitedb-url"
              required
              placeholder="https://64.90.11.24:18990"
              value={agentUrl}
              onChange={(e) => setAgentUrl(e.target.value)}
            />
          </Field>
          <Field id="sitedb-maxdb" label="最大承载站点库数">
            <Input
              id="sitedb-maxdb"
              type="number"
              min={1}
              max={5000}
              value={maxDatabases}
              onChange={(e) => setMaxDatabases(e.target.value)}
            />
          </Field>
        </div>

        <Field
          id="sitedb-secret"
          label="Agent Secret（≥32 字符）*"
          hint="节点 /etc/openclaude-site-db/agent.env 中的 OC_SITEDB_AGENT_SECRET，入库时 AES-256-GCM 加密"
        >
          <Input
            id="sitedb-secret"
            type="password"
            required
            placeholder="64 位十六进制密钥"
            value={agentSecret}
            onChange={(e) => setAgentSecret(e.target.value)}
          />
        </Field>

        <Field
          id="sitedb-cert"
          label="节点 TLS 证书 PEM（自签证书必填）"
          hint="节点 /etc/openclaude-site-db/tls.crt 内容，用于严格证书固定校验"
        >
          <textarea
            id="sitedb-cert"
            rows={4}
            placeholder={"-----BEGIN CERTIFICATE-----\n..."}
            value={tlsCertPem}
            onChange={(e) => setTlsCertPem(e.target.value)}
            className="w-full rounded-lg border border-border bg-bg px-3 py-2 font-mono text-caption text-fg outline-none focus:border-accent"
          />
        </Field>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field id="sitedb-ssh" label="SSH 主机（可选）" hint="仅用于运维记录">
            <Input
              id="sitedb-ssh"
              placeholder="64.90.11.24"
              value={sshHost}
              onChange={(e) => setSshHost(e.target.value)}
            />
          </Field>
          <Field id="sitedb-note" label="备注（可选）">
            <Input
              id="sitedb-note"
              placeholder="薄荷云香港 16C16G"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
        </div>

        {err && (
          <div className="oc-callout oc-callout-danger flex items-center gap-2 rounded-lg px-3 py-2 text-caption text-danger">
            <AlertTriangle size={14} className="shrink-0" />
            {err}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? "正在探活并入池…" : "验证并加入节点池"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function HostDatabasesModal({
  host,
  allHosts,
  onClose,
  onMigrated,
}: {
  host: SiteDbHostRow | null;
  allHosts: SiteDbHostRow[];
  onClose: () => void;
  onMigrated: () => void;
}) {
  const toast = useToast();
  const [dbs, setDbs] = useState<SiteDatabaseRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [migratingId, setMigratingId] = useState<string | null>(null);
  const [targetBySite, setTargetBySite] = useState<Record<string, string>>({});

  const candidateTargets = allHosts.filter(
    (h) => host && h.id !== host.id && h.status === "ready" && h.activeDatabases < h.maxDatabases,
  );

  const load = useCallback(async () => {
    if (!host) return;
    setLoading(true);
    setErr(null);
    try {
      const res = await adminGet<{ databases: SiteDatabaseRow[] }>(
        `/v3/site-db-hosts/${encodeURIComponent(host.id)}/dbs`,
      );
      setDbs(res.databases ?? []);
    } catch (error) {
      setErr(apiErrorMessage(error, "加载节点站点库列表失败"));
    } finally {
      setLoading(false);
    }
  }, [host]);

  useEffect(() => {
    if (host) void load();
  }, [host, load]);

  const handleMigrate = async (db: SiteDatabaseRow) => {
    const targetHostId = targetBySite[db.siteId] || candidateTargets[0]?.id;
    if (!targetHostId) {
      toast("没有其他处于「在线接流」状态的目标节点可供迁入", "error");
      return;
    }
    setMigratingId(db.siteId);
    try {
      const res = await adminSend<{
        database: SiteDatabaseRow;
        tableCount: number;
        sourceCleaned: boolean;
      }>("POST", "/v3/site-db-hosts/migrate-site", { siteId: db.siteId, targetHostId });
      toast(
        `已迁移 ${db.siteSlug ?? db.dbName} → ${res.database.hostName}（${res.tableCount} 张表）${res.sourceCleaned === false ? "，原库已保留" : ""}`,
        "success",
      );
      await load();
      onMigrated();
    } catch (error) {
      toast(apiErrorMessage(error, "未确认迁移结果，请核对路由和两端读写状态后再操作"), "error");
      await load();
      onMigrated();
    } finally {
      setMigratingId(null);
    }
  };

  return (
    <Modal
      open={Boolean(host)}
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
      title={host ? `${host.name} · 托管站点数据库 (${dbs.length})` : "托管站点数据库"}
      size="lg"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <p className="text-caption text-muted">
            迁移期间站点数据库会短暂停用。仅迁入全新库，切换后原库保留为只读。
            结果不明时请先核对路由，不要重复迁移。
          </p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} aria-hidden="true" />
            刷新
          </Button>
        </div>

        {err && (
          <div className="oc-callout oc-callout-danger flex items-center gap-2 rounded-lg px-3 py-2 text-caption text-danger">
            <AlertTriangle size={14} className="shrink-0" />
            {err}
          </div>
        )}

        {loading && dbs.length === 0 ? (
          <div className="flex items-center justify-center py-10">
            <Spinner />
          </div>
        ) : dbs.length === 0 ? (
          <EmptyState
            icon={Database}
            title="该节点当前没有托管站点数据库"
            hint="若状态为「排水中」，可直接安全移除节点。"
          />
        ) : (
          <div className="oc-surface-card divide-y divide-border rounded-xl">
            {dbs.map((db) => {
              const selectedTarget = targetBySite[db.siteId] || candidateTargets[0]?.id || "";
              const isBusy = migratingId === db.siteId;
              return (
                <div
                  key={db.siteId}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <Database size={14} className="text-accent" aria-hidden="true" />
                      <span className="truncate text-body font-medium text-fg">
                        {db.siteSlug ? `${db.siteSlug}.congjianai.com` : db.dbName}
                      </span>
                      <Badge tone={db.status === "active" ? "success" : "warning"}>
                        {siteDatabaseStatusLabel(db.status)}
                      </Badge>
                    </div>
                    <div className="font-mono text-caption text-muted">
                      {db.dbName} · {formatBytesCompact(db.sizeBytes)} /{" "}
                      {formatBytesCompact(db.maxBytes)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {candidateTargets.length > 0 ? (
                      <>
                        <SelectFilter
                          label="目标节点"
                          value={selectedTarget}
                          onChange={(val) =>
                            setTargetBySite((prev) => ({ ...prev, [db.siteId]: val }))
                          }
                          options={candidateTargets.map((t) => ({
                            value: t.id,
                            label: `${t.name} (${t.region})`,
                          }))}
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={isBusy}
                          onClick={() => void handleMigrate(db)}
                        >
                          <ArrowRightLeft size={13} aria-hidden="true" />
                          {isBusy ? "迁移中…" : "迁出"}
                        </Button>
                      </>
                    ) : (
                      <span className="text-caption text-faint">需添加其他在线节点才可迁出</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
