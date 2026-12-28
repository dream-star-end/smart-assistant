import { useIdentityModelCatalog } from './useIdentityModelCatalog'
import type { ResolvedIdentity } from '../lib/resolvedIdentity'
/**
 * One-shot app entry effects: workspace transitions, inbox, GitHub return, org invite and agent list refresh
 *
 * Moved verbatim out of App() (App.tsx) — FINDINGS §10, OCV5-472. App calls this hook at the
 * exact position the statements had, so React hook order and every value are unchanged.
 */
import { useRef, useEffect, useCallback, useState } from "react";
import { useInbox } from "./useInbox";
import { githubErrorText } from "../lib/github";
import { type PluginsSkillsRouteTab, replaceSearchParams } from "./useAppRoute";
import { api, apiErrorMessage } from "../lib/api";
import type { PrefsView } from "../lib/modelPreferences";
import {
  type Agent,
  DEFAULT_AGENT,
  PENDING_AGENT_EVENT,
  PENDING_AGENT_STORAGE_KEY,
  agentFromApiRow,
} from "../lib/agents";
import type { AuthSession, LockedPublicModel, PublicConfig, PublicModel, User } from "../lib/types";
import type { ConfirmChoice, ConfirmOpts } from "../components/ui/ConfirmDialog";
import type { PreferenceEffort } from "../lib/modelPreferences";
import type { ToastFn } from "../components/ui/Toast";

export type AppDeepLinksInput = {
  auth: AuthSession | null;
  resolvedIdentity: ResolvedIdentity | null;
  setCatalogOwner: React.Dispatch<React.SetStateAction<ResolvedIdentity | null>>;
  authRef: React.RefObject<AuthSession>;
  authed: boolean;
  confirmDialog: (opts: ConfirmOpts) => Promise<ConfirmChoice>;
  demo: boolean;
  handleNew: () => void;
  inWorkspace: boolean;
  publicCfgRetryNonce: number;
  refreshMe: () => Promise<void>;
  routingEnabled: boolean;
  setComposerPrefill: React.Dispatch<React.SetStateAction<{ text: string; nonce: number; } | null>>;
  setLockedModels: React.Dispatch<React.SetStateAction<LockedPublicModel[]>>;
  openPluginsSkills?: (tab?: PluginsSkillsRouteTab) => void;
  openOrgWorkspace?: () => void;
  setManageAutoAuthorizePluginSlug?: React.Dispatch<React.SetStateAction<string | null>>;
  setModelPrefs: React.Dispatch<React.SetStateAction<PrefsView>>;
  setModels: React.Dispatch<React.SetStateAction<PublicModel[]>>;
  setModelsLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setMyAgents: React.Dispatch<React.SetStateAction<Agent[]>>;
  setPreferenceEffort: React.Dispatch<React.SetStateAction<PreferenceEffort | undefined>>;
  setPublicCfg: React.Dispatch<React.SetStateAction<PublicConfig | null>>;
  setPublicCfgRetryNonce: React.Dispatch<React.SetStateAction<number>>;
  syncThemeFromServer?: (serverTheme: unknown, fetchedAtMs?: number) => boolean;
  toast: ToastFn;
  user: User | null;
  view: "home" | "app";
};

