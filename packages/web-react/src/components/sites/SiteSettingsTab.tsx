import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Globe,
  KeyRound,
  Lock,
  PauseCircle,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { isImeComposingKeyEvent } from "../../lib/ime";
import { type SiteEnvVarItem, type SiteItem, sitesApi } from "../../lib/sitesApi";
import type { AuthSession, UserSiteVisibility } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Badge, Button, CopyChip, Input, useConfirm, useToast } from "../ui";
import {
  type SiteAdvancedSection,
  SiteDeveloperDrawer,
  SiteEnvVarsSection,
  type SiteEnvVarsSectionProps,
} from "./SiteAdvancedTab";
import { SiteSeoIndexingRow, SiteSettingsDialogs } from "./SiteSsoAndSeoSection";
import { buildSiteAgentPrompt } from "./siteAgentPrompts";

export { SiteEnvVarsSection, type SiteEnvVarsSectionProps };

export function sharingLabel(v: UserSiteVisibility): string {
  if (v === "public") return "公开访问";
  if (v === "password") return "口令保护";
  return "已暂停";
}

const VISIBILITY_CARDS: readonly { value: UserSiteVisibility; label: string; description: string }[] =
  [
    { value: "public", label: "公开访问", description: "任何人通过链接都能打开" },
    { value: "password", label: "口令保护", description: "访客需输入口令才能查看" },
    { value: "disabled", label: "暂不公开", description: "暂时下线，访客无法打开" },
  ];

function VisibilityIcon({ v, className }: { v: UserSiteVisibility; className?: string }) {
  if (v === "public") return <Globe size={14} className={className} aria-hidden="true" />;
  if (v === "password") return <Lock size={14} className={className} aria-hidden="true" />;
  return <PauseCircle size={14} className={className} aria-hidden="true" />;
}

function useSiteMutationGuard(siteId: string, slug: string, onReset: () => void) {
  const mountedRef = useRef(true);
  const genRef = useRef(0);
  const onResetRef = useRef(onReset);
  onResetRef.current = onReset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset trigger on site identity change
  useEffect(() => {
    genRef.current += 1;
    onResetRef.current();
  }, [siteId, slug]);

  return {
    currentGen: () => genRef.current,
    isCurrent: (expectedGen: number) => mountedRef.current && expectedGen === genRef.current,
    isSameSite: (expectedGen: number) => expectedGen === genRef.current,
  };
}

export type SiteSettingsTabProps = {
  auth: AuthSession;
  site: SiteItem;
  baseDomain: string;
  envVars?: SiteEnvVarItem[];
  readOnly?: boolean;
  canEdit?: boolean;
  onSiteUpdated: (site: SiteItem) => void;
  onSiteRenamed: (oldSlug: string, updated: SiteItem) => void;
  onEnvVarsChange?: (envVars: SiteEnvVarItem[]) => void;
  onSiteDeleted: (slug: string) => void;
  onAskAgent?: (prompt: string) => void;
  developerDrawerOpen?: boolean;
  onDeveloperDrawerOpenChange?: (open: boolean) => void;
  developerInitialSection?: SiteAdvancedSection;
};

