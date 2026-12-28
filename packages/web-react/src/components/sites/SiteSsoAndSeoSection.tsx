import {
  BarChart3,
  Bot,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Download,
  FolderGit2,
  KeyRound,
  Route,
  Search,
  Sparkles,
  Terminal,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { type SiteItem, sitesApi } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  CopyChip,
  Field,
  IconButton,
  Input,
  Modal,
  Sheet,
  Switch,
  useToast,
} from "../ui";
import { triggerBrowserDownload } from "./SiteDatabaseConsoleSection";
import { buildSiteAgentPrompt } from "./siteAgentPrompts";

const SITE_VISITOR_AI_SNIPPET_CODE = `// 浏览器端同源调用（stream: true 时返回 text/event-stream 流）
export async function askSiteVisitorAi(visitorToken, prompt) {
  const res = await fetch("/__oc_site_ai/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: \`Bearer \${visitorToken}\`,
    },
    body: JSON.stringify({
      messages: [{ role: "user", content: prompt }],
      stream: false,
    }),
  });
  return res.json();
}

// 服务端 server/api.mjs 沙箱内置助手写法：
// export async function handler(ctx) {
//   const reply = await ctx.ai.chat({
//     visitorToken: ctx.headers.authorization?.replace(/^Bearer\\s+/i, ""),
//     messages: ctx.body.messages,
//   });
//   return { status: 200, json: reply };
// }`;

function buildSsoSnippetCode(controlOrigin: string, slug: string): string {
  return `function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
}

// 1) 发起从简账号轻 SSO 登录（强制 S256 PKCE + 一次性随机 state）
// 仅登录识别身份用 scope = "profile"；需调用访客 AI 改传 scope = "profile ai"（scope=profile%20ai）
export async function loginWithClarvy(scope = "profile") {
  const state = crypto.randomUUID();
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = toBase64Url(digest);
  sessionStorage.setItem("oc_sso_state", state);
  sessionStorage.setItem("oc_sso_verifier", verifier);
  const redirectUri = encodeURIComponent(window.location.origin + window.location.pathname);
  window.location.href = \`${controlOrigin}/api/sites/oauth/authorize?slug=${slug}&redirect_uri=\${redirectUri}&state=\${encodeURIComponent(state)}&code_challenge=\${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=\${encodeURIComponent(scope)}\`;
}
// 同源子站亦可走边缘入口：/__oc_site_auth/login?redirect=...&state=...&code_challenge=...&code_challenge_method=S256&scope=profile%20ai

// 2) 登录回调页校验一次性 state，携带 code_verifier 请求 /api/sites/oauth/token?slug=${slug} 换票
export async function exchangeSiteAuthCode(search = window.location.search) {
  const params = new URLSearchParams(search);
  const code = params.get("code");
  const urlState = params.get("state");
  const savedState = sessionStorage.getItem("oc_sso_state");
  const verifier = sessionStorage.getItem("oc_sso_verifier");
  sessionStorage.removeItem("oc_sso_state");
  sessionStorage.removeItem("oc_sso_verifier");
  if (!code || !verifier || !(urlState && urlState === savedState)) {
    throw new Error("SSO state 或 PKCE verifier 校验不匹配，已拒绝换票");
  }
  const res = await fetch("${controlOrigin}/api/sites/oauth/token?slug=${slug}", {
    method: "POST",
    mode: "cors",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier }),
  });
  if (!res.ok) throw new Error("授权换票失败");
  return res.json(); // { token, scopes, user: { sub, displayName }, expiresAt }
}`;
}

function buildEventSnippetCode(baseDomain: string, slug: string): string {
  return `// 1) 上报站内自定义事件（最大 4KB，返回 204）
export function trackSiteEvent(name, slot = "hero_cta", target = "") {
  void fetch("/__oc_event", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, slot, target }),
    keepalive: true,
  });
}

// 2) 外跳主站链接附带归因参数（自动统计 点击 → 注册 → 活跃用户）
export const mainSiteReferralUrl = "https://${baseDomain}/?ref=${slug}&from=hero_cta";`;
}

