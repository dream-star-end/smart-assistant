import { loadPluginManagement } from '../../lib/pluginManagementLoader'
import { ArrowUpRight, Check, Plug, Plus, SearchX, Store } from 'lucide-react'
import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { type ConnectorConnection, type ConnectorProvider, type ConnectorsResponse, type DeclarativeCatalogEntry, type DeclarativeConnection, type DeclarativeManagementConnector, type LocalPlugin, type RuntimePluginAccount, type RuntimePluginCatalogEntry, connectorCapabilityLabel, declarativeCapabilityLabel, disabledPluginsOf, enabledPluginsOf, isPublicAuthMode } from '../../lib/connectors'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { Alert, Button, EmptyState, ListSkeleton, PanelHeader, StatusDot, useConfirm, useToast } from '../ui'
import { managedPluginProvider } from '../../lib/managedPluginProviders'
import { buildPluginDirectory, pluginAccountState, type UnifiedProvider, unifyProviders } from '../../lib/pluginDirectory'
import { BindDialog, DeclarativeBindDialog } from './plugins/BindDialogs'
import { ManagedBrowserSetupDialog } from './plugins/ManagedBrowserSetupDialog'
import { LiteratureSetupDialog } from './plugins/LiteratureSetupDialog'
import { ProviderCard } from './plugins/ProviderCard'
import { DisabledNote, LocalPluginDetail, PluginDetailBar, PluginRow, type PluginRowModel } from './plugins/PluginList'
import { RuntimePluginCard } from './plugins/RuntimePluginCard'
import { RemoteMcpSection } from './plugins/RemoteMcpSection'
import { type CardNotice, type UnifiedConnection, errText } from './plugins/shared'

const PLUGIN_CATEGORY_HUE: Record<string, string> = {
  'office-docs': 'var(--iui-c5)',
  'data-analysis': 'var(--iui-c2)',
  'coding-dev': 'var(--iui-c6)',
  'research-academic': 'var(--iui-c1)',
  'design-creative': 'var(--iui-c4)',
  'finance-business': 'var(--iui-c3)',
  'skill-pack': 'var(--iui-c2)',
}

const BUILTIN_PLUGIN_CATEGORY: Record<string, string> = {
  github: 'coding-dev',
  notion: 'office-docs',
  feishu: 'office-docs',
  webdav: 'office-docs',
}

function WorkspacePluginMark({
  name,
  category,
  className,
}: {
  name: string
  category?: string | null
  className?: string
}) {
  const hue = category ? PLUGIN_CATEGORY_HUE[category] : undefined
  const glyph = (Array.from(name.trim())[0] ?? '?').toUpperCase()
  return (
    <span
      aria-hidden="true"
      data-category={category ?? undefined}
      style={hue ? ({ '--mark-hue': hue } as CSSProperties) : undefined}
      className={cn(
        'oc-icon-badge size-10 select-none rounded-lg text-section font-semibold tracking-tight',
        hue &&
          'bg-[linear-gradient(180deg,color-mix(in_srgb,var(--mark-hue)_19%,var(--surface))_0%,color-mix(in_srgb,var(--mark-hue)_9%,var(--surface))_100%)] text-[color:color-mix(in_srgb,var(--mark-hue)_76%,var(--fg))] ring-1 ring-inset ring-[color:color-mix(in_srgb,var(--mark-hue)_26%,transparent)]',
        className,
      )}
    >
      {glyph}
    </span>
  )
}

type WorkspacePluginCategory = '内容与社媒' | '办公与协作' | '开发与工具' | '学术与数据' | '本机能力'

const PLUGIN_CATEGORY_ORDER: WorkspacePluginCategory[] = [
  '办公与协作',
  '内容与社媒',
  '开发与工具',
  '学术与数据',
  '本机能力',
]

function resolvePluginCategory(item: {
  key: string
  label: string
  description: string
  runtime: 'api' | 'browser' | 'cli'
  rawCategory?: string
}): WorkspacePluginCategory | null {
  const hay = `${item.key} ${item.label} ${item.description} ${item.rawCategory ?? ''}`.toLowerCase()
  if (/(?:weibo|zhihu|bili|douyin|knowledge-planet|twitter|instagram|xiaohongshu|微博|知乎|抖音|知识星球|社媒|内容)/.test(hay)) {
    return '内容与社媒'
  }
  if (/(?:literature|research-academic|data-analysis|finance-business|文献|论文|学术|行情|同花顺|金融|数据)/.test(hay)) {
    return '学术与数据'
  }
  if (/(?:github|linear|jira|gitlab|coding-dev|mcp|仓库|代码|开发|工单)/.test(hay)) {
    return '开发与工具'
  }
  if (/(?:feishu|notion|imap|mail|email|gmail|outlook|webdav|slack|calendar|office-docs|飞书|邮箱|网盘|笔记|文档|办公|日历)/.test(hay)) {
    return '办公与协作'
  }
  if (item.runtime === 'cli') return '本机能力'
  return null
}

