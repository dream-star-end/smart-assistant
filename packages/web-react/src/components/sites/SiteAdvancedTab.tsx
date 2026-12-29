import { Plus, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { type SiteEnvVarItem, type SiteItem, sitesApi } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import {
  Button,
  IconButton,
  Input,
  SegmentedControl,
  type SegmentedOption,
  Sheet,
  Switch,
  useConfirm,
  useToast,
} from "../ui";
import { SiteCronTab } from "./SiteCronTab";
import { SiteDatabaseTab } from "./SiteDatabaseTab";
import { SiteLogsTab } from "./SiteLogsTab";
import { SiteDeveloperIntegrationSection } from "./SiteSsoAndSeoSection";
import { buildSiteAgentPrompt } from "./siteAgentPrompts";

export type SiteAdvancedSection = "database" | "env" | "cron" | "logs" | "dev";

const ADVANCED_OPTIONS: readonly SegmentedOption<SiteAdvancedSection>[] = [
  { value: "database", label: "数据与 SQL" },
  { value: "env", label: "密钥与变量" },
  { value: "cron", label: "定时任务" },
  { value: "logs", label: "运行日志" },
  { value: "dev", label: "开发与接入" },
];

function useEnvMutationGuard(siteId: string, slug: string, onReset: () => void) {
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

export type SiteEnvVarsSectionProps = {
  auth: AuthSession;
  site: SiteItem;
  envVars: SiteEnvVarItem[];
  readOnly?: boolean;
  onEnvVarsChange: (envVars: SiteEnvVarItem[]) => void;
  onAskAgent?: (prompt: string) => void;
};

export function SiteEnvVarsSection({
  auth,
  site,
  envVars,
  readOnly = false,
  onEnvVarsChange,
  onAskAgent,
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

  const guard = useEnvMutationGuard(site.id, site.slug, () => {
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
    const targetSlug = site.slug;
    setEnvBusyKey(key);
    try {
      const res = await sitesApi.setSiteEnvVar(auth, targetSlug, { key, value, isSecret });
      if (guard.isSameSite(gen)) {
        onEnvVarsChange(res.envVars);
        toast(`环境变量 ${key} 已保存`, "success");
      }
      if (!guard.isCurrent(gen)) return;
      setReplacingKey((cur) => (cur === key ? null : cur));
      setReplaceValue("");
      if (addingEnv) {
        setAddingEnv(false);
        setNewEnvKey("");
        setNewEnvVal("");
      }
    } catch (err) {
      if (guard.isSameSite(gen)) {
        toast(apiErrorMessage(err, `保存环境变量 ${key} 失败`, "toast"), "error");
      }
    } finally {
      if (guard.isCurrent(gen)) setEnvBusyKey(null);
    }
  }

  async function confirmMakeSecret(key: string, value: string) {
    if (ownerMutationBlocked) return;
    const gen = guard.currentGen();
    const ok = await confirmDialog({
      title: `将「${key}」设为机密变量？`,
      body: "此操作不可逆：切换为机密后，原明文值将永久隐藏无法再次查看，后续仅支持覆盖替换新值。",
      confirmText: "确认设为机密",
      cancelText: "取消",
      danger: true,
    });
    if (ok !== true || !guard.isCurrent(gen)) return;
    await saveEnvVar(key, value, true);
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
      toast(apiErrorMessage(err, `删除 ${key} 失败`, "toast"), "error");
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
          <div className="flex flex-wrap items-center gap-2">
            {onAskAgent && !ownerMutationBlocked && (
              <Button
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={() => onAskAgent(buildSiteAgentPrompt(site, "manage_env"))}
              >
                <Sparkles size={14} aria-hidden="true" />
                让 AI 指导配置
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              className="rounded-full"
              disabled={ownerMutationBlocked}
              onClick={() => setAddingEnv(true)}
            >
              <Plus size={14} aria-hidden="true" />
              添加变量
            </Button>
          </div>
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
                  <Input
                    value={envVar.key}
                    readOnly
                    disabled
                    aria-label={`环境变量名 ${envVar.key}`}
                    className="font-mono text-body"
                  />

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
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={busy || !replaceValue}
                            onClick={() => void saveEnvVar(envVar.key, replaceValue, true)}
                          >
                            保存
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setReplacingKey(null);
                              setReplaceValue("");
                            }}
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="rounded-full"
                          disabled={readOnly || busy}
                          onClick={() => {
                            setReplacingKey(envVar.key);
                            setReplaceValue("");
                          }}
                        >
                          替换密钥
                        </Button>
                      )
                    ) : (
                      <Input
                        value={plainEdits[envVar.key] ?? envVar.value ?? ""}
                        disabled={readOnly || busy}
                        aria-label={`${envVar.key} 值`}
                        onChange={(e) =>
                          setPlainEdits((prev) => ({ ...prev, [envVar.key]: e.target.value }))
                        }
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
                          void confirmMakeSecret(
                            envVar.key,
                            plainEdits[envVar.key] ?? envVar.value ?? "",
                          );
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
                <Input
                  value={newEnvKey}
                  placeholder="DEEPSEEK_API_KEY"
                  aria-label="新环境变量名"
                  className="font-mono text-body"
                  onChange={(e) => setNewEnvKey(e.target.value)}
                />
                <Input
                  type={newEnvSecret ? "password" : "text"}
                  value={newEnvVal}
                  placeholder="输入变量值…"
                  aria-label="新环境变量值"
                  onChange={(e) => setNewEnvVal(e.target.value)}
                />
                <div className="flex items-center justify-between gap-2 sm:justify-center">
                  <span className="text-caption text-muted sm:hidden">机密</span>
                  <Switch
                    checked={newEnvSecret}
                    aria-label="新变量设为机密"
                    onCheckedChange={setNewEnvSecret}
                  />
                </div>
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    disabled={envBusyKey !== null || !newEnvKey.trim()}
                  >
                    保存
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setAddingEnv(false);
                      setNewEnvKey("");
                      setNewEnvVal("");
                    }}
                  >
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

export type SiteAdvancedTabProps = {
  auth: AuthSession;
  site: SiteItem;
  baseDomain: string;
  envVars: SiteEnvVarItem[];
  readOnly?: boolean;
  canEdit: boolean;
  initialSection?: SiteAdvancedSection;
  onSiteUpdated: (site: SiteItem) => void;
  onEnvVarsChange: (envVars: SiteEnvVarItem[]) => void;
  onAskAgent?: (prompt: string) => void;
  hideIntro?: boolean;
};

function SiteAdvancedSectionBody({
  section,
  auth,
  site,
  baseDomain,
  envVars,
  readOnly,
  canEdit,
  onSiteUpdated,
  onEnvVarsChange,
  onAskAgent,
}: {
  section: SiteAdvancedSection;
  auth: AuthSession;
  site: SiteItem;
  baseDomain: string;
  envVars: SiteEnvVarItem[];
  readOnly: boolean;
  canEdit: boolean;
  onSiteUpdated: (site: SiteItem) => void;
  onEnvVarsChange: (envVars: SiteEnvVarItem[]) => void;
  onAskAgent?: (prompt: string) => void;
}) {
  if (section === "database") {
    return (
      <SiteDatabaseTab
        key={site.slug}
        auth={auth}
        slug={site.slug}
        site={site}
        canEdit={canEdit}
        onAskAgent={onAskAgent}
        forceDeveloperView
      />
    );
  }
  if (section === "env") {
    return (
      <SiteEnvVarsSection
        key={site.slug}
        auth={auth}
        site={site}
        envVars={envVars}
        readOnly={readOnly}
        onEnvVarsChange={onEnvVarsChange}
        onAskAgent={onAskAgent}
      />
    );
  }
  if (section === "cron") {
    return (
      <SiteCronTab
        key={site.slug}
        auth={auth}
        slug={site.slug}
        site={site}
        readOnly={readOnly || !canEdit}
        onAskAgent={onAskAgent}
      />
    );
  }
  if (section === "logs") {
    return (
      <SiteLogsTab
        key={site.slug}
        auth={auth}
        slug={site.slug}
        site={site}
        readOnly={readOnly || !canEdit}
        onAskAgent={onAskAgent}
      />
    );
  }
  return (
    <SiteDeveloperIntegrationSection
      key={site.slug}
      auth={auth}
      site={site}
      baseDomain={baseDomain}
      readOnly={readOnly}
      canEdit={canEdit}
      onSiteUpdated={onSiteUpdated}
      onAskAgent={onAskAgent}
    />
  );
}

export function SiteAdvancedTab({
  auth,
  site,
  baseDomain,
  envVars,
  readOnly = false,
  canEdit,
  initialSection = "database",
  onSiteUpdated,
  onEnvVarsChange,
  onAskAgent,
  hideIntro = false,
}: SiteAdvancedTabProps) {
  const [section, setSection] = useState<SiteAdvancedSection>(initialSection);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset active tool when switching sites
  useEffect(() => {
    setSection(initialSection);
  }, [site.slug]);

  return (
    <div className="space-y-5">
      <div className="space-y-3">
        {!hideIntro && (
          <p className="flex items-center gap-2 text-caption text-muted">
            <SlidersHorizontal size={14} className="shrink-0 text-faint" aria-hidden="true" />
            <span>大部分配置都可以直接让 AI 帮你完成，无需手动操作。</span>
          </p>
        )}

        <div className="overflow-x-auto pb-0.5">
          <SegmentedControl
            aria-label="开发者与运维工具切换"
            size="sm"
            value={section}
            onValueChange={setSection}
            options={ADVANCED_OPTIONS}
          />
        </div>
      </div>

      <SiteAdvancedSectionBody
        section={section}
        auth={auth}
        site={site}
        baseDomain={baseDomain}
        envVars={envVars}
        readOnly={readOnly}
        canEdit={canEdit}
        onSiteUpdated={onSiteUpdated}
        onEnvVarsChange={onEnvVarsChange}
        onAskAgent={onAskAgent}
      />
    </div>
  );
}

export type SiteDeveloperDrawerProps = Omit<SiteAdvancedTabProps, "hideIntro"> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function SiteDeveloperDrawer({
  open,
  onOpenChange,
  onAskAgent,
  site,
  baseDomain,
  ...rest
}: SiteDeveloperDrawerProps) {
  const handleAskAgent = onAskAgent
    ? (prompt: string) => {
        onOpenChange(false);
        onAskAgent(prompt);
      }
    : undefined;

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="right"
      closeButton
      closeLabel="关闭开发者与运维工具"
      srTitle="开发者与运维工具"
      className="w-full overflow-y-auto p-5 sm:w-[44rem] sm:max-w-[94vw]"
    >
      <div className="space-y-4 pb-6">
        <div className="space-y-2.5 pr-8">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-title font-semibold text-fg">开发者与运维工具</h2>
            <span className="oc-surface-recessed rounded-md px-2 py-0.5 font-mono text-caption text-muted">
              {site.slug}.{baseDomain}
            </span>
          </div>
          <div className="oc-callout oc-callout-info flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-caption text-muted">
            <Sparkles size={14} className="shrink-0 text-accent" aria-hidden="true" />
            <span>大部分配置都可以直接让 AI 帮你完成，无需手动操作</span>
          </div>
        </div>

        <SiteAdvancedTab
          {...rest}
          site={site}
          baseDomain={baseDomain}
          onAskAgent={handleAskAgent}
          hideIntro
        />
      </div>
    </Sheet>
  );
}
