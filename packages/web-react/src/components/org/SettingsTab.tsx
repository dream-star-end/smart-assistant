import {
  Building2,
  Check,
  Globe,
  Plus,
  Shield,
  Sliders,
  UserCheck,
  X,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { isImeComposingKeyEvent } from "../../lib/ime";
import type {
  AuthSession,
  OrgAvatarColor,
  OrgRole,
  OrgSettingsPatch,
  OrgSummary,
} from "../../lib/types";
import { cn, formatCredits } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  Input,
  Spinner,
  Switch,
  Textarea,
  useToast,
} from "../ui";
import {
  ORG_AVATAR_COLORS,
  ORG_AVATAR_COLOR_META,
  getOrgAvatarColorMeta,
  isOrgAdminRole,
  isOrgOwnerRole,
  orgErrText,
  orgInitials,
  orgRoleLabel,
} from "./orgShared";
import { SettingsDangerZone } from "./SettingsDangerZone";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

function sameDomainList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

const BUDGET_PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: "不限额度", value: "" },
  { label: "50,000 积分", value: "50000" },
  { label: "200,000 积分", value: "200000" },
  { label: "500,000 积分", value: "500000" },
];

function normalizeDomainInput(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

export interface SettingsTabProps {
  auth: AuthSession;
  callerRole: OrgRole;
  currentUserId?: string;
  org?: OrgSummary | null;
  onOrgUpdated?: (org: OrgSummary) => void;
  onRefreshAll?: () => void;
}

/**
 * 组织设置与风险治理（`owner` / `admin` 完整治理表单；`member` 查看个人组织配额与安全退出）：
 * 1. 基本资料（名称、唯一标识 `slug`、简介、6 色系徽标选择器）
 * 2. 成本与配额护栏（新成员默认月度预算、默认组织钱包结算［仅 owner 可改］、低余额预警阈值）
 * 3. 安全与隐私策略（邮箱域名白名单 `allowed_email_domains` 标签编辑、成员通讯录可见性开关）
 * 4. 危险操作区（`owner` 专属「转让组织所有权」二次确认；`admin`/`member` 专属「退出当前组织」二次确认）
 */
export function SettingsTab({
  auth,
  callerRole,
  currentUserId,
  org: externalOrg,
  onOrgUpdated,
  onRefreshAll,
}: SettingsTabProps) {
  const toast = useToast();
  const isAdmin = isOrgAdminRole(callerRole);
  const isOwner = isOrgOwnerRole(callerRole);

  const [fetchedOrg, setFetchedOrg] = useState<OrgSummary | null>(null);
  const [loading, setLoading] = useState(!externalOrg);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadTick triggers manual retry
  useEffect(() => {
    if (externalOrg) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setLoadErr(null);
    api
      .getOrg(auth)
      .then((res) => {
        if (alive) setFetchedOrg(res);
      })
      .catch((e) => {
        if (alive) setLoadErr(orgErrText(e, "加载组织设置失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, externalOrg, reloadTick]);

  const org = externalOrg ?? fetchedOrg;

  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [avatarColor, setAvatarColor] = useState<OrgAvatarColor>("terracotta");
  const [defaultBudget, setDefaultBudget] = useState("");
  const [defaultBillingEnabled, setDefaultBillingEnabled] = useState(true);
  const [lowBalanceThreshold, setLowBalanceThreshold] = useState("10000");
  const [domains, setDomains] = useState<string[]>([]);
  const [domainDraft, setDomainDraft] = useState("");
  const [domainErr, setDomainErr] = useState<string | null>(null);
  const [allowDirectory, setAllowDirectory] = useState(true);

  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  useEffect(() => {
    if (!org) return;
    setName(org.name ?? "");
    setSlug(org.slug ?? "");
    setDescription(org.description ?? "");
    setAvatarColor(org.avatar_color ?? "terracotta");
    setDefaultBudget(org.default_member_monthly_budget ?? "");
    setDefaultBillingEnabled(org.default_billing_enabled ?? true);
    setLowBalanceThreshold(org.low_balance_threshold ?? "10000");
    setDomains(org.allowed_email_domains ?? []);
    setAllowDirectory(org.allow_member_directory !== false);
  }, [org]);

  const addDomainFromDraft = useCallback(() => {
    const rawParts = domainDraft
      .split(/[\s,;，；]+/)
      .map(normalizeDomainInput)
      .filter(Boolean);
    if (rawParts.length === 0) return;
    for (const part of rawParts) {
      if (!DOMAIN_RE.test(part)) {
        setDomainErr(`「${part}」不是有效的邮箱域名（示例：company.com）`);
        return;
      }
    }
    setDomainErr(null);
    setDomains((cur) => {
      const next = [...cur];
      for (const part of rawParts) {
        if (!next.includes(part)) next.push(part);
      }
      return next;
    });
    setDomainDraft("");
  }, [domainDraft]);

  const removeDomain = useCallback((target: string) => {
    setDomains((cur) => cur.filter((d) => d !== target));
  }, []);

  const handleSave = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (!isAdmin || saving) return;
      const trimmedName = name.trim();
      if (!trimmedName) {
        setSaveErr("组织名称不能为空");
        return;
      }
      const trimmedSlug = slug.trim().toLowerCase();
      if (trimmedSlug && !SLUG_RE.test(trimmedSlug)) {
        setSaveErr("组织短号仅支持 3–48 位小写字母、数字与短横线（且首尾不能为短横线）");
        return;
      }
      const trimmedBudget = defaultBudget.trim();
      if (
        trimmedBudget &&
        (!/^\d+$/.test(trimmedBudget) ||
          BigInt(trimmedBudget) <= 0n ||
          BigInt(trimmedBudget) > MAX_PG_BIGINT)
      ) {
        setSaveErr("新成员默认月度预算须为合法正整数积分，留空代表不限额度");
        return;
      }
      const trimmedThreshold = lowBalanceThreshold.trim();
      if (
        !trimmedThreshold ||
        !/^\d+$/.test(trimmedThreshold) ||
        BigInt(trimmedThreshold) > MAX_PG_BIGINT
      ) {
        setSaveErr("低余额预警阈值须为合法非负整数积分");
        return;
      }

      let nextDomains = domains;
      if (domainDraft.trim()) {
        const extra = normalizeDomainInput(domainDraft);
        if (!DOMAIN_RE.test(extra)) {
          setDomainErr(`「${extra}」不是有效的邮箱域名（示例：company.com）`);
          return;
        }
        if (!nextDomains.includes(extra)) {
          nextDomains = [...nextDomains, extra];
          setDomains(nextDomains);
        }
        setDomainDraft("");
      }

      const nextSlug = trimmedSlug ? trimmedSlug : null;
      const nextDesc = description.trim();
      const nextBudget = trimmedBudget ? trimmedBudget : null;

      // 仅提交实际发生变化的字段，避免陈旧页面静默覆盖其他管理员刚收紧的安全/配额策略
      const patch: OrgSettingsPatch = {};
      if (!org || trimmedName !== (org.name ?? "")) patch.name = trimmedName;
      if (!org || nextSlug !== (org.slug ?? null)) patch.slug = nextSlug;
      if (!org || nextDesc !== (org.description ?? "")) patch.description = nextDesc;
      if (!org || avatarColor !== (org.avatar_color ?? "terracotta")) {
        patch.avatar_color = avatarColor;
      }
      if (!org || nextBudget !== (org.default_member_monthly_budget ?? null)) {
        patch.default_member_monthly_budget = nextBudget;
      }
      if (!org || !sameDomainList(nextDomains, org.allowed_email_domains ?? [])) {
        patch.allowed_email_domains = nextDomains;
      }
      if (!org || allowDirectory !== (org.allow_member_directory !== false)) {
        patch.allow_member_directory = allowDirectory;
      }
      if (!org || trimmedThreshold !== (org.low_balance_threshold ?? "10000")) {
        patch.low_balance_threshold = trimmedThreshold;
      }
      if (isOwner && (!org || defaultBillingEnabled !== (org.default_billing_enabled ?? true))) {
        patch.default_billing_enabled = defaultBillingEnabled;
      }

      if (Object.keys(patch).length === 0) {
        setSaveErr(null);
        toast("当前没有未保存的设置变更", "info");
        return;
      }
      if (org?.settings_version !== undefined) {
        patch.expected_settings_version = org.settings_version;
      } else if (org?.updated_at) {
        patch.if_unmodified_since = org.updated_at;
      }

      setSaving(true);
      setSaveErr(null);
      try {
        const updated = await api.updateOrgSettings(auth, patch);
        setFetchedOrg(updated);
        onOrgUpdated?.(updated);
        toast("组织设置已保存", "success");
      } catch (err) {
        const errCode = (err as { code?: string; status?: number } | null)?.code;
        const errStatus = (err as { status?: number } | null)?.status;
        if (errCode === "SETTINGS_CONFLICT" || errStatus === 409) {
          try {
            const latest = await api.getOrg(auth);
            setFetchedOrg(latest);
            onOrgUpdated?.(latest);
          } catch {
            /* ignore refresh error */
          }
          onRefreshAll?.();
        }
        const msg =
          errCode === "SETTINGS_CONFLICT"
            ? "组织设置刚被其他管理员更新，已为你同步最新配置，请确认后重试"
            : orgErrText(err, "保存组织设置失败");
        setSaveErr(msg);
        toast(msg, "error");
      } finally {
        setSaving(false);
      }
    },
    [
      allowDirectory,
      auth,
      avatarColor,
      defaultBillingEnabled,
      defaultBudget,
      description,
      domainDraft,
      domains,
      isAdmin,
      isOwner,
      lowBalanceThreshold,
      name,
      onOrgUpdated,
      onRefreshAll,
      org,
      saving,
      slug,
      toast,
    ],
  );

  const previewAvatarMeta = useMemo(() => getOrgAvatarColorMeta(avatarColor), [avatarColor]);

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-body text-faint">
        <Spinner /> 加载组织设置…
      </div>
    );
  }

  if (loadErr || !org) {
    return (
      <Alert
        tone="danger"
        className="text-meta"
        action={
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              if (externalOrg === undefined) setReloadTick((n) => n + 1);
              else onRefreshAll?.();
            }}
          >
            重试
          </Button>
        }
      >
        {loadErr || "暂时无法读取组织设置"}
      </Alert>
    );
  }

  return (
    <div className="flex flex-col gap-5" data-testid="org-settings-tab">
      {!isAdmin ? (
        <MemberSettingsOverview org={org} callerRole={callerRole} />
      ) : (
        <form onSubmit={handleSave} className="flex flex-col gap-5">
          {/* 1. 组织基本资料 */}
          <section className="oc-surface-card rounded-2xl p-5">
            <div className="flex items-center gap-2.5">
              <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg" aria-hidden="true">
                <Building2 size={15} strokeWidth={1.75} />
              </span>
              <div>
                <h2 className="text-section font-semibold text-fg">组织基本资料</h2>
                <p className="text-caption text-faint">
                  展示在侧栏账号菜单、工作台顶栏与对外邀请名片中
                </p>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="org-setting-name" className="text-meta font-medium text-fg">
                  组织名称
                </label>
                <Input
                  id="org-setting-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={80}
                  placeholder="例如：启序智能研究院"
                  required
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="org-setting-slug" className="text-meta font-medium text-fg">
                  组织短号（选填）
                </label>
                <Input
                  id="org-setting-slug"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value.toLowerCase())}
                  maxLength={48}
                  placeholder="例如：clarvy-research"
                  className="font-mono"
                />
                <span className="text-caption text-faint">
                  用于工作台与邀请名片中快速识别组织（3–48 位小写字母、数字与短横线），留空可不设置。
                </span>
              </div>
            </div>

            <div className="mt-4 flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="org-setting-desc" className="text-meta font-medium text-fg">
                  组织简介
                </label>
                <span className="text-caption tabular-nums text-faint">
                  {description.length} / 500
                </span>
              </div>
              <Textarea
                id="org-setting-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={500}
                rows={3}
                placeholder="简要描述组织定位、协作规范或受邀说明…"
              />
            </div>

            <div className="mt-4 border-t border-border/70 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-meta font-medium text-fg">组织徽标色系</div>
                  <p className="text-caption text-faint">
                    明暗双主题自动校准对比度，同步应用于邀请名片与顶栏徽标
                  </p>
                </div>
                <div className="flex items-center gap-2.5">
                  <span
                    className="flex size-9 items-center justify-center rounded-xl text-body font-semibold"
                    style={previewAvatarMeta.badgeStyle}
                    aria-hidden="true"
                  >
                    {orgInitials(name || org.name)}
                  </span>
                  <span className="text-caption font-medium text-muted">
                    {previewAvatarMeta.label}
                  </span>
                </div>
              </div>

              <div
                role="radiogroup"
                aria-label="组织徽标色系"
                className="mt-3 flex flex-wrap items-center gap-2"
              >
                {ORG_AVATAR_COLORS.map((c) => {
                  const meta = ORG_AVATAR_COLOR_META[c];
                  const active = avatarColor === c;
                  return (
                    <button
                      key={c}
                      type="button"
                      // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA radiogroup color swatch button
                      role="radio"
                      aria-checked={active}
                      aria-label={meta.label}
                      onClick={() => setAvatarColor(c)}
                      className={cn(
                        "oc-btn-tactile inline-flex min-h-11 items-center gap-2 rounded-xl border px-3 py-1.5 text-caption font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "border-border-strong bg-sidebar-active text-fg"
                          : "border-border bg-surface text-muted hover:bg-hover hover:text-fg",
                      )}
                    >
                      <span
                        className="size-3.5 shrink-0 rounded-md"
                        style={meta.swatchStyle}
                        aria-hidden="true"
                      />
                      <span>{meta.label}</span>
                      {active && <Check size={13} strokeWidth={2} aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          {/* 2. 成本与配额护栏 */}
          <section className="oc-surface-card rounded-2xl p-5">
            <div className="flex items-center gap-2.5">
              <span className="oc-icon-badge oc-icon-badge-warning size-8 rounded-lg" aria-hidden="true">
                <Sliders size={15} strokeWidth={1.75} />
              </span>
              <div>
                <h2 className="text-section font-semibold text-fg">成本与配额护栏</h2>
                <p className="text-caption text-faint">
                  新成员通过邮件或邀请链接入组时自动继承默认预算与结算策略
                </p>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="org-default-budget" className="text-meta font-medium text-fg">
                  新成员默认月度预算（积分）
                </label>
                <Input
                  id="org-default-budget"
                  inputMode="numeric"
                  value={defaultBudget}
                  onChange={(e) => setDefaultBudget(e.target.value.replace(/[^\d]/g, ""))}
                  placeholder="留空代表不限额度"
                  className="font-mono tabular-nums"
                />
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {BUDGET_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => setDefaultBudget(preset.value)}
                      className={cn(
                        "rounded-md border px-2 py-0.5 text-caption tabular-nums transition-colors [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3",
                        defaultBudget === preset.value
                          ? "border-border-strong bg-sidebar-active font-medium text-fg"
                          : "border-border bg-surface text-muted hover:bg-hover",
                      )}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="org-low-balance" className="text-meta font-medium text-fg">
                  组织钱包低余额预警阈值（积分）
                </label>
                <Input
                  id="org-low-balance"
                  inputMode="numeric"
                  value={lowBalanceThreshold}
                  onChange={(e) => setLowBalanceThreshold(e.target.value.replace(/[^\d]/g, ""))}
                  placeholder="例如：10000"
                  className="font-mono tabular-nums"
                />
                <span className="text-caption text-faint">
                  组织钱包低于此数值时在工作台概览醒目预警（填 0 关闭预警）。
                </span>
              </div>
            </div>

            <div className="oc-surface-recessed mt-4 flex items-center justify-between gap-4 rounded-xl p-3.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-body font-medium text-fg">新成员默认开启组织钱包结算</span>
                  {!isOwner && (
                    <Badge tone="neutral" size="sm">
                      仅拥有者可改
                    </Badge>
                  )}
                </div>
                <p className="mt-0.5 text-caption text-faint">
                  开启后，新加入成员默认可使用组织期内池与组织钱包；关闭则需拥有者逐一手动授权。
                </p>
              </div>
              <Switch
                checked={defaultBillingEnabled}
                onCheckedChange={setDefaultBillingEnabled}
                disabled={!isOwner}
                aria-label="新成员默认开启组织钱包结算"
              />
            </div>
          </section>

          {/* 3. 安全与隐私策略 */}
          <section className="oc-surface-card rounded-2xl p-5">
            <div className="flex items-center gap-2.5">
              <span className="oc-icon-badge oc-icon-badge-info size-8 rounded-lg" aria-hidden="true">
                <Shield size={15} strokeWidth={1.75} />
              </span>
              <div>
                <h2 className="text-section font-semibold text-fg">安全与隐私策略</h2>
                <p className="text-caption text-faint">
                  控制允许加入组织的邮箱域名边界与普通成员的通讯录可见范围
                </p>
              </div>
            </div>

            <div className="mt-4 flex flex-col gap-2">
              <label htmlFor="org-allowed-domain-input" className="text-meta font-medium text-fg">
                邮箱域名白名单
              </label>
              <p className="text-caption text-faint">
                配置后，邮件邀请与可分享邀请链接仅允许指定企业邮箱域名加入；留空代表不限制域名。
              </p>

              {domains.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {domains.map((d) => (
                    <span
                      key={d}
                      className="inline-flex items-center gap-1 rounded-lg border border-border bg-hover/70 px-2.5 py-1 font-mono text-caption font-medium text-fg"
                    >
                      <Globe size={11} strokeWidth={1.75} aria-hidden="true" className="text-muted" />
                      @{d}
                      <button
                        type="button"
                        aria-label={`移除域名 ${d}`}
                        onClick={() => removeDomain(d)}
                        className="ml-0.5 inline-flex items-center justify-center rounded p-0.5 text-faint hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                      >
                        <X size={12} strokeWidth={2} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input
                  id="org-allowed-domain-input"
                  value={domainDraft}
                  onChange={(e) => {
                    setDomainDraft(e.target.value);
                    if (domainErr) setDomainErr(null);
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposingKeyEvent(e)) return;
                    if (e.key === "Enter" || e.key === ",") {
                      e.preventDefault();
                      addDomainFromDraft();
                    }
                  }}
                  placeholder="输入企业域名（如 clarvy.ai），按回车添加"
                  className="min-w-0 flex-1 font-mono"
                />
                <Button
                  type="button"
                  variant="secondary"
                  onClick={addDomainFromDraft}
                  disabled={!domainDraft.trim()}
                  className="shrink-0 gap-1 [@media(hover:none)]:min-h-11"
                >
                  <Plus size={14} strokeWidth={1.75} />
                  添加域名
                </Button>
              </div>
              {domainErr && (
                <Alert tone="warning" className="text-meta">
                  {domainErr}
                </Alert>
              )}
            </div>

            <div className="oc-surface-recessed mt-4 flex items-center justify-between gap-4 rounded-xl p-3.5">
              <div className="min-w-0 flex-1">
                <div className="text-body font-medium text-fg">开放普通成员通讯录</div>
                <p className="mt-0.5 text-caption text-faint">
                  开启后，普通成员可浏览部门架构与同事名录（他人邮箱自动掩码脱敏）；关闭后普通成员仅可见自己所在团队。
                </p>
              </div>
              <Switch
                checked={allowDirectory}
                onCheckedChange={setAllowDirectory}
                aria-label="开放普通成员通讯录"
              />
            </div>

            {saveErr && (
              <Alert tone="danger" className="mt-4 text-meta">
                {saveErr}
              </Alert>
            )}

            <div className="mt-4 flex justify-end border-t border-border/70 pt-4">
              <Button
                type="submit"
                variant="primary"
                disabled={saving}
                data-testid="org-settings-save-btn"
                className="gap-1.5 [@media(hover:none)]:min-h-11"
              >
                {saving ? <Spinner size={14} /> : <Check size={15} strokeWidth={1.85} />}
                保存组织设置
              </Button>
            </div>
          </section>
        </form>
      )}

      <SettingsDangerZone
        auth={auth}
        org={org}
        isOwner={isOwner}
        currentUserId={currentUserId}
        onRefreshAll={onRefreshAll}
      />
    </div>
  );
}

function MemberSettingsOverview({ org, callerRole }: { org: OrgSummary; callerRole: OrgRole }) {
  const myMembership = org.my_membership;
  return (
    <section className="oc-surface-card rounded-2xl p-5">
      <div className="flex items-center gap-3">
        <span
          className="flex size-11 shrink-0 items-center justify-center rounded-xl text-title font-semibold"
          style={getOrgAvatarColorMeta(org.avatar_color).badgeStyle}
          aria-hidden="true"
        >
          {orgInitials(org.name)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-title font-semibold text-fg">{org.name}</h2>
            {org.slug && (
              <span className="rounded-md bg-hover px-1.5 py-0.5 font-mono text-caption text-muted">
                @{org.slug}
              </span>
            )}
            <Badge tone="neutral" size="sm">
              {orgRoleLabel(callerRole)}
            </Badge>
          </div>
          {org.description && <p className="mt-1 text-meta text-muted">{org.description}</p>}
        </div>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="oc-surface-recessed rounded-xl p-3.5">
          <div className="flex items-center gap-1.5 text-caption font-medium text-faint">
            <UserCheck size={13} strokeWidth={1.75} aria-hidden="true" />
            我的本月组织消耗 / 月度限额
          </div>
          <div className="mt-1.5 text-lg font-semibold tabular-nums text-fg">
            {formatCredits(myMembership?.month_org_spent ?? "0")}
            <span className="ml-1 text-meta font-normal text-muted">
              /{" "}
              {myMembership?.monthly_org_budget
                ? `${formatCredits(myMembership.monthly_org_budget)} 积分`
                : "不限额度"}
            </span>
          </div>
        </div>

        <div className="oc-surface-recessed rounded-xl p-3.5">
          <div className="flex items-center gap-1.5 text-caption font-medium text-faint">
            <Shield size={13} strokeWidth={1.75} aria-hidden="true" />
            组织结算与隐私状态
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-meta font-medium text-fg">
            <span>
              {(myMembership?.billing_enabled ?? org.billing_enabled)
                ? "已启用组织钱包统一结算"
                : "当前使用个人账户积分结算"}
            </span>
            <Badge tone="neutral" size="sm">
              {org.allow_member_directory !== false ? "通讯录已开放" : "通讯录受保护"}
            </Badge>
          </div>
        </div>
      </div>
    </section>
  );
}