/** Plugin settings consume one loader; adapters remain responsible for credential-specific setup. */
export function ConnectorsTab({
  auth,
  layout = 'panel',
  onOpenMarketplace,
  autoAuthorizePluginSlug,
  onAutoAuthorizeConsumed,
  onAskInChat,
  externalSearch,
  onExternalSearchChange,
  connectedOnly = false,
  onResetExternalFilters,
  remoteMcpCreateOpen,
  onRemoteMcpCreateOpenChange,
  openApiImportOpen,
  onOpenApiImportOpenChange,
}: {
  auth: AuthSession;
  /** panel = 管理中心/设置中心传统列表态；workspace = Manus 2.0 全屏工作区宽画布态 */
  layout?: 'panel' | 'workspace';
  onOpenMarketplace?: () => void;
  autoAuthorizePluginSlug?: string | null;
  onAutoAuthorizeConsumed?: () => void;
  /** 在新对话里预填一句话（本机插件详情页「可以这样用」「在对话中登录」）。 */
  onAskInChat?: (text: string) => void;
  /** workspace 态受控搜索词（由顶栏搜索框驱动） */
  externalSearch?: string;
  onExternalSearchChange?: (q: string) => void;
  /** workspace 态仅查看已连接/已就绪插件（由顶栏「已连接」按钮控制） */
  connectedOnly?: boolean;
  onResetExternalFilters?: () => void;
  remoteMcpCreateOpen?: boolean;
  onRemoteMcpCreateOpenChange?: (open: boolean) => void;
  openApiImportOpen?: boolean;
  onOpenApiImportOpenChange?: (open: boolean) => void;
}) {
  const isWorkspace = layout === 'workspace'
  const [workspaceFilterId, setWorkspaceFilterId] = useState<string>('all')
  const [data, setData] = useState<ConnectorsResponse | null>(null)
  const [declConnections, setDeclConnections] = useState<DeclarativeConnection[]>([])
  const [management, setManagement] = useState<DeclarativeManagementConnector[]>([])
  const [runtimeCatalog, setRuntimeCatalog] = useState<RuntimePluginCatalogEntry[]>([])
  const [runtimeAccounts, setRuntimeAccounts] = useState<RuntimePluginAccount[]>([])
  const [loading, setLoading] = useState(true)
  /** 顶部 Alert 只承载「整表读不到」这一类全局态；其余反馈就地渲染在卡片内。 */
  const [err, setErr] = useState<string | null>(null)
  /** 增量目录（声明式 / 运行时 Plugin）降级为空 —— 列表不完整这件事必须对用户可见（M-20）。 */
  const [degraded, setDegraded] = useState(false)
  const [preferencesKnown, setPreferencesKnown] = useState(false)
  const [cardNotice, setCardNotice] = useState<CardNotice | null>(null)
  /** 打开 v1 绑定弹层的 provider（github 不走弹层，直接跳 OAuth）。 */
  const [bindFor, setBindFor] = useState<ConnectorProvider | null>(null);
  /** 打开声明式绑定弹层的 catalog 条目。 */
  const [bindDeclFor, setBindDeclFor] = useState<DeclarativeCatalogEntry | null>(null)
  const [setupRuntimeFor, setSetupRuntimeFor] = useState<RuntimePluginCatalogEntry | null>(null)
  const [setupRuntimeAccountId, setSetupRuntimeAccountId] = useState<string | null>(null)
  /** 本机插件（随平台基线下发，如同花顺行情）。读失败降级为空，不影响其余插件。 */
  const [localPlugins, setLocalPlugins] = useState<LocalPlugin[]>([])
  /** 已停用的插件（偏好 disabled_plugins）；开关乐观更新，失败回滚。 */
  const [storedDisabled, setStoredDisabled] = useState<ReadonlySet<string>>(new Set())
  /** 用户打开过的默认关闭插件（偏好 enabled_plugins，OCV5-388）。 */
  const [optedIn, setOptedIn] = useState<ReadonlySet<string>>(new Set())
  /** 显示用：偏好里停用的 + 默认关闭且没打开过的。默认关闭不写进 disabled_plugins。 */
  const disabled = useMemo(() => {
    const out = new Set(storedDisabled)
    for (const p of localPlugins) if (p.defaultEnabled === false && !optedIn.has(p.name)) out.add(p.name)
    return out
  }, [storedDisabled, optedIn, localPlugins])
  const [toggling, setToggling] = useState<string | null>(null)
  /** 当前打开的插件详情（null = 一级列表）。OCV5-383：一级只留启用开关，设置都在详情里。 */
  const [selected, setSelected] = useState<string | null>(null)
  const [confirm, confirmEl] = useConfirm()
  const toast = useToast()
  const noticeFor = useCallback(
    (slug: string) => (cardNotice?.slug === slug ? cardNotice : null),
    [cardNotice],
  )
  const dismissNotice = useCallback(() => setCardNotice(null), [])

  const reload = useCallback(() => {
    let alive = true;
    setErr(null);
    setDegraded(false)
    setPreferencesKnown(false)
    loadPluginManagement(api, auth)
      .then((result) => {
        if (!alive) return
        setLocalPlugins(result.local)
        setStoredDisabled(new Set(disabledPluginsOf(result.preferences)))
        setOptedIn(new Set(enabledPluginsOf(result.preferences)))
        setPreferencesKnown(result.preferencesKnown)
        setDegraded(result.degraded)
        setData(result.v1)
        setManagement(result.declarative.connectors)
        setDeclConnections(result.declarative.connections)
        setRuntimeCatalog(result.runtime.catalog)
        setRuntimeAccounts(result.runtime.accounts)
      })
      .catch((e) => {
        // 所有插件来源都失败时才显示整页错误。
        if (alive) setErr(errText(e, "暂时读不到你的插件，请稍后重试。"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth]);

  /** 目录或偏好读失败时的重试。 */
  const retry = useCallback(() => {
    setLoading(true)
    reload()
  }, [reload])

  useEffect(() => reload(), [reload]);

  /** slug 去重、声明式优先，合并成统一卡片列表（声明式在前，各自保持插入序，渲染稳定）。 */
  const unified = useMemo<UnifiedProvider[]>(
    () => unifyProviders(data?.providers ?? [], management),
    [data, management],
  );

  /** v1 provider id → 已绑连接；即使同 slug 有声明式目录项也保留，避免连接被隐藏。 */
  const v1ConnsBySlug = useMemo(() => {
    const m = new Map<string, UnifiedConnection[]>();
    for (const c of data?.connections ?? []) {
      const list = m.get(c.provider) ?? [];
      list.push({ ...c, system: "v1" });
      m.set(c.provider, list);
    }
    return m;
  }, [data]);

  /** 声明式 slug → 已绑连接（无 status，映射为 active 形状喂给 ConnectionRow）。 */
  const declConnsBySlug = useMemo(() => {
    const m = new Map<string, UnifiedConnection[]>();
    for (const c of declConnections) {
      const list = m.get(c.slug) ?? [];
      list.push({
        id: c.id,
        provider: c.slug,
        displayName: c.displayName,
        accountHint: c.accountHint ?? "",
        status: "active",
        lastErrorCode: null,
        createdAt: c.createdAt,
        system: "declarative",
      });
      m.set(c.slug, list);
    }
    return m;
  }, [declConnections]);

  const startBind = useCallback(
    (u: UnifiedProvider) => {
      if (u.slug === 'github' && data?.providers.some((p) => p.id === 'github')) {
        api.startGithubOAuth(auth)
          .then((r) => { window.location.href = r.authorizeUrl })
          .catch((e) => setCardNotice({ slug: u.slug, tone: 'danger', text: errText(e, '发起 GitHub 授权失败') }))
        return
      }
      if (u.system === 'declarative') {
        if (u.management.canBind && u.decl) setBindDeclFor(u.decl)
        return
      }
      const p = u.v1
      setBindFor(p);
    },
    [auth, data],
  );

  useEffect(() => {
    if (loading || !autoAuthorizePluginSlug) return
    // 定位到的插件直接打开它的详情页（提示 / 绑定弹层都在详情里）。
    setSelected(autoAuthorizePluginSlug)
    if (localPlugins.some((p) => p.name === autoAuthorizePluginSlug)) {
      onAutoAuthorizeConsumed?.()
      return
    }
    const plugin = runtimeCatalog.find((item) => item.slug === autoAuthorizePluginSlug)
    const account = runtimeAccounts.find(
      (item) => item.provider === autoAuthorizePluginSlug && item.executable,
    )
    const staleAccount = runtimeAccounts.find(
      (item) => item.provider === autoAuthorizePluginSlug && !item.executable,
    )
    onAutoAuthorizeConsumed?.()
    setCardNotice(null)
    setErr(null)
    // API 插件（v1 / 声明式）也能被定位（OCV5-379）：AI 市场里点内置插件、已安装页「去绑定」都走这里。
    // 改造前这里只认浏览器插件，API 插件会落到下面「尚未安装到当前版本」的误报。
    const providerCard = plugin ? undefined : unified.find((u) => u.slug === autoAuthorizePluginSlug)
    if (providerCard) {
      const count =
        (v1ConnsBySlug.get(providerCard.slug)?.length ?? 0) +
        (providerCard.system === 'declarative'
          ? (declConnsBySlug.get(providerCard.slug)?.length ?? 0)
          : 0)
      if (count > 0) {
        const isPublic =
          providerCard.system === 'declarative' &&
          isPublicAuthMode(providerCard.management.contract?.authMode)
        setCardNotice({
          slug: providerCard.slug,
          tone: 'success',
          text: isPublic
            ? `${providerCard.label}已启用，可以直接让助手使用。`
            : `${providerCard.label}已连接 ${count} 个账号；需要再绑一个时点「绑定」。`,
        })
        return
      }
      const bindable = providerCard.slug !== 'github' && (
        providerCard.system === 'v1'
          ? // GitHub v1 绑定是整页跳转 OAuth —— 不在用户没点「绑定」时自动离开页面。
            providerCard.slug !== 'github'
          : providerCard.management.canBind && !!providerCard.decl)
      if (bindable) {
        startBind(providerCard)
        return
      }
      setCardNotice({
        slug: providerCard.slug,
        tone: providerCard.slug === 'github' || providerCard.system === 'v1' ? 'success' : 'warning',
        text:
          providerCard.slug === 'github' || providerCard.system === 'v1'
            ? `点「绑定」即可连接${providerCard.label}账号。`
            : `${providerCard.label}当前不可用，请稍后重试。`,
      })
      return
    }
    if (account) {
      setCardNotice({
        slug: autoAuthorizePluginSlug,
        tone: 'success',
        text: plugin?.slug === 'literature-db' ? '文献数据库账号已连接。' : `${plugin?.label ?? '插件'}账号已授权，无需重复扫码。`,
      })
      return
    }
    if (staleAccount) {
      // 失效不再让用户先走一遍破坏性解绑：账号行内就有「重新扫码授权」，这里只做定位指引。
      setCardNotice({
        slug: autoAuthorizePluginSlug,
        tone: 'warning',
        text: plugin?.slug === 'literature-db' ? (pluginAccountState(staleAccount, plugin).needsReauth ? '文献数据库登录已失效，请点击账号行上的「重新登录」。' : '文献数据库登录已保存，检索暂未启用。') : `${plugin?.label ?? '插件'}账号的登录已失效，点击账号行上的「重新扫码授权」即可恢复。`,
      })
      return
    }
    if (plugin?.installedCurrent && plugin.available) {
      setSetupRuntimeAccountId(null)
      setSetupRuntimeFor(plugin)
      return
    }
    // 「这一个 Plugin 没装到当前版本」是单卡问题，不该占用为「整表读不到」保留的顶层 err
    // 通道 —— 反馈要渲染在发起它的容器里（承接 manage 审计 M-20）。
    setCardNotice({
      slug: autoAuthorizePluginSlug,
      tone: 'warning',
      text: `${plugin?.label ?? '插件'}尚未安装到当前版本，请返回市场完成安装或更新后重试。`,
    })
  }, [
    autoAuthorizePluginSlug,
    declConnsBySlug,
    localPlugins,
    loading,
    onAutoAuthorizeConsumed,
    runtimeAccounts,
    runtimeCatalog,
    startBind,
    unified,
    v1ConnsBySlug,
  ])

  const unbind = useCallback(
    async (conn: UnifiedConnection) => {
      const name = conn.displayName || conn.accountHint || conn.provider;
      const ok = await confirm({
        title: `解绑「${name}」?`,
        body: "解绑后 AI 助手将立即无法访问该账号，凭据会被销毁。此操作不可撤销。",
        confirmText: "解绑",
        danger: true,
      });
      if (!ok) return;
      try {
        if (conn.system === "declarative") await api.unbindDeclarativeConnector(auth, conn.id);
        else await api.deleteConnector(auth, conn.id);
        // 行会消失 → 反馈不能留在原地，走 toast。
        toast(`已解绑「${name}」`, "success");
        reload();
      } catch (e) {
        // 失败时行还在 → 就地渲染在这张卡片里。
        setCardNotice({ slug: conn.provider, tone: "danger", text: errText(e, "解绑失败") });
      }
    },
    [auth, confirm, reload, toast],
  );

  const relink = useCallback(
    (u: UnifiedProvider, conn: UnifiedConnection) => {
      if (conn.system === "declarative") {
        if (u.system === "declarative" && u.management.canBind && u.decl) setBindDeclFor(u.decl);
        return;
      }
      const provider = data?.providers.find((p) => p.id === conn.provider);
      if (!provider) return;
      startBind({
        system: "v1",
        slug: provider.id,
        label: provider.label,
        description: provider.description,
        v1: provider,
      });
    },
    [data, startBind],
  );

  const rename = useCallback(
    async (conn: ConnectorConnection, displayName: string) => {
      try {
        await api.renameConnector(auth, conn.id, displayName);
        reload();
        // 改完只 reload 的话，用户看不出到底改没改（承接 manage 审计 M-21）。
        toast(displayName ? "已改名" : "已清空备注名", "success");
      } catch (e) {
        setCardNotice({ slug: conn.provider, tone: "danger", text: errText(e, "重命名失败") });
      }
    },
    [auth, reload, toast],
  );

  const updateMarketConnector = useCallback(
    async (c: DeclarativeManagementConnector) => {
      if (!c.latestVersionId) return;
      setCardNotice(null);
      try {
        await api.installMarketplace(auth, c.latestVersionId);
        toast(`「${c.label}」已更新到 v${c.latestVersion ?? ""}`.trim(), "success");
        reload();
      } catch (e) {
        setCardNotice({ slug: c.slug, tone: "danger", text: errText(e, "更新插件失败") });
      }
    },
    [auth, reload, toast],
  );

  const uninstallMarketConnector = useCallback(
    async (c: DeclarativeManagementConnector) => {
      if (c.installation !== "marketplace" || c.connectionCount > 0) return;
      const ok = await confirm({
        title: `卸载插件「${c.label}」?`,
        body: "卸载后不能再绑定或执行；以后仍可从 AI 市场重新安装。",
        confirmText: "卸载",
        danger: true,
      });
      if (!ok) return;
      setCardNotice(null);
      try {
        await api.uninstallMarketplace(auth, c.slug);
        toast(`已卸载「${c.label}」`, "success");
        reload();
      } catch (e) {
        setCardNotice({ slug: c.slug, tone: "danger", text: errText(e, "卸载插件失败") });
      }
    },
    [auth, confirm, reload, toast],
  );

  const revokeRuntimeAccount = useCallback(
    async (account: RuntimePluginAccount) => {
      const name = account.displayName || account.accountHint || account.provider
      const ok = await confirm({
        title: `解绑「${name}」?`,
        body: '解绑后插件将立即无法访问该账号，加密保存的登录状态会被销毁。此操作不可撤销。',
        confirmText: '解绑',
        danger: true,
      })
      if (!ok) return
      setCardNotice(null)
      setErr(null)
      try {
        await api.revokePluginAccount(auth, account.id)
        toast(`已解绑「${name}」`, 'success')
        reload()
      } catch (e) {
        setCardNotice({
          slug: account.provider,
          tone: 'danger',
          text: errText(e, '解绑插件账号失败'),
        })
      }
    },
    [auth, confirm, reload, toast],
  )

  /**
   * 微博当前版本账号直接原位换新登录状态：新扫码成功前旧连接仍可用；失败或取消不动旧状态。
   * 旧版本账号与知识星球继续走原有解绑后重建，避免把跨版本迁移混进本次修复。
   */
  const reauthorizeRuntimeAccount = useCallback(
    async (account: RuntimePluginAccount, plugin: RuntimePluginCatalogEntry) => {
      if (plugin.slug === 'literature-db') {
        setCardNotice(null)
        setErr(null)
        setSetupRuntimeAccountId(account.id)
        setSetupRuntimeFor(plugin)
        return
      }
      const relinkInPlace =
        managedPluginProvider(plugin.slug).qrRelink &&
        plugin.installedCurrent &&
        account.versionId === plugin.versionId
      const ok = await confirm({
        title: `重新登录「${plugin.label}」?`,
        body: relinkInPlace
          ? '新扫码成功前会保留当前登录状态；成功后将替换登录，并自动关闭写入能力和免逐次确认，需重新手动开启。'
          : '将销毁当前登录状态并打开扫码弹层，扫码完成后重新绑定。',
        confirmText: '重新扫码登录',
      })
      if (!ok) return
      setCardNotice(null)
      setErr(null)
      if (relinkInPlace) {
        setSetupRuntimeAccountId(account.id)
        setSetupRuntimeFor(plugin)
        return
      }
      try {
        await api.revokePluginAccount(auth, account.id)
        setSetupRuntimeAccountId(null)
        setSetupRuntimeFor(plugin)
        reload()
      } catch (e) {
        setCardNotice({
          slug: plugin.slug,
          tone: 'danger',
          text: errText(e, '重新授权失败，请稍后重试'),
        })
      }
    },
    [auth, confirm, reload],
  )

  const updateRuntimePlugin = useCallback(
    async (plugin: RuntimePluginCatalogEntry, accountCount: number) => {
      if (!plugin.latestVersionId || !plugin.updateAvailable || accountCount > 0) return
      setCardNotice(null)
      setErr(null)
      try {
        await api.installMarketplace(auth, plugin.latestVersionId)
        toast(
          plugin.installed
            ? `「${plugin.label}」已更新到 v${plugin.latestVersion ?? ''}`.trim()
            : `「${plugin.label}」已重新安装`,
          'success',
        )
        reload()
      } catch (e) {
        setCardNotice({
          slug: plugin.slug,
          tone: 'danger',
          text: errText(e, plugin.installed ? '更新插件失败' : '重新安装插件失败'),
        })
      }
    },
    [auth, reload, toast],
  )

  const uninstallRuntimePlugin = useCallback(
    async (plugin: RuntimePluginCatalogEntry, accountCount: number) => {
      if (!plugin.installed || accountCount > 0) return
      const ok = await confirm({
        title: `卸载插件「${plugin.label}」?`,
        body: '卸载后不能再执行该插件；以后仍可从 AI 市场重新安装。',
        confirmText: '卸载',
        danger: true,
      })
      if (!ok) return
      setCardNotice(null)
      setErr(null)
      try {
        await api.uninstallMarketplace(auth, plugin.slug)
        toast(`已卸载「${plugin.label}」`, 'success')
        reload()
      } catch (e) {
        setCardNotice({ slug: plugin.slug, tone: 'danger', text: errText(e, '卸载插件失败') })
      }
    },
    [auth, confirm, reload, toast],
  )

  /**
   * 卡片按**连接状态**分两组，而不是按后端分层（运行时 / 声明式 / v1）。
   * 后端分层对用户没有意义；用户心里只有"哪些已经能用了 / 还能加什么"。
   * 已连接组内失效的排最前 —— 需要处理的东西必须先被看见。
   */
  const pluginCards = runtimeCatalog.map((plugin) => {
    const accounts = runtimeAccounts.filter((account) => account.provider === plugin.slug)
    return {
      kind: 'plugin' as const,
      key: plugin.slug,
      plugin,
      accounts,
      connected: accounts.length > 0,
      broken: accounts.filter((account) => pluginAccountState(account, plugin).tone !== 'success')
        .length,
    }
  })
  const providerCards = unified.map((u) => {
    const connections =
      u.system === 'declarative'
        ? [...(declConnsBySlug.get(u.slug) ?? []), ...(v1ConnsBySlug.get(u.slug) ?? [])]
        : (v1ConnsBySlug.get(u.slug) ?? [])
    return {
      kind: 'provider' as const,
      key: u.slug,
      u,
      connections,
      connected: connections.length > 0,
      broken: connections.filter((c) => c.status === 'error').length,
    }
  })
  type CatalogCard = (typeof pluginCards)[number] | (typeof providerCards)[number]
  const allCards: CatalogCard[] = [...pluginCards, ...providerCards]
  const connectedCards = allCards.filter((c) => c.connected).sort((a, b) => b.broken - a.broken)
  const availableCards = allCards.filter((c) => !c.connected)
  // 只有两组都非空才出组标题 —— 单组时标题是纯噪音。
  const grouped = connectedCards.length + localPlugins.length > 0 && availableCards.length > 0

  // 一级列表每行的状态与 AI 市场同一判据（OCV5-379 插件目录）。
  const directory = useMemo(
    () =>
      new Map(
        buildPluginDirectory({
          v1: data,
          declarative: { connectors: management, connections: declConnections },
          runtime: { catalog: runtimeCatalog, accounts: runtimeAccounts },
          local: localPlugins,
        }).map((e) => [e.slug, e]),
      ),
    [data, management, declConnections, runtimeCatalog, runtimeAccounts, localPlugins],
  )
  const rowOf = (key: string): PluginRowModel => {
    const e = directory.get(key)
    return {
      key,
      label: e?.label ?? localPlugins.find((p) => p.name === key)?.displayName ?? key,
      status: e?.stateLabel ?? '',
      tone: e?.tone ?? 'neutral',
      runtime: e?.runtime ?? 'api',
      enabled: !disabled.has(key),
      enablementKnown: preferencesKnown,
    }
  }

  /** 启用开关：乐观更新，PATCH 偏好失败就回滚并提示。 */
  const setEnabled = async (key: string, label: string, enabled: boolean) => {
    if (!preferencesKnown) return
    const prev = storedDisabled
    const prevOptedIn = optedIn
    const next = new Set(prev)
    if (enabled) next.delete(key)
    else next.add(key)
    // 默认关闭的插件：打开 = 记进 enabled_plugins，关掉 = 移出（OCV5-388）。
    const defaultOff = localPlugins.some((p) => p.name === key && p.defaultEnabled === false)
    const nextOptedIn = new Set(prevOptedIn)
    if (enabled) nextOptedIn.add(key)
    else nextOptedIn.delete(key)
    setStoredDisabled(next)
    if (defaultOff) setOptedIn(nextOptedIn)
    setToggling(key)
    try {
      await api.patchPreferences(auth, {
        disabled_plugins: [...next].sort(),
        ...(defaultOff ? { enabled_plugins: [...nextOptedIn].sort() } : {}),
      })
      toast(enabled ? `已启用「${label}」` : `已停用「${label}」，助手暂时不会调用它`, 'success')
    } catch (e) {
      setStoredDisabled(prev)
      setOptedIn(prevOptedIn)
      toast(errText(e, enabled ? '启用失败，请重试' : '停用失败，请重试'), 'error')
    } finally {
      setToggling(null)
    }
  }

  const renderRow = (key: string) => {
    const row = rowOf(key)
    const card = allCards.find((item) => item.key === key)
    const canConnect = preferencesKnown && row.enabled && card && !card.connected && (
      card.kind === 'provider'
        ? card.u.slug === 'github' && data?.providers.some((p) => p.id === 'github') ||
          card.u.system === 'v1' || card.u.management.canBind
        : card.plugin.installedCurrent && card.plugin.available)
    return (
      <PluginRow
        key={key}
        // 本机插件没有卡片(不需要账号),按已连接处理。
        row={{ ...row, connected: card ? card.connected : true }}
        busy={!preferencesKnown || toggling === key}
        onOpen={() => setSelected(key)}
        onConnect={canConnect ? () => {
          setSelected(key)
          if (card.kind === 'provider') startBind(card.u)
          else { setSetupRuntimeAccountId(null); setSetupRuntimeFor(card.plugin) }
        } : undefined}
        onToggle={(on) => void setEnabled(key, row.label, on)}
      />
    )
  }
  const selectedCard = selected ? allCards.find((c) => c.key === selected) : undefined
  const selectedLocal = selected ? localPlugins.find((p) => p.name === selected) : undefined

  const renderCard = (card: CatalogCard) => {
    if (card.kind !== 'plugin') return renderProviderCard(card)
    return (
      <RuntimePluginCard
        key={card.key}
        auth={auth}
        plugin={card.plugin}
        accounts={card.accounts}
        notice={noticeFor(card.plugin.slug)}
        onDismissNotice={dismissNotice}
        onAuthorize={() => {
          setCardNotice(null)
          setErr(null)
          setSetupRuntimeAccountId(null)
          setSetupRuntimeFor(card.plugin)
        }}
        onUpdate={() => updateRuntimePlugin(card.plugin, card.accounts.length)}
        onUninstall={() => uninstallRuntimePlugin(card.plugin, card.accounts.length)}
        onRevoke={(account) => revokeRuntimeAccount(account)}
        onReauthorize={(account) => reauthorizeRuntimeAccount(account, card.plugin)}
        onWriteAccessChanged={(enabled) => {
          setErr(null)
          setCardNotice({
            slug: card.plugin.slug,
            tone: 'success',
            text: enabled
              ? `${card.plugin.label}写入能力已开启；默认仍需在对话中逐次确认，免逐次确认需另行同意。${card.plugin.slug === 'knowledge-planet' ? '无人值守自动回复仍由独立开关控制。' : ''}`
              : `${card.plugin.label}写入能力已关闭。`,
          })
          reload()
        }}
        onWriteAccessError={(error) =>
          setCardNotice({
            slug: card.plugin.slug,
            tone: 'danger',
            text: errText(error, '切换插件写入能力失败'),
          })
        }
        onWritePreapprovalChanged={(enabled) => {
          setErr(null)
          setCardNotice({
            slug: card.plugin.slug,
            tone: 'success',
            text: enabled
              ? `${card.plugin.label}“免逐次确认”已开启；Agent 可直接执行所有已开放写入动作，不再展示确认卡。${card.plugin.slug === 'knowledge-planet' ? '无人值守自动回复仍由独立开关控制。' : ''}`
              : `${card.plugin.label}“免逐次确认”已关闭；后续写入恢复逐次确认。`,
          })
          reload()
        }}
        onWritePreapprovalError={(error) =>
          setCardNotice({
            slug: card.plugin.slug,
            tone: 'danger',
            text: errText(error, '切换插件免逐次确认失败'),
          })
        }
      />
    )
  }

  const renderProviderCard = (card: Extract<CatalogCard, { kind: 'provider' }>) => {
    const u = card.u
    const githubOauth = u.slug === 'github' && data?.providers.some((p) => p.id === 'github')
    const management = u.system === 'declarative' ? u.management : undefined
    return (
      <ProviderCard
        key={card.key}
        slug={u.slug}
        label={u.label}
        description={u.description}
        capabilityLabel={
          u.system === 'declarative'
            ? u.decl
              ? declarativeCapabilityLabel(u.decl.actions)
              : '当前不可用'
            : connectorCapabilityLabel(u.slug)
        }
        connections={card.connections}
        notice={noticeFor(u.slug)}
        onDismissNotice={dismissNotice}
        onBind={() => startBind(u)}
        canBind={githubOauth || (management ? management.canBind : true)}
        onBindToken={githubOauth && u.system === 'declarative' && u.management.canBind && u.decl
          ? () => setBindDeclFor(u.decl) : undefined}
        management={management}
        onOpenMarketplace={onOpenMarketplace}
        onUpdate={management ? () => updateMarketConnector(management) : undefined}
        onUninstallMarket={management ? () => uninstallMarketConnector(management) : undefined}
        onUnbind={unbind}
        onRename={rename}
        onRelink={(c) => relink(u, c)}
      />
    )
  }

  const preferencesNotice = !loading && !preferencesKnown ? (
    <Alert tone="info" density="compact" action={<Button size="sm" variant="secondary" onClick={retry}>重试</Button>}>
      暂时读不到插件启用状态，恢复后才能修改开关。
    </Alert>
  ) : null

  const dialogs = (
    <>
      <BindDialog
        auth={auth}
        provider={bindFor}
        onClose={() => setBindFor(null)}
        onBound={() => {
          setBindFor(null);
          reload();
        }}
      />
      <DeclarativeBindDialog
        auth={auth}
        entry={bindDeclFor}
        onClose={() => setBindDeclFor(null)}
        onBound={() => {
          setBindDeclFor(null);
          reload();
        }}
      />
      {setupRuntimeFor?.slug === 'literature-db' ? <LiteratureSetupDialog
        key={`${setupRuntimeFor.versionId}:${setupRuntimeAccountId ?? 'new'}`}
        auth={auth}
        plugin={setupRuntimeFor}
        relinkAccountId={setupRuntimeAccountId}
        onClose={() => { setSetupRuntimeFor(null); setSetupRuntimeAccountId(null); reload() }}
        onBound={(agentReady) => {
          setCardNotice({ slug: 'literature-db', tone: 'success', text: agentReady ? '文献数据库登录已保存，可以检索文献。' : '登录信息已加密保存，检索尚未启用。' })
          reload()
        }}
      /> : <ManagedBrowserSetupDialog
        key={`${setupRuntimeFor?.versionId ?? 'closed'}:${setupRuntimeAccountId ?? 'new'}`}
        auth={auth}
        plugin={setupRuntimeFor}
        relinkAccountId={setupRuntimeAccountId}
        onClose={() => {
          setSetupRuntimeFor(null)
          setSetupRuntimeAccountId(null)
        }}
        onBound={(agentReady) => {
          setErr(null)
          const label = setupRuntimeFor?.label ?? '插件'
          // 授权结果落在**那张卡片上**：弹层关掉后用户回到列表，提示就在他刚授权的那张卡里。
          if (setupRuntimeFor)
            setCardNotice({
              slug: setupRuntimeFor.slug,
              tone: 'success',
              text: setupRuntimeAccountId
                ? `${label}登录已更新；为保护新账号，写入能力和免逐次确认均已关闭，可按需重新开启。`
                : agentReady
                  ? `${label}账号已授权，Agent 现在可以直接读取相关内容；写入能力默认关闭。`
                  : `${label}登录信息已加密保存；系统完成插件升级后会自动启用。`,
            })
          reload()
        }}
      />}
      {confirmEl}
    </>
  )

  if (selected && !loading && (selectedCard || selectedLocal)) {
    const row = rowOf(selected)
    return (
      <div
        className={cn('flex flex-col', isWorkspace ? 'mx-auto w-full max-w-3xl pb-6' : 'px-4 pb-4 pt-3')}
        data-testid="plugin-detail"
      >
        <PluginDetailBar
          row={row}
          busy={!preferencesKnown || toggling === selected}
          onBack={() => setSelected(null)}
          onToggle={(on) => void setEnabled(selected, row.label, on)}
        />
        {preferencesNotice}
        {!row.enabled && <DisabledNote label={row.label} />}
        {selectedLocal ? (
          <LocalPluginDetail plugin={selectedLocal} onAskInChat={onAskInChat} />
        ) : (
          selectedCard && renderCard(selectedCard)
        )}
        {dialogs}
      </div>
    )
  }

  if (isWorkspace) {
    type WorkspacePluginItem = {
      key: string
      label: string
      description: string
      connected: boolean
      canConnect: boolean
      broken: boolean
      row: PluginRowModel
      category: WorkspacePluginCategory | null
      cardMarkCategory?: string
      card?: CatalogCard
    }

    const workspaceItems: WorkspacePluginItem[] = [
      ...connectedCards.map((c) => {
        const row = rowOf(c.key)
        const dirEntry = directory.get(c.key)
        const description =
          dirEntry?.description ||
          (c.kind === 'plugin' ? c.plugin.description : c.u.description) ||
          ''
        return {
          key: c.key,
          label: row.label,
          description,
          connected: true,
          canConnect: false,
          broken: c.broken > 0,
          row,
          category: resolvePluginCategory({
            key: c.key,
            label: row.label,
            description,
            runtime: row.runtime,
            rawCategory: dirEntry?.category,
          }),
          cardMarkCategory: dirEntry?.category ?? BUILTIN_PLUGIN_CATEGORY[c.key],
          card: c,
        }
      }),
      ...localPlugins.map((p) => {
        const row = rowOf(p.name)
        return {
          key: p.name,
          label: row.label,
          description: p.description || '',
          connected: true,
          canConnect: false,
          broken: false,
          row,
          category: resolvePluginCategory({
            key: p.name,
            label: row.label,
            description: p.description || '',
            runtime: 'cli',
            rawCategory: p.category,
          }),
          cardMarkCategory: p.category ?? BUILTIN_PLUGIN_CATEGORY[p.name],
        }
      }),
      ...availableCards.map((c) => {
        const row = rowOf(c.key)
        const dirEntry = directory.get(c.key)
        const description =
          dirEntry?.description ||
          (c.kind === 'plugin' ? c.plugin.description : c.u.description) ||
          ''
        const canConnect =
          preferencesKnown &&
          row.enabled &&
          (c.kind === 'provider'
            ? (c.u.slug === 'github' && Boolean(data?.providers.some((p) => p.id === 'github'))) ||
              c.u.system === 'v1' ||
              c.u.management.canBind
            : c.plugin.installedCurrent && c.plugin.available)
        return {
          key: c.key,
          label: row.label,
          description,
          connected: false,
          canConnect,
          broken: false,
          row,
          category: resolvePluginCategory({
            key: c.key,
            label: row.label,
            description,
            runtime: row.runtime,
            rawCategory: dirEntry?.category,
          }),
          cardMarkCategory: dirEntry?.category ?? BUILTIN_PLUGIN_CATEGORY[c.key],
          card: c,
        }
      }),
    ]

    const connectedCount = workspaceItems.filter((it) => it.connected).length
    const availableCount = workspaceItems.filter((it) => !it.connected).length
    const filterPills: Array<{ id: string; label: string; count: number }> = [
      { id: 'all', label: '全部', count: workspaceItems.length },
    ]
    if (connectedCount > 0) filterPills.push({ id: 'status:connected', label: '已连接', count: connectedCount })
    if (availableCount > 0) filterPills.push({ id: 'status:available', label: '可接入', count: availableCount })
    for (const cat of PLUGIN_CATEGORY_ORDER) {
      const cnt = workspaceItems.filter((it) => it.category === cat).length
      if (cnt > 0) filterPills.push({ id: `cat:${cat}`, label: cat, count: cnt })
    }

    const effectiveFilter = filterPills.some((p) => p.id === workspaceFilterId)
      ? workspaceFilterId
      : 'all'
    const searchNeedle = (externalSearch ?? '').trim().toLowerCase()
    const visibleItems = workspaceItems.filter((it) => {
      if (connectedOnly && !it.connected) return false
      if (effectiveFilter === 'status:connected' && !it.connected) return false
      if (effectiveFilter === 'status:available' && it.connected) return false
      if (effectiveFilter.startsWith('cat:') && it.category !== effectiveFilter.slice(4)) return false
      if (searchNeedle) {
        const hay = `${it.label} ${it.key} ${it.description} ${it.row.status}`.toLowerCase()
        if (!hay.includes(searchNeedle)) return false
      }
      return true
    })

    // 顶部精选推荐横条：完全基于真实已加载插件提炼最多 3 张（绝不造假数据）
    const featuredItems =
      !searchNeedle && !connectedOnly && effectiveFilter === 'all' && workspaceItems.length > 0
        ? [
            ...workspaceItems.filter((it) => it.connected && it.row.enabled),
            ...workspaceItems.filter((it) => !it.connected && it.canConnect),
            ...workspaceItems,
          ]
            .filter((item, idx, arr) => arr.findIndex((x) => x.key === item.key) === idx)
            .slice(0, 3)
        : []

    const handleQuickConnect = (item: WorkspacePluginItem) => {
      setSelected(item.key)
      if (!item.card) return
      if (item.card.kind === 'provider') startBind(item.card.u)
      else {
        setSetupRuntimeAccountId(null)
        setSetupRuntimeFor(item.card.plugin)
      }
    }

    return (
      <div className="flex flex-col gap-5" data-testid="plugins-workspace">
        {err && (
          <Alert
            tone="danger"
            density="compact"
            action={
              data === null ? (
                <Button size="sm" variant="secondary" onClick={retry}>
                  重试
                </Button>
              ) : onOpenMarketplace ? (
                <Button size="sm" variant="secondary" onClick={onOpenMarketplace}>
                  <Store size={13} /> 去市场
                </Button>
              ) : undefined
            }
            onDismiss={data === null ? undefined : () => setErr(null)}
          >
            {err}
          </Alert>
        )}

        {preferencesNotice}
        {degraded && !loading && (
          <Alert
            tone="info"
            density="compact"
            data-testid="connectors-degraded"
            action={
              <Button size="sm" variant="secondary" onClick={retry}>
                重试
              </Button>
            }
          >
            部分插件目录暂时读不到，已显示可用部分。
          </Alert>
        )}

        {loading ? (
          <div className="flex flex-col gap-5">
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-[118px] animate-pulse rounded-2xl border border-border bg-surface/80" />
              ))}
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="h-[88px] animate-pulse rounded-2xl border border-border bg-surface/80" />
              ))}
            </div>
          </div>
        ) : workspaceItems.length === 0 && !err ? (
          <div className="rounded-2xl border border-border bg-surface py-6">
            <EmptyState
              icon={Plug}
              title="还没有插件"
              hint="从市场安装后，就能把邮箱、网盘、笔记等账号交给助手使用。"
              action={
                onOpenMarketplace && (
                  <Button size="sm" variant="primary" onClick={onOpenMarketplace}>
                    <Store size={14} strokeWidth={1.75} /> 去能力市场看看
                  </Button>
                )
              }
            />
          </div>
        ) : (
          <>
            {/* 顶部精选推荐横条（对标 Manus 2.0 04-plugins-skills.png：最多 3 张真实插件白底高亮卡） */}
            {featuredItems.length > 0 && (
              <div
                data-testid="plugins-featured-strip"
                className="grid grid-cols-1 gap-3.5 sm:grid-cols-3"
              >
                {featuredItems.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setSelected(item.key)}
                    className="oc-manus-banner group flex min-h-[118px] flex-col justify-between gap-3 p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-interactive="true"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <WorkspacePluginMark
                        name={item.label}
                        category={item.cardMarkCategory}
                        className="size-9 rounded-xl text-body"
                      />
                      <span className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                        <StatusDot tone={item.row.enabled ? item.row.tone : 'neutral'} />
                        <span>{item.row.enabled ? (item.connected ? '已就绪' : '可接入') : '已停用'}</span>
                      </span>
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-section font-semibold text-fg">
                        <span className="truncate">{item.label}</span>
                        <ArrowUpRight
                          size={13}
                          strokeWidth={1.8}
                          aria-hidden="true"
                          className="shrink-0 text-faint transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-fg"
                        />
                      </div>
                      <p className="mt-1 line-clamp-2 text-meta leading-relaxed text-muted">
                        {item.description || '点击查看授权方式、可用动作与权限开关。'}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {/* 中部清爽分类筛选胶囊（动态隐藏空类） */}
            {filterPills.length > 1 && (
              <div
                className="flex flex-wrap items-center gap-1"
                role="group"
                aria-label="插件分类筛选"
              >
                {filterPills.map((pill) => {
                  const active = effectiveFilter === pill.id
                  return (
                    <button
                      key={pill.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setWorkspaceFilterId(pill.id)}
                      className={cn(
                        'oc-btn-tactile min-h-8 rounded-lg px-3 py-1 text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11',
                        active
                          ? 'bg-sidebar-active font-medium text-fg'
                          : 'text-muted hover:bg-hover hover:text-fg',
                      )}
                    >
                      {pill.label}
                    </button>
                  )
                })}
              </div>
            )}

            {/* 主体 2 列横向精致插件卡（对标 Manus 2.0 04-plugins-skills.png） */}
            {visibleItems.length === 0 ? (
              <div className="rounded-2xl border border-border bg-surface py-6">
                <EmptyState
                  icon={SearchX}
                  title="没有匹配的插件"
                  hint={
                    searchNeedle
                      ? `没有名称或说明包含「${(externalSearch ?? '').trim()}」的插件。`
                      : connectedOnly
                        ? '还没有已连接的插件，可以先选择下方插件完成授权。'
                        : '当前分类下暂无插件。'
                  }
                  action={
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setWorkspaceFilterId('all')
                        onExternalSearchChange?.('')
                        onResetExternalFilters?.()
                      }}
                    >
                      清除筛选
                    </Button>
                  }
                />
              </div>
            ) : (
              <ul
                data-testid="plugins-workspace-grid"
                className="grid grid-cols-1 gap-3 md:grid-cols-2"
              >
                {visibleItems.map((item) => (
                  <li
                    key={item.key}
                    data-plugin-card={item.key}
                    className="oc-manus-skill-card group relative flex items-center gap-3.5 p-4"
                  >
                    <button
                      type="button"
                      onClick={() => setSelected(item.key)}
                      aria-label={`${item.label}：${item.row.status}，打开设置`}
                      className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <WorkspacePluginMark
                        name={item.label}
                        category={item.cardMarkCategory}
                        className="size-10 shrink-0 rounded-xl"
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-section font-semibold text-fg">
                            {item.label}
                          </span>
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-hover px-1.5 py-0.5 text-caption font-medium text-muted">
                            <StatusDot tone={item.row.enabled ? item.row.tone : 'neutral'} />
                            <span>
                              {item.row.enablementKnown === false
                                ? '状态未知'
                                : item.row.enabled
                                  ? item.row.status
                                  : '已停用'}
                            </span>
                          </span>
                        </span>
                        <span className="line-clamp-2 text-meta leading-relaxed text-muted">
                          {item.description || '点击查看插件配置、授权账号与权限控制。'}
                        </span>
                      </span>
                    </button>

                    {/* 右侧极简 + / ✓ 操作钮（对标 Manus 2.0） */}
                    {item.connected && item.row.enabled ? (
                      <button
                        type="button"
                        onClick={() => setSelected(item.key)}
                        aria-label={`管理「${item.label}」`}
                        title="已连接，点击管理设置"
                        className={cn(
                          'oc-btn-tactile flex size-8 shrink-0 items-center justify-center rounded-lg border border-transparent text-muted transition-colors hover:border-border hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11',
                          item.broken && 'text-warning',
                        )}
                      >
                        <Check size={16} strokeWidth={2} aria-hidden="true" />
                      </button>
                    ) : item.canConnect ? (
                      <button
                        type="button"
                        onClick={() => handleQuickConnect(item)}
                        aria-label={`连接「${item.label}」`}
                        title={`连接「${item.label}」`}
                        className="oc-btn-tactile flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11"
                      >
                        <Plus size={16} strokeWidth={1.85} aria-hidden="true" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSelected(item.key)}
                        aria-label={`配置「${item.label}」`}
                        title="点击查看详情与开关"
                        className="oc-btn-tactile flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/75 bg-surface text-faint transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11"
                      >
                        <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        <RemoteMcpSection
          auth={auth}
          searchNeedle={externalSearch ?? ""}
          connectedOnly={connectedOnly}
          externalAddOpen={remoteMcpCreateOpen}
          onExternalAddOpenChange={onRemoteMcpCreateOpenChange}
          externalOpenApiOpen={openApiImportOpen}
          onExternalOpenApiOpenChange={onOpenApiImportOpenChange}
          onConnectorPublished={retry}
        />

        {dialogs}
      </div>
    )
  }

  return (
    <div className="flex flex-col">
      {/* 「插件」是唯一对用户的名词（与分区名一致）。窄屏标题/说明只留给读屏，
          「添加」portal 进上下文行右侧；它是本分区唯一的头部动作。 */}
      <PanelHeader
        title="插件"
        hint="连上账号、打开开关就能在对话里用；点插件进入设置（账号、权限、各项开关）。"
        action={
          onOpenMarketplace && (
            <Button size="sm" variant="ghost" onClick={onOpenMarketplace} aria-label="添加插件">
              <Store size={14} strokeWidth={1.75} aria-hidden="true" /> 添加
            </Button>
          )
        }
      />

      <div className="flex flex-col gap-3 px-4 pb-4">
        {err && (
          <Alert
            tone="danger"
            density="compact"
            action={
              data === null ? (
                <Button size="sm" variant="secondary" onClick={retry}>
                  重试
                </Button>
              ) : onOpenMarketplace ? (
                <Button size="sm" variant="secondary" onClick={onOpenMarketplace}>
                  <Store size={13} /> 去市场
                </Button>
              ) : undefined
            }
            onDismiss={data === null ? undefined : () => setErr(null)}
          >
            {err}
          </Alert>
        )}

        {preferencesNotice}
        {/* 增量目录降级：卡片少一半时说清是「读不到」而不是「没装」，并给重试（M-20）。 */}
        {degraded && !loading && (
          <Alert
            tone="info"
            density="compact"
            data-testid="connectors-degraded"
            action={
              <Button size="sm" variant="secondary" onClick={retry}>
                重试
              </Button>
            }
          >
            部分插件目录暂时读不到，已显示可用部分。
          </Alert>
        )}

        {loading ? (
          <ListSkeleton rows={3} />
        ) : (
          <>
            {/* 每个插件是一段「标题 + 说明 + 元信息 + 它的账号列表」，段与段之间一条发丝线；
                不再是「每个插件一张卡、卡里再套账号卡」。两组都非空时才出组标题。 */}
            {/* OCV5-383：一级列表每个插件一行「图标 + 名称 + 状态 + 连接或启用开关」，点行进入详情。
                已连接与本机插件（不用账号）在前，未连接在后；两组都非空时才出组标题。 */}
            {connectedCards.length + localPlugins.length > 0 && (
              <ConnectorGroup label={grouped ? '已连接' : undefined} count={connectedCards.length + localPlugins.length}>
                {connectedCards.map((c) => renderRow(c.key))}
                {localPlugins.map((p) => renderRow(p.name))}
              </ConnectorGroup>
            )}
            {availableCards.length > 0 && (
              <ConnectorGroup
                label={grouped ? '可添加' : undefined}
                count={availableCards.length}
                className={grouped ? 'mt-6' : undefined}
              >
                {availableCards.map((c) => renderRow(c.key))}
              </ConnectorGroup>
            )}
            {!err && allCards.length + localPlugins.length === 0 && (
              <div className="-mx-4">
                <EmptyState
                  icon={Plug}
                  title="还没有插件"
                  hint="从市场安装后，就能把邮箱、网盘、笔记等账号交给助手使用。"
                  action={
                    onOpenMarketplace && (
                      <Button size="sm" variant="secondary" onClick={onOpenMarketplace}>
                        <Store size={14} strokeWidth={1.75} /> 去市场看看
                      </Button>
                    )
                  }
                />
              </div>
            )}
          </>
        )}

        <RemoteMcpSection
          auth={auth}
          externalAddOpen={remoteMcpCreateOpen}
          onExternalAddOpenChange={onRemoteMcpCreateOpenChange}
          externalOpenApiOpen={openApiImportOpen}
          onExternalOpenApiOpenChange={onOpenApiImportOpenChange}
          onConnectorPublished={retry}
        />
      </div>

      {dialogs}
    </div>
  );
}

/** 插件分组：可选的弱化组标题（名称 + 等宽计数徽标）+ 精雕卡片组。 */
function ConnectorGroup({
  label,
  count,
  className,
  children,
}: {
  label?: string
  count: number
  className?: string
  children: ReactNode
}) {
  return (
    <div className={className}>
      {label && (
        <h4 className="mb-2 flex items-center gap-2 text-caption font-semibold uppercase tracking-wider text-faint">
          <span>{label}</span>
          <span className="oc-badge-craft rounded-full bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
            {count}
          </span>
        </h4>
      )}
      <ul className="oc-surface-card flex flex-col divide-y divide-border/60 overflow-hidden rounded-2xl px-2 py-1">
        {children}
      </ul>
    </div>
  )
}
