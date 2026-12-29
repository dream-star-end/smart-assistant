import {
  ArrowRight,
  Building2,
  CalendarClock,
  CheckCircle2,
  KeyRound,
  Layers,
  ShieldCheck,
  Sparkles,
  Users,
  Wallet,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { replaceSearchParams } from "../../hooks/useAppRoute";
import { api } from "../../lib/api";
import { ApiError } from "../../lib/api/http";
import { TraceIdButton } from "../ui/Toast";
import type { AuthSession, OrgInvitationPreview, User } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Badge, Button, Input, SegmentedControl, Spinner, useToast } from "../ui";
import { CreateOrgWizard } from "./CreateOrgWizard";
import {
  getOrgAvatarColorMeta,
  orgErrText,
  orgInitials,
  orgRoleLabel,
} from "./orgShared";

type OnboardingMode = "join" | "create";

/** 支持直接粘贴完整邀请 URL（含 ?orgInvite=...）或纯令牌字符串。 */
export function extractOrgInviteToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.includes("orgInvite=")) {
    try {
      const url = trimmed.startsWith("http://") || trimmed.startsWith("https://")
        ? new URL(trimmed)
        : new URL(trimmed, "https://clarvy.local");
      const fromParam = url.searchParams.get("orgInvite")?.trim();
      if (fromParam) return fromParam;
    } catch {
      const match = /[?&]orgInvite=([^&#\s]+)/.exec(trimmed);
      if (match?.[1]) {
        try {
          return decodeURIComponent(match[1]).trim();
        } catch {
          return match[1].trim();
        }
      }
    }
  }
  return trimmed;
}

function fmtInviteDate(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface OrgOnboardingViewProps {
  auth: AuthSession;
  user: User | null;
  initialInviteToken?: string | null;
  onRefreshMe?: () => Promise<void> | void;
  onClearInviteToken?: () => void;
  /** 已有组织用户点击「前往当前组织设置」时的快捷跳转回调。 */
  onGoToCurrentOrgSettings?: () => void;
}

/**
 * 无组织用户或携带 `?orgInvite=<token>` 访问 `/org` 时的专属高质感引导页：
 * - 自动或手动调用 `api.previewOrgInvitation` 展示受邀组织名片（徽标、角色、入组团队、域名要求与有效期）；
 * - 支持一键「接受邀请」（成功后清理 URL `orgInvite` 参数并刷新 `/api/me` 直达组织工作台）；
 * - 支持「通过邀请加入」与「创建新组织」双轨平滑切换。
 */
function OnboardingHeroBanner({
  mode,
  onModeChange,
}: {
  mode: OnboardingMode;
  onModeChange: (next: OnboardingMode) => void;
}) {
  return (
    <section className="oc-surface-card rounded-2xl p-5 sm:p-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-caption font-medium text-accent">
            <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" />
            Clarvy 企业与团队工作空间
          </div>
          <h2 className="mt-2.5 text-lg font-semibold tracking-tight text-fg">
            将团队成员、预算护栏与共享技能汇聚在同一工作台
          </h2>
          <p className="mt-1 text-body leading-relaxed text-muted">
            支持按席位汇集期内积分池、多部门预算看板、全组织共享技能一键分发与合并申请企业发票。
          </p>
        </div>
        <SegmentedControl<OnboardingMode>
          aria-label="组织开通方式"
          size="sm"
          value={mode}
          onValueChange={onModeChange}
          options={[
            { value: "join", label: "接受邀请加入" },
            { value: "create", label: "创建新组织" },
          ]}
          className="shrink-0 self-start [@media(hover:none)]:[&_button]:min-h-11"
        />
      </div>

      <div className="mt-5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="oc-surface-recessed flex items-start gap-2.5 rounded-xl p-3">
          <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg" aria-hidden="true">
            <Wallet size={14} strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <div className="text-meta font-semibold text-fg">级联共享资金池</div>
            <p className="mt-0.5 text-caption text-faint">期内席位池优先抵扣，闲置席位额度零浪费</p>
          </div>
        </div>
        <div className="oc-surface-recessed flex items-start gap-2.5 rounded-xl p-3">
          <span className="oc-icon-badge oc-icon-badge-info size-7 rounded-lg" aria-hidden="true">
            <Users size={14} strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <div className="text-meta font-semibold text-fg">部门架构与预算护栏</div>
            <p className="mt-0.5 text-caption text-faint">按团队与成员配置月度额度上限及负责人</p>
          </div>
        </div>
        <div className="oc-surface-recessed flex items-start gap-2.5 rounded-xl p-3">
          <span className="oc-icon-badge oc-icon-badge-success size-7 rounded-lg" aria-hidden="true">
            <Layers size={14} strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <div className="text-meta font-semibold text-fg">共享能力与合规审计</div>
            <p className="mt-0.5 text-caption text-faint">统一分发专属技能，全量关键操作可追溯</p>
          </div>
        </div>
      </div>
    </section>
  );
}

type OrgInvitationPreviewCardProps = {
  preview: OrgInvitationPreview | null;
  previewLoading: boolean;
  previewErr: string | null;
  acceptErr: { message: string; traceId?: string } | null;
  accepting: boolean;
  existingOrg: NonNullable<OrgOnboardingViewProps["user"]>["org"] | null;
  userLabel: string;
  showDismiss: boolean;
  onDismiss: () => void;
  onGoToCurrentSettings: () => void;
  onAccept: () => void;
};

function OrgInvitationPreviewHeader({ preview }: { preview: OrgInvitationPreview | null }) {
  const avatarMeta = getOrgAvatarColorMeta(preview?.avatar_color);
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3.5">
        <span
          className="flex size-12 shrink-0 items-center justify-center rounded-xl text-title font-semibold"
          style={avatarMeta.badgeStyle}
          aria-hidden="true"
        >
          {preview ? orgInitials(preview.org_name) : <Building2 size={20} />}
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-caption font-medium text-accent">接受邀请加入组织</span>
            {preview?.kind === "link" && (
              <Badge tone="neutral" size="sm">
                专属邀请链接
              </Badge>
            )}
          </div>
          <h3 className="mt-0.5 truncate text-title font-semibold tracking-tight text-fg">
            {preview?.org_name ?? "收到组织加入邀请"}
          </h3>
          <p className="mt-1 text-meta text-muted">
            {preview?.org_description ||
              "确认接受后即可进入该组织工作台，使用共享技能与团队协作能力。"}
          </p>
        </div>
      </div>

      {preview && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="accent" size="sm">
            受邀身份：{orgRoleLabel(preview.org_role)}
          </Badge>
          {preview.team_name && (
            <Badge tone="neutral" size="sm">
              自动入组：{preview.team_name}
            </Badge>
          )}
        </div>
      )}
    </div>
  );
}