export function SiteSettingsTab({
  auth,
  site,
  baseDomain,
  envVars = [],
  readOnly = false,
  canEdit,
  onSiteUpdated,
  onSiteRenamed,
  onEnvVarsChange,
  onSiteDeleted,
  onAskAgent,
  developerDrawerOpen,
  onDeveloperDrawerOpenChange,
  developerInitialSection,
}: SiteSettingsTabProps) {
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const accessRole = site.accessRole ?? "owner";
  const isOwner = accessRole === "owner";
  const canEditBasic = canEdit ?? (accessRole === "owner" || accessRole === "editor");
  const ownerMutationBlocked = readOnly || !isOwner;
  const basicMutationBlocked = readOnly || !canEditBasic;

  const [titleDraft, setTitleDraft] = useState(site.title);
  const [savingTitle, setSavingTitle] = useState(false);
  const [titleSaveState, setTitleSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const titleSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rename, setRename] = useState({
    open: false,
    draft: site.slug,
    busy: false,
    err: null as string | null,
  });
  const [domain, setDomain] = useState({
    open: false,
    draft: site.customDomain ?? "",
    busy: false,
    verifying: false,
    err: null as string | null,
    verifyErr: null as string | null,
    verifyErrKind: null as "propagation" | "mismatch" | null,
  });
  const [selectedVisibility, setSelectedVisibility] = useState<UserSiteVisibility>(site.visibility);
  const [passwordDraft, setPasswordDraft] = useState("");
  const [savingVisibility, setSavingVisibility] = useState(false);
  const [passwordErr, setPasswordErr] = useState<string | null>(null);
  const [deleteDialog, setDeleteDialog] = useState({
    open: false,
    confirmSlug: "",
    busy: false,
    err: null as string | null,
  });

  const [internalDrawerOpen, setInternalDrawerOpen] = useState(false);
  const [internalOverrideSection, setInternalOverrideSection] =
    useState<SiteAdvancedSection | null>(null);
  const isDrawerControlled = developerDrawerOpen !== undefined;
  const effectiveDrawerOpen = isDrawerControlled ? developerDrawerOpen : internalDrawerOpen;
  const effectiveDrawerSection: SiteAdvancedSection =
    internalOverrideSection ?? developerInitialSection ?? "database";

  useEffect(() => {
    if (!effectiveDrawerOpen) {
      setInternalOverrideSection(null);
    }
  }, [effectiveDrawerOpen]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: clear local override when external initial section changes
  useEffect(() => {
    setInternalOverrideSection(null);
  }, [developerInitialSection]);

  const setDrawerOpen = (next: boolean) => {
    if (!next) {
      setInternalOverrideSection(null);
    }
    if (!isDrawerControlled) {
      setInternalDrawerOpen(next);
    }
    onDeveloperDrawerOpenChange?.(next);
  };

  const openDeveloperDrawer = (section: SiteAdvancedSection = "database") => {
    setInternalOverrideSection(section);
    setDrawerOpen(true);
  };

  const guard = useSiteMutationGuard(site.id, site.slug, () => {
    setRename((r) => ({ ...r, open: false, busy: false, err: null }));
    setDomain((d) => ({
      ...d,
      open: false,
      busy: false,
      verifying: false,
      err: null,
      verifyErr: null,
      verifyErrKind: null,
    }));
    setPasswordErr(null);
    setPasswordDraft("");
    setSavingTitle(false);
    setTitleSaveState("idle");
    if (titleSavedTimerRef.current) {
      clearTimeout(titleSavedTimerRef.current);
      titleSavedTimerRef.current = null;
    }
    setSavingVisibility(false);
    setDeleteDialog({ open: false, confirmSlug: "", busy: false, err: null });
    setInternalDrawerOpen(false);
  });

  useEffect(() => {
    return () => {
      if (titleSavedTimerRef.current) {
        clearTimeout(titleSavedTimerRef.current);
        titleSavedTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setTitleDraft(site.title);
    setRename((r) => ({ ...r, draft: site.slug }));
    setDomain((d) => ({ ...d, draft: site.customDomain ?? "" }));
    setSelectedVisibility(site.visibility);
  }, [site]);

  async function saveTitle() {
    if (basicMutationBlocked || savingTitle) return;
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === site.title) {
      setTitleDraft(site.title);
      return;
    }
    const gen = guard.currentGen();
    const targetSlug = site.slug;
    if (titleSavedTimerRef.current) {
      clearTimeout(titleSavedTimerRef.current);
      titleSavedTimerRef.current = null;
    }
    setSavingTitle(true);
    setTitleSaveState("saving");
    try {
      const res = await sitesApi.updateSite(auth, targetSlug, { title: trimmed });
      if (guard.isSameSite(gen)) {
        onSiteUpdated(res.site);
        toast("网站名称已保存", "success");
      }
      if (!guard.isCurrent(gen)) return;
      setTitleSaveState("saved");
      titleSavedTimerRef.current = setTimeout(() => {
        if (guard.isCurrent(gen)) setTitleSaveState("idle");
      }, 2500);
    } catch (e) {
      if (guard.isSameSite(gen)) {
        toast(apiErrorMessage(e, "保存名称失败", "toast"), "error");
      }
      if (!guard.isCurrent(gen)) return;
      setTitleDraft(site.title);
      setTitleSaveState("idle");
    } finally {
      if (guard.isCurrent(gen)) setSavingTitle(false);
    }
  }

  async function submitRename(e: FormEvent) {
    e.preventDefault();
    if (ownerMutationBlocked || rename.busy) return;
    const target = rename.draft.trim().toLowerCase();
    if (!target || target === site.slug) {
      setRename((r) => ({ ...r, open: false }));
      return;
    }
    const gen = guard.currentGen();
    const originSlug = site.slug;
    setRename((r) => ({ ...r, busy: true, err: null }));
    try {
      const res = await sitesApi.renameSite(auth, originSlug, target);
      if (!guard.isCurrent(gen)) return;
      setRename((r) => ({ ...r, open: false }));
      onSiteRenamed(originSlug, res.site);
      toast(`专属网址已修改为 ${res.site.slug}.${baseDomain}`, "success");
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      setRename((r) => ({ ...r, err: apiErrorMessage(err, "修改网址失败") }));
    } finally {
      if (guard.isCurrent(gen)) setRename((r) => ({ ...r, busy: false }));
    }
  }

  async function saveCustomDomain(domainValue: string | null) {
    if (ownerMutationBlocked || domain.busy) return;
    const gen = guard.currentGen();
    if (domainValue === null && site.customDomain) {
      const ok = await confirmDialog({
        title: `解绑独立域名「${site.customDomain}」？`,
        body: "解绑后该域名将立即停止指向当前网站，之后可随时重新绑定。",
        confirmText: "确认解绑",
        danger: true,
      });
      if (ok !== true || !guard.isCurrent(gen)) return;
    }
    setDomain((d) => ({ ...d, busy: true, err: null }));
    try {
      const res = await sitesApi.updateSite(auth, site.slug, { customDomain: domainValue });
      if (!guard.isCurrent(gen)) return;
      setDomain((d) => ({ ...d, open: false }));
      onSiteUpdated(res.site);
      toast(
        domainValue
          ? `已保存域名 ${res.site.customDomain}，请按提示完成 DNS 验证`
          : "已解绑独立域名",
        "success",
      );
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      setDomain((d) => ({ ...d, err: apiErrorMessage(err, "更新独立域名失败") }));
    } finally {
      if (guard.isCurrent(gen)) setDomain((d) => ({ ...d, busy: false }));
    }
  }

  async function verifyDomainDns() {
    if (ownerMutationBlocked || domain.verifying || !site.customDomain) return;
    const gen = guard.currentGen();
    setDomain((d) => ({ ...d, verifying: true, err: null, verifyErr: null, verifyErrKind: null }));
    try {
      const res = await sitesApi.verifyCustomDomain(auth, site.slug);
      if (!guard.isCurrent(gen)) return;
      onSiteUpdated(res.site);
      toast(`独立域名 ${res.site.customDomain} 验证通过，HTTPS 证书将自动启用`, "success");
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      const msg = apiErrorMessage(err, "DNS 验证尚未生效，请稍后重试");
      const isMismatch =
        /不匹配|mismatch|wrong|不一致|冲突|invalid|txt|cname|指向|记录值/i.test(msg);
      setDomain((d) => ({
        ...d,
        verifyErr: msg,
        verifyErrKind: isMismatch ? "mismatch" : "propagation",
      }));
      toast(msg, "error");
    } finally {
      if (guard.isCurrent(gen)) setDomain((d) => ({ ...d, verifying: false }));
    }
  }

  async function handleSelectVisibility(next: UserSiteVisibility) {
    if (ownerMutationBlocked || savingVisibility) return;
    setPasswordErr(null);
    if (next === "password") {
      setSelectedVisibility("password");
      return;
    }
    if (next === site.visibility) {
      setSelectedVisibility(next);
      setPasswordDraft("");
      return;
    }

    const gen = guard.currentGen();
    if (site.visibility === "password" && next === "public") {
      const ok = await confirmDialog({
        title: "确认将网站设为公开访问？",
        body: "当前网站处于「口令保护」状态。切换为「公开访问」后，任何拿到链接的人无需口令即可直接查看网站内容。",
        confirmText: "确认公开",
        cancelText: "保持口令保护",
        danger: true,
      });
      if (ok !== true || !guard.isCurrent(gen)) return;
    }

    setSelectedVisibility(next);
    setPasswordDraft("");
    setSavingVisibility(true);
    try {
      const res = await sitesApi.updateSite(auth, site.slug, { visibility: next });
      if (!guard.isCurrent(gen)) return;
      onSiteUpdated(res.site);
      toast(next === "public" ? "已设为公开访问" : "已设为暂不公开", "success");
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      setSelectedVisibility(site.visibility);
      toast(apiErrorMessage(err, "更新访问权限失败", "toast"), "error");
    } finally {
      if (guard.isCurrent(gen)) setSavingVisibility(false);
    }
  }

  async function handleSavePassword(e: FormEvent) {
    e.preventDefault();
    if (ownerMutationBlocked || savingVisibility) return;
    const trimmed = passwordDraft.trim();
    const alreadyPassword = site.visibility === "password";

    if (!alreadyPassword && trimmed.length === 0) {
      setPasswordErr("请设置 4–128 位访问口令。");
      return;
    }
    if (trimmed.length > 0 && (trimmed.length < 4 || trimmed.length > 128)) {
      setPasswordErr("访问口令需为 4–128 位字符。");
      return;
    }
    if (alreadyPassword && trimmed.length === 0) {
      setPasswordErr(null);
      toast("已保留当前访问口令", "info");
      return;
    }

    const gen = guard.currentGen();
    setSavingVisibility(true);
    setPasswordErr(null);
    try {
      const res = await sitesApi.updateSite(auth, site.slug, {
        visibility: "password",
        password: passwordDraft,
      });
      if (!guard.isCurrent(gen)) return;
      setPasswordDraft("");
      onSiteUpdated(res.site);
      toast(alreadyPassword ? "访问口令已更新" : "已开启口令保护", "success");
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      setPasswordErr(apiErrorMessage(err, "保存访问口令失败"));
    } finally {
      if (guard.isCurrent(gen)) setSavingVisibility(false);
    }
  }

  function openDeleteSiteDialog() {
    if (ownerMutationBlocked || deleteDialog.busy) return;
    setDeleteDialog({ open: true, confirmSlug: "", busy: false, err: null });
  }

  async function submitDeleteSite(e: FormEvent) {
    e.preventDefault();
    if (ownerMutationBlocked || deleteDialog.busy) return;
    const originSlug = site.slug;
    const originTitle = site.title;
    if (deleteDialog.confirmSlug.trim() !== originSlug) return;
    const gen = guard.currentGen();
    setDeleteDialog((d) => ({ ...d, busy: true, err: null }));
    try {
      await sitesApi.deleteSite(auth, originSlug);
      if (!guard.isCurrent(gen)) return;
      setDeleteDialog({ open: false, confirmSlug: "", busy: false, err: null });
      toast(`已删除网站「${originTitle}」`, "success");
      onSiteDeleted(originSlug);
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      const message = apiErrorMessage(err, "删除网站失败");
      setDeleteDialog((d) => ({ ...d, err: message }));
      toast(message, "error");
    } finally {
      if (guard.isCurrent(gen)) setDeleteDialog((d) => ({ ...d, busy: false }));
    }
  }

  const primaryHost = `${site.slug}.${baseDomain}`;
  const showPendingDomainGuide = Boolean(
    isOwner &&
      site.customDomain &&
      site.customDomainStatus !== "verified" &&
      site.customDomainTxtName &&
      site.customDomainTxtValue,
  );
  const handleEnvVarsChange = onEnvVarsChange ?? (() => {});

  return (
    <div className="space-y-5">
      <section className="oc-surface-card overflow-hidden rounded-2xl">
        <div className="border-b border-border/70 bg-bg/50 px-5 py-3">
          <h3 className="text-section font-semibold text-fg">网站与网址</h3>
        </div>
        <div className="divide-y divide-border/60 px-5">
          <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex items-center gap-2">
                <p className="text-body font-medium text-fg">网站名称</p>
                {titleSaveState === "saving" && (
                  <span
                    data-testid="site-title-save-status"
                    aria-live="polite"
                    className="text-caption text-muted"
                  >
                    保存中…
                  </span>
                )}
                {titleSaveState === "saved" && (
                  <span
                    data-testid="site-title-save-status"
                    aria-live="polite"
                    className="inline-flex items-center gap-1 text-caption font-medium text-success"
                  >
                    <Check size={12} aria-hidden="true" />
                    已保存
                  </span>
                )}
              </div>
              <p className="text-caption text-muted">
                {canEditBasic
                  ? "展示在网站列表与详情页标题中"
                  : "仅网站所有者或可编辑成员可修改网站名称"}
              </p>
            </div>
            <div className="w-full sm:w-80">
              <Input
                aria-label="网站名称"
                value={titleDraft}
                disabled={basicMutationBlocked || savingTitle}
                onChange={(e) => {
                  setTitleDraft(e.target.value);
                  if (titleSaveState !== "idle") setTitleSaveState("idle");
                }}
                onBlur={() => void saveTitle()}
                onKeyDown={(e) => {
                  if (isImeComposingKeyEvent(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void saveTitle();
                  }
                }}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 py-4">
            <div>
              <p className="text-body font-medium text-fg">专属网址</p>
              <p className="text-caption text-muted">
                {isOwner
                  ? "修改后原数据与配置都会自动保留，但旧网址将立即失效且不自动跳转"
                  : "仅网站所有者可修改专属网址"}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="oc-surface-recessed rounded-lg px-2.5 py-1 font-mono text-meta text-fg">
                {primaryHost}
              </span>
              {isOwner && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="rounded-full"
                  disabled={ownerMutationBlocked}
                  onClick={() =>
                    setRename({ open: true, draft: site.slug, busy: false, err: null })
                  }
                >
                  修改网址
                </Button>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-3 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-body font-medium text-fg">独立域名</p>
                <p className="text-caption text-muted">
                  {isOwner ? "使用你自己的域名访问这个网站" : "仅网站所有者可绑定或验证独立域名"}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                {site.customDomain && (
                  <>
                    <span className="oc-surface-recessed rounded-lg px-2.5 py-1 font-mono text-meta text-fg">
                      {site.customDomain}
                    </span>
                    {site.customDomainStatus === "verified" ? (
                      <>
                        <Badge tone="success" size="sm">
                          <CheckCircle2 size={12} aria-hidden="true" />
                          已启用
                        </Badge>
                        <Badge tone="success" size="sm" data-testid="custom-domain-https-status">
                          <ShieldCheck size={12} aria-hidden="true" />
                          HTTPS 证书已自动生效
                        </Badge>
                      </>
                    ) : (
                      <>
                        <Badge tone="warning" size="sm">
                          待验证
                        </Badge>
                        <Badge tone="neutral" size="sm" data-testid="custom-domain-https-status">
                          <ShieldCheck size={12} aria-hidden="true" />
                          验证后自动签发 HTTPS
                        </Badge>
                      </>
                    )}
                  </>
                )}
                {isOwner && site.customDomain && site.customDomainStatus !== "verified" && (
                  <Button
                    variant="primary"
                    size="sm"
                    className="rounded-full"
                    disabled={ownerMutationBlocked || domain.verifying}
                    onClick={() => void verifyDomainDns()}
                  >
                    {domain.verifying ? "验证中…" : "验证域名"}
                  </Button>
                )}
                {isOwner && (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="rounded-full"
                    disabled={ownerMutationBlocked}
                    onClick={() =>
                      setDomain((d) => ({
                        ...d,
                        open: true,
                        draft: site.customDomain ?? "",
                        err: null,
                      }))
                    }
                  >
                    {site.customDomain ? "更改" : "绑定域名"}
                  </Button>
                )}
              </div>
            </div>

            {showPendingDomainGuide &&
              site.customDomain &&
              site.customDomainTxtName &&
              site.customDomainTxtValue && (
                <div className="oc-callout oc-callout-info space-y-3 rounded-xl p-4 text-caption text-muted">
                  <p className="font-medium text-fg">
                    请在你的域名服务商处完成以下两步 DNS 配置，再点击「验证域名」启用（通常 5–10 分钟生效，可离开页面稍后再验）：
                  </p>
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="info" size="sm">
                        步骤 1 · TXT
                      </Badge>
                      <span className="text-muted">记录名</span>
                      <CopyChip value={site.customDomainTxtName} />
                      <span className="text-muted">记录值</span>
                      <CopyChip value={site.customDomainTxtValue} />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="info" size="sm">
                        步骤 2 · CNAME
                      </Badge>
                      <span className="text-muted">主机名</span>
                      <CopyChip value={site.customDomain} />
                      <span className="text-muted">指向值</span>
                      <CopyChip value={primaryHost} />
                    </div>
                  </div>
                  <p className="text-caption text-muted">
                    <ShieldCheck size={13} className="mr-1 inline-block text-success align-text-bottom" aria-hidden="true" />
                    DNS 验证通过后，平台将自动签发并托管免费 HTTPS 证书（通常 1–3 分钟完成）。
                  </p>
                  {domain.verifyErr && (
                    <Alert
                      tone="warning"
                      density="compact"
                      icon={<AlertTriangle size={14} />}
                      data-testid="custom-domain-dns-troubleshoot"
                      title={
                        domain.verifyErrKind === "mismatch"
                          ? "DNS 配置可能不匹配"
                          : "DNS 解析尚未生效"
                      }
                    >
                      <p>{domain.verifyErr}</p>
                      <ul className="mt-1.5 list-disc space-y-1 pl-4 text-caption">
                        {domain.verifyErrKind === "mismatch" ? (
                          <>
                            <li>请核对 TXT 记录名/记录值与 CNAME 主机名/指向值是否与上方完全一致，注意部分域名商会自动补全主域名后缀。</li>
                            <li>确认该主机名下没有与之冲突的 A / AAAA 记录。</li>
                          </>
                        ) : (
                          <>
                            <li>新添加或修改的 DNS 记录通常需要 5–10 分钟在全球生效，可稍后再点「验证域名」。</li>
                            <li>若超过 30 分钟仍未通过，请确认 TXT 与 CNAME 两条记录均已保存且无拼写误差。</li>
                          </>
                        )}
                      </ul>
                    </Alert>
                  )}
                  {onAskAgent && (
                    <div className="border-t border-border/50 pt-2.5">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="rounded-full"
                        onClick={() =>
                          onAskAgent(
                            buildSiteAgentPrompt(site, "guide_dns", {
                              customDomain: site.customDomain ?? undefined,
                              baseDomain,
                            }),
                          )
                        }
                      >
                        <Sparkles size={14} aria-hidden="true" />
                        不确定怎么填？让 AI 一步步教我配 DNS
                      </Button>
                    </div>
                  )}
                </div>
              )}
          </div>
        </div>
      </section>

      <section className="oc-surface-card overflow-hidden rounded-2xl">
        <div className="border-b border-border/70 bg-bg/50 px-5 py-3">
          <h3 className="text-section font-semibold text-fg">访问与隐私</h3>
        </div>
        <div className="divide-y divide-border/60 px-5">
          <div className="space-y-3.5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-body font-medium text-fg">访问权限</p>
                <p className="text-caption text-muted">
                  {isOwner ? "设置谁可以通过链接查看这个网站" : "仅网站所有者可调整访问权限与口令"}
                </p>
              </div>
              {!isOwner && (
                <Badge
                  tone={
                    site.visibility === "public"
                      ? "success"
                      : site.visibility === "password"
                        ? "warning"
                        : "neutral"
                  }
                  size="sm"
                >
                  <VisibilityIcon v={site.visibility} />
                  {sharingLabel(site.visibility)}
                </Badge>
              )}
            </div>

            {isOwner && (
              <>
                <div
                  role="radiogroup"
                  aria-label="网站访问权限"
                  className="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
                >
                  {VISIBILITY_CARDS.map((opt) => {
                    const active = selectedVisibility === opt.value;
                    const iconColor = active
                      ? "text-accent"
                      : opt.value === "public"
                        ? "text-success"
                        : opt.value === "password"
                          ? "text-warning"
                          : "text-faint";
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        // biome-ignore lint/a11y/useSemanticElements: styled radio cards follow WAI-ARIA radiogroup pattern
                        role="radio"
                        aria-checked={active}
                        disabled={ownerMutationBlocked || savingVisibility}
                        onClick={() => void handleSelectVisibility(opt.value)}
                        className={cn(
                          "flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:cursor-not-allowed disabled:opacity-50",
                          active
                            ? "border-accent bg-accent-soft/45 text-fg shadow-2xs"
                            : "border-border bg-surface text-fg hover:border-border-strong hover:bg-hover/40",
                        )}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-body font-medium text-fg">
                            <VisibilityIcon v={opt.value} className={iconColor} />
                            {opt.label}
                          </span>
                          {active && (
                            <Check
                              size={14}
                              strokeWidth={2.25}
                              className="shrink-0 text-accent"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                        <span className="text-caption text-muted">{opt.description}</span>
                      </button>
                    );
                  })}
                </div>

                {selectedVisibility === "password" && (
                  <SitePasswordProtectionForm
                    siteVisibility={site.visibility}
                    passwordDraft={passwordDraft}
                    passwordErr={passwordErr}
                    disabled={ownerMutationBlocked || savingVisibility}
                    saving={savingVisibility}
                    onSubmit={(e) => void handleSavePassword(e)}
                    onDraftChange={(val) => {
                      setPasswordDraft(val);
                      if (passwordErr) setPasswordErr(null);
                    }}
                    onCancel={() => {
                      setSelectedVisibility(site.visibility);
                      setPasswordDraft("");
                      setPasswordErr(null);
                    }}
                  />
                )}
              </>
            )}
          </div>

          <SiteSeoIndexingRow
            auth={auth}
            site={site}
            readOnly={readOnly}
            isOwner={isOwner}
            onSiteUpdated={onSiteUpdated}
          />
        </div>
      </section>

      <SiteSettingsFooterSections
        isOwner={isOwner}
        envVarsCount={envVars.length}
        ownerMutationBlocked={ownerMutationBlocked}
        deleting={deleteDialog.busy}
        onOpenDeveloperDrawer={openDeveloperDrawer}
        onOpenDeleteSiteDialog={openDeleteSiteDialog}
      />

      <SiteDeveloperDrawer
        open={effectiveDrawerOpen}
        onOpenChange={setDrawerOpen}
        initialSection={effectiveDrawerSection}
        auth={auth}
        site={site}
        baseDomain={baseDomain}
        envVars={envVars}
        readOnly={readOnly}
        canEdit={canEditBasic}
        onSiteUpdated={onSiteUpdated}
        onEnvVarsChange={handleEnvVarsChange}
        onAskAgent={onAskAgent}
      />

      <SiteSettingsDialogs
        auth={auth}
        site={site}
        primaryHost={primaryHost}
        baseDomain={baseDomain}
        renameOpen={rename.open}
        onCloseRename={() => setRename((r) => ({ ...r, open: false }))}
        slugDraft={rename.draft}
        onSlugDraftChange={(draft) => setRename((r) => ({ ...r, draft }))}
        renaming={rename.busy}
        renameErr={rename.err}
        onSubmitRename={(e) => void submitRename(e)}
        domainOpen={domain.open}
        onCloseDomain={() => setDomain((d) => ({ ...d, open: false }))}
        domainDraft={domain.draft}
        onDomainDraftChange={(draft) => setDomain((d) => ({ ...d, draft }))}
        savingDomain={domain.busy}
        domainErr={domain.err}
        onSaveCustomDomain={(val) => void saveCustomDomain(val)}
        deleteOpen={deleteDialog.open}
        onCloseDelete={() => setDeleteDialog((d) => ({ ...d, open: false, err: null }))}
        deleteConfirmSlug={deleteDialog.confirmSlug}
        onDeleteConfirmSlugChange={(confirmSlug) => setDeleteDialog((d) => ({ ...d, confirmSlug, err: null }))}
        deletingSite={deleteDialog.busy}
        deleteErr={deleteDialog.err}
        onSubmitDelete={(e) => void submitDeleteSite(e)}
      />

      {confirmDialogEl}
    </div>
  );
}

function SitePasswordProtectionForm({
  siteVisibility,
  passwordDraft,
  passwordErr,
  disabled,
  saving,
  onSubmit,
  onDraftChange,
  onCancel,
}: {
  siteVisibility: SiteItem["visibility"];
  passwordDraft: string;
  passwordErr: string | null;
  disabled: boolean;
  saving: boolean;
  onSubmit: (e: React.FormEvent) => void;
  onDraftChange: (value: string) => void;
  onCancel: () => void;
}) {
  return (
    <form onSubmit={onSubmit} className="oc-surface-recessed space-y-2.5 rounded-xl p-3.5">
      {passwordErr && <Alert tone="danger">{passwordErr}</Alert>}
      <p className="text-caption text-muted">
        {siteVisibility === "password"
          ? "当前已开启口令保护。输入新口令可更新，留空则保持原口令不变。"
          : "请设置 4–128 位访问口令，保存后即开启口令保护。"}
      </p>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <Input
            type="password"
            value={passwordDraft}
            disabled={disabled}
            aria-label="访问口令"
            placeholder={
              siteVisibility === "password"
                ? "输入新口令（4–128 位，留空保持不变）"
                : "输入 4–128 位访问口令"
            }
            onChange={(e) => onDraftChange(e.target.value)}
          />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button type="submit" variant="primary" size="sm" className="rounded-full" disabled={disabled}>
            {saving ? "保存中…" : "保存口令"}
          </Button>
          {siteVisibility !== "password" && (
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
              取消
            </Button>
          )}
        </div>
      </div>
    </form>
  );
}

function SiteSettingsFooterSections({
  isOwner,
  envVarsCount,
  ownerMutationBlocked,
  deleting,
  onOpenDeveloperDrawer,
  onOpenDeleteSiteDialog,
}: {
  isOwner: boolean;
  envVarsCount: number;
  ownerMutationBlocked: boolean;
  deleting: boolean;
  onOpenDeveloperDrawer: (section: SiteAdvancedSection) => void;
  onOpenDeleteSiteDialog: () => void;
}) {
  return (
    <>
      {isOwner && envVarsCount > 0 && (
        <section className="oc-surface-card flex flex-wrap items-center justify-between gap-3 rounded-2xl px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className="oc-icon-badge size-8 rounded-lg" aria-hidden="true">
              <KeyRound size={15} strokeWidth={1.75} />
            </span>
            <div className="min-w-0">
              <p className="text-body font-medium text-fg">外部服务密钥</p>
              <p className="text-caption text-muted">
                已安全存储 <span className="font-medium tabular-nums text-fg">{envVarsCount}</span>{" "}
                项服务密钥
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="rounded-full"
            onClick={() => onOpenDeveloperDrawer("env")}
          >
            管理密钥
          </Button>
        </section>
      )}

      {isOwner && (
        <section className="oc-callout oc-callout-danger space-y-3 rounded-2xl p-5">
          <h3 className="text-section font-semibold text-danger">危险操作</h3>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="text-body font-medium text-fg">删除网站</p>
              <p className="text-caption text-muted">
                删除后网址将立即失效，网站内容与已保存数据将一并清空且无法恢复
              </p>
            </div>
            <Button
              variant="danger"
              size="sm"
              disabled={ownerMutationBlocked || deleting}
              onClick={onOpenDeleteSiteDialog}
              className="rounded-full"
            >
              {deleting ? "删除中…" : "删除网站"}
            </Button>
          </div>
        </section>
      )}

      <section
        aria-label="开发者与运维工具入口"
        className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/70 bg-bg/40 px-5 py-4"
      >
        <div className="flex min-w-0 items-center gap-3">
          <span className="oc-icon-badge size-8 rounded-lg" aria-hidden="true">
            <SlidersHorizontal size={14} strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <p className="text-body font-medium text-fg">开发者与运维工具</p>
            <p className="text-caption text-muted">
              常规修改直接告诉 AI 即可；仅在需要手动查看日志、密钥、数据或接入细节时打开
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="shrink-0 rounded-full text-muted hover:text-fg"
          onClick={() => onOpenDeveloperDrawer("database")}
        >
          打开工具
          <ChevronRight size={14} aria-hidden="true" />
        </Button>
      </section>
    </>
  );
}
