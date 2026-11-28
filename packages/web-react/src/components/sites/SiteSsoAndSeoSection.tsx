import {
  Check,
  Code2,
  Copy,
  FolderGit2,
  Search,
  Sparkles,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { type SiteItem, sitesApi } from "../../lib/sitesApi";
import type { AuthSession, UserSiteVisibility } from "../../lib/types";
import {
  Alert,
  Badge,
  Button,
  CopyChip,
  Field,
  Input,
  Modal,
  Select,
  Sheet,
  Switch,
  useToast,
} from "../ui";

const VISIBILITY_OPTIONS: { value: UserSiteVisibility; label: string }[] = [
  { value: "public", label: "所有人可访问" },
  { value: "password", label: "仅口令保护访问" },
  { value: "disabled", label: "暂停访问（下线）" },
];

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
export async function loginWithOpenClaude(scope = "profile") {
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
        "上报自定义转化动作与广告槽位（slot），自动汇总至「分析」页的事件排行与引流转化漏斗。",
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
  const snippets = buildIntegrationSnippets(slug, baseDomain);

  const handleCopySnippet = async (id: string, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedId(id);
      setTimeout(() => {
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
            当前站点 <span className="font-mono text-fg">{slug}.{baseDomain}</span>{" "}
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

type SiteSeoIndexingRowProps = {
  isPublic: boolean;
  effectiveAllowIndexing: boolean;
  disabled: boolean;
  onToggle: (checked: boolean) => void;
};

function SiteSeoIndexingRow({
  isPublic,
  effectiveAllowIndexing,
  disabled,
  onToggle,
}: SiteSeoIndexingRowProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Search size={14} className="text-muted" aria-hidden="true" />
          <p className="text-body font-medium text-fg">搜索引擎收录（robots.txt）</p>
          <Badge tone={effectiveAllowIndexing ? "success" : "neutral"} size="sm">
            {effectiveAllowIndexing ? "允许索引" : "禁止索引 (noindex)"}
          </Badge>
        </div>
        <p className="text-caption text-muted">
          {isPublic
            ? "未内置自定义 robots.txt 时自动生成收录规则，关闭后附加 X-Robots-Tag: noindex, nofollow"
            : "当前站点非公开访问，平台已强制关闭搜索引擎索引以保护私密内容"}
        </p>
      </div>
      <Switch
        checked={effectiveAllowIndexing}
        disabled={disabled}
        aria-label="搜索引擎收录（robots.txt）开关"
        onCheckedChange={onToggle}
      />
    </div>
  );
}

function SiteSourceDirAndCapabilitiesRows({
  sourceDir,
  onOpenDrawer,
}: {
  sourceDir: string;
  onOpenDrawer: () => void;
}) {
  return (
    <>
      <div className="flex flex-col gap-2.5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <FolderGit2 size={14} className="text-muted" aria-hidden="true" />
            <p className="text-body font-medium text-fg">关联工程源码目录</p>
          </div>
          <p className="text-caption text-muted">
            {sourceDir
              ? "「实时编辑」回跳对话时将直接进入该源码目录改码并重新构建，防止混淆产物覆盖源码"
              : "尚未记录关联源码路径 — 在容器项目目录执行 oc-site publish 后将自动记录"}
          </p>
        </div>
        <div className="shrink-0">
          {sourceDir ? <CopyChip value={sourceDir} /> : <Badge tone="neutral" size="sm">未绑定源码目录</Badge>}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 py-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Sparkles size={14} className="text-accent" aria-hidden="true" />
            <p className="text-body font-medium text-fg">轻 SSO 登录 · 站内访客 AI · 事件埋点接入</p>
          </div>
          <p className="text-caption text-muted">
            一键复制同源 OAuth 登录、免密钥访客 AI 对话与 /__oc_event 埋点代码片段
          </p>
        </div>
        <Button type="button" variant="secondary" size="sm" className="rounded-full" onClick={onOpenDrawer}>
          <Code2 size={14} aria-hidden="true" />
          接入代码片段
        </Button>
      </div>
    </>
  );
}

type SiteSsoAndSeoSectionProps = {
  auth: AuthSession;
  site: SiteItem;
  baseDomain: string;
  readOnly?: boolean;
  canEditBasic: boolean;
  onSiteUpdated: (site: SiteItem) => void;
};

export function SiteSsoAndSeoSection({
  auth,
  site,
  baseDomain,
  readOnly = false,
  canEditBasic,
  onSiteUpdated,
}: SiteSsoAndSeoSectionProps) {
  const toast = useToast();
  const [savingIndexing, setSavingIndexing] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const isPublic = site.visibility === "public";
  const effectiveAllowIndexing = isPublic ? site.allowIndexing !== false : false;
  const sourceDir = typeof site.sourceDir === "string" ? site.sourceDir.trim() : "";

  const handleToggleIndexing = async (nextChecked: boolean) => {
    if (readOnly || !canEditBasic || !isPublic || savingIndexing) return;
    setSavingIndexing(true);
    try {
      const res = await sitesApi.updateSite(auth, site.slug, { allowIndexing: nextChecked });
      onSiteUpdated(res.site);
      toast(
        nextChecked
          ? "已允许搜索引擎收录（robots.txt Allow: /）"
          : "已禁止搜索引擎收录（noindex, nofollow）",
        "success",
      );
    } catch (e) {
      toast(apiErrorMessage(e, "更新搜索引擎收录设置失败"), "error");
    } finally {
      setSavingIndexing(false);
    }
  };

  return (
    <>
      <section className="oc-surface-card overflow-hidden rounded-2xl">
        <div className="border-b border-border/70 bg-bg/50 px-5 py-3">
          <h3 className="text-section font-semibold text-fg">SEO、源码目录与平台能力</h3>
        </div>
        <div className="divide-y divide-border/60 px-5">
          <SiteSeoIndexingRow
            isPublic={isPublic}
            effectiveAllowIndexing={effectiveAllowIndexing}
            disabled={readOnly || !canEditBasic || !isPublic || savingIndexing}
            onToggle={(checked) => void handleToggleIndexing(checked)}
          />
          <SiteSourceDirAndCapabilitiesRows
            sourceDir={sourceDir}
            onOpenDrawer={() => setDrawerOpen(true)}
          />
        </div>
      </section>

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
      title="更改站点 URL"
      size="sm"
    >
      <form onSubmit={onSubmit} className="space-y-4">
        {renameErr && <Alert tone="danger">{renameErr}</Alert>}
        <Field
          label="新的子域名前缀"
          hint={`完整访问地址：https://${previewSlug}.${baseDomain}。重命名会同步保留 SQLite 数据和环境变量。`}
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
            {renaming ? "更改中…" : "确认更改"}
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
      title="自定义域名"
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
          hint={`请在你的域名 DNS 服务商中添加一条 CNAME 记录指向 ${primaryHost}。`}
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

type SiteSharingModalProps = {
  currentVisibility: UserSiteVisibility;
  open: boolean;
  onClose: () => void;
  shareVisibility: UserSiteVisibility;
  onShareVisibilityChange: (v: UserSiteVisibility) => void;
  sharePassword: string;
  onSharePasswordChange: (v: string) => void;
  shareSpaMode: boolean;
  onShareSpaModeChange: (v: boolean) => void;
  savingShare: boolean;
  shareErr: string | null;
  onSubmitShare: (e: FormEvent) => void;
};

function SiteSharingModal({
  currentVisibility,
  open,
  onClose,
  shareVisibility,
  onShareVisibilityChange,
  sharePassword,
  onSharePasswordChange,
  shareSpaMode,
  onShareSpaModeChange,
  savingShare,
  shareErr,
  onSubmitShare,
}: SiteSharingModalProps) {
  const hadPassword = currentVisibility === "password";
  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title="共享设置"
      size="sm"
    >
      <form onSubmit={onSubmitShare} className="space-y-4">
        {shareErr && <Alert tone="danger">{shareErr}</Alert>}
        <Field label="访问权限">
          <Select
            value={shareVisibility}
            onValueChange={(v) => onShareVisibilityChange(v as UserSiteVisibility)}
            options={VISIBILITY_OPTIONS}
          />
        </Field>
        {shareVisibility === "password" && (
          <Field
            label="访问口令（4–128 位）"
            hint={hadPassword ? "留空则保留当前访问口令" : undefined}
          >
            <Input
              type="password"
              value={sharePassword}
              onChange={(e) => onSharePasswordChange(e.target.value)}
              placeholder={hadPassword ? "留空保持原口令不变" : "输入 4–128 位访问口令"}
            />
          </Field>
        )}
        <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
          <div>
            <p className="text-body font-medium text-fg">SPA 单页应用路由</p>
            <p className="text-caption text-muted">未匹配静态文件时回退到 index.html</p>
          </div>
          <Switch
            checked={shareSpaMode}
            onCheckedChange={onShareSpaModeChange}
            aria-label="启用 SPA 单页应用路由"
          />
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={savingShare}>
            {savingShare ? "保存中…" : "保存"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

type SiteSettingsDialogsProps = {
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
  shareOpen: boolean;
  onCloseShare: () => void;
  shareVisibility: UserSiteVisibility;
  onShareVisibilityChange: (v: UserSiteVisibility) => void;
  sharePassword: string;
  onSharePasswordChange: (v: string) => void;
  shareSpaMode: boolean;
  onShareSpaModeChange: (v: boolean) => void;
  savingShare: boolean;
  shareErr: string | null;
  onSubmitShare: (e: FormEvent) => void;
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
      <SiteSharingModal
        currentVisibility={props.site.visibility}
        open={props.shareOpen}
        onClose={props.onCloseShare}
        shareVisibility={props.shareVisibility}
        onShareVisibilityChange={props.onShareVisibilityChange}
        sharePassword={props.sharePassword}
        onSharePasswordChange={props.onSharePasswordChange}
        shareSpaMode={props.shareSpaMode}
        onShareSpaModeChange={props.onShareSpaModeChange}
        savingShare={props.savingShare}
        shareErr={props.shareErr}
        onSubmitShare={props.onSubmitShare}
      />
    </>
  );
}
