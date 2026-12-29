import { CheckCircle2, Link2, Mail, Plus, Trash2, UserPlus, Users } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { api } from "../../lib/api";
import type {
  AuthSession,
  OrgBatchInviteResult,
  OrgInvitation,
  OrgInviteLink,
  OrgRole,
  OrgTeam,
} from "../../lib/types";
import {
  Alert,
  Badge,
  Button,
  CopyChip,
  Input,
  SegmentedControl,
  Select,
  Spinner,
  type SelectOption,
  useToast,
} from "../ui";
import { shortTime } from "../../lib/billingLabels";
import { formatDateCompact, MAX_BATCH_INVITE_EMAILS, parseBatchEmails } from "./module-orgUi";
import { orgErrText, orgRoleLabel } from "./orgShared";

type InviteMode = "email" | "links";
type InvStatusFilter = "all" | "pending" | "accepted" | "closed";

const INVITE_MODE_OPTIONS: { value: InviteMode; label: string }[] = [
  { value: "email", label: "邮箱与批量邀请" },
  { value: "links", label: "可分享邀请链接" },
];

const INV_STATUS_FILTERS: { value: InvStatusFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "pending", label: "待接受" },
  { value: "accepted", label: "已加入" },
  { value: "closed", label: "已撤销/过期" },
];

const MAX_USES_OPTIONS: SelectOption[] = [
  { value: "unlimited", label: "不限次数" },
  { value: "5", label: "最多 5 人" },
  { value: "10", label: "最多 10 人" },
  { value: "50", label: "最多 50 人" },
];

const EXPIRES_DAYS_OPTIONS: SelectOption[] = [
  { value: "1", label: "1 天有效" },
  { value: "7", label: "7 天有效" },
  { value: "14", label: "14 天有效" },
  { value: "30", label: "30 天有效" },
];

function invStatusMeta(status: OrgInvitation["status"]): {
  label: string;
  tone: "info" | "success" | "neutral";
} {
  switch (status) {
    case "pending":
      return { label: "待接受", tone: "info" };
    case "accepted":
      return { label: "已加入", tone: "success" };
    case "revoked":
      return { label: "已撤销", tone: "neutral" };
    case "expired":
      return { label: "已过期", tone: "neutral" };
    default:
      return { label: status, tone: "neutral" };
  }
}

const SKIP_REASON_LABELS: Record<string, string> = {
  already_member: "已是组织成员",
  already_in_org: "该账号已归属其他组织",
  already_invited: "已有待处理的邀请",
  duplicate: "列表中重复邮箱",
  invalid_email: "邮箱格式无效",
  domain_not_allowed: "邮箱域名不在白名单内",
  seats_full: "组织席位已满",
};

function formatSkipReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) return "跳过";
  return SKIP_REASON_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

function linkStatusMeta(status: OrgInviteLink["status"]): {
  label: string;
  tone: "success" | "warning" | "neutral";
} {
  switch (status) {
    case "active":
      return { label: "有效", tone: "success" };
    case "exhausted":
      return { label: "已用尽", tone: "warning" };
    case "expired":
      return { label: "已过期", tone: "neutral" };
    default:
      return { label: "已撤销", tone: "neutral" };
  }
}