function buildIntegrationSnippets(slug: string, baseDomain: string) {
  const controlOrigin =
    typeof window !== "undefined" && window.location.origin
      ? window.location.origin
      : `https://${baseDomain}`;

  return [
    {
      id: "sso",
      title: "1. 从简账号轻 SSO 登录",
      badge: "OAuth 同源接入",
      copyLabel: "复制轻 SSO 接入代码",
      description:
        "访客点击登录即以 S256 PKCE 跳转从简授权页；仅识别身份用 scope=profile，需站内调用访客 AI 用 scope=profile%20ai（主站将显式弹窗确认额度授权）。",
      code: buildSsoSnippetCode(controlOrigin, slug),
    },
    {
      id: "ai",
      title: "2. 站内访客 AI 调用（支持流式 SSE）",
      badge: "/__oc_site_ai",
      copyLabel: "复制访客 AI 接入代码",
      description:
        "无需在前端暴露任何模型密钥，凭已登录访客 Token 即可直接调用平台 AI（或在 server/api.mjs 用 ctx.ai.chat）。",
      code: SITE_VISITOR_AI_SNIPPET_CODE,
    },
    {
      id: "event",
      title: "3. 站内事件埋点与主站引流归因",
      badge: "/__oc_event",
      copyLabel: "复制事件埋点代码",
      description:
        "上报自定义转化动作与入口标识（slot），自动汇总至「访问数据」页的事件统计与引流转化漏斗。",
      code: buildEventSnippetCode(baseDomain, slug),
    },
  ] as const;
}

type IntegrationSnippetItem = ReturnType<typeof buildIntegrationSnippets>[number];

function IntegrationSnippetCard({
  snippet,
  copied,
  onCopy,
}: {
  snippet: IntegrationSnippetItem;
  copied: boolean;
  onCopy: (id: string, code: string) => void;
}) {
  return (
    <section className="oc-code-shell">
      <div className="oc-code-shell-header flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-body font-semibold text-fg">{snippet.title}</h3>
          <Badge tone="accent" size="sm" className="font-mono">
            {snippet.badge}
          </Badge>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="rounded-full"
          aria-label={snippet.copyLabel}
          onClick={() => onCopy(snippet.id, snippet.code)}
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          {copied ? "已复制" : "复制代码"}
        </Button>
      </div>
      <div className="space-y-2.5 bg-surface p-3.5">
        <p className="text-caption text-muted">{snippet.description}</p>
        <pre className="overflow-x-auto rounded-lg bg-bg p-3 font-mono text-caption leading-relaxed text-fg">
          {snippet.code}
        </pre>
      </div>
    </section>
  );
}

type SiteIntegrationSnippetsDrawerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  baseDomain: string;
};

function SiteIntegrationSnippetsDrawer({
  open,
  onOpenChange,
  slug,
  baseDomain,
}: SiteIntegrationSnippetsDrawerProps) {
  const toast = useToast();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snippets = buildIntegrationSnippets(slug, baseDomain);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopySnippet = async (id: string, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedId(id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1600);
      toast("已复制接入代码片段", "success");
    } catch (err) {
      void err;
      toast("复制失败，请手动选中代码复制", "error");
    }
  };

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="right"
      closeButton
      closeLabel="关闭接入代码抽屉"
      srTitle="从简平台原生能力接入代码片段"
      className="w-full overflow-y-auto p-5 sm:w-[34rem] sm:max-w-[92vw]"
    >
      <div className="space-y-5 pr-6">
        <div>
          <h2 className="text-title font-semibold text-fg">平台能力一键接入指南</h2>
          <p className="mt-1 text-caption text-muted">
            当前网站 <span className="font-mono text-fg">{slug}.{baseDomain}</span>{" "}
            已原生挂载以下同源边缘端点，复制代码即可直接使用。
          </p>
        </div>

        {snippets.map((snippet) => (
          <IntegrationSnippetCard
            key={snippet.id}
            snippet={snippet}
            copied={copiedId === snippet.id}
            onCopy={(id, code) => void handleCopySnippet(id, code)}
          />
        ))}
      </div>
    </Sheet>
  );
}