function OrgInvitationPreviewFooter({
  userLabel,
  existingOrg,
  showDismiss,
  accepting,
  onDismiss,
  onGoToCurrentSettings,
  onAccept,
}: Pick<
  OrgInvitationPreviewCardProps,
  | "userLabel"
  | "existingOrg"
  | "showDismiss"
  | "accepting"
  | "onDismiss"
  | "onGoToCurrentSettings"
  | "onAccept"
>) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
      <div className="flex flex-col gap-0.5">
        <span className="text-caption text-faint">当前登录账号：{userLabel}</span>
        {existingOrg && (
          <span className="text-caption text-warning">
            需先退出当前组织「{existingOrg.name}」后方可接受此邀请
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {showDismiss && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={accepting}
            onClick={onDismiss}
            className="[@media(hover:none)]:min-h-11"
          >
            暂不加入
          </Button>
        )}
        {existingOrg && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onGoToCurrentSettings}
            className="[@media(hover:none)]:min-h-11"
          >
            前往当前组织设置
          </Button>
        )}
        <Button
          type="button"
          variant="primary"
          size="md"
          disabled={accepting || Boolean(existingOrg)}
          onClick={onAccept}
          data-testid="org-accept-invite-btn"
          className="gap-1.5 [@media(hover:none)]:min-h-11"
        >
          {accepting ? <Spinner size={14} /> : <CheckCircle2 size={15} strokeWidth={1.8} />}
          接受邀请
        </Button>
      </div>
    </div>
  );
}

