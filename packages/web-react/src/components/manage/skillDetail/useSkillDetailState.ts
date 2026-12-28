import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../../lib/api";
import {
  resolveSkillCatalogMeta,
  resolveSkillCategory,
  type SkillMetaInput,
} from "../../../lib/skillCatalogMeta";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceInstalled,
  MarketplaceMyAgent,
  SkillDetail,
  SkillEvalCase,
  SkillSummary,
} from "../../../lib/types";
import { agentScopeLabels, normalizeAgentScope } from "../../AgentScopePicker";
import {
  notifySkillsCatalogChanged,
  syncContainerHubSkills,
} from "../../../lib/composerSkillsHelper";
import { useConfirm, useToast } from "../../ui";
import type { WorkbenchTab } from "../SkillEditor";
import { skillDisplayTitle, skillHeading } from "../../../lib/skillDisplay";
import {
  SKILL_MD,
  type SkillFileEntry,
  type SkillFileResponse,
  buildSkillExamplePrompts,
  copyTextToClipboard,
  detectCodeLanguage,
  formatBytes,
  isMarkdownPath,
  normalizeSkillFileEntry,
  splitYamlFrontmatter,
  synthesizeSkillMarkdown,
} from "./skillFileHelpers";
import {
  type MarketplaceDetailWithPrecheck,
  buildInstallRiskConfirmOptions,
  evaluateSkillInstallSafety,
  resolveMarketplaceSkillLifecycle,
} from "./skillSafetyAndLifecycle";

export interface UseSkillDetailStateParams {
  auth: AuthSession;
  skill: SkillSummary;
  agents: MarketplaceMyAgent[];
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  onAskInChat?: (text: string) => void;
  onOpenEditor?: (initialTab?: WorkbenchTab) => void;
  onDelete?: () => Promise<boolean>;
  marketplaceCard?: MarketplaceCard | null;
  installedRecord?: MarketplaceInstalled | null;
  isInstalled: boolean;
  onInstall?: () => Promise<boolean>;
  onUpgrade?: () => Promise<boolean>;
  onUninstall?: () => Promise<boolean>;
}

/**
 * 技能详情模态框核心状态与生命周期 Hook：
 * 集中管理详情/评测拉取、安装/升级/卸载、启停开关、适用专家范围保存、分享复制与 Markdown 导出。
 */
