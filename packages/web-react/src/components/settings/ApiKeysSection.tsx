import {
  Check,
  ChevronDown,
  Clock,
  Copy,
  Gauge,
  KeyRound,
  Layers,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { ApiError, api, apiErrorMessage } from "../../lib/api";
import type {
  ApiKeyPatch,
  ApiKeySummary,
  AuthSession,
  CreateApiKeyInput,
  CreatedApiKey,
  DeveloperApiModel,
  DeveloperApiModelsResponse,
} from "../../lib/types";
import { cn, formatCredits } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  IconButton,
  Input,
  Modal,
  Progress,
  Spinner,
  Switch,
  Tooltip,
  useConfirm,
} from "../ui";
import { ClientConfigGuides } from "./developer/ClientConfigGuides";
import { ProtocolQuickStartCard } from "./developer/ProtocolQuickStartCard";
import { formatKeyPrefix } from "./developer/protocolUtils";
import { shortTime } from "./labels";
import { TablePager, useTablePage } from "./TablePager";

/** 稳定的空数组引用(列表未加载时喂给 useTablePage，避免每次渲染换引用)。 */
const EMPTY_KEYS: ApiKeySummary[] = [];

type ExpiryPreset = "never" | "7d" | "30d" | "90d" | "custom";

const EXPIRY_PRESETS: { id: ExpiryPreset; label: string; days?: number }[] = [
  { id: "never", label: "永不过期" },
  { id: "7d", label: "7 天", days: 7 },
  { id: "30d", label: "30 天", days: 30 },
  { id: "90d", label: "90 天", days: 90 },
  { id: "custom", label: "自定义日期" },
];

/** 上限进度百分比(0..100，字符串大数用 BigInt 精确算，非法项当 0)。 */
export function limitPercent(spent: string, limit: string | null): number | null {
  if (limit === null || !/^\d+$/.test(limit) || !/^\d+$/.test(spent)) return null;
  const l = BigInt(limit);
  if (l <= 0n) return null;
  const pct = (BigInt(spent) * 100n) / l;
  return pct > 100n ? 100 : Number(pct);
}

function isExpired(iso: string | null | undefined): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && t <= Date.now();
}

