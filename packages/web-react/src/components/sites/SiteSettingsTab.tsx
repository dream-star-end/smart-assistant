import { Check, CheckCircle2, Globe, Lock, PauseCircle, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { type SiteEnvVarItem, type SiteItem, sitesApi } from "../../lib/sitesApi";
import type { AuthSession, UserSiteVisibility } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Badge, Button, CopyChip, IconButton, Input, Switch, useConfirm, useToast } from "../ui";
import { SiteSeoIndexingRow, SiteSettingsDialogs } from "./SiteSsoAndSeoSection";

export function sharingLabel(v: UserSiteVisibility): string {
  if (v === "public") return "公开访问";
  if (v === "password") return "口令保护";
  return "已暂停";
}

const VISIBILITY_CARDS: readonly { value: UserSiteVisibility; label: string; description: string }[] = [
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
  };
}

export type SiteEnvVarsSectionProps = {
  auth: AuthSession;
  site: SiteItem;
  envVars: SiteEnvVarItem[];
  readOnly?: boolean;
  onEnvVarsChange: (envVars: SiteEnvVarItem[]) => void;
};

export function SiteEnvVarsSection({
  auth,
  site,
  envVars,
  readOnly = false,
  onEnvVarsChange,
}: SiteEnvVarsSectionProps) {
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const isOwner = (site.accessRole ?? "owner") === "owner";
  const ownerMutationBlocked = readOnly || !isOwner;

  const [plainEdits, setPlainEdits] = useState<Record<string, string>>({});
  const [replacingKey, setReplacingKey] = useState<string | null>(null);
  const [replaceValue, setReplaceValue] = useState("");
  const [addingEnv, setAddingEnv] = useState(false);
  const [newEnvKey, setNewEnvKey] = useState("");
  const [newEnvVal, setNewEnvVal] = useState("");
  const [newEnvSecret, setNewEnvSecret] = useState(true);
  const [envBusyKey, setEnvBusyKey] = useState<string | null>(null);

  const guard = useSiteMutationGuard(site.id, site.slug, () => {
    setReplacingKey(null);
    setReplaceValue("");
    setAddingEnv(false);
    setNewEnvKey("");
    setNewEnvVal("");
    setNewEnvSecret(true);
    setEnvBusyKey(null);
  });

  useEffect(() => {
    const nextPlain: Record<string, string> = {};
    for (const v of envVars) {
      if (!v.isSecret) nextPlain[v.key] = v.value ?? "";
    }
    setPlainEdits(nextPlain);
  }, [envVars]);

  async function saveEnvVar(key: string, value: string, isSecret: boolean) {
    if (ownerMutationBlocked) return;
    const gen = guard.currentGen();
    setEnvBusyKey(key);
    try {
      const res = await sitesApi.setSiteEnvVar(auth, site.slug, { key, value, isSecret });
      if (!guard.isCurrent(gen)) return;
      onEnvVarsChange(res.envVars);
      setReplacingKey((cur) => (cur === key ? null : cur));
      setReplaceValue("");
      if (addingEnv) {
        setAddingEnv(false);
        setNewEnvKey("");
        setNewEnvVal("");
      }
      toast(`环境变量 ${key} 已保存`, "success");
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      toast(apiErrorMessage(err, `保存环境变量 ${key} 失败`), "error");
    } finally {
      if (guard.isCurrent(gen)) setEnvBusyKey(null);
    }
  }

  async function removeEnvVar(key: string, isSecret: boolean) {
    if (ownerMutationBlocked) return;
    const gen = guard.currentGen();
    const ok = await confirmDialog({
      title: `删除${isSecret ? "机密" : ""}环境变量「${key}」？`,
      body: isSecret
        ? "该变量为加密密钥，删除后原值无法找回，依赖它的网站接口可能会立即失效。"
        : "删除后网站后端将无法继续读取该环境变量，确定删除吗？",
      confirmText: "删除",
      danger: true,
    });
    if (ok !== true || !guard.isCurrent(gen)) return;
    setEnvBusyKey(key);
    try {
      const res = await sitesApi.deleteSiteEnvVar(auth, site.slug, key);
      if (!guard.isCurrent(gen)) return;
      onEnvVarsChange(res.envVars);
      toast(`已删除 ${key}`, "info");
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      toast(apiErrorMessage(err, `删除 ${key} 失败`), "error");
    } finally {
      if (guard.isCurrent(gen)) setEnvBusyKey(null);
    }
  }

  if (!isOwner) {
    return (
      <section className="oc-surface-card space-y-2 rounded-2xl p-5">
        <h3 className="text-section font-semibold text-fg">密钥与环境变量</h3>
        <p className="oc-surface-recessed rounded-xl px-4 py-5 text-body text-muted">
          环境变量与机密密钥仅归网站所有者查看和管理。如需新增接口密钥，请联系所有者配置。
        </p>
      </section>
    );
  }

  return (
    <>
      <section className="oc-surface-card space-y-4 rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-section font-semibold text-fg">密钥与环境变量</h3>
            <p className="text-caption text-muted">配置网站所需的 API 密钥和其他环境变量</p>
          </div>
          <Button variant="secondary" size="sm" className="rounded-full" disabled={ownerMutationBlocked} onClick={() => setAddingEnv(true)}>
            <Plus size={14} aria-hidden="true" />
            添加变量
          </Button>
        </div>

        {envVars.length === 0 && !addingEnv ? (
          <p className="oc-surface-recessed rounded-xl px-4 py-6 text-center text-body text-muted">
            暂无环境变量 — 点击右上角「添加变量」配置网站所需的参数或 API 密钥。
          </p>
        ) : (
          <div className="space-y-2.5">
            <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_56px_40px] items-center gap-3 px-2 text-caption font-medium text-faint sm:grid">
              <span>键</span>
              <span>值</span>
              <span className="text-center">机密</span>
              <span className="sr-only">操作</span>
            </div>

            {envVars.map((envVar) => {
              const busy = envBusyKey === envVar.key;
              const isReplacing = replacingKey === envVar.key;
              const commitPlain = () => {
                const nextVal = plainEdits[envVar.key] ?? "";
                if (nextVal !== (envVar.value ?? "")) void saveEnvVar(envVar.key, nextVal, false);
              };
              return (
                <div
                  key={envVar.key}
                  className="oc-surface-recessed grid grid-cols-1 items-center gap-3 rounded-xl p-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_56px_40px]"
                >
                  <Input value={envVar.key} readOnly disabled aria-label={`环境变量名 ${envVar.key}`} className="font-mono text-body" />

                  <div className="flex items-center gap-2">
                    {envVar.isSecret ? (
                      isReplacing ? (
                        <>
                          <Input
                            type="password"
                            value={replaceValue}
                            placeholder="输入新的密钥值…"
                            aria-label={`${envVar.key} 新密钥`}
                            onChange={(e) => setReplaceValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && replaceValue) {
                                e.preventDefault();
                                void saveEnvVar(envVar.key, replaceValue, true);
                              }
                            }}
                          />
                          <Button size="sm" variant="primary" disabled={busy || !replaceValue} onClick={() => void saveEnvVar(envVar.key, replaceValue, true)}>
                            保存
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => { setReplacingKey(null); setReplaceValue(""); }}>
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="rounded-full"
                          disabled={readOnly || busy}
                          onClick={() => { setReplacingKey(envVar.key); setReplaceValue(""); }}
                        >
                          替换密钥
                        </Button>
                      )
                    ) : (
                      <Input
                        value={plainEdits[envVar.key] ?? envVar.value ?? ""}
                        disabled={readOnly || busy}
                        aria-label={`${envVar.key} 值`}
                        onChange={(e) => setPlainEdits((prev) => ({ ...prev, [envVar.key]: e.target.value }))}
                        onBlur={commitPlain}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitPlain();
                          }
                        }}
                      />
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 sm:justify-center">
                    <span className="text-caption text-muted sm:hidden">机密</span>
                    <Switch
                      checked={envVar.isSecret}
                      disabled={readOnly || busy || envVar.isSecret}
                      aria-label={`${envVar.key} 设为机密`}
                      onCheckedChange={(checked) => {
                        if (checked && !envVar.isSecret) {
                          void saveEnvVar(envVar.key, plainEdits[envVar.key] ?? envVar.value ?? "", true);
                        }
                      }}
                    />
                  </div>

                  <div className="flex justify-end sm:justify-center">
                    <IconButton
                      variant="ghost"
                      size="sm"
                      disabled={readOnly || busy}
                      aria-label={`删除环境变量 ${envVar.key}`}
                      onClick={() => void removeEnvVar(envVar.key, envVar.isSecret)}
                    >
                      <Trash2 size={15} className="text-muted" aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>
              );
            })}

            {addingEnv && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (newEnvKey.trim()) void saveEnvVar(newEnvKey.trim(), newEnvVal, newEnvSecret);
                }}
                className="oc-surface-card grid grid-cols-1 items-center gap-3 rounded-xl p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_56px_auto]"
              >
                <Input value={newEnvKey} placeholder="DEEPSEEK_API_KEY" aria-label="新环境变量名" className="font-mono text-body" onChange={(e) => setNewEnvKey(e.target.value)} />
                <Input type={newEnvSecret ? "password" : "text"} value={newEnvVal} placeholder="输入变量值…" aria-label="新环境变量值" onChange={(e) => setNewEnvVal(e.target.value)} />
                <div className="flex items-center justify-between gap-2 sm:justify-center">
                  <span className="text-caption text-muted sm:hidden">机密</span>
                  <Switch checked={newEnvSecret} aria-label="新变量设为机密" onCheckedChange={setNewEnvSecret} />
                </div>
                <div className="flex items-center justify-end gap-1.5">
                  <Button type="submit" size="sm" variant="primary" disabled={envBusyKey !== null || !newEnvKey.trim()}>
                    保存
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => { setAddingEnv(false); setNewEnvKey(""); setNewEnvVal(""); }}>
                    取消
                  </Button>
                </div>
              </form>
            )}
          </div>
        )}
      </section>
      {confirmDialogEl}
    </>
  );
}