function OrgInvitationPreviewCard(props: OrgInvitationPreviewCardProps) {
  const { preview, previewLoading, previewErr, acceptErr } = props;
  return (
    <section
      className="oc-surface-card rounded-2xl p-5 sm:p-6"
      data-testid="org-invitation-preview-card"
    >
      {previewLoading ? (
        <div className="flex items-center justify-center gap-2 py-8 text-body text-muted">
          <Spinner size={16} /> 正在核验组织邀请名片…
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <OrgInvitationPreviewHeader preview={preview} />
          {preview && (
            <div className="oc-surface-recessed flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl px-3.5 py-2.5 text-caption text-muted">
              <span className="inline-flex items-center gap-1.5 tabular-nums">
                <CalendarClock size={13} strokeWidth={1.75} aria-hidden="true" />
                有效期至 {fmtInviteDate(preview.expires_at)}
              </span>
              {preview.email_hint && (
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck size={13} strokeWidth={1.75} aria-hidden="true" />
                  受邀邮箱：{preview.email_hint}
                </span>
              )}
              {preview.allowed_email_domains.length > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck size={13} strokeWidth={1.75} aria-hidden="true" />
                  仅限邮箱域名：{preview.allowed_email_domains.map((d) => `@${d}`).join("、")}
                </span>
              )}
            </div>
          )}
          {previewErr && (
            <Alert tone="warning" className="text-meta">
              {previewErr}
            </Alert>
          )}
          {acceptErr && (
            <Alert
              tone="danger"
              aria-live="assertive"
              className="text-meta"
              action={acceptErr.traceId && <TraceIdButton traceId={acceptErr.traceId} />}
            >
              {acceptErr.message}
            </Alert>
          )}
          <OrgInvitationPreviewFooter {...props} />
        </div>
      )}
    </section>
  );
}