export type SiteSeoIndexingRowProps = {
  auth: AuthSession;
  site: SiteItem;
  readOnly?: boolean;
  isOwner: boolean;
  onSiteUpdated: (site: SiteItem) => void;
};

export function SiteSeoIndexingRow({
  auth,
  site,
  readOnly = false,
  isOwner,
  onSiteUpdated,
}: SiteSeoIndexingRowProps) {
  const toast = useToast();
  const mountedRef = useRef(true);
  const siteGenRef = useRef(0);
  const [savingIndexing, setSavingIndexing] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset pending state when switching sites
  useEffect(() => {
    siteGenRef.current += 1;
    setSavingIndexing(false);
  }, [site.id, site.slug]);

  const isPublic = site.visibility === "public";
  const effectiveAllowIndexing = isPublic ? site.allowIndexing !== false : false;

  const handleToggleIndexing = async (nextChecked: boolean) => {
    if (readOnly || !isOwner || !isPublic || savingIndexing) return;
    const gen = siteGenRef.current;
    setSavingIndexing(true);
    try {
      const res = await sitesApi.updateSite(auth, site.slug, { allowIndexing: nextChecked });
      if (!mountedRef.current || gen !== siteGenRef.current) return;
      onSiteUpdated(res.site);
      toast(nextChecked ? "已开启搜索引擎收录" : "已关闭搜索引擎收录", "success");
    } catch (e) {
      if (!mountedRef.current || gen !== siteGenRef.current) return;
      toast(apiErrorMessage(e, "更新搜索引擎收录设置失败", "toast"), "error");
    } finally {
      if (mountedRef.current && gen === siteGenRef.current) {
        setSavingIndexing(false);
      }
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Search size={14} className="text-muted" aria-hidden="true" />
          <p className="text-body font-medium text-fg">允许搜索引擎收录</p>
          <Badge tone={effectiveAllowIndexing ? "success" : "neutral"} size="sm">
            {effectiveAllowIndexing ? "允许收录" : "不收录"}
          </Badge>
        </div>
        <p className="text-caption text-muted">
          {!isOwner
            ? isPublic
              ? "仅网站所有者可调整搜索引擎收录设置"
              : "网站未公开，已自动禁止搜索引擎收录 · 仅网站所有者可调整搜索引擎收录设置"
            : isPublic
              ? "开启后，其他人可以通过 Google、百度等搜索引擎找到你的网站"
              : "网站未公开，已自动禁止搜索引擎收录"}
        </p>
      </div>
      <Switch
        checked={effectiveAllowIndexing}
        disabled={readOnly || !isOwner || !isPublic || savingIndexing}
        aria-label="允许搜索引擎收录开关"
        onCheckedChange={(checked) => void handleToggleIndexing(checked)}
      />
    </div>
  );
}

export type SiteDeveloperIntegrationSectionProps = {
  auth: AuthSession;
  site: SiteItem;
  baseDomain: string;
  readOnly?: boolean;
  canEdit: boolean;
  onSiteUpdated: (site: SiteItem) => void;
  onAskAgent?: (prompt: string) => void;
};

export function SiteDeveloperIntegrationSection({
  auth,
  site,
  baseDomain,
  readOnly = false,
  canEdit,
  onSiteUpdated,
  onAskAgent,
}: SiteDeveloperIntegrationSectionProps) {
  const toast = useToast();
  const mountedRef = useRef(true);
  const siteGenRef = useRef(0);
  const [savingSpa, setSavingSpa] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [cliOpen, setCliOpen] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset drawer and pending state when switching sites
  useEffect(() => {
    siteGenRef.current += 1;
    setSavingSpa(false);
    setDrawerOpen(false);
    setCliOpen(false);
  }, [site.id, site.slug]);

  const sourceDir = typeof site.sourceDir === "string" ? site.sourceDir.trim() : "";
  const spaDisabled = readOnly || !canEdit || savingSpa;
  const pullCmd = `oc-site pull ${site.slug} ./${site.slug}`;
  const pushCmd = `oc-site publish ./${site.slug} --slug ${site.slug}`;

  async function toggleSpaMode(nextSpa: boolean) {
    if (spaDisabled || nextSpa === site.spaMode) return;
    const gen = siteGenRef.current;
    setSavingSpa(true);
    try {
      const res = await sitesApi.updateSite(auth, site.slug, { spaMode: nextSpa });
      if (!mountedRef.current || gen !== siteGenRef.current) return;
      onSiteUpdated(res.site);
      toast(nextSpa ? "已开启 SPA 单页路由回退" : "已关闭 SPA 单页路由回退", "success");
    } catch (e) {
      if (!mountedRef.current || gen !== siteGenRef.current) return;
      toast(apiErrorMessage(e, "更新 SPA 路由设置失败", "toast"), "error");
    } finally {
      if (mountedRef.current && gen === siteGenRef.current) {
        setSavingSpa(false);
      }
    }
  }

  async function copyCliCommand(cmd: string) {
    try {
      await navigator.clipboard.writeText(cmd);
      toast("已复制终端命令", "success");
    } catch {
      toast("复制失败，请手动选中复制", "error");
    }
  }

  return (
    <>
      <div className="space-y-4">
        <section className="oc-surface-card overflow-hidden rounded-2xl">
          <div className="border-b border-border/70 bg-bg/50 px-5 py-3">
            <h3 className="text-section font-semibold text-fg">开发与接入</h3>
          </div>
          <div className="divide-y divide-border/60 px-5">
            {onAskAgent && canEdit && !readOnly && (
              <div className="space-y-3 py-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Sparkles size={14} className="text-accent" aria-hidden="true" />
                    <p className="text-body font-medium text-fg">一键交给 AI 接入平台能力</p>
                  </div>
                  <p className="text-caption text-muted">
                    无需手动复制调试代码，直接让 AI 帮你完成接入并发布上线
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="rounded-full"
                    onClick={() =>
                      onAskAgent(buildSiteAgentPrompt(site, "add_visitor_sso", { baseDomain }))
                    }
                  >
                    <KeyRound size={13} aria-hidden="true" />
                    接入访客登录
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="rounded-full"
                    onClick={() =>
                      onAskAgent(buildSiteAgentPrompt(site, "add_visitor_ai", { baseDomain }))
                    }
                  >
                    <Bot size={13} aria-hidden="true" />
                    接入内置 AI
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="rounded-full"
                    onClick={() =>
                      onAskAgent(buildSiteAgentPrompt(site, "add_analytics", { baseDomain }))
                    }
                  >
                    <BarChart3 size={13} aria-hidden="true" />
                    接入事件统计
                  </Button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 py-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Route size={14} className="text-muted" aria-hidden="true" />
                  <p className="text-body font-medium text-fg">单页应用路由 (SPA)</p>
                </div>
                <p className="text-caption text-muted">
                  未匹配静态文件时回退到 index.html
                  {!canEdit ? "（仅所有者或可编辑成员可修改）" : ""}
                </p>
              </div>
              <Switch
                checked={site.spaMode}
                disabled={spaDisabled}
                aria-label="SPA 单页应用路由开关"
                onCheckedChange={(checked) => void toggleSpaMode(checked)}
              />
            </div>

            <div className="flex flex-col gap-2.5 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <FolderGit2 size={14} className="text-muted" aria-hidden="true" />
                  <p className="text-body font-medium text-fg">关联工程源码目录</p>
                </div>
                <p className="text-caption text-muted">
                  {sourceDir
                    ? "「点选修改」回跳对话时将直接进入该源码目录改码并重新构建，防止混淆产物覆盖源码"
                    : "尚未记录关联源码路径 — 由 AI 创建或发布项目后将自动记录"}
                </p>
              </div>
              <div className="shrink-0">
                {sourceDir ? (
                  <CopyChip value={sourceDir} />
                ) : (
                  <Badge tone="neutral" size="sm">
                    未绑定源码目录
                  </Badge>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 py-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Code2 size={14} className="text-muted" aria-hidden="true" />
                  <p className="text-body font-medium text-fg">手动接入代码片段</p>
                </div>
                <p className="text-caption text-muted">
                  查看并复制轻 SSO 登录、免密钥访客 AI 对话与站内事件埋点代码
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={() => setDrawerOpen(true)}
              >
                <Code2 size={14} aria-hidden="true" />
                接入代码片段
              </Button>
            </div>
          </div>
        </section>

        {canEdit && (
          <section className="oc-surface-card overflow-hidden rounded-2xl">
            <button
              type="button"
              aria-expanded={cliOpen}
              onClick={() => setCliOpen((cur) => !cur)}
              className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-hover/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <Terminal size={15} className="shrink-0 text-muted" aria-hidden="true" />
                <div className="min-w-0">
                  <span className="text-body font-medium text-fg">开发者终端命令</span>
                  <span className="ml-2 hidden text-caption text-faint sm:inline">
                    拉取或发布网站源码（CLI）
                  </span>
                </div>
              </div>
              <ChevronDown
                size={15}
                aria-hidden="true"
                className={cn(
                  "shrink-0 text-muted transition-transform duration-150",
                  cliOpen && "rotate-180",
                )}
              />
            </button>

            {cliOpen && (
              <div className="space-y-2.5 border-t border-border/60 bg-bg/40 px-5 py-4">
                <p className="text-caption text-muted">
                  如需在本地或容器终端手动拉取与发布网站，可使用以下命令：
                </p>
                <div className="space-y-2 font-mono text-caption text-fg">
                  <div className="oc-surface-recessed flex items-center justify-between gap-2 rounded-lg px-3 py-2">
                    <span className="truncate">{pullCmd}</span>
                    <IconButton
                      variant="ghost"
                      size="sm"
                      aria-label="复制拉取命令"
                      onClick={() => void copyCliCommand(pullCmd)}
                    >
                      <Copy size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                  <div className="oc-surface-recessed flex items-center justify-between gap-2 rounded-lg px-3 py-2">
                    <span className="truncate">{pushCmd}</span>
                    <IconButton
                      variant="ghost"
                      size="sm"
                      aria-label="复制发布命令"
                      onClick={() => void copyCliCommand(pushCmd)}
                    >
                      <Copy size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>
              </div>
            )}
          </section>
        )}
      </div>

      <SiteIntegrationSnippetsDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        slug={site.slug}
        baseDomain={baseDomain}
      />
    </>
  );
}

type SiteRenameModalProps = {
  siteSlug: string;
  baseDomain: string;
  open: boolean;
  onClose: () => void;
  slugDraft: string;
  onSlugDraftChange: (v: string) => void;
  renaming: boolean;
  renameErr: string | null;
  onSubmit: (e: FormEvent) => void;
};

function SiteRenameModal({
  siteSlug,
  baseDomain,
  open,
  onClose,
  slugDraft,
  onSlugDraftChange,
  renaming,
  renameErr,
  onSubmit,
}: SiteRenameModalProps) {
  const previewSlug = slugDraft.trim().toLowerCase() || siteSlug;
  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title="修改专属网址"
      size="sm"
    >
      <form onSubmit={onSubmit} className="space-y-4">
        {renameErr && <Alert tone="danger">{renameErr}</Alert>}
        <Field
          label="新的子域名前缀"
          hint={`完整访问地址：https://${previewSlug}.${baseDomain}。修改后原数据与配置都会自动保留。`}
        >
          <Input
            value={slugDraft}
            onChange={(e) => onSlugDraftChange(e.target.value)}
            placeholder="my-awesome-site"
            className="font-mono"
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={renaming || !slugDraft.trim()}>
            {renaming ? "修改中…" : "确认修改"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

type SiteCustomDomainModalProps = {
  hasCustomDomain: boolean;
  primaryHost: string;
  open: boolean;
  onClose: () => void;
  domainDraft: string;
  onDomainDraftChange: (v: string) => void;
  savingDomain: boolean;
  domainErr: string | null;
  onSaveCustomDomain: (val: string | null) => void;
};

function SiteCustomDomainModal({
  hasCustomDomain,
  primaryHost,
  open,
  onClose,
  domainDraft,
  onDomainDraftChange,
  savingDomain,
  domainErr,
  onSaveCustomDomain,
}: SiteCustomDomainModalProps) {
  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title="独立域名"
      size="sm"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSaveCustomDomain(domainDraft.trim() || null);
        }}
        className="space-y-4"
      >
        {domainErr && <Alert tone="danger">{domainErr}</Alert>}
        <Field
          label="域名"
          hint={`保存后请按页面引导添加验证记录，并将 CNAME 指向 ${primaryHost}。`}
        >
          <Input
            value={domainDraft}
            onChange={(e) => onDomainDraftChange(e.target.value)}
            placeholder="app.example.com"
            className="font-mono"
          />
        </Field>
        <div className="flex flex-wrap items-center justify-between gap-2">
          {hasCustomDomain ? (
            <Button
              type="button"
              variant="ghost"
              disabled={savingDomain}
              onClick={() => onSaveCustomDomain(null)}
              className="text-danger"
            >
              移除绑定
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={savingDomain}>
              {savingDomain ? "保存中…" : "保存"}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

type SiteDeleteConfirmModalProps = {
  auth: AuthSession;
  site: SiteItem;
  primaryHost: string;
  open: boolean;
  onClose: () => void;
  confirmSlug: string;
  onConfirmSlugChange: (v: string) => void;
  deleting: boolean;
  deleteErr: string | null;
  onSubmitDelete: (e: FormEvent) => void;
};

function SiteDeleteConfirmModal({
  auth,
  site,
  primaryHost,
  open,
  onClose,
  confirmSlug,
  onConfirmSlugChange,
  deleting,
  deleteErr,
  onSubmitDelete,
}: SiteDeleteConfirmModalProps) {
  const toast = useToast();
  const [downloadingBackup, setDownloadingBackup] = useState(false);
  const slugRef = useRef(site.slug);
  slugRef.current = site.slug;

  useEffect(() => {
    if (!open) setDownloadingBackup(false);
  }, [open]);

  const slugMatched = confirmSlug.trim() === site.slug;

  const handleDownloadBackup = async () => {
    if (deleting || downloadingBackup) return;
    const reqSlug = site.slug;
    setDownloadingBackup(true);
    try {
      const blob = await sitesApi.downloadSiteDbBackup(auth, reqSlug);
      if (slugRef.current !== reqSlug) return;
      const filename = `${reqSlug}-backup.sqlite`;
      triggerBrowserDownload(blob, filename);
      toast(`已下载数据备份 ${filename}`, "success");
    } catch (e) {
      if (slugRef.current === reqSlug) {
        toast(apiErrorMessage(e, "下载数据备份失败", "toast"), "error");
      }
    } finally {
      if (slugRef.current === reqSlug) setDownloadingBackup(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && !deleting && onClose()}
      title={`永久删除网站「${site.title}」`}
      size="sm"
    >
      <form onSubmit={onSubmitDelete} className="space-y-4">
        {deleteErr && <Alert tone="danger">{deleteErr}</Alert>}

        <Alert tone="danger">
          删除后网址 <span className="font-mono font-medium">{primaryHost}</span>{" "}
          将立即失效，网站内容、独立域名、定时任务与已保存数据将一并永久清空且无法恢复。
        </Alert>

        {site.hasServerApi && (
          <div className="oc-callout oc-callout-warning space-y-2.5 rounded-xl p-3.5 text-caption">
            <p className="font-medium text-fg">业务数据清空提醒</p>
            <p className="text-muted">
              该网站启用了服务端接口与业务数据库，永久删除将不可逆清空所有访客表单、预约与业务记录。建议删除前先下载备份。
            </p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="rounded-full"
              disabled={deleting || downloadingBackup}
              onClick={() => void handleDownloadBackup()}
            >
              <Download size={14} aria-hidden="true" />
              {downloadingBackup ? "正在打包备份…" : "先下载数据备份（.sqlite）"}
            </Button>
          </div>
        )}

        <Field
          label={`请输入网站标识「${site.slug}」以确认永久删除`}
          hint="输入完全一致后方可激活红色永久删除按钮。"
        >
          <Input
            aria-label="确认网站标识"
            value={confirmSlug}
            onChange={(e) => onConfirmSlugChange(e.target.value)}
            placeholder={site.slug}
            autoComplete="off"
            disabled={deleting}
            className="font-mono"
          />
        </Field>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={deleting} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="danger" disabled={deleting || !slugMatched}>
            {deleting ? "删除中…" : "确认永久删除"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

type SiteSettingsDialogsProps = {
  auth: AuthSession;
  site: SiteItem;
  primaryHost: string;
  baseDomain: string;
  renameOpen: boolean;
  onCloseRename: () => void;
  slugDraft: string;
  onSlugDraftChange: (v: string) => void;
  renaming: boolean;
  renameErr: string | null;
  onSubmitRename: (e: FormEvent) => void;
  domainOpen: boolean;
  onCloseDomain: () => void;
  domainDraft: string;
  onDomainDraftChange: (v: string) => void;
  savingDomain: boolean;
  domainErr: string | null;
  onSaveCustomDomain: (val: string | null) => void;
  deleteOpen: boolean;
  onCloseDelete: () => void;
  deleteConfirmSlug: string;
  onDeleteConfirmSlugChange: (v: string) => void;
  deletingSite: boolean;
  deleteErr: string | null;
  onSubmitDelete: (e: FormEvent) => void;
};

export function SiteSettingsDialogs(props: SiteSettingsDialogsProps) {
  return (
    <>
      <SiteRenameModal
        siteSlug={props.site.slug}
        baseDomain={props.baseDomain}
        open={props.renameOpen}
        onClose={props.onCloseRename}
        slugDraft={props.slugDraft}
        onSlugDraftChange={props.onSlugDraftChange}
        renaming={props.renaming}
        renameErr={props.renameErr}
        onSubmit={props.onSubmitRename}
      />
      <SiteCustomDomainModal
        hasCustomDomain={Boolean(props.site.customDomain)}
        primaryHost={props.primaryHost}
        open={props.domainOpen}
        onClose={props.onCloseDomain}
        domainDraft={props.domainDraft}
        onDomainDraftChange={props.onDomainDraftChange}
        savingDomain={props.savingDomain}
        domainErr={props.domainErr}
        onSaveCustomDomain={props.onSaveCustomDomain}
      />
      <SiteDeleteConfirmModal
        auth={props.auth}
        site={props.site}
        primaryHost={props.primaryHost}
        open={props.deleteOpen}
        onClose={props.onCloseDelete}
        confirmSlug={props.deleteConfirmSlug}
        onConfirmSlugChange={props.onDeleteConfirmSlugChange}
        deleting={props.deletingSite}
        deleteErr={props.deleteErr}
        onSubmitDelete={props.onSubmitDelete}
      />
    </>
  );
}