export function SiteSettingsTab({
  auth,
  site,
  baseDomain,
  readOnly = false,
  onSiteUpdated,
  onSiteRenamed,
  onSiteDeleted,
}: {
  auth: AuthSession;
  site: SiteItem;
  baseDomain: string;
  readOnly?: boolean;
  onSiteUpdated: (site: SiteItem) => void;
  onSiteRenamed: (oldSlug: string, updated: SiteItem) => void;
  onSiteDeleted: (slug: string) => void;
}) {
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const accessRole = site.accessRole ?? "owner";
  const isOwner = accessRole === "owner";
  const canEditBasic = accessRole === "owner" || accessRole === "editor";
  const ownerMutationBlocked = readOnly || !isOwner;
  const basicMutationBlocked = readOnly || !canEditBasic;

  const [titleDraft, setTitleDraft] = useState(site.title);
  const [savingTitle, setSavingTitle] = useState(false);
  const [rename, setRename] = useState({ open: false, draft: site.slug, busy: false, err: null as string | null });
  const [domain, setDomain] = useState({ open: false, draft: site.customDomain ?? "", busy: false, verifying: false, err: null as string | null });
  const [selectedVisibility, setSelectedVisibility] = useState<UserSiteVisibility>(site.visibility);
  const [passwordDraft, setPasswordDraft] = useState("");
  const [savingVisibility, setSavingVisibility] = useState(false);
  const [passwordErr, setPasswordErr] = useState<string | null>(null);
  const [deletingSite, setDeletingSite] = useState(false);

  const guard = useSiteMutationGuard(site.id, site.slug, () => {
    setRename((r) => ({ ...r, open: false, busy: false, err: null }));
    setDomain((d) => ({ ...d, open: false, busy: false, verifying: false, err: null }));
    setPasswordErr(null);
    setPasswordDraft("");
    setSavingTitle(false);
    setSavingVisibility(false);
    setDeletingSite(false);
  });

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
    setSavingTitle(true);
    try {
      const res = await sitesApi.updateSite(auth, site.slug, { title: trimmed });
      if (!guard.isCurrent(gen)) return;
      onSiteUpdated(res.site);
      toast("网站名称已保存", "success");
    } catch (e) {
      if (!guard.isCurrent(gen)) return;
      setTitleDraft(site.title);
      toast(apiErrorMessage(e, "保存名称失败"), "error");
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
      toast(domainValue ? `已保存域名 ${res.site.customDomain}，请按提示完成 DNS 验证` : "已解绑独立域名", "success");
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
    setDomain((d) => ({ ...d, verifying: true, err: null }));
    try {
      const res = await sitesApi.verifyCustomDomain(auth, site.slug);
      if (!guard.isCurrent(gen)) return;
      onSiteUpdated(res.site);
      toast(`独立域名 ${res.site.customDomain} 验证通过并已启用`, "success");
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      toast(apiErrorMessage(err, "DNS 验证尚未生效，请稍后重试"), "error");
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
    setSelectedVisibility(next);
    setPasswordDraft("");
    if (next === site.visibility) return;

    const gen = guard.currentGen();
    setSavingVisibility(true);
    try {
      const res = await sitesApi.updateSite(auth, site.slug, { visibility: next });
      if (!guard.isCurrent(gen)) return;
      onSiteUpdated(res.site);
      toast(next === "public" ? "已设为公开访问" : "已设为暂不公开", "success");
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      setSelectedVisibility(site.visibility);
      toast(apiErrorMessage(err, "更新访问权限失败"), "error");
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

  async function handleDeleteSite() {
    if (ownerMutationBlocked || deletingSite) return;
    const gen = guard.currentGen();
    const originSlug = site.slug;
    const originTitle = site.title;
    const choice = await confirmDialog({
      title: `永久删除网站「${originTitle}」？`,
      body: `删除后网址 ${originSlug}.${baseDomain} 将立即失效，网站内容与已保存数据将一并清空且无法恢复。`,
      confirmText: "删除网站",
      danger: true,
    });
    if (choice !== true || !guard.isCurrent(gen)) return;
    setDeletingSite(true);
    try {
      await sitesApi.deleteSite(auth, originSlug);
      if (!guard.isCurrent(gen)) return;
      toast(`已删除网站「${originTitle}」`, "success");
      onSiteDeleted(originSlug);
    } catch (err) {
      if (!guard.isCurrent(gen)) return;
      toast(apiErrorMessage(err, "删除网站失败"), "error");
    } finally {
      if (guard.isCurrent(gen)) setDeletingSite(false);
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

  return (
    <div className="space-y-6">
      <section className="oc-surface-card overflow-hidden rounded-2xl">
        <div className="border-b border-border/70 bg-bg/50 px-5 py-3">
          <h3 className="text-section font-semibold text-fg">基本信息</h3>
        </div>
        <div className="divide-y divide-border/60 px-5">
          <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-body font-medium text-fg">网站名称</p>
              <p className="text-caption text-muted">展示在网站列表与详情页标题中</p>
            </div>
            <div className="w-full sm:w-80">
              <Input
                aria-label="网站名称"
                value={titleDraft}
                disabled={basicMutationBlocked || savingTitle}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void saveTitle()}
                onKeyDown={(e) => {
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
                {isOwner ? "修改后原数据与配置都会自动保留" : "仅网站所有者可修改专属网址"}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="oc-surface-recessed rounded-lg px-2.5 py-1 font-mono text-meta text-fg">{primaryHost}</span>
              {isOwner && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="rounded-full"
                  disabled={ownerMutationBlocked}
                  onClick={() => setRename({ open: true, draft: site.slug, busy: false, err: null })}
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
                    <span className="oc-surface-recessed rounded-lg px-2.5 py-1 font-mono text-meta text-fg">{site.customDomain}</span>
                    {site.customDomainStatus === "verified" ? (
                      <Badge tone="success" size="sm">
                        <CheckCircle2 size={12} aria-hidden="true" />
                        已启用
                      </Badge>
                    ) : (
                      <Badge tone="warning" size="sm">待验证</Badge>
                    )}
                  </>
                )}
                {isOwner && site.customDomain && site.customDomainStatus !== "verified" && (
                  <Button variant="primary" size="sm" className="rounded-full" disabled={ownerMutationBlocked || domain.verifying} onClick={() => void verifyDomainDns()}>
                    {domain.verifying ? "验证中…" : "验证域名"}
                  </Button>
                )}
                {isOwner && (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="rounded-full"
                    disabled={ownerMutationBlocked}
                    onClick={() => setDomain((d) => ({ ...d, open: true, draft: site.customDomain ?? "", err: null }))}
                  >
                    {site.customDomain ? "更改" : "绑定域名"}
                  </Button>
                )}
              </div>
            </div>

            {showPendingDomainGuide && site.customDomain && site.customDomainTxtName && site.customDomainTxtValue && (
              <div className="oc-callout oc-callout-info space-y-3 rounded-xl p-4 text-caption text-muted">
                <p className="font-medium text-fg">请在你的域名服务商处完成以下两步 DNS 配置，再点击「验证域名」启用：</p>
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="info" size="sm">步骤 1 · TXT</Badge>
                    <span className="text-muted">记录名</span>
                    <CopyChip value={site.customDomainTxtName} />
                    <span className="text-muted">记录值</span>
                    <CopyChip value={site.customDomainTxtValue} />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="info" size="sm">步骤 2 · CNAME</Badge>
                    <span className="text-muted">主机名</span>
                    <CopyChip value={site.customDomain} />
                    <span className="text-muted">指向值</span>
                    <CopyChip value={primaryHost} />
                  </div>
                </div>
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
                <Badge tone={site.visibility === "public" ? "success" : site.visibility === "password" ? "warning" : "neutral"} size="sm">
                  <VisibilityIcon v={site.visibility} />
                  {sharingLabel(site.visibility)}
                </Badge>
              )}
            </div>

            {isOwner && (
              <>
                <div role="radiogroup" aria-label="网站访问权限" className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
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
                          {active && <Check size={14} strokeWidth={2.25} className="shrink-0 text-accent" aria-hidden="true" />}
                        </div>
                        <span className="text-caption text-muted">{opt.description}</span>
                      </button>
                    );
                  })}
                </div>

                {selectedVisibility === "password" && (
                  <form onSubmit={(e) => void handleSavePassword(e)} className="oc-surface-recessed space-y-2.5 rounded-xl p-3.5">
                    {passwordErr && <Alert tone="danger">{passwordErr}</Alert>}
                    <p className="text-caption text-muted">
                      {site.visibility === "password"
                        ? "当前已开启口令保护。输入新口令可更新，留空则保持原口令不变。"
                        : "请设置 4–128 位访问口令，保存后即开启口令保护。"}
                    </p>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <div className="min-w-0 flex-1">
                        <Input
                          type="password"
                          value={passwordDraft}
                          disabled={ownerMutationBlocked || savingVisibility}
                          aria-label="访问口令"
                          placeholder={site.visibility === "password" ? "输入新口令（4–128 位，留空保持不变）" : "输入 4–128 位访问口令"}
                          onChange={(e) => { setPasswordDraft(e.target.value); if (passwordErr) setPasswordErr(null); }}
                        />
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Button type="submit" variant="primary" size="sm" className="rounded-full" disabled={ownerMutationBlocked || savingVisibility}>
                          {savingVisibility ? "保存中…" : "保存口令"}
                        </Button>
                        {site.visibility !== "password" && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={savingVisibility}
                            onClick={() => { setSelectedVisibility(site.visibility); setPasswordDraft(""); setPasswordErr(null); }}
                          >
                            取消
                          </Button>
                        )}
                      </div>
                    </div>
                  </form>
                )}
              </>
            )}
          </div>

          <SiteSeoIndexingRow auth={auth} site={site} readOnly={readOnly} canEditBasic={canEditBasic} onSiteUpdated={onSiteUpdated} />
        </div>
      </section>

      {isOwner && (
        <section className="oc-callout oc-callout-danger space-y-3 rounded-2xl p-5">
          <h3 className="text-section font-semibold text-danger">危险操作</h3>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="text-body font-medium text-fg">删除网站</p>
              <p className="text-caption text-muted">删除后网址将立即失效，网站内容与已保存数据将一并清空且无法恢复</p>
            </div>
            <Button variant="danger" size="sm" disabled={ownerMutationBlocked || deletingSite} onClick={() => void handleDeleteSite()} className="rounded-full">
              {deletingSite ? "删除中…" : "删除网站"}
            </Button>
          </div>
        </section>
      )}

      <SiteSettingsDialogs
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
      />

      {confirmDialogEl}
    </div>
  );
}