function resolveExpiryIso(preset: ExpiryPreset, customDate: string): string | null {
  if (preset === "never") return null;
  const found = EXPIRY_PRESETS.find((p) => p.id === preset);
  if (found?.days) {
    return new Date(Date.now() + found.days * 86_400_000).toISOString();
  }
  if (preset === "custom" && customDate) {
    // End of selected calendar day in user's local timezone (consistent with Beijing time display)
    const d = new Date(`${customDate}T23:59:59`);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

/**
 * 开发者 API — Tab 1「密钥与快速接入」。
 *
 * 包含三段清晰层级：
 *   1. 顶部 3 协议快速接入卡（OpenAI / Anthropic / Gemini，含 Base URL、鉴权头、cURL/Python/Node 示例；0 密钥也常驻）
 *   2. 密钥管理列表（弹窗一键创建 + 可选高级限制、一次性明文展示条、行内重命名/上限/启用开关/撤销与分页）
 *   3. 底部可折叠「常见客户端配置参考」（等权中立覆盖 6 款主流客户端）
 */
export function ApiKeysSection({
  auth,
  models = [],
  endpoints,
  sessionKey: controlledSessionKey,
  onSessionKeyChange,
  onKeysChange,
  onForbidden,
}: {
  auth: AuthSession;
  models?: readonly DeveloperApiModel[];
  endpoints?: DeveloperApiModelsResponse["endpoints"] | null;
  sessionKey?: string;
  onSessionKeyChange?: (key: string) => void;
  onKeysChange?: (keys: ApiKeySummary[]) => void;
  onForbidden?: () => void;
}) {
  const [hidden, setHidden] = useState(false);
  const [keys, setKeys] = useState<ApiKeySummary[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [justCreated, setJustCreated] = useState<CreatedApiKey | null>(null);
  const [copiedPlaintext, setCopiedPlaintext] = useState(false);
  const [internalSessionKey, setInternalSessionKey] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDialog, confirmDialogEl] = useConfirm();

  const sessionKey = controlledSessionKey ?? internalSessionKey;
  const setSessionKey = onSessionKeyChange ?? setInternalSessionKey;

  useEffect(() => {
    if (keys) onKeysChange?.(keys);
  }, [keys, onKeysChange]);

  const keyPage = useTablePage<ApiKeySummary>(keys ?? EMPTY_KEYS);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .listApiKeys(auth)
      .then((ks) => {
        if (alive) setKeys(ks);
      })
      .catch((e) => {
        if (!alive) return;
        if (e instanceof ApiError && e.status === 403) {
          setHidden(true);
          onForbidden?.();
          return;
        }
        setErr(apiErrorMessage(e, "加载 API 密钥失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, onForbidden]);

  function handleCreated(created: CreatedApiKey) {
    setJustCreated(created);
    setCopiedPlaintext(false);
    setSessionKey(created.plaintext);
    setKeys((prev) => [
      {
        id: created.id,
        label: created.label,
        keyPrefix: created.keyPrefix,
        createdAt: created.createdAt,
        lastUsedAt: created.lastUsedAt ?? null,
        disabledAt: created.disabledAt ?? null,
        creditLimit: created.creditLimit ?? null,
        spentCredits: created.spentCredits ?? "0",
        expiresAt: created.expiresAt ?? null,
        allowedModels: created.allowedModels ?? null,
        rpmLimit: created.rpmLimit ?? null,
      },
      ...(prev ?? []),
    ]);
  }

  async function remove(id: string) {
    const ok = await confirmDialog({
      title: "撤销该 API 密钥？",
      body: "使用它的集成与客户端将立即失效，且无法恢复。如需暂时停用，请改用开关禁用。",
      confirmText: "撤销",
      danger: true,
    });
    if (!ok) return;
    setErr(null);
    try {
      await api.deleteApiKey(auth, id);
      setKeys((prev) => (prev ?? []).filter((k) => k.id !== id));
      if (justCreated?.id === id) {
        if (sessionKey === justCreated.plaintext) setSessionKey("");
        setJustCreated(null);
      }
    } catch (e) {
      setErr(apiErrorMessage(e, "撤销失败"));
    }
  }

  async function patch(id: string, p: ApiKeyPatch): Promise<boolean> {
    if (busyId) return false;
    setBusyId(id);
    setErr(null);
    try {
      const updated = await api.updateApiKey(auth, id, p);
      setKeys((prev) => (prev ?? []).map((k) => (k.id === id ? updated : k)));
      return true;
    } catch (e) {
      setErr(apiErrorMessage(e, "更新失败"));
      return false;
    } finally {
      setBusyId(null);
    }
  }

  async function copyPlaintext() {
    if (!justCreated) return;
    try {
      await navigator.clipboard.writeText(justCreated.plaintext);
      setCopiedPlaintext(true);
    } catch {
      setCopiedPlaintext(false);
      setErr("复制失败，请手动选择并复制密钥。");
    }
  }

  if (hidden) return null;

  return (
    <div className="min-w-0 px-5 py-4 md:px-7">
      {confirmDialogEl}
      {err && (
        <Alert tone="danger" className="mb-3 text-meta">
          {err}
        </Alert>
      )}

      {/* Top 3-protocol quick start card (always visible even with 0 keys) */}
      <ProtocolQuickStartCard
        models={models}
        endpoints={endpoints}
        sessionKey={sessionKey}
        onSessionKeyChange={setSessionKey}
      />

      {/* One-time plaintext reveal banner after creation */}
      {justCreated && (
        <Alert
          tone="warning"
          className="mt-4 flex flex-col gap-2 text-meta"
          data-testid="api-key-created-banner"
        >
          <div className="flex items-start justify-between gap-2">
            <span>
              密钥 <b>{justCreated.label}</b>{" "}
              已创建。请立即复制并妥善保存，关闭后将无法再次查看完整明文（已自动填入上方示例与在线调试）。
            </span>
            <button
              type="button"
              onClick={() => setJustCreated(null)}
              aria-label="关闭明文提示"
              className="shrink-0 rounded p-0.5 text-muted hover:bg-hover hover:text-fg"
            >
              <X size={14} />
            </button>
          </div>
          <div className="oc-code-shell flex items-center gap-2 px-2.5 py-1.5">
            <code
              className="min-w-0 flex-1 select-all truncate font-mono text-meta text-fg"
              data-testid="created-key-plaintext"
            >
              {justCreated.plaintext}
            </code>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void copyPlaintext()}
              className="shrink-0"
            >
              {copiedPlaintext ? (
                <Check size={13} strokeWidth={2} />
              ) : (
                <Copy size={13} strokeWidth={1.75} />
              )}
              {copiedPlaintext ? "已复制" : "复制"}
            </Button>
          </div>
        </Alert>
      )}

      {/* Keys management list */}
      <section className="mt-5" aria-label="密钥管理">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-sm" aria-hidden>
              <KeyRound size={14} strokeWidth={1.75} />
            </span>
            <h3 className="text-section font-semibold text-fg">API 密钥</h3>
            {keys && (
              <span className="oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
                {keys.length}
              </span>
            )}
          </div>

          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => setCreateOpen(true)}
            data-testid="open-create-key-btn"
          >
            <Plus size={14} strokeWidth={2} />
            创建密钥
          </Button>
        </div>

        {loading ? (
          <div className="flex items-center justify-center gap-2 py-6 text-body text-faint">
            <Spinner /> 加载中…
          </div>
        ) : !keys || keys.length === 0 ? (
          <div
            className="oc-surface-recessed flex flex-col items-center justify-center rounded-xl px-4 py-8 text-center"
            data-testid="api-keys-empty-state"
          >
            <p className="text-body font-medium text-fg">还没有 API 密钥</p>
            <p className="mt-1 max-w-sm text-caption text-muted">
              创建第一把密钥后即可在上方代码示例、在线调试或本地开发工具中使用。
            </p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-3.5"
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={14} strokeWidth={1.9} />
              创建密钥
            </Button>
          </div>
        ) : (
          <>
            <ul className="flex flex-col gap-2.5" data-testid="api-keys-list">
              {keyPage.pageRows.map((k) => (
                <ApiKeyRow
                  key={k.id}
                  k={k}
                  busy={busyId === k.id}
                  onPatch={(p) => patch(k.id, p)}
                  onRemove={() => void remove(k.id)}
                />
              ))}
            </ul>
            <TablePager
              label="密钥列表"
              page={keyPage.page}
              pageCount={keyPage.pageCount}
              onPageChange={keyPage.setPage}
            />
          </>
        )}

        <p className="mt-3 flex items-center gap-1.5 text-caption text-faint">
          <ShieldCheck size={14} strokeWidth={1.75} className="shrink-0 text-success" />
          可随时停用、设置积分上限或撤销密钥，不影响网页端正常对话。
        </p>
      </section>

      {/* Collapsible bottom panel: Client Config Guides */}
      <ClientConfigGuides models={models} endpoints={endpoints} sessionKey={sessionKey} />

      {/* Create Key Modal */}
      <CreateApiKeyDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        auth={auth}
        models={models}
        onCreated={handleCreated}
      />
    </div>
  );
}

function CreateApiKeyDialog({
  open,
  onOpenChange,
  auth,
  models,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auth: AuthSession;
  models: readonly DeveloperApiModel[];
  onCreated: (created: CreatedApiKey) => void;
}) {
  const [label, setLabel] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [creditLimit, setCreditLimit] = useState("");
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("never");
  const [customDate, setCustomDate] = useState("");
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [rpmLimit, setRpmLimit] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const labelId = useId();
  const limitId = useId();
  const rpmId = useId();
  const customDateId = useId();

  useEffect(() => {
    if (!open) {
      setLabel("");
      setShowAdvanced(false);
      setCreditLimit("");
      setExpiryPreset("never");
      setCustomDate("");
      setSelectedModels([]);
      setRpmLimit("");
      setErr(null);
      setSubmitting(false);
    }
  }, [open]);

  const minCustomDate = useMemo(() => {
    const tomorrow = new Date(Date.now() + 86_400_000);
    return tomorrow.toISOString().slice(0, 10);
  }, []);

  function toggleModel(id: string) {
    setSelectedModels((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function submit() {
    const trimmedLabel = label.trim();
    if (!trimmedLabel || submitting) return;

    const opts: CreateApiKeyInput = {};
    let hasOpts = false;

    const trimmedLimit = creditLimit.trim();
    if (trimmedLimit !== "") {
      if (!/^[1-9][0-9]{0,18}$/.test(trimmedLimit)) {
        setErr("积分上限必须为正整数。");
        return;
      }
      opts.creditLimit = trimmedLimit;
      hasOpts = true;
    }

    if (expiryPreset !== "never") {
      const iso = resolveExpiryIso(expiryPreset, customDate);
      if (!iso || Date.parse(iso) <= Date.now()) {
        setErr("请选择晚于当前时间的过期日期。");
        return;
      }
      opts.expiresAt = iso;
      hasOpts = true;
    }

    if (selectedModels.length > 0) {
      opts.allowedModels = selectedModels;
      hasOpts = true;
    }

    const trimmedRpm = rpmLimit.trim();
    if (trimmedRpm !== "") {
      const n = Number(trimmedRpm);
      if (!Number.isInteger(n) || n < 1 || n > 10000) {
        setErr("每分钟请求上限（RPM）须为 1–10000 的整数。");
        return;
      }
      opts.rpmLimit = n;
      hasOpts = true;
    }

    setSubmitting(true);
    setErr(null);
    try {
      const created = hasOpts
        ? await api.createApiKey(auth, trimmedLabel, opts)
        : await api.createApiKey(auth, trimmedLabel);
      onCreated(created);
      onOpenChange(false);
    } catch (e) {
      setErr(apiErrorMessage(e, "创建密钥失败"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="创建 API 密钥"
      description="仅需填写名称即可立即生成，可选配置积分上限、过期时间、允许模型与速率限制。"
      size="md"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => void submit()}
            disabled={submitting || !label.trim()}
            data-testid="confirm-create-key-btn"
          >
            {submitting ? "创建中…" : "创建"}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {err && (
          <Alert tone="danger" className="text-meta">
            {err}
          </Alert>
        )}

        <div>
          <label htmlFor={labelId} className="mb-1.5 block text-meta font-medium text-fg">
            密钥名称 <span className="text-danger">*</span>
          </label>
          <Input
            id={labelId}
            autoFocus
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="例如：MacBook / CI 流水线 / 本地调试"
            maxLength={64}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          <p className="mt-1 text-caption text-faint">建议按设备或用途命名，便于后续统计与审计。</p>
        </div>

        {/* Collapsible Advanced Limits */}
        <div className="rounded-xl border border-border bg-bg/50">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            aria-expanded={showAdvanced}
            className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-meta font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xl"
            data-testid="toggle-advanced-limits"
          >
            <span>高级限制（可选）</span>
            <ChevronDown
              size={15}
              strokeWidth={1.8}
              className={cn("transition-transform", showAdvanced && "rotate-180")}
              aria-hidden
            />
          </button>

          {showAdvanced && (
            <div className="space-y-3.5 border-t border-border/70 px-3.5 pb-3.5 pt-3">
              {/* Credit limit */}
              <div>
                <label htmlFor={limitId} className="mb-1 block text-caption font-medium text-muted">
                  积分上限（留空为不限）
                </label>
                <Input
                  id={limitId}
                  inputMode="numeric"
                  inputSize="sm"
                  value={creditLimit}
                  onChange={(e) => setCreditLimit(e.target.value.replace(/[^\d]/g, ""))}
                  placeholder="例如：100000"
                />
              </div>

              {/* Expiry */}
              <div>
                <div className="mb-1 text-caption font-medium text-muted">过期时间</div>
                <fieldset
                  className="m-0 flex flex-wrap gap-1.5 border-0 p-0"
                  aria-label="选择过期时间"
                >
                  {EXPIRY_PRESETS.map((p) => {
                    const selected = expiryPreset === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setExpiryPreset(p.id)}
                        className={cn(
                          "rounded-lg border px-2.5 py-1 text-caption font-medium transition-colors",
                          selected
                            ? "border-accent bg-accent-soft text-accent"
                            : "border-border bg-surface text-muted hover:text-fg",
                        )}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </fieldset>
                {expiryPreset === "custom" && (
                  <div className="mt-2">
                    <label htmlFor={customDateId} className="sr-only">
                      自定义过期日期
                    </label>
                    <input
                      id={customDateId}
                      type="date"
                      min={minCustomDate}
                      value={customDate}
                      onChange={(e) => setCustomDate(e.target.value)}
                      className="oc-field-control h-8 rounded-lg border border-border-control/35 bg-surface px-2.5 text-caption text-fg outline-none focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20"
                    />
                  </div>
                )}
              </div>

              {/* RPM limit */}
              <div>
                <label htmlFor={rpmId} className="mb-1 block text-caption font-medium text-muted">
                  每分钟请求上限 RPM（1–10000，留空为默认）
                </label>
                <Input
                  id={rpmId}
                  inputMode="numeric"
                  inputSize="sm"
                  value={rpmLimit}
                  onChange={(e) => setRpmLimit(e.target.value.replace(/[^\d]/g, ""))}
                  placeholder="例如：60"
                />
              </div>

              {/* Allowed models */}
              {models.length > 0 && (
                <div>
                  <div className="mb-1 flex items-center justify-between text-caption">
                    <span className="font-medium text-muted">允许模型（不选表示全部允许）</span>
                    {selectedModels.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedModels([])}
                        className="text-accent hover:underline"
                      >
                        清空 ({selectedModels.length})
                      </button>
                    )}
                  </div>
                  <fieldset
                    className="m-0 flex max-h-32 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-border/70 bg-surface p-2"
                    aria-label="选择允许模型"
                  >
                    {models.map((m) => {
                      const active = selectedModels.includes(m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => toggleModel(m.id)}
                          className={cn(
                            "rounded-md border px-2 py-0.5 font-mono text-caption transition-colors",
                            active
                              ? "border-accent bg-accent-soft text-accent"
                              : "border-border bg-bg/60 text-muted hover:text-fg",
                          )}
                        >
                          {m.id}
                        </button>
                      );
                    })}
                  </fieldset>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

function ApiKeyRow({
  k,
  busy,
  onPatch,
  onRemove,
}: {
  k: ApiKeySummary;
  busy: boolean;
  onPatch: (p: ApiKeyPatch) => Promise<boolean>;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState<"label" | "limit" | null>(null);
  const [draft, setDraft] = useState("");
  const [editErr, setEditErr] = useState<string | null>(null);
  const disabled = k.disabledAt !== null;
  const expired = isExpired(k.expiresAt);
  const pct = limitPercent(k.spentCredits, k.creditLimit);
  const tone = pct === null ? "neutral" : pct >= 100 ? "danger" : pct >= 80 ? "warning" : "brand";
  const allowedCount = k.allowedModels?.length ?? 0;

  function startEdit(kind: "label" | "limit") {
    setDraft(kind === "label" ? k.label : (k.creditLimit ?? ""));
    setEditErr(null);
    setEditing(kind);
  }

  async function commit() {
    if (editing === "label") {
      const v = draft.trim();
      if (!v || v === k.label) {
        setEditErr(null);
        return setEditing(null);
      }
      if (await onPatch({ label: v })) {
        setEditErr(null);
        setEditing(null);
      }
      return;
    }
    if (editing === "limit") {
      const v = draft.trim();
      if (v === (k.creditLimit ?? "")) {
        setEditErr(null);
        return setEditing(null);
      }
      if (v !== "" && !/^[1-9][0-9]{0,18}$/.test(v)) {
        setEditErr("请输入大于 0 的整数，留空表示不限");
        return;
      }
      setEditErr(null);
      if (await onPatch({ creditLimit: v === "" ? null : v })) setEditing(null);
    }
  }

  return (
    <li
      className={cn(
        "flex flex-col gap-2.5 rounded-xl p-3.5 transition-all",
        disabled || expired
          ? "border border-dashed border-border-strong bg-surface/80"
          : "oc-surface-card oc-surface-card-hover",
      )}
      data-api-key-id={k.id}
    >
      <div className="flex items-center gap-3">
        <span
          className={cn(
            "oc-icon-badge size-8 rounded-sm",
            !disabled && !expired && "oc-icon-badge-accent",
          )}
          aria-hidden
        >
          <KeyRound size={14} strokeWidth={1.75} />
        </span>

        <span className="min-w-0 flex-1">
          {editing === "label" ? (
            <span className="flex items-center gap-1">
              <Input
                autoFocus
                value={draft}
                maxLength={80}
                aria-label="密钥名称"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) void commit();
                  if (e.key === "Escape") setEditing(null);
                }}
                className="h-7 bg-bg px-2 py-0.5 text-section"
              />
              <IconBtn label="保存" onClick={() => void commit()} disabled={busy}>
                <Check size={14} />
              </IconBtn>
              <IconBtn label="取消" onClick={() => setEditing(null)}>
                <X size={14} />
              </IconBtn>
            </span>
          ) : (
            <span className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  "truncate text-section font-medium",
                  disabled || expired ? "text-muted" : "text-fg",
                )}
              >
                {k.label}
              </span>
              <IconBtn label="重命名" onClick={() => startEdit("label")} disabled={busy}>
                <Pencil size={12} />
              </IconBtn>
              {disabled && (
                <Badge tone="warning" size="sm">
                  已停用
                </Badge>
              )}
              {expired && (
                <Badge tone="danger" size="sm">
                  已过期
                </Badge>
              )}
              {!expired && k.expiresAt && (
                <Badge tone="neutral" size="sm" title={`过期时间：${k.expiresAt}`}>
                  <Clock size={10} strokeWidth={1.8} />
                  到期 {shortTime(k.expiresAt)}
                </Badge>
              )}
              {allowedCount > 0 && (
                <Tooltip touchTap content={`允许模型：${k.allowedModels?.join(", ")}`}>
                  <button
                    type="button"
                    aria-label={`限 ${allowedCount} 个模型：${k.allowedModels?.join(", ")}`}
                    className="inline-flex rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Badge tone="info" size="sm">
                      <Layers size={10} strokeWidth={1.8} />限 {allowedCount} 个模型
                    </Badge>
                  </button>
                </Tooltip>
              )}
              {typeof k.rpmLimit === "number" && k.rpmLimit > 0 && (
                <Badge tone="neutral" size="sm">
                  <Gauge size={10} strokeWidth={1.8} />
                  {k.rpmLimit} RPM
                </Badge>
              )}
            </span>
          )}

          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption text-faint">
            <code className="rounded-xs bg-code px-1.5 py-0.5 font-mono text-caption text-muted">
              {formatKeyPrefix(k.keyPrefix)}
            </code>
            <span>· {shortTime(k.createdAt)}</span>
            <span>{k.lastUsedAt ? `· 最近使用 ${shortTime(k.lastUsedAt)}` : "· 从未使用"}</span>
          </span>
        </span>

        <span className="flex shrink-0 items-center gap-1.5 text-caption text-faint">
          <span>{disabled ? "已停用" : "启用"}</span>
          <Switch
            aria-label={disabled ? "启用该密钥" : "停用该密钥"}
            checked={!disabled}
            disabled={busy}
            onCheckedChange={(on) => void onPatch({ disabled: !on })}
          />
        </span>

        <IconButton
          variant="muted"
          size="md"
          shape="square"
          onClick={onRemove}
          aria-label="撤销"
          title="撤销"
          className="hover:text-danger"
        >
          <Trash2 size={14} strokeWidth={1.75} />
        </IconButton>
      </div>

      <ApiKeyLimitBar
        spentCredits={k.spentCredits}
        creditLimit={k.creditLimit}
        editingLimit={editing === "limit"}
        draft={draft}
        editErr={editErr}
        busy={busy}
        pct={pct}
        tone={tone}
        onStartEdit={() => startEdit("limit")}
        onDraftChange={(val) => {
          setDraft(val);
          if (editErr) setEditErr(null);
        }}
        onCommit={() => void commit()}
        onCancel={() => {
          setEditErr(null);
          setEditing(null);
        }}
      />
    </li>
  );
}

function ApiKeyLimitBar({
  spentCredits,
  creditLimit,
  editingLimit,
  draft,
  editErr,
  busy,
  pct,
  tone,
  onStartEdit,
  onDraftChange,
  onCommit,
  onCancel,
}: {
  spentCredits: string;
  creditLimit: string | null;
  editingLimit: boolean;
  draft: string;
  editErr: string | null;
  busy: boolean;
  pct: number | null;
  tone: "neutral" | "danger" | "warning" | "brand";
  onStartEdit: () => void;
  onDraftChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2 text-caption text-faint">
      <span className="shrink-0 tabular-nums">已用 {formatCredits(spentCredits)} 积分</span>
      {editingLimit ? (
        <span className="flex flex-wrap items-center gap-1">
          <span>/ 上限</span>
          <Input
            autoFocus
            inputMode="numeric"
            value={draft}
            aria-label="积分上限(留空为不限)"
            aria-invalid={editErr ? true : undefined}
            placeholder="不限"
            onChange={(e) => onDraftChange(e.target.value.replace(/[^\d]/g, ""))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) onCommit();
              if (e.key === "Escape") onCancel();
            }}
            className="h-6 w-28 bg-bg px-2 py-0 text-caption"
          />
          <IconBtn label="保存上限" onClick={onCommit} disabled={busy}>
            <Check size={13} />
          </IconBtn>
          <IconBtn label="取消" onClick={onCancel}>
            <X size={13} />
          </IconBtn>
          {editErr && (
            <span role="alert" className="text-caption text-danger">
              {editErr}
            </span>
          )}
        </span>
      ) : (
        <button
          type="button"
          onClick={onStartEdit}
          disabled={busy}
          className="inline-flex items-center rounded px-1 text-caption text-muted underline-offset-2 hover:text-fg hover:underline focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-2"
        >
          {creditLimit === null ? "设置上限" : `/ 上限 ${formatCredits(creditLimit)}`}
        </button>
      )}
      {pct !== null && pct >= 100 && (
        <Badge tone="danger" size="sm">
          已达上限
        </Badge>
      )}
      {pct !== null && pct >= 80 && pct < 100 && (
        <Badge tone="warning" size="sm">
          接近上限
        </Badge>
      )}
      {pct !== null && (
        <Progress
          value={pct}
          tone={tone}
          aria-label={`已用 ${pct}%`}
          className="ml-auto h-1.5 w-24"
        />
      )}
    </div>
  );
}

function IconBtn({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <IconButton
      variant="muted"
      size="sm"
      shape="square"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="hover:bg-active"
    >
      {children}
    </IconButton>
  );
}