export function ModuleInvitePanel({
  auth,
  callerRole,
  teams,
  invitations,
  inviteLinks,
  seatFull,
  activeMembers,
  seatLimit,
  canManageBilling,
  allowedDomains,
  onAddSeats,
  onReloadInvitations,
  onReloadInviteLinks,
  confirm,
}: {
  auth: AuthSession;
  callerRole: OrgRole;
  teams: OrgTeam[];
  invitations: OrgInvitation[];
  inviteLinks: OrgInviteLink[];
  seatFull: boolean;
  activeMembers: number;
  seatLimit: number | null;
  canManageBilling: boolean;
  allowedDomains: string[];
  onAddSeats?: () => void;
  onReloadInvitations: () => Promise<void>;
  onReloadInviteLinks: () => Promise<void>;
  confirm: (opts: {
    title: string;
    body?: string;
    danger?: boolean;
    confirmText?: string;
  }) => Promise<boolean | string>;
}) {
  const isOwner = callerRole === "owner";
  const toast = useToast();

  const [mode, setMode] = useState<InviteMode>("email");

  // Mode A: 邮箱与批量邀请
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<Exclude<OrgRole, "owner">>("member");
  const [inviteTeamId, setInviteTeamId] = useState("none");
  const [inviting, setInviting] = useState(false);
  const [batchResult, setBatchResult] = useState<OrgBatchInviteResult | null>(null);
  const [invFilter, setInvFilter] = useState<InvStatusFilter>("all");
  const [busyInv, setBusyInv] = useState<string | null>(null);

  // Mode B: 可分享邀请链接
  const [linkLabel, setLinkLabel] = useState("");
  const [linkRole, setLinkRole] = useState<Exclude<OrgRole, "owner">>("member");
  const [linkTeamId, setLinkTeamId] = useState("none");
  const [linkMaxUses, setLinkMaxUses] = useState("unlimited");
  const [linkExpireDays, setLinkExpireDays] = useState("7");
  const [creatingLink, setCreatingLink] = useState(false);
  const [createdLink, setCreatedLink] = useState<OrgInviteLink | null>(null);
  const [busyLink, setBusyLink] = useState<string | null>(null);

  const roleOptions: SelectOption[] = useMemo(
    () =>
      isOwner
        ? [
            { value: "member", label: "成员" },
            { value: "admin", label: "管理员" },
          ]
        : [{ value: "member", label: "成员" }],
    [isOwner],
  );

  const teamOptions: SelectOption[] = useMemo(
    () => [
      { value: "none", label: "不指定团队" },
      ...teams.map((t) => ({ value: t.id, label: t.name })),
    ],
    [teams],
  );

  const parsedEmails = useMemo(() => parseBatchEmails(inviteEmail), [inviteEmail]);

  const filteredInvitations = useMemo(() => {
    if (invFilter === "all") return invitations;
    if (invFilter === "pending") return invitations.filter((i) => i.status === "pending");
    if (invFilter === "accepted") return invitations.filter((i) => i.status === "accepted");
    return invitations.filter((i) => i.status === "revoked" || i.status === "expired");
  }, [invitations, invFilter]);

  async function submitEmailInvite(e: FormEvent) {
    e.preventDefault();
    if (parsedEmails.emails.length === 0 || inviting) return;
    setInviting(true);
    setBatchResult(null);
    const teamId = inviteTeamId === "none" ? null : inviteTeamId;
    try {
      if (parsedEmails.emails.length === 1) {
        if (teamId) {
          await api.createOrgInvitation(auth, parsedEmails.emails[0], inviteRole, teamId);
        } else {
          await api.createOrgInvitation(auth, parsedEmails.emails[0], inviteRole);
        }
        setInviteEmail("");
        await onReloadInvitations();
        toast("邀请已发送", "success");
      } else {
        const res = await api.createBatchOrgInvitations(auth, {
          emails: parsedEmails.emails,
          org_role: inviteRole,
          team_id: teamId,
        });
        setBatchResult(res);
        if (res.invited.length > 0) {
          setInviteEmail("");
          await onReloadInvitations();
        }
        if (res.skipped.length === 0) {
          toast(`已批量发送 ${res.invited.length} 封邀请`, "success");
        } else if (res.invited.length > 0) {
          toast(`已发送 ${res.invited.length} 封，跳过 ${res.skipped.length} 项`, "info");
        } else {
          toast("全部邮箱均未发出，请查看跳过原因", "error");
        }
      }
    } catch (err) {
      toast(orgErrText(err, "发送邀请失败"), "error");
    } finally {
      setInviting(false);
    }
  }

  async function revokeInvite(inv: OrgInvitation) {
    const ok = await confirm({
      title: `撤销对「${inv.email}」的邀请？`,
      body: "撤销后原邀请链接将立即失效，如需邀请可重新发送。",
      danger: true,
      confirmText: "撤销邀请",
    });
    if (ok !== true) return;
    setBusyInv(inv.id);
    try {
      await api.revokeOrgInvitation(auth, inv.id);
      await onReloadInvitations();
      toast("已撤销邀请", "success");
    } catch (e) {
      toast(orgErrText(e, "撤销邀请失败"), "error");
    } finally {
      setBusyInv(null);
    }
  }

  async function submitCreateLink(e: FormEvent) {
    e.preventDefault();
    if (creatingLink) return;
    setCreatingLink(true);
    try {
      const created = await api.createOrgInviteLink(auth, {
        label: linkLabel.trim() || undefined,
        org_role: linkRole,
        team_id: linkTeamId === "none" ? null : linkTeamId,
        max_uses: linkMaxUses === "unlimited" ? null : Number(linkMaxUses),
        expires_in_days: Number(linkExpireDays) || 7,
      });
      setCreatedLink(created);
      setLinkLabel("");
      await onReloadInviteLinks();
      toast("邀请链接已创建", "success");
    } catch (err) {
      toast(orgErrText(err, "创建邀请链接失败"), "error");
    } finally {
      setCreatingLink(false);
    }
  }

  async function revokeLink(link: OrgInviteLink) {
    const ok = await confirm({
      title: `撤销邀请链接「${link.label || link.token_prefix}」？`,
      body: "撤销后通过该链接将无法再加入组织，已加入成员不受影响。",
      danger: true,
      confirmText: "撤销链接",
    });
    if (ok !== true) return;
    setBusyLink(link.id);
    try {
      await api.revokeOrgInviteLink(auth, link.id);
      if (createdLink?.id === link.id) setCreatedLink(null);
      await onReloadInviteLinks();
      toast("已撤销邀请链接", "success");
    } catch (e) {
      toast(orgErrText(e, "撤销邀请链接失败"), "error");
    } finally {
      setBusyLink(null);
    }
  }

  const activeLinkCount = inviteLinks.filter((l) => l.status === "active").length;

  return (
    <div className="oc-surface-card rounded-xl p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2">
          <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-md">
            <UserPlus size={14} strokeWidth={1.75} />
          </span>
          <div>
            <span className="text-section font-semibold text-fg">邀请成员</span>
            {allowedDomains.length > 0 && (
              <span className="ml-2 text-caption text-faint">
                仅限域名：{allowedDomains.join("、")}
              </span>
            )}
          </div>
        </div>
        <SegmentedControl<InviteMode>
          aria-label="邀请方式"
          size="sm"
          value={mode}
          onValueChange={setMode}
          options={INVITE_MODE_OPTIONS}
        />
      </div>

      {seatFull ? (
        <div className="oc-callout oc-callout-warning rounded-xl px-4 py-3">
          <div className="flex items-center gap-1.5 text-meta font-semibold text-warning tabular-nums">
            <Users size={14} /> 席位已满（{activeMembers} / {seatLimit ?? activeMembers} 席）
          </div>
          <p className="mt-1 text-meta text-muted">
            {canManageBilling
              ? "当前席位已用满，扩容席位后即可继续发送邀请或生成邀请链接。"
              : "当前席位已用满，如需邀请更多成员，请联系组织拥有者或财务委派人加席。"}
          </p>
          {canManageBilling && onAddSeats && (
            <Button variant="primary" size="sm" onClick={onAddSeats} className="mt-2.5">
              <Users size={15} /> 去加席
            </Button>
          )}
        </div>
      ) : mode === "email" ? (
        <div className="flex flex-col gap-3">
          <form onSubmit={submitEmailInvite} className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="text"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="成员邮箱"
                aria-label="成员邮箱"
                className="h-9 min-w-[12rem] flex-1"
                required
              />
              <Select
                aria-label="邀请角色"
                inputSize="sm"
                className="w-auto"
                value={inviteRole}
                onValueChange={(v) => setInviteRole(v as Exclude<OrgRole, "owner">)}
                options={roleOptions}
              />
              {teams.length > 0 && (
                <Select
                  aria-label="自动加入团队"
                  inputSize="sm"
                  className="w-auto min-w-[8.5rem]"
                  value={inviteTeamId}
                  onValueChange={setInviteTeamId}
                  options={teamOptions}
                />
              )}
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={inviting || parsedEmails.emails.length === 0}
              >
                {inviting ? <Spinner size={14} /> : <Mail size={14} />}
                {parsedEmails.emails.length > 1
                  ? `批量发送 (${parsedEmails.emails.length})`
                  : "发送邀请"}
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-faint">
              <span>
                支持单个或多个邮箱（逗号、空格或换行分隔，单次最多 {MAX_BATCH_INVITE_EMAILS} 个）
              </span>
              {parsedEmails.truncated && (
                <span className="text-warning">超出上限，已自动截取前 {MAX_BATCH_INVITE_EMAILS} 个邮箱</span>
              )}
            </div>
          </form>

          {batchResult && (
            <div className="oc-surface-recessed rounded-xl p-3 text-meta" data-testid="batch-invite-result">
              <div className="flex flex-wrap items-center gap-2 font-medium text-fg">
                <CheckCircle2 size={15} className="text-success" />
                <span className="tabular-nums">
                  批量邀请完成：成功发送 {batchResult.invited.length} 封
                  {batchResult.skipped.length > 0 ? `，跳过 ${batchResult.skipped.length} 项` : ""}
                </span>
              </div>
              {batchResult.skipped.length > 0 && (
                <ul className="mt-2 flex flex-col gap-1 border-t border-border/60 pt-2 text-caption text-muted">
                  {batchResult.skipped.map((s) => (
                    <li key={`${s.email}-${s.reason}`} className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-fg">{s.email}</span>
                      <span className="shrink-0 text-warning">{formatSkipReason(s.reason)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {invitations.length > 0 && (
            <div className="border-t border-border/60 pt-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-caption font-semibold uppercase tracking-wide text-faint tabular-nums">
                  邮件邀请记录（{invitations.length}）
                </span>
                {/* biome-ignore lint/a11y/useSemanticElements: WAI-ARIA filter pill group */}
                <div className="flex flex-wrap items-center gap-1" role="group" aria-label="筛选邀请状态">
                  {INV_STATUS_FILTERS.map((f) => {
                    const active = invFilter === f.value;
                    return (
                      <button
                        key={f.value}
                        type="button"
                        onClick={() => setInvFilter(f.value)}
                        aria-pressed={active}
                        className={
                          active
                            ? "rounded-full bg-accent-soft px-2.5 py-1 text-caption font-medium text-accent [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
                            : "rounded-full px-2.5 py-1 text-caption text-muted hover:bg-hover [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
                        }
                      >
                        {f.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              {filteredInvitations.length === 0 ? (
                <p className="oc-surface-recessed rounded-lg py-4 text-center text-meta text-faint">
                  当前筛选条件下暂无邀请记录。
                </p>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {filteredInvitations.map((inv) => {
                    const sm = invStatusMeta(inv.status);
                    return (
                      <li
                        key={inv.id}
                        className="oc-surface-recessed flex flex-wrap items-center gap-3 rounded-lg px-3 py-2"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-body font-medium text-fg">{inv.email}</span>
                          <span className="block truncate text-caption text-faint tabular-nums">
                            {orgRoleLabel(inv.org_role)}
                            {inv.team_name ? ` · 自动入组「${inv.team_name}」` : ""} · {shortTime(inv.created_at)}
                          </span>
                        </span>
                        <Badge tone={sm.tone} size="sm">
                          {sm.label}
                        </Badge>
                        {inv.status === "pending" && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => revokeInvite(inv)}
                            disabled={busyInv === inv.id}
                            className="text-muted"
                          >
                            撤销
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <form onSubmit={submitCreateLink} className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              <Input
                value={linkLabel}
                onChange={(e) => setLinkLabel(e.target.value)}
                placeholder="备注标签（如：研发部新人）"
                aria-label="邀请链接备注"
                inputSize="sm"
                maxLength={100}
              />
              <Select
                aria-label="链接默认角色"
                inputSize="sm"
                value={linkRole}
                onValueChange={(v) => setLinkRole(v as Exclude<OrgRole, "owner">)}
                options={roleOptions}
              />
              <Select
                aria-label="链接最大使用次数"
                inputSize="sm"
                value={linkMaxUses}
                onValueChange={setLinkMaxUses}
                options={MAX_USES_OPTIONS}
              />
              <Select
                aria-label="链接有效期"
                inputSize="sm"
                value={linkExpireDays}
                onValueChange={setLinkExpireDays}
                options={EXPIRES_DAYS_OPTIONS}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              {teams.length > 0 ? (
                <div className="flex items-center gap-2">
                  <span className="text-caption text-muted">入组后自动加入</span>
                  <Select
                    aria-label="链接自动加入团队"
                    inputSize="sm"
                    className="w-auto min-w-[8.5rem]"
                    value={linkTeamId}
                    onValueChange={setLinkTeamId}
                    options={teamOptions}
                  />
                </div>
              ) : (
                <span className="text-caption text-faint">持有链接并登录的同事可直接加入组织</span>
              )}
              <Button type="submit" variant="primary" size="sm" disabled={creatingLink}>
                {creatingLink ? <Spinner size={14} /> : <Plus size={14} />}
                生成邀请链接
              </Button>
            </div>
          </form>

          {createdLink?.invite_url && (
            <Alert tone="success" className="text-meta">
              <div className="flex flex-col gap-2" data-testid="created-invite-link-card">
                <div className="font-semibold text-fg">
                  邀请链接已生成（出于安全考虑，仅本次展示完整链接，请立即复制分享）
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <CopyChip
                    value={createdLink.invite_url}
                    label={createdLink.invite_url}
                    className="max-w-full bg-surface text-fg"
                  />
                </div>
              </div>
            </Alert>
          )}

          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-caption font-semibold uppercase tracking-wide text-faint tabular-nums">
                邀请链接列表（{activeLinkCount} 有效 / 共 {inviteLinks.length}）
              </span>
            </div>
            {inviteLinks.length === 0 ? (
              <p className="oc-surface-recessed rounded-lg py-5 text-center text-meta text-faint">
                暂无可分享邀请链接，点击上方「生成邀请链接」即可快速邀请团队成员。
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {inviteLinks.map((link) => {
                  const sm = linkStatusMeta(link.status);
                  const usesText =
                    link.max_uses == null
                      ? `已用 ${link.used_count} 次 · 不限`
                      : `已用 ${link.used_count} / ${link.max_uses} 次`;
                  return (
                    <li
                      key={link.id}
                      className="oc-surface-recessed flex flex-wrap items-center justify-between gap-2.5 rounded-lg px-3 py-2.5"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <span className="oc-icon-badge mt-0.5 size-7 shrink-0 rounded-md">
                          <Link2 size={14} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-body font-medium text-fg">
                              {link.label || "通用邀请链接"}
                            </span>
                            <code className="rounded bg-code px-1.5 py-0.5 font-mono text-caption text-muted">
                              {link.token_prefix}…
                            </code>
                            <Badge tone={sm.tone} size="sm">
                              {sm.label}
                            </Badge>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-caption text-faint tabular-nums">
                            <span>{orgRoleLabel(link.org_role)}</span>
                            {link.team_name && <span>自动入组「{link.team_name}」</span>}
                            <span>{usesText}</span>
                            <span>有效期至 {formatDateCompact(link.expires_at)}</span>
                          </div>
                        </div>
                      </div>
                      {link.status === "active" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => revokeLink(link)}
                          disabled={busyLink === link.id}
                          aria-label={`撤销链接 ${link.label || link.token_prefix}`}
                          className="text-danger hover:bg-hover"
                        >
                          <Trash2 size={14} /> 撤销
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