export function useSkillDetailState({
  auth,
  skill,
  agents,
  open,
  onClose,
  onChanged,
  onAskInChat,
  onOpenEditor,
  onDelete,
  marketplaceCard,
  installedRecord,
  isInstalled,
  onInstall,
  onUpgrade,
  onUninstall,
}: UseSkillDetailStateParams) {
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();

  const [view, setView] = useState<"overview" | "details">("overview");
  const [selectedFile, setSelectedFile] = useState<string>(SKILL_MD);
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [marketDetail, setMarketDetail] = useState<MarketplaceDetailWithPrecheck | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [evalCases, setEvalCases] = useState<SkillEvalCase[]>([]);
  const [installedState, setInstalledState] = useState<boolean>(isInstalled);
  const [installing, setInstalling] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [upgradedVersion, setUpgradedVersion] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [forkOpen, setForkOpen] = useState(false);

  const [agentIds, setAgentIds] = useState<string[]>(() =>
    normalizeAgentScope(skill.agentIds ?? installedRecord?.agentIds),
  );
  const lastActiveAgentIdsRef = useRef<string[]>(
    normalizeAgentScope(skill.agentIds ?? installedRecord?.agentIds).length > 0
      ? normalizeAgentScope(skill.agentIds ?? installedRecord?.agentIds)
      : [agents[0]?.id ?? "main"],
  );
  const [toggling, setToggling] = useState(false);
  const [savingScope, setSavingScope] = useState(false);

  const [copiedShare, setCopiedShare] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const fileCacheRef = useRef<Map<string, SkillFileEntry>>(new Map());

  useEffect(() => {
    if (!skill.name) return;
    setInstalledState(isInstalled);
  }, [isInstalled, skill.name]);

  useEffect(() => {
    if (!skill.name) return;
    const normalized = normalizeAgentScope(skill.agentIds ?? installedRecord?.agentIds);
    setAgentIds(normalized);
    if (normalized.length > 0) {
      lastActiveAgentIdsRef.current = normalized;
    }
  }, [skill.name, skill.agentIds, installedRecord?.agentIds]);

  // 每次打开浮窗时重置到视图 A，并并行拉取详情与评测用例
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setView("overview");
    setSelectedFile(SKILL_MD);
    setAdvancedOpen(false);
    setForkOpen(false);
    setDetail(null);
    setMarketDetail(null);
    setUpgradedVersion(null);
    setEvalCases([]);
    setDetailLoading(true);
    fileCacheRef.current = new Map();

    if (!isInstalled && marketplaceCard) {
      const mReq =
        typeof api.getMarketplaceDetail === "function"
          ? api.getMarketplaceDetail(auth, marketplaceCard.slug).catch(() => null)
          : Promise.resolve(null);
      void mReq
        .then((md) => {
          if (!alive) return;
          if (md) setMarketDetail(md);
        })
        .finally(() => {
          if (alive) setDetailLoading(false);
        });
      return () => {
        alive = false;
      };
    }

    const detailReq = api.getSkill(auth, skill.name).catch(() => null);
    const evalsReq =
      typeof api.getSkillEvals === "function"
        ? api.getSkillEvals(auth, skill.name).catch(() => null)
        : Promise.resolve(null);
    const marketReq =
      marketplaceCard && typeof api.getMarketplaceDetail === "function"
        ? api.getMarketplaceDetail(auth, marketplaceCard.slug).catch(() => null)
        : Promise.resolve(null);

    Promise.all([detailReq, evalsReq, marketReq])
      .then(async ([d, ev, md]) => {
        if (!alive) return;
        if (md) setMarketDetail(md as MarketplaceDetailWithPrecheck);
        if (d) {
          setDetail(d);
          const normalized = normalizeAgentScope(d.agentIds);
          setAgentIds(normalized);
          if (normalized.length > 0) lastActiveAgentIdsRef.current = normalized;
        }
        const cases = ev?.evals?.cases ?? [];
        if (cases.length > 0) {
          setEvalCases(cases);
        } else if (
          d?.files?.includes("evals/evals.json") &&
          typeof api.getSkillFile === "function"
        ) {
          try {
            const raw = (await api.getSkillFile(
              auth,
              skill.name,
              "evals/evals.json",
            )) as SkillFileResponse;
            if (!alive || raw?.isBinary) return;
            const parsed = JSON.parse(raw.content ?? "") as { cases?: SkillEvalCase[] };
            if (Array.isArray(parsed?.cases)) {
              setEvalCases(parsed.cases);
            }
          } catch {
            // 静默回退目录精选示例 Prompt
          }
        }
      })
      .finally(() => {
        if (alive) setDetailLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [open, auth, skill.name, isInstalled, marketplaceCard]);

  const metaInput: SkillMetaInput = useMemo(
    () => ({
      slug: marketplaceCard?.slug ?? skill.name,
      name: skill.name,
      description:
        detail?.description ??
        marketDetail?.description ??
        skill.description ??
        marketplaceCard?.description,
      tags: detail?.tags ?? marketDetail?.tags ?? skill.tags ?? marketplaceCard?.tags,
      category: marketDetail?.category ?? marketplaceCard?.category ?? null,
      useCases: marketDetail?.useCases ?? marketplaceCard?.useCases ?? null,
    }),
    [marketplaceCard, skill, detail, marketDetail],
  );

  const catalogMeta = useMemo(() => resolveSkillCatalogMeta(metaInput), [metaInput]);
  const display = useMemo(() => skillDisplayTitle(skill), [skill]);
  const title = useMemo(() => {
    const heading = skillHeading(detail?.body);
    if (heading) return heading;
    if (catalogMeta.matchedCatalog && !skill.description) return catalogMeta.displayName;
    if (marketplaceCard?.name && !detail?.body) return marketplaceCard.name;
    return display.title || catalogMeta.displayName;
  }, [
    detail?.body,
    catalogMeta.matchedCatalog,
    catalogMeta.displayName,
    skill.description,
    marketplaceCard?.name,
    display.title,
  ]);

  const storeCategory = useMemo(() => resolveSkillCategory(metaInput), [metaInput]);

  const isHub =
    (detail?.layer ?? skill.layer) === "hub" ||
    Boolean(installedRecord) ||
    (!installedState && Boolean(marketplaceCard));

  const lifecycle = useMemo(() => {
    const raw = resolveMarketplaceSkillLifecycle(installedRecord, marketDetail);
    if (upgradedVersion) {
      return {
        ...raw,
        hasUpdate: false,
        installedVersion: upgradedVersion,
      };
    }
    return raw;
  }, [installedRecord, marketDetail, upgradedVersion]);

  const installSafety = useMemo(
    () => (isHub ? evaluateSkillInstallSafety(marketDetail, detail?.files) : null),
    [isHub, marketDetail, detail?.files],
  );

  const isWritable = installedState && (detail?.writable ?? skill.writable) === true;
  const canToggleEnable = isWritable && !isHub;
  const isEnabled = installedState && agentIds.length > 0;
  const scopeLabels = useMemo(() => agentScopeLabels(agentIds, agents), [agentIds, agents]);
  const tags = detail?.tags ?? marketDetail?.tags ?? skill.tags ?? marketplaceCard?.tags ?? [];
  const versionStr =
    upgradedVersion ??
    installedRecord?.version ??
    detail?.version ??
    marketDetail?.version ??
    skill.version;
  const sourceLabel = isHub ? "社区技能" : isWritable ? "自建" : "系统内置";
  const hasReadOnlyEvals =
    evalCases.length > 0 || Boolean(detail?.files?.includes("evals/evals.json"));
  const showEvalEntry = isWritable || (!detailLoading && hasReadOnlyEvals);
  const canFork = !isWritable && (installedState || Boolean(marketDetail));
  const sizeLabel = formatBytes(detail?.bytes ?? skill.bytes);
  const fullDescription = (
    detail?.description ??
    marketDetail?.description ??
    skill.description ??
    marketplaceCard?.description ??
    catalogMeta.summary
  ).trim();

  const domainPills = useMemo(() => {
    const out: string[] = [storeCategory];
    const seen = new Set<string>([storeCategory.toLowerCase()]);
    for (const raw of tags) {
      const t = raw.trim();
      if (!t || seen.has(t.toLowerCase())) continue;
      seen.add(t.toLowerCase());
      out.push(t);
      if (out.length >= 6) break;
    }
    return out;
  }, [storeCategory, tags]);

  const examplePrompts = useMemo(
    () =>
      buildSkillExamplePrompts(
        {
          ...skill,
          category: metaInput.category,
          useCases: metaInput.useCases,
        },
        title,
        evalCases,
      ),
    [skill, metaInput.category, metaInput.useCases, title, evalCases],
  );

  const forkInitialBody = useMemo(() => {
    const raw =
      detail?.body || marketDetail?.rawSkillMd || marketDetail?.rawArtifact || "";
    const parsed = splitYamlFrontmatter(raw).body.trim();
    if (parsed) return parsed;
    return `# ${title}\n\n${fullDescription ? `${fullDescription}\n` : ""}`;
  }, [detail?.body, marketDetail?.rawSkillMd, marketDetail?.rawArtifact, title, fullDescription]);

  const canAssignScope = installedState && (isWritable || isHub) && agents.length > 0;

  const handleToggleEnable = useCallback(
    async (checked: boolean) => {
      if (!canToggleEnable || toggling) return;
      const nextIds = checked
        ? lastActiveAgentIdsRef.current.length > 0
          ? lastActiveAgentIdsRef.current
          : [agents[0]?.id ?? "main"]
        : [];
      const prevIds = agentIds;
      setAgentIds(nextIds);
      setToggling(true);
      try {
        await api.updateSkill(auth, skill.name, { agentIds: nextIds });
        if (nextIds.length > 0) lastActiveAgentIdsRef.current = nextIds;
        notifySkillsCatalogChanged();
        onChanged();
        toast(checked ? `已启用技能「${title}」` : `已停用技能「${title}」`, "success");
      } catch (e) {
        setAgentIds(prevIds);
        toast(apiErrorMessage(e, checked ? "启用失败" : "停用失败", "toast"), "error");
      } finally {
        setToggling(false);
      }
    },
    [canToggleEnable, toggling, agents, agentIds, auth, skill.name, onChanged, toast, title],
  );

  const handleScopeChange = useCallback(
    async (nextIds: string[]) => {
      if (savingScope || !installedState) return;
      const prevIds = agentIds;
      setAgentIds(nextIds);
      setSavingScope(true);
      try {
        if (isHub) {
          await api.updateMarketplaceInstallAgents(
            auth,
            marketplaceCard?.slug ?? skill.name,
            nextIds,
          );
        } else if (isWritable) {
          await api.updateSkill(auth, skill.name, { agentIds: nextIds });
        }
        if (nextIds.length > 0) lastActiveAgentIdsRef.current = nextIds;
        notifySkillsCatalogChanged();
        onChanged();
        toast("已更新适用专家范围", "success");
      } catch (e) {
        setAgentIds(prevIds);
        toast(apiErrorMessage(e, "更新适用专家失败", "toast"), "error");
      } finally {
        setSavingScope(false);
      }
    },
    [
      savingScope,
      installedState,
      agentIds,
      isHub,
      isWritable,
      auth,
      marketplaceCard?.slug,
      skill.name,
      onChanged,
      toast,
    ],
  );

  const handleInstallClick = useCallback(async () => {
    if (installing) return;
    setInstalling(true);
    try {
      if (onInstall) {
        const ok = await onInstall();
        if (ok) {
          setInstalledState(true);
          setAgentIds(["main"]);
        }
        return;
      }
      const slug = marketplaceCard?.slug ?? skill.name;
      const resolved = (marketDetail ??
        (await api.getMarketplaceDetail(auth, slug))) as MarketplaceDetailWithPrecheck;
      const safety = evaluateSkillInstallSafety(resolved);
      if (safety.needsConfirm) {
        const confirmed = await confirmDialog(buildInstallRiskConfirmOptions(title, safety));
        if (!confirmed) return;
      }
      await api.installMarketplace(auth, resolved.versionId, ["main"]);
      await syncContainerHubSkills(auth);
      setInstalledState(true);
      setAgentIds(["main"]);
      notifySkillsCatalogChanged();
      onChanged();
      toast(
        `已安装技能「${title}」，对话中自动生效，输入 /${skill.name} 也可直接指定`,
        "success",
        onAskInChat
          ? {
              actionLabel: "去对话里试试",
              onAction: () => {
                onClose();
                onAskInChat(`请使用技能「${title}」（/${skill.name}）帮我处理接下来的任务：`);
              },
            }
          : undefined,
      );
    } catch (e) {
      toast(apiErrorMessage(e, "安装技能失败", "toast"), "error");
    } finally {
      setInstalling(false);
    }
  }, [
    installing,
    onInstall,
    marketplaceCard?.slug,
    skill.name,
    marketDetail,
    auth,
    confirmDialog,
    onChanged,
    toast,
    title,
    onAskInChat,
    onClose,
  ]);

  const handleUpgradeClick = useCallback(async () => {
    if (upgrading || !installedState || !lifecycle.hasUpdate) return;
    setUpgrading(true);
    try {
      if (onUpgrade) {
        const ok = await onUpgrade();
        if (ok && lifecycle.latestVersion) {
          setUpgradedVersion(lifecycle.latestVersion);
        }
        return;
      }
      const slug = marketplaceCard?.slug ?? installedRecord?.slug ?? skill.name;
      const resolved =
        typeof api.getMarketplaceDetail === "function"
          ? ((await api
              .getMarketplaceDetail(auth, slug)
              .catch(() => marketDetail)) as MarketplaceDetailWithPrecheck | null)
          : marketDetail;
      if (resolved) {
        const safety = evaluateSkillInstallSafety(resolved);
        if (safety.needsConfirm) {
          const confirmed = await confirmDialog(buildInstallRiskConfirmOptions(title, safety));
          if (!confirmed) return;
        }
      }
      const targetVersionId = lifecycle.latestVersionId ?? resolved?.versionId;
      if (!targetVersionId) {
        toast("未获取到最新版本信息，请刷新后重试", "error");
        return;
      }
      const currentScope = normalizeAgentScope(installedRecord?.agentIds ?? agentIds);
      const scopeForUpgrade = currentScope.length > 0 ? currentScope : ["main"];
      const res = await api.installMarketplace(auth, targetVersionId, scopeForUpgrade, true);
      await syncContainerHubSkills(auth);
      const nextVer = res?.version ?? lifecycle.latestVersion ?? resolved?.version ?? null;
      if (nextVer) setUpgradedVersion(nextVer);
      notifySkillsCatalogChanged();
      onChanged();
      toast(
        nextVer ? `已将技能「${title}」更新至 v${nextVer}` : `已更新技能「${title}」`,
        "success",
      );
    } catch (e) {
      toast(apiErrorMessage(e, "更新技能失败", "toast"), "error");
    } finally {
      setUpgrading(false);
    }
  }, [
    upgrading,
    installedState,
    lifecycle.hasUpdate,
    lifecycle.latestVersion,
    lifecycle.latestVersionId,
    onUpgrade,
    marketplaceCard?.slug,
    installedRecord?.slug,
    installedRecord?.agentIds,
    skill.name,
    auth,
    marketDetail,
    confirmDialog,
    title,
    agentIds,
    onChanged,
    toast,
  ]);

  const handleUninstallClick = useCallback(async () => {
    if (uninstalling) return;
    setUninstalling(true);
    try {
      if (onUninstall) {
        const ok = await onUninstall();
        if (ok) {
          setInstalledState(false);
          onClose();
        }
        return;
      }
      const confirmed = await confirmDialog({
        title: `卸载市场技能「${title}」？`,
        body: lifecycle.isRemovedFromStore
          ? "该技能已下架或被撤销，卸载后将立即清理容器本地文件且无法再次重新安装。"
          : "卸载后将移除该市场技能及其适用专家分配，并立即清理容器本地文件；后续可随时在技能商店重新安装。",
        confirmText: "确认卸载",
        danger: true,
      });
      if (!confirmed) return;
      await api.uninstallMarketplace(
        auth,
        marketplaceCard?.slug ?? installedRecord?.slug ?? skill.name,
      );
      await syncContainerHubSkills(auth);
      setInstalledState(false);
      notifySkillsCatalogChanged();
      onChanged();
      toast(`已卸载市场技能「${title}」`, "success");
      onClose();
    } catch (e) {
      toast(apiErrorMessage(e, "卸载失败", "toast"), "error");
    } finally {
      setUninstalling(false);
    }
  }, [
    uninstalling,
    onUninstall,
    confirmDialog,
    title,
    lifecycle.isRemovedFromStore,
    auth,
    marketplaceCard?.slug,
    installedRecord?.slug,
    skill.name,
    onChanged,
    toast,
    onClose,
  ]);

  const handleTryPrompt = useCallback(
    (prompt: string) => {
      if (onAskInChat) {
        onClose();
        onAskInChat(prompt);
      } else {
        void copyTextToClipboard(prompt).then((ok) => {
          toast(ok ? "已复制示例指令到剪贴板" : "复制失败，请手动复制", ok ? "success" : "error");
        });
      }
    },
    [onAskInChat, onClose, toast],
  );

  const handleTrySkill = useCallback(() => {
    const prompt = `请使用技能「${title}」（/${skill.name}）帮我处理接下来的任务：`;
    handleTryPrompt(prompt);
  }, [title, skill.name, handleTryPrompt]);

  const handleShareCopy = useCallback(async () => {
    const cmd = `请使用「${title}」技能（/${skill.name}）帮我完成：`;
    const ok = await copyTextToClipboard(cmd);
    if (ok) {
      setCopiedShare(true);
      setTimeout(() => setCopiedShare(false), 1800);
      toast("已复制技能调用指令", "success");
    } else {
      toast("复制失败", "error");
    }
  }, [title, skill.name, toast]);

  const handleDownload = useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const resolvedDetail =
        detail ?? (installedState ? await api.getSkill(auth, skill.name).catch(() => null) : null);
      const allPaths = (resolvedDetail?.files ?? [])
        .map((p) => p.replace(/^\.?\//, ""))
        .filter((p) => p && !p.startsWith("history/"));
      const uniquePaths = Array.from(new Set([SKILL_MD, ...allPaths])).slice(0, 20);

      const results = await Promise.all(
        uniquePaths.map(async (relPath) => {
          const cacheKey = `${skill.name}:${relPath}`;
          const cached = fileCacheRef.current.get(cacheKey);
          if (cached !== undefined) return { path: relPath, ...cached };
          try {
            const res = (await api.getSkillFile(auth, skill.name, relPath)) as SkillFileResponse;
            const entry = normalizeSkillFileEntry(res);
            fileCacheRef.current.set(cacheKey, entry);
            return { path: relPath, ...entry };
          } catch {
            if (relPath === SKILL_MD) {
              return {
                path: relPath,
                content:
                  marketDetail?.rawSkillMd ??
                  marketDetail?.rawArtifact ??
                  synthesizeSkillMarkdown(skill, resolvedDetail),
                isBinary: false,
                truncated: false,
              };
            }
            return null;
          }
        }),
      );

      const loadedEntries = results.filter(
        (r): r is { path: string } & SkillFileEntry => r !== null,
      );
      const textFiles = loadedEntries.filter((f) => !f.isBinary);
      const skippedBinaryFiles = loadedEntries.filter((f) => f.isBinary);
      const safeName = skill.name.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_") || "skill";
      let bundleText = "";
      let filename = `${safeName}.md`;

      if (textFiles.length <= 1 && skippedBinaryFiles.length === 0) {
        bundleText = textFiles[0]?.content ?? synthesizeSkillMarkdown(skill, resolvedDetail);
      } else {
        filename = `${safeName}-bundle.md`;
        const primary = textFiles.find((f) => f.path === SKILL_MD);
        const aux = textFiles.filter((f) => f.path !== SKILL_MD);
        const sections: string[] = [];
        if (primary) sections.push(primary.content.trimEnd());
        for (const file of aux) {
          const lang = isMarkdownPath(file.path)
            ? "markdown"
            : detectCodeLanguage(file.path).toLowerCase();
          sections.push(
            `\n\n---\n\n## File: \`${file.path}\`\n\n\`\`\`${lang}\n${file.content.trimEnd()}\n\`\`\``,
          );
        }
        if (skippedBinaryFiles.length > 0) {
          const skippedLines = skippedBinaryFiles.map((file) => {
            const sz = formatBytes(file.size);
            return sz ? `- \`${file.path}\` (${sz})` : `- \`${file.path}\``;
          });
          sections.push(
            `\n\n---\n\n## 已跳过的二进制文件\n\n以下二进制资源已自动跳过，未内联到 Markdown 导出包中：\n${skippedLines.join("\n")}\n`,
          );
        }
        bundleText = sections.join("");
      }

      const blob = new Blob([bundleText], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      toast(
        skippedBinaryFiles.length > 0
          ? `已导出 ${filename}（已跳过 ${skippedBinaryFiles.length} 个二进制文件）`
          : `已导出 ${filename}`,
        "success",
      );
    } catch (e) {
      toast(apiErrorMessage(e, "导出技能文件失败", "toast"), "error");
    } finally {
      setDownloading(false);
    }
  }, [downloading, detail, installedState, auth, skill, marketDetail, toast]);

  const handleOpenWorkbench = useCallback(
    (initialTab: WorkbenchTab = "body") => {
      if (!onOpenEditor) return;
      onClose();
      onOpenEditor(initialTab);
    },
    [onClose, onOpenEditor],
  );

  const handleDeleteClick = useCallback(async () => {
    if (!onDelete) return;
    const deleted = await onDelete();
    if (deleted) onClose();
  }, [onDelete, onClose]);

  return {
    confirmDialogEl,
    view,
    setView,
    selectedFile,
    setSelectedFile,
    detail,
    marketDetail,
    detailLoading,
    installedState,
    installing,
    upgrading,
    uninstalling,
    advancedOpen,
    setAdvancedOpen,
    forkOpen,
    setForkOpen,
    agentIds,
    toggling,
    savingScope,
    copiedShare,
    downloading,
    fileCacheRef,
    metaInput,
    title,
    isHub,
    lifecycle,
    installSafety,
    isWritable,
    canToggleEnable,
    isEnabled,
    scopeLabels,
    tags,
    versionStr,
    sourceLabel,
    showEvalEntry,
    canFork,
    sizeLabel,
    fullDescription,
    domainPills,
    examplePrompts,
    forkInitialBody,
    canAssignScope,
    handleToggleEnable,
    handleScopeChange,
    handleInstallClick,
    handleUpgradeClick,
    handleUninstallClick,
    handleTryPrompt,
    handleTrySkill,
    handleShareCopy,
    handleDownload,
    handleOpenWorkbench,
    handleDeleteClick,
  };
}