export function useAppDeepLinks({
  auth,
  resolvedIdentity,
  setCatalogOwner,
  authRef,
  authed,
  confirmDialog,
  demo,
  handleNew,
  inWorkspace,
  publicCfgRetryNonce,
  refreshMe,
  routingEnabled,
  setComposerPrefill,
  setLockedModels,
  openPluginsSkills,
  openOrgWorkspace,
  setManageAutoAuthorizePluginSlug,
  setModelPrefs,
  setModels,
  setModelsLoading,
  setMyAgents,
  setPreferenceEffort,
  setPublicCfg,
  setPublicCfgRetryNonce,
  syncThemeFromServer,
  toast,
  user,
  view,
}: AppDeepLinksInput) {
  const [teamLeaderModelId, setTeamLeaderModelId] = useState<string | undefined>(undefined);
  // 登录后消费待跑案例：只在 inWorkspace false→true（或登录后首次挂载工作区）时读一次；有键先删再预填，禁止自动发送。
  const wasInWorkspaceRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); setComposerPrefill is App useState setter/useRef passed in, stable
  useEffect(() => {
    const entered = inWorkspace && !wasInWorkspaceRef.current;
    wasInWorkspaceRef.current = inWorkspace;
    if (!entered) return;
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem("oc_v5_pending_case");
      if (!raw) return;
      sessionStorage.removeItem("oc_v5_pending_case");
    } catch {
      return;
    }
    let text = "";
    let fromLanding = false;
    let fromAdmin = false;
    let agentId = "";
    let launchUserId: string | null = null;
    try {
      const parsed = JSON.parse(raw) as {
        starterPrompt?: unknown;
        source?: unknown;
        agentId?: unknown;
        userId?: unknown;
      };
      if (typeof parsed.starterPrompt === "string") text = parsed.starterPrompt;
      const source = typeof parsed.source === "string" ? parsed.source : undefined;
      fromLanding = source === "landing";
      fromAdmin = source === "admin";
      if (typeof parsed.agentId === "string") agentId = parsed.agentId.trim();
      if (typeof parsed.userId === "string" && parsed.userId.trim()) {
        launchUserId = parsed.userId.trim();
      } else if (typeof parsed.userId === "number") {
        launchUserId = String(parsed.userId);
      }
    } catch {
      return;
    }
    if (!text) return;
    if (fromAdmin && !demo) {
      const currentUid = user?.id != null ? String(user.id) : null;
      if (user?.role !== "admin" || (launchUserId !== null && currentUid !== launchUserId)) {
        return;
      }
    }
    handleNew();
    if (agentId) {
      // 绑定发起用户与本次新建草稿标识，交给 useActiveSessionAgentSync 在草稿态且专家目录就绪时切换；
      // 一旦管理员离开该草稿切到其它既有会话（或切换账号），立即失效，绝不篡改其它会话或中断在途回合。
      try {
        const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        sessionStorage.setItem(
          PENDING_AGENT_STORAGE_KEY,
          JSON.stringify({
            agentId,
            userId: user?.id != null ? String(user.id) : null,
            nonce,
          }),
        );
        window.dispatchEvent(new Event(PENDING_AGENT_EVENT));
      } catch {
        // sessionStorage 不可用：退化为默认助手预填
      }
    }
    setComposerPrefill({ text, nonce: Date.now() });
    toast(
      fromAdmin
        ? "已为你切换到运维工作台并带入指令，确认后点击发送即可执行"
        : fromLanding
          ? "已带入你在首页写下的任务，不会自动发送"
          : "已带入案例指令，不会自动发送",
      "info",
    );
  }, [inWorkspace, handleNew, toast]);

  // 站内信未读轮询（铃铛红点）。demo / 未登录不发请求。
  const inbox = useInbox(auth, inWorkspace && !demo);

  // GitHub OAuth 回调返回：URL 带 ?github_linked / ?github_error → toast + 清 query（仅一次，
  // 对齐 v3 handleBootGithubParams）。redirect 回 /?github_linked=1，全局 toast 即时反馈。
  const githubReturnHandledRef = useRef(false);
  useEffect(() => {
    if (demo || githubReturnHandledRef.current) return;
    githubReturnHandledRef.current = true;
    const sp = new URLSearchParams(window.location.search);
    let touched = false;
    if (sp.has("github_linked")) {
      toast("GitHub 账号已连接", "success");
      if (openPluginsSkills) {
        openPluginsSkills("plugins");
        setManageAutoAuthorizePluginSlug?.("github");
      }
      sp.delete("github_linked");
      touched = true;
    }
    if (sp.has("github_error")) {
      toast(`GitHub 连接失败：${githubErrorText(sp.get("github_error"))}`, "error");
      if (openPluginsSkills) {
        openPluginsSkills("plugins");
        setManageAutoAuthorizePluginSlug?.("github");
      }
      sp.delete("github_error");
      touched = true;
    }
    // 应用连接器 BYOA / 声明式 OAuth 回调：/?connector_linked=<slug> 或
    // /?connector_error=<code>&connector_slug=<slug>（错误码经 connectorErrorText 映射中文，不裸露码）。
    if (sp.has("connector_linked")) {
      const linkedSlug = sp.get("connector_linked")?.trim() || null;
      // 用户向名词全链路统一为「插件」（市场品类 / 插件页 / 本 toast 同名）。
      toast("插件已连接", "success");
      if (openPluginsSkills) {
        openPluginsSkills("plugins");
        if (linkedSlug) setManageAutoAuthorizePluginSlug?.(linkedSlug);
      }
      sp.delete("connector_linked");
      touched = true;
    }
    if (sp.has("connector_error")) {
      const code = sp.get("connector_error");
      const errorSlug = sp.get("connector_slug")?.trim() || null;
      const isCancelled = code === "OAUTH_CANCELLED";
      if (openPluginsSkills) {
        openPluginsSkills("plugins");
        if (errorSlug) setManageAutoAuthorizePluginSlug?.(errorSlug);
      }
      sp.delete("connector_error");
      sp.delete("connector_slug");
      touched = true;
      void import("../lib/connectors")
        .then((m) => {
          const detail = m.connectorErrorText(code);
          if (isCancelled) {
            toast(detail, "info");
          } else {
            toast(`插件连接失败：${detail}`, "error");
          }
        })
        .catch(() =>
          toast(
            isCancelled ? "已取消授权，随时可重新发起" : "插件连接失败：操作失败，请重试",
            isCancelled ? "info" : "error",
          ),
        );
    }
    if (touched) replaceSearchParams(sp);
  }, [demo, toast, openPluginsSkills, setManageAutoAuthorizePluginSlug]);

  // 组织邀请接受流:URL 带 ?orgInvite=<token>。
  // OCV5-1176: 传入 openOrgWorkspace 时直接进入独立组织引导页（OrgOnboardingView 预览组织名片并确认接受，保留 orgInvite 参数供引导页读取）；
  // 未传 openOrgWorkspace 时保留旧 confirmDialog 兜底。
  const orgInviteTokenRef = useRef<string | null>(
    !demo && routingEnabled ? new URLSearchParams(location.search).get("orgInvite") : null,
  );
  const orgInviteHandledRef = useRef(false);
  useEffect(() => {
    if (demo || orgInviteHandledRef.current) return;
    const token = orgInviteTokenRef.current;
    if (!token) return;
    // 未进工作区(未登录)→ 保留 token,等登录完成后再处理(effect 依赖变化会重跑)。
    if (!inWorkspace || !auth || !user) return;
    orgInviteHandledRef.current = true;
    if (openOrgWorkspace) {
      openOrgWorkspace();
      return;
    }
    const a = auth;
    void (async () => {
      const ok = await confirmDialog({
        title: "接受组织邀请?",
        body: "你被邀请加入一个组织。接受后你的对话用量将可计入该组织钱包。",
        confirmText: "接受邀请",
      });
      // 无论接受与否都清掉 query,避免刷新重复弹层。
      const sp = new URLSearchParams(window.location.search);
      sp.delete("orgInvite");
      replaceSearchParams(sp);
      if (!ok) return;
      try {
        await api.acceptOrgInvitation(a, token);
        await refreshMe();
        toast("已加入组织", "success");
      } catch (e) {
        toast(apiErrorMessage(e, "接受组织邀请失败", "toast"), "error");
      }
    })();
  }, [demo, inWorkspace, auth, user, confirmDialog, refreshMe, toast, openOrgWorkspace]);

  // 进入登录页（view=app 且未认证）时拉公开配置：决定 AuthGate 是否渲染真 Turnstile
  // widget。短暂失败自动重试；停在首页（home）/demo/已登录均不拉。
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); setPublicCfg, setPublicCfgRetryNonce are App useState setter/useRef passed in, stable
  useEffect(() => {
    if (demo || authed || view !== "app") return;
    void publicCfgRetryNonce;
    let cancelled = false;
    let retryTimer: number | undefined;
    api
      .getPublicConfig()
      .then((c) => {
        if (!cancelled) {
          setPublicCfg(c);
        }
      })
      .catch(() => {
        if (!cancelled) {
          /* 拿不到 config：publicCfg 维持 null → AuthGate fail-closed（bypass 未知时点击只
           * 登记 intent，绝不发占位 token）。短暂失败自动恢复，不形成永久灰锁。 */
          retryTimer = window.setTimeout(() => setPublicCfgRetryNonce((n) => n + 1), 1000);
        }
      });
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [demo, authed, view, publicCfgRetryNonce]);

  // Per-account model visibility and preference effects share the verified identity fence.
  useIdentityModelCatalog({ auth, authRef, demo, resolvedIdentity, setCatalogOwner,
    setModels, setLockedModels, setModelPrefs, setPreferenceEffort, setModelsLoading,
    setTeamLeaderModelId, syncThemeFromServer });

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); authRef is App useState setter/useRef passed in, stable
  const fetchMyAgents = useCallback(async (): Promise<Agent[]> => {
    if (demo || !auth) return [DEFAULT_AGENT];
    const rows = await api.listMyAgents(authRef.current);
    return rows.map(agentFromApiRow);
  }, [demo, auth]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); setMyAgents is App useState setter/useRef passed in, stable
  const refreshMyAgents = useCallback(async (): Promise<Agent[]> => {
    const rows = await fetchMyAgents();
    setMyAgents(rows);
    return rows;
  }, [fetchMyAgents]);

  // 已装智能体目录:登录后拉一次(会话 agent 归属解析用;失败留默认,解析回落 stub 不阻断)。
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); setMyAgents is App useState setter/useRef passed in, stable
  useEffect(() => {
    if (demo || !auth) return;
    let cancelled = false;
    fetchMyAgents()
      .then((rows) => {
        if (!cancelled) setMyAgents(rows);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [demo, auth, fetchMyAgents]);

  return {
    inbox,
    refreshMyAgents,
    teamLeaderModelId,
  };
}