export function OrgOnboardingView({
  auth,
  user,
  initialInviteToken,
  onRefreshMe,
  onClearInviteToken,
  onGoToCurrentOrgSettings,
}: OrgOnboardingViewProps) {
  const toast = useToast();
  const normalizedInitial = useMemo(
    () => extractOrgInviteToken(initialInviteToken ?? ""),
    [initialInviteToken],
  );

  const [mode, setMode] = useState<OnboardingMode>("join");
  const [tokenInput, setTokenInput] = useState(normalizedInitial);
  const [activeToken, setActiveToken] = useState(normalizedInitial);
  const [preview, setPreview] = useState<OrgInvitationPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [acceptErr, setAcceptErr] = useState<{ message: string; traceId?: string } | null>(null);

  useEffect(() => {
    if (normalizedInitial) {
      setAcceptErr(null);
      setTokenInput(normalizedInitial);
      setActiveToken(normalizedInitial);
      setMode("join");
    }
  }, [normalizedInitial]);

  useEffect(() => {
    if (!activeToken) {
      setPreview(null);
      setPreviewErr(null);
      setPreviewLoading(false);
      return;
    }
    let alive = true;
    setPreviewLoading(true);
    setPreviewErr(null);
    api
      .previewOrgInvitation(auth, activeToken)
      .then((res) => {
        if (!alive) return;
        if (res && typeof res.org_name === "string" && res.org_name.trim()) {
          setPreview(res);
        } else {
          setPreview(null);
        }
      })
      .catch((e) => {
        if (!alive) return;
        setPreview(null);
        setPreviewErr(orgErrText(e, "邀请链接无效或已过期"));
      })
      .finally(() => {
        if (alive) setPreviewLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, activeToken]);

  const clearUrlOrgInvite = useCallback(() => {
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      if (sp.has("orgInvite")) {
        sp.delete("orgInvite");
        replaceSearchParams(sp);
      }
    }
    onClearInviteToken?.();
  }, [onClearInviteToken]);

  const handlePreviewSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      const parsed = extractOrgInviteToken(tokenInput);
      setAcceptErr(null);
      if (!parsed) {
        setPreviewErr("请粘贴有效的组织邀请链接或邀请令牌");
        return;
      }
      setActiveToken(parsed);
    },
    [tokenInput],
  );

  const handleAccept = useCallback(
    async (tokenOverride?: string) => {
      const targetToken = extractOrgInviteToken(tokenOverride ?? (activeToken || tokenInput));
      if (!targetToken || accepting) return;
      setAccepting(true);
      setAcceptErr(null);
      try {
        await api.acceptOrgInvitation(auth, targetToken);
        clearUrlOrgInvite();
        setActiveToken("");
        setTokenInput("");
        // 邀请已被接受；身份刷新失败不能再提示用户重新接受。
        try {
          await onRefreshMe?.();
          toast("已加入组织", "success");
        } catch {
          toast("已加入组织，请刷新页面查看。", "info");
        }
      } catch (e) {
        // 仅在邀请名片就地展示一次，避免浮层和表单同时打断读屏。
        setAcceptErr({
          message: orgErrText(e, "接受组织邀请失败"),
          traceId: e instanceof ApiError ? e.requestId : undefined,
        });
      } finally {
        setAccepting(false);
      }
    },
    [accepting, activeToken, auth, clearUrlOrgInvite, onRefreshMe, toast, tokenInput],
  );

  const existingOrg = user?.org ?? null;

  return (
    <div
      className="mx-auto flex w-full max-w-3xl flex-col gap-6 py-2"
      data-testid="org-onboarding-view"
    >
      {/* 顶部价值主张横幅 + 双模式切换 */}
      <OnboardingHeroBanner mode={mode} onModeChange={setMode} />

      {existingOrg && (
        <Alert
          tone="warning"
          className="text-meta"
          data-testid="org-existing-org-alert"
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="primary"
                data-testid="org-goto-current-settings-btn"
                onClick={() => {
                  clearUrlOrgInvite();
                  setActiveToken("");
                  onGoToCurrentOrgSettings?.();
                }}
              >
                前往当前组织设置
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  clearUrlOrgInvite();
                  setActiveToken("");
                }}
              >
                返回当前组织
              </Button>
            </div>
          }
        >
          你当前已归属于组织「{existingOrg.name}」（{orgRoleLabel(existingOrg.role)}
          ）。每个账号同时仅能加入一个组织，请先在「组织设置」退出原组织（拥有者需先转让所有权），再接受新邀请。
        </Alert>
      )}

      {mode === "join" ? (
        <div className="flex flex-col gap-4">
          {/* 邀请名片预览区（URL 带 ?orgInvite= 或已输入令牌预览时呈现） */}
          {activeToken && (
            <OrgInvitationPreviewCard
              preview={preview}
              previewLoading={previewLoading}
              previewErr={previewErr}
              acceptErr={acceptErr}
              accepting={accepting}
              existingOrg={existingOrg}
              userLabel={user?.email || user?.displayName || "已登录用户"}
              showDismiss={Boolean(normalizedInitial)}
              onDismiss={() => {
                clearUrlOrgInvite();
                setActiveToken("");
                setTokenInput("");
                setPreview(null);
                setPreviewErr(null);
                setAcceptErr(null);
              }}
              onGoToCurrentSettings={() => {
                clearUrlOrgInvite();
                setActiveToken("");
                onGoToCurrentOrgSettings?.();
              }}
              onAccept={() => void handleAccept(activeToken)}
            />
          )}

          {/* 手动输入邀请链接或令牌卡片 */}
          <section className="oc-surface-card rounded-2xl p-5 sm:p-6">
            <div className="flex items-start gap-3">
              <span className="oc-icon-badge size-9 rounded-xl" aria-hidden="true">
                <KeyRound size={16} strokeWidth={1.75} />
              </span>
              <div className="min-w-0 flex-1">
                <h3 className="text-section font-semibold text-fg">输入邀请链接或令牌</h3>
                <p className="mt-0.5 text-meta text-muted">
                  向组织管理员索取可分享邀请链接或邮件中的邀请令牌，粘贴至下方即可预览组织信息并加入。
                </p>
              </div>
            </div>

            <form
              onSubmit={handlePreviewSubmit}
              className="mt-4 flex flex-col gap-2.5 sm:flex-row sm:items-center"
            >
              <Input
                value={tokenInput}
                onChange={(e) => {
                  setTokenInput(e.target.value);
                  if (previewErr) setPreviewErr(null);
                }}
                placeholder="粘贴邀请链接（如 https://.../org?orgInvite=...）或邀请令牌"
                aria-label="组织邀请链接或令牌"
                data-testid="org-invite-token-input"
                className="min-w-0 flex-1"
              />
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={!tokenInput.trim() || previewLoading}
                  className="cn-touch [@media(hover:none)]:min-h-11"
                >
                  预览组织名片
                </Button>
                {!activeToken && tokenInput.trim() && (
                  <Button
                    type="button"
                    variant="primary"
                    disabled={accepting || Boolean(existingOrg)}
                    onClick={() => void handleAccept(tokenInput)}
                    className={cn("gap-1.5 [@media(hover:none)]:min-h-11")}
                  >
                    直接加入
                    <ArrowRight size={14} strokeWidth={1.75} />
                  </Button>
                )}
              </div>
            </form>

            {!activeToken && previewErr && (
              <Alert tone="warning" className="mt-3 text-meta">
                {previewErr}
              </Alert>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3.5 text-meta text-muted">
              <span>需要为自己的公司、课题组或团队建立全新工作空间？</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setMode("create")}
                className="gap-1 text-accent hover:text-accent [@media(hover:none)]:min-h-11"
              >
                前往创建新组织
                <ArrowRight size={13} strokeWidth={1.75} />
              </Button>
            </div>
          </section>
        </div>
      ) : (
        <section
          className="oc-surface-card overflow-hidden rounded-2xl"
          data-testid="org-create-wizard-card"
        >
          <CreateOrgWizard
            auth={auth}
            onCreated={() => {
              void onRefreshMe?.();
            }}
            onCancel={() => setMode("join")}
          />
        </section>
      )}
    </div>
  );
}
