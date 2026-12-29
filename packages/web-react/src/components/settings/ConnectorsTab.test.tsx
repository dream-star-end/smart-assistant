/**
 * ConnectorsTab（应用连接器设置分区）测试。
 *
 * api 网络层全 mock（保留真 ApiError 类，errText 走 instanceof 分支），验证组件与
 * 钉死契约的交互：
 *   1. 目录渲染：5 个 provider 卡（图标/中文名/描述/读写能力标注，github=只读）+
 *      已绑多账号列表（displayName/accountHint/状态）
 *   2. 表单驱动绑定：formFields 生成表单（password 字段=密码框）、顶部 helpText/helpUrl
 *      引导、提交调 bindConnector；错误码 → 中文文案（不裸露码）
 *   3. BYOA OAuth（feishu）：填 client 凭据 → startConnectorOAuth
 *   4. github：跳现有 GitHub OAuth（startGithubOAuth）
 *   5. RELINK_REQUIRED：显示「需要重新绑定」引导 + 重新绑定按钮
 *   6. 解绑二次确认 → deleteConnector；备注名行内编辑 → renameConnector
 *   7. 声明式连接器：直填绑定（static-token）· **oauth2-auth-code 重定向流**（填 client
 *      凭据 → 「前往授权」→ startDeclarativeOauth，绝不走直填 bind）
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type {
  ConnectorConnection,
  ConnectorProvider,
  ConnectorsResponse,
  DeclarativeCatalogEntry,
  DeclarativeManagementConnector,
  RuntimePluginAccount,
} from "../../lib/connectors";
import { declarativeConnectorsApi } from "../../lib/connectorsDeclarativeApi";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import { type RemoteMcpServerView, remoteMcpApi } from "../../lib/remoteMcpApi";
import type { AuthSession } from "../../lib/types";
import { ToastProvider } from "../ui";
import { ConnectorsTab } from "./ConnectorsTab";

vi.mock("../../lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../lib/api")>();
  return {
    ...orig,
    api: {
      ...orig.api,
      getConnectors: vi.fn(),
      bindConnector: vi.fn(),
      startConnectorOAuth: vi.fn(),
      startGithubOAuth: vi.fn(),
      renameConnector: vi.fn(),
      deleteConnector: vi.fn(),
      // 声明式引擎（统一界面第二套后端）
      getDeclarativeCatalog: vi.fn(),
      getDeclarativeConnections: vi.fn(),
      getDeclarativeManagement: vi.fn(),
      searchMarketplace: vi.fn(),
      getMarketplaceDetail: vi.fn(),
      installMarketplace: vi.fn(),
      uninstallMarketplace: vi.fn(),
      listMarketplaceMyPublishes: vi.fn(),
      withdrawMarketplacePublish: vi.fn(),
      unlistMarketplaceListing: vi.fn(),
      publishMarketplaceConnector: vi.fn(),
      bindDeclarativeConnector: vi.fn(),
      startDeclarativeOauth: vi.fn(),
      unbindDeclarativeConnector: vi.fn(),
      getPluginManagement: vi.fn(),
      startKnowledgePlanetSetup: vi.fn(),
      getKnowledgePlanetSetup: vi.fn(),
      getKnowledgePlanetSetupQr: vi.fn(),
      cancelKnowledgePlanetSetup: vi.fn(),
      startWeiboSetup: vi.fn(),
      getWeiboSetup: vi.fn(),
      getWeiboSetupQr: vi.fn(),
      cancelWeiboSetup: vi.fn(),
      startZhihuSetup: vi.fn(),
      getZhihuSetup: vi.fn(),
      getZhihuSetupQr: vi.fn(),
      cancelZhihuSetup: vi.fn(),
      revokePluginAccount: vi.fn(),
      setPluginWriteAccess: vi.fn(),
      setPluginWritePreapproval: vi.fn(),
      getKnowledgePlanetAutomation: vi.fn(),
      setKnowledgePlanetAutomation: vi.fn(),
      listKnowledgePlanetAutomationGroups: vi.fn(),
      createKnowledgePlanetAutomationRulesBatch: vi.fn(),
      createKnowledgePlanetAutomationRule: vi.fn(),
      patchKnowledgePlanetAutomationRule: vi.fn(),
      deleteKnowledgePlanetAutomationRule: vi.fn(),
      // OCV5-383：本机插件目录 + 启用开关（偏好 disabled_plugins）
      getLocalPlugins: vi.fn(),
      getPreferences: vi.fn(),
      patchPreferences: vi.fn(),
    },
  };
});

import { ApiError, api } from "../../lib/api";

const mockedGetConnectors = vi.mocked(api.getConnectors)
const mockedBind = vi.mocked(api.bindConnector)
const mockedOAuthStart = vi.mocked(api.startConnectorOAuth)
const mockedGithubStart = vi.mocked(api.startGithubOAuth)
const mockedRename = vi.mocked(api.renameConnector)
const mockedDelete = vi.mocked(api.deleteConnector)
const mockedDeclCatalog = vi.mocked(api.getDeclarativeCatalog)
const mockedDeclConnections = vi.mocked(api.getDeclarativeConnections)
const mockedDeclManagement = vi.mocked(api.getDeclarativeManagement)
const mockedSearchMarketplace = vi.mocked(api.searchMarketplace)
const mockedGetMarketplaceDetail = vi.mocked(api.getMarketplaceDetail)
const mockedInstallMarketplace = vi.mocked(api.installMarketplace)
const mockedUninstallMarketplace = vi.mocked(api.uninstallMarketplace)
const mockedListMarketplaceMyPublishes = vi.mocked(api.listMarketplaceMyPublishes)
const mockedPublishMarketplaceConnector = vi.mocked(api.publishMarketplaceConnector)
const mockedDeclBind = vi.mocked(api.bindDeclarativeConnector)
const mockedDeclOauthStart = vi.mocked(api.startDeclarativeOauth)
const mockedDeclUnbind = vi.mocked(api.unbindDeclarativeConnector)
const mockedPluginManagement = vi.mocked(api.getPluginManagement)
const mockedKnowledgeStart = vi.mocked(api.startKnowledgePlanetSetup)
const mockedKnowledgeStatus = vi.mocked(api.getKnowledgePlanetSetup)
const mockedKnowledgeQr = vi.mocked(api.getKnowledgePlanetSetupQr)
const mockedKnowledgeCancel = vi.mocked(api.cancelKnowledgePlanetSetup)
const mockedWeiboStart = vi.mocked(api.startWeiboSetup)
const mockedWeiboStatus = vi.mocked(api.getWeiboSetup)
const mockedWeiboQr = vi.mocked(api.getWeiboSetupQr)
const mockedWeiboCancel = vi.mocked(api.cancelWeiboSetup)
const mockedZhihuStart = vi.mocked(api.startZhihuSetup)
const mockedZhihuStatus = vi.mocked(api.getZhihuSetup)
const mockedZhihuQr = vi.mocked(api.getZhihuSetupQr)
const mockedZhihuCancel = vi.mocked(api.cancelZhihuSetup)
const mockedPluginRevoke = vi.mocked(api.revokePluginAccount)
const mockedSetPluginWriteAccess = vi.mocked(api.setPluginWriteAccess)
const mockedSetPluginWritePreapproval = vi.mocked(api.setPluginWritePreapproval)
const mockedGetKnowledgePlanetAutomation = vi.mocked(api.getKnowledgePlanetAutomation)
const mockedSetKnowledgePlanetAutomation = vi.mocked(api.setKnowledgePlanetAutomation)
const mockedListKnowledgePlanetGroups = vi.mocked(api.listKnowledgePlanetAutomationGroups)
const mockedCreateKnowledgePlanetRulesBatch = vi.mocked(
  api.createKnowledgePlanetAutomationRulesBatch,
)
const mockedPatchKnowledgePlanetRule = vi.mocked(api.patchKnowledgePlanetAutomationRule)
const mockedDeleteKnowledgePlanetRule = vi.mocked(api.deleteKnowledgePlanetAutomationRule)

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getLocalPlugins).mockResolvedValue({ plugins: [] })
  vi.mocked(api.getPreferences).mockResolvedValue({ prefs: {} })
  // 声明式默认降级为空（现有 v1 用例不受第二套后端影响）；声明式用例各自 override。
  mockedDeclCatalog.mockResolvedValue({ connectors: [] })
  mockedDeclConnections.mockResolvedValue({ connections: [] })
  mockedPluginManagement.mockResolvedValue({ catalog: [], accounts: [] })
  mockedSearchMarketplace.mockResolvedValue({ results: [], method: "all" })
  mockedListMarketplaceMyPublishes.mockResolvedValue([])
  mockedGetKnowledgePlanetAutomation.mockResolvedValue({
    control: {
      available: true,
      enabled: false,
      disclaimerVersion: 1,
      acceptedVersion: null,
      acceptedAt: null,
      disclaimerText: '无人值守会自动计费并发布带 AI 标识的文字回复。',
      accountDailyLimit: 10,
      pausedReason: null,
    },
    rules: [],
    recentRuns: [],
  })
  mockedSetKnowledgePlanetAutomation.mockResolvedValue({
    available: true,
    enabled: true,
    disclaimerVersion: 1,
    acceptedVersion: 1,
    acceptedAt: '2026-07-17T00:00:00.000Z',
    disclaimerText: '无人值守会自动计费并发布带 AI 标识的文字回复。',
    accountDailyLimit: 10,
    pausedReason: null,
  })
  mockedListKnowledgePlanetGroups.mockResolvedValue([
    { id: '12345678901234', name: '产品交流星球', memberCount: 128 },
    { id: '22345678901234', name: '内部测试星球', memberCount: 12 },
  ])
  // 旧目录 fixture 转成管理中心聚合契约，既保留既有交互覆盖，也钉住新读模型。
  mockedDeclManagement.mockImplementation(async (session) => {
    const [catalogResponse, connectionsResponse] = await Promise.all([
      mockedDeclCatalog(session),
      mockedDeclConnections(session),
    ]);
    return {
      connectors: catalogResponse.connectors.map((entry) => ({
        slug: entry.slug,
        label: entry.label,
        description: entry.description,
        installation: "default" as const,
        official: true,
        available: true,
        canBind: true,
        listingState: "active",
        installedVersion: "1.0.0",
        installedVersionId: String(entry.versionId),
        latestVersion: "1.0.0",
        latestVersionId: String(entry.versionId),
        updateAvailable: false,
        connectionCount: connectionsResponse.connections.filter((c) => c.slug === entry.slug)
          .length,
        contract: entry,
      })),
      connections: connectionsResponse.connections,
    };
  });
});

const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

const PROVIDERS: ConnectorProvider[] = [
  {
    id: "webdav",
    label: "WebDAV 网盘",
    description: "坚果云 / Nextcloud 等支持 WebDAV 的网盘",
    authKind: "basic_form",
    formFields: [
      {
        key: "serverUrl",
        label: "服务器地址",
        type: "url",
        required: true,
        placeholder: "https://…",
      },
      { key: "username", label: "账号", type: "text", required: true },
      { key: "password", label: "应用密码", type: "password", required: true },
    ],
  },
  {
    id: "imap",
    label: "邮箱",
    description: "QQ / 163 / 通用 IMAP 邮箱收发",
    authKind: "basic_form",
    formFields: [
      { key: "email", label: "邮箱地址", type: "text", required: true },
      {
        key: "authCode",
        label: "授权码",
        type: "password",
        required: true,
        helpText: "QQ 邮箱需使用授权码而非登录密码。",
        helpUrl: "https://example.com/qq-auth-code",
      },
    ],
  },
  {
    id: "notion",
    label: "Notion",
    description: "读取与创建 Notion 页面",
    authKind: "token",
    formFields: [{ key: "token", label: "Integration Token", type: "password", required: true }],
  },
  {
    id: "github",
    label: "GitHub",
    description: "检索 Issue（只读）",
    authKind: "oauth2_byoa",
    formFields: [],
  },
  {
    id: "feishu",
    label: "飞书",
    description: "文档 / 日历 / 消息（企业自建应用）",
    authKind: "oauth2_byoa",
    formFields: [
      { key: "clientId", label: "App ID", type: "text", required: true },
      { key: "clientSecret", label: "App Secret", type: "password", required: true },
    ],
  },
];

function conn(overrides: Partial<ConnectorConnection> = {}): ConnectorConnection {
  return {
    id: "11",
    provider: "imap",
    displayName: "工作邮箱",
    accountHint: "a***@qq.com",
    status: "active",
    lastErrorCode: null,
    createdAt: "2026-07-10T00:00:00.000Z",
    ...overrides,
  };
}

function catalog(connections: ConnectorConnection[] = []): ConnectorsResponse {
  return { providers: PROVIDERS, connections };
}

/** 声明式 catalog 条目 fixture（默认 slug=linear，v1 目录无此 slug，便于非去重用例）。 */
function declEntry(overrides: Partial<DeclarativeCatalogEntry> = {}): DeclarativeCatalogEntry {
  return {
    versionId: 42,
    slug: "linear",
    label: "Linear",
    description: "声明式：检索与创建 Linear issue",
    authMode: "static-token",
    requiredBindSources: ["access_token"],
    actions: [{ id: "search", effect: "read" }],
    ...overrides,
  };
}

function managementEntry(
  overrides: Partial<DeclarativeManagementConnector> = {},
): DeclarativeManagementConnector {
  const contract = declEntry();
  return {
    slug: contract.slug,
    label: contract.label,
    description: contract.description,
    installation: "marketplace",
    official: false,
    available: true,
    canBind: true,
    listingState: "active",
    installedVersion: "1.0.0",
    installedVersionId: "42",
    latestVersion: "1.0.0",
    latestVersionId: "42",
    updateAvailable: false,
    connectionCount: 0,
    contract,
    ...overrides,
  };
}

function knowledgePlanetPlugin() {
  return {
    versionId: '101',
    slug: 'knowledge-planet',
    pluginType: 'managed-browser' as const,
    label: '知识星球',
    description: '读取已授权知识星球，并可在用户确认后发布主题或评论',
    accountMode: 'required' as const,
    actions: [
      { id: 'list_groups', description: '列出星球', readOnly: true as const },
      { id: 'create_topic', description: '发布主题', readOnly: false as const },
      { id: 'create_comment', description: '发布评论', readOnly: false as const },
    ],
    installed: true,
    installedVersion: '1.2.0',
    latestVersionId: '101',
    latestVersion: '1.2.0',
    installedCurrent: true,
    updateAvailable: false,
    available: true,
  }
}

function zhihuPlugin() {
  return {
    versionId: '401',
    slug: 'zhihu',
    pluginType: 'managed-browser' as const,
    label: '知乎',
    description: '通过受管浏览器读取知乎，并在逐次确认后执行常用写操作',
    accountMode: 'required' as const,
    actions: [
      { id: 'get_self', description: '读取当前账号', readOnly: true as const },
      { id: 'create_answer', description: '发布回答', readOnly: false as const },
    ],
    installed: true,
    installedVersion: '1.0.0',
    latestVersionId: '401',
    latestVersion: '1.0.0',
    installedCurrent: true,
    updateAvailable: false,
    available: true,
  }
}

function weiboPlugin() {
  return {
    versionId: '301',
    slug: 'weibo',
    pluginType: 'managed-browser' as const,
    label: '微博',
    description: '通过受管浏览器读取微博，并在逐次确认后执行常用写操作',
    accountMode: 'required' as const,
    actions: [
      { id: 'list_home_posts', description: '读取首页微博', readOnly: true as const },
      { id: 'create_post', description: '发布微博', readOnly: false as const },
    ],
    installed: true,
    installedVersion: '1.2.0',
    latestVersionId: '301',
    latestVersion: '1.2.0',
    installedCurrent: true,
    updateAvailable: false,
    available: true,
  }
}

function knowledgePlanetWriteControl(
  overrides: Partial<NonNullable<RuntimePluginAccount['writeControl']>> = {},
): NonNullable<RuntimePluginAccount['writeControl']> {
  return {
    available: true,
    enabled: false,
    disclaimerVersion: 1,
    acceptedVersion: null,
    acceptedAt: null,
    disclaimerText:
      '写入会以你的真实身份发布到知识星球。请确认内容合法、准确且不侵犯他人权益；结果不明确时不要重复提交。',
    preapproval: {
      available: true,
      enabled: false,
      disclaimerVersion: 1,
      acceptedVersion: null,
      acceptedAt: null,
      disclaimerText:
        '开启后所有 Agent 可直接发布、上传媒体、点赞、编辑和永久删除，不再展示逐次确认卡。',
    },
    ...overrides,
  }
}

function weiboWriteControl(
  overrides: Partial<NonNullable<RuntimePluginAccount['writeControl']>> = {},
): NonNullable<RuntimePluginAccount['writeControl']> {
  return {
    available: true,
    enabled: false,
    disclaimerVersion: 2,
    acceptedVersion: null,
    acceptedAt: null,
    disclaimerText:
      '开启后会以你的真实微博身份发布、编辑、删除、评论、回复、转发、点赞或关注；默认逐次确认。',
    preapproval: {
      available: true,
      enabled: false,
      disclaimerVersion: 1,
      acceptedVersion: null,
      acceptedAt: null,
      disclaimerText:
        '开启后所有 Agent 可直接发布微博、评论、回复、转发、点赞、关注、编辑和永久删除，不再展示逐次确认卡。',
    },
    ...overrides,
  }
}

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 当前屏上某插件的设置卡片（详情页里）；不在屏上返回 undefined。 */
function cardOnScreen(label: string): HTMLElement | undefined {
  return screen
    .queryAllByText(label)
    .map((n) => n.closest("[data-connector-card]"))
    .find((n): n is HTMLElement => n instanceof HTMLElement);
}

/**
 * 定位某插件的设置卡片。OCV5-383 起一级列表只有「名称 + 状态 + 启用开关」，设置都在点进去的详情页里：
 * 卡片不在屏上时先（必要时返回列表）点开这个插件。
 */
function providerCard(label: string): HTMLElement {
  let el = cardOnScreen(label);
  if (!el) {
    const back = screen.queryByRole("button", { name: "返回插件列表" });
    if (back) fireEvent.click(back);
    const row = screen.queryByRole("button", { name: new RegExp(`^${escapeRe(label)}：`) });
    if (row) fireEvent.click(row);
    el = cardOnScreen(label);
  }
  expect(el).toBeTruthy();
  return el as HTMLElement;
}

/** 等列表加载出这个插件，再点进它的详情页（OCV5-383）。 */
async function openPlugin(label: string): Promise<HTMLElement> {
  if (!cardOnScreen(label)) {
    const back = screen.queryByRole("button", { name: "返回插件列表" });
    if (back) fireEvent.click(back);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${escapeRe(label)}：`) }));
  }
  return providerCard(label);
}

/** 账号行「⋯」（改名 / 重新登录 / 解绑都在这里）的触发器名。 */
const ACCOUNT_MENU = /^账号「.*」的更多操作$/;

/** radix DropdownMenu 在 pointerdown 开启（click 不够），jsdom 里直接发。 */
function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

/** 打开「⋯」并返回其中的菜单项。 */
async function menuItem(trigger: HTMLElement, name: string | RegExp): Promise<HTMLElement> {
  openMenu(trigger);
  return screen.findByRole("menuitem", { name });
}

/** 打开「⋯」并选中菜单项。 */
async function chooseMenuItem(trigger: HTMLElement, name: string | RegExp) {
  fireEvent.click(await menuItem(trigger, name));
}

describe("ConnectorsTab 目录渲染", () => {
  test("渲染 5 个 provider 卡:中文名/描述/读写能力标注(github 只读)", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    render(<ConnectorsTab auth={auth} />);

    expect(await screen.findByText("WebDAV 网盘")).toBeInTheDocument();
    // OCV5-383：一级列表每个插件一行，说明与能力标注在详情页里。
    // UI-5（体验官 #36）：还没连上的插件行尾是「连接」，不出「开着却未连接」的启用开关。
    for (const p of PROVIDERS) {
      expect(screen.getByRole("button", { name: `${p.label}：未连接，打开设置` })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: `连接「${p.label}」` })).toBeInTheDocument();
      expect(screen.queryByRole("switch", { name: `启用「${p.label}」` })).not.toBeInTheDocument();
      expect(screen.queryByText(p.description)).not.toBeInTheDocument();
    }
    for (const p of PROVIDERS) {
      const card = providerCard(p.label);
      expect(within(card).getByText(p.description)).toBeInTheDocument();
      // github 标「只读」,其余标「可读写」
      expect(within(card).getByText(p.id === "github" ? "只读" : "可读写")).toBeInTheDocument();
    }
  });

  test("已绑多账号:同 provider 多行,显示 displayName/accountHint/绑定状态", async () => {
    mockedGetConnectors.mockResolvedValue(
      catalog([conn(), conn({ id: "12", displayName: "", accountHint: "b***@163.com" })]),
    );
    render(<ConnectorsTab auth={auth} />);
    await openPlugin('邮箱')

    expect(await screen.findByText("工作邮箱")).toBeInTheDocument();
    const card = providerCard("邮箱");
    expect(within(card).getByText("已绑定 2 个账号")).toBeInTheDocument();
    expect(within(card).getByText("a***@qq.com")).toBeInTheDocument();
    // 无 displayName 的行回退 accountHint 作主名,元信息行不再重复渲染同一串（manage 审计 M-18）
    expect(within(card).getAllByText("b***@163.com")).toHaveLength(1);
    expect(within(card).getAllByText("正常")).toHaveLength(2);
    // 已绑 provider 的按钮变为「添加账号」
    expect(within(card).getByRole("button", { name: "添加账号" })).toBeInTheDocument();
  });

  test("RELINK_REQUIRED:显示需要重新绑定引导与重新绑定按钮", async () => {
    mockedGetConnectors.mockResolvedValue(
      catalog([conn({ status: "error", lastErrorCode: "RELINK_REQUIRED" })]),
    );
    render(<ConnectorsTab auth={auth} />);
    await openPlugin('邮箱')

    expect(await screen.findByText("需要重新绑定")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新绑定" })).toBeInTheDocument();
    expect(screen.queryByText("正常")).not.toBeInTheDocument();
  });

  test("其他 error 码:映射为中文文案(不裸露码)", async () => {
    mockedGetConnectors.mockResolvedValue(
      catalog([conn({ status: "error", lastErrorCode: "INVALID_CREDENTIALS" })]),
    );
    render(<ConnectorsTab auth={auth} />);
    await openPlugin('邮箱')

    expect(await screen.findByText("凭据校验失败，请检查账号或授权码后重试")).toBeInTheDocument();
    expect(screen.queryByText("INVALID_CREDENTIALS")).not.toBeInTheDocument();
  });
});

describe("ConnectorsTab 表单驱动绑定", () => {
  test("imap:formFields 生成表单,password 字段用密码框,顶部有引导链接", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("邮箱");

    fireEvent.click(within(providerCard("邮箱")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("绑定 邮箱")).toBeInTheDocument();
    // 顶部引导:helpText + helpUrl 链接
    expect(within(dialog).getByText(/QQ 邮箱需使用授权码而非登录密码/)).toBeInTheDocument();
    const help = within(dialog).getByRole("link", { name: /查看指引/ });
    expect(help).toHaveAttribute("href", "https://example.com/qq-auth-code");
    // password 字段 → 密码框
    const authCode = within(dialog).getByLabelText(/授权码/) as HTMLInputElement;
    expect(authCode.type).toBe("password");
    const email = within(dialog).getByLabelText(/邮箱地址/) as HTMLInputElement;
    expect(email.type).toBe("text");
  });

  test("必填未填提交钮禁用;填齐后提交调 bindConnector(fields+displayName)并刷新目录", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedBind.mockResolvedValue({ connection: conn() });
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("邮箱");

    fireEvent.click(within(providerCard("邮箱")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "绑定" });
    expect(submit).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText(/邮箱地址/), { target: { value: "a@qq.com" } });
    fireEvent.change(within(dialog).getByLabelText(/授权码/), { target: { value: "authcode123" } });
    fireEvent.change(within(dialog).getByLabelText(/备注名/), { target: { value: "工作邮箱" } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() =>
      expect(mockedBind).toHaveBeenCalledWith(auth, "imap", {
        fields: { email: "a@qq.com", authCode: "authcode123" },
        displayName: "工作邮箱",
      }),
    );
    // 绑定成功 → 目录 reload（初始 1 次 + 成功后 1 次）
    await waitFor(() => expect(mockedGetConnectors).toHaveBeenCalledTimes(2));
  });

  test("绑定失败:错误码映射中文文案展示在弹层内", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedBind.mockRejectedValue(
      new ApiError({ status: 400, message: "raw upstream", code: "INVALID_CREDENTIALS" }),
    );
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("Notion");

    fireEvent.click(within(providerCard("Notion")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/Integration Token/), {
      target: { value: "secret_token" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "绑定" }));

    expect(
      await within(dialog).findByText("凭据校验失败，请检查账号或授权码后重试"),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText("INVALID_CREDENTIALS")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("raw upstream")).not.toBeInTheDocument();
  });

  test("feishu(BYOA):填 client 凭据 → 前往授权 → startConnectorOAuth", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    // 返回后组件整页跳转;jsdom 不实现导航,仅断言 API 入参
    mockedOAuthStart.mockResolvedValue({ authorizeUrl: "https://open.feishu.cn/authorize?x=1" });
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("飞书");

    fireEvent.click(within(providerCard("飞书")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/App ID/), { target: { value: "cli_x" } });
    fireEvent.change(within(dialog).getByLabelText(/App Secret/), { target: { value: "sec_y" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "前往授权" }));

    await waitFor(() =>
      expect(mockedOAuthStart).toHaveBeenCalledWith(auth, "feishu", {
        clientId: "cli_x",
        clientSecret: "sec_y",
        displayName: undefined,
      }),
    );
  });

  test("github:绑定按钮直接走现有 GitHub OAuth 入口,不开表单弹层", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedGithubStart.mockResolvedValue({
      authorizeUrl: "https://github.com/login/oauth",
      state: "s",
    });
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("GitHub");

    fireEvent.click(within(providerCard("GitHub")).getByRole("button", { name: "绑定" }));
    await waitFor(() => expect(mockedGithubStart).toHaveBeenCalledWith(auth));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("ConnectorsTab 已绑管理", () => {
  test("解绑走二次确认,确认后调 deleteConnector 并刷新", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    mockedDelete.mockResolvedValue(undefined);
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("邮箱");
    await screen.findByText("工作邮箱");

    await chooseMenuItem(screen.getByRole("button", { name: ACCOUNT_MENU }), "解绑");
    // 二次确认弹层
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/解绑「工作邮箱」/)).toBeInTheDocument();
    expect(mockedDelete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "解绑" }));

    await waitFor(() => expect(mockedDelete).toHaveBeenCalledWith(auth, "11"));
    await waitFor(() => expect(mockedGetConnectors).toHaveBeenCalledTimes(2));
  });

  test("备注名行内编辑:Enter 保存 → renameConnector", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    mockedRename.mockResolvedValue(undefined);
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("邮箱");
    await screen.findByText("工作邮箱");

    await chooseMenuItem(screen.getByRole("button", { name: ACCOUNT_MENU }), "编辑备注名");
    const input = screen.getByLabelText("备注名") as HTMLInputElement;
    expect(input.value).toBe("工作邮箱");
    fireEvent.change(input, { target: { value: "私人邮箱" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(mockedRename).toHaveBeenCalledWith(auth, "11", "私人邮箱"));
  });
});

describe("ConnectorsTab 声明式连接器（统一界面）", () => {
  test("市场连接器有新版本时从管理中心更新精确版本 pin", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclManagement.mockResolvedValue({
      connectors: [
        managementEntry({
          installedVersion: "1.0.0",
          installedVersionId: "42",
          latestVersion: "2.0.0",
          latestVersionId: "84",
          updateAvailable: true,
        }),
      ],
      connections: [],
    });
    mockedInstallMarketplace.mockResolvedValue({
      ok: true,
      slug: "linear",
      kind: "connector",
      version: "2.0.0",
      note: "updated",
      installedDeps: 0,
      installedCapabilities: [],
      skippedOptional: [],
      needsAuthorization: ["linear"],
      ready: false,
    });
    render(<ConnectorsTab auth={auth} />);

    await openPlugin("Linear");
    const card = providerCard("Linear");
    // 「可更新」是一行元信息里的安静词；动作本身在「⋯」里，带上目标版本。
    expect(within(card).getByText("可更新")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /更新/ })).not.toBeInTheDocument();
    await chooseMenuItem(
      within(card).getByRole("button", { name: "Linear的更多操作" }),
      "更新到 v2.0.0",
    );

    await waitFor(() => expect(mockedInstallMarketplace).toHaveBeenCalledWith(auth, "84"));
    await waitFor(() => expect(mockedGetConnectors).toHaveBeenCalledTimes(2));
  });

  test("无绑定账号的市场连接器可从管理中心二次确认卸载", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclManagement.mockResolvedValue({
      connectors: [managementEntry()],
      connections: [],
    });
    mockedUninstallMarketplace.mockResolvedValue({ ok: true });
    render(<ConnectorsTab auth={auth} />);

    await openPlugin("Linear");
    expect(within(providerCard("Linear")).queryByRole("button", { name: "卸载" })).not.toBeInTheDocument();
    await chooseMenuItem(
      within(providerCard("Linear")).getByRole("button", { name: "Linear的更多操作" }),
      "卸载",
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/卸载插件「Linear」/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "卸载" }));

    await waitFor(() => expect(mockedUninstallMarketplace).toHaveBeenCalledWith(auth, "linear"));
    await waitFor(() => expect(mockedGetConnectors).toHaveBeenCalledTimes(2));
  });

  test("声明式 catalog 渲染成卡片:label/描述/能力标注(只读动作→只读)", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({ connectors: [declEntry()] });
    render(<ConnectorsTab auth={auth} />);
    await openPlugin('Linear')

    expect(await screen.findByText("Linear")).toBeInTheDocument();
    expect(screen.getByText("声明式：检索与创建 Linear issue")).toBeInTheDocument();
    // actions 仅 read → 只读（write/send 才可读写）
    expect(within(providerCard("Linear")).getByText("只读")).toBeInTheDocument();
  });

  test("写动作声明式连接器标注为可读写", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({
      connectors: [declEntry({ actions: [{ id: "create", effect: "write" }] })],
    });
    render(<ConnectorsTab auth={auth} />);

    await openPlugin("Linear");
    expect(within(providerCard("Linear")).getByText("可读写")).toBeInTheDocument();
  });

  test("去重(声明式优先):v1 与声明式同 slug(notion)只渲染声明式版一张卡", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({
      connectors: [
        declEntry({
          slug: "notion",
          label: "Notion（声明式）",
          description: "声明式 Notion 引擎",
          actions: [{ id: "create", effect: "write" }],
        }),
      ],
    });
    render(<ConnectorsTab auth={auth} />);

    // 声明式 notion 卡渲染
    expect(await screen.findByText("Notion（声明式）")).toBeInTheDocument();
    // v1 notion 被去重(其描述与裸 label "Notion" 均不再出现)
    expect(screen.queryByText("读取与创建 Notion 页面")).not.toBeInTheDocument();
    expect(screen.queryByText("Notion")).not.toBeInTheDocument();
  });

  test("同 slug 的 v1 已绑连接仍合并展示，并按连接来源走 v1 解绑", async () => {
    mockedGetConnectors.mockResolvedValue(
      catalog([
        conn({
          id: "88",
          provider: "notion",
          displayName: "旧版 Notion",
          accountHint: "workspace-v1",
        }),
      ]),
    );
    mockedDeclCatalog.mockResolvedValue({
      connectors: [
        declEntry({
          slug: "notion",
          label: "Notion（声明式）",
          description: "声明式 Notion 引擎",
        }),
      ],
    });
    mockedDelete.mockResolvedValue();
    render(<ConnectorsTab auth={auth} />);

    await screen.findByText("Notion（声明式）");
    const card = providerCard("Notion（声明式）");
    expect(within(card).getByText("旧版 Notion")).toBeInTheDocument();
    expect(within(card).getByText("已绑定 1 个账号")).toBeInTheDocument();
    await chooseMenuItem(within(card).getByRole("button", { name: ACCOUNT_MENU }), "解绑");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "解绑" }));
    await waitFor(() => expect(mockedDelete).toHaveBeenCalledWith(auth, "88"));
    expect(mockedDeclUnbind).not.toHaveBeenCalled();
  });

  test("声明式 bind:按 requiredBindSources 渲染字段→提交调 bindDeclarativeConnector(versionId+secrets)→reload", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({
      connectors: [
        declEntry({
          versionId: 77,
          requiredBindSources: ["client_id", "client_secret"],
          actions: [{ id: "create", effect: "write" }],
        }),
      ],
    });
    mockedDeclBind.mockResolvedValue({ connection: { id: "d1", rebound: false } });
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("Linear");

    fireEvent.click(within(providerCard("Linear")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("绑定 Linear")).toBeInTheDocument();
    // source → 表单字段元数据：client_id=text, client_secret=password
    const cid = within(dialog).getByLabelText(/应用 ID/) as HTMLInputElement;
    const csec = within(dialog).getByLabelText(/应用密钥/) as HTMLInputElement;
    expect(cid.type).toBe("text");
    expect(csec.type).toBe("password");

    const submit = within(dialog).getByRole("button", { name: "绑定" });
    expect(submit).toBeDisabled();
    fireEvent.change(cid, { target: { value: "cid_x" } });
    fireEvent.change(csec, { target: { value: "csec_y" } });
    fireEvent.change(within(dialog).getByLabelText(/备注名/), { target: { value: "团队账号" } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() =>
      expect(mockedDeclBind).toHaveBeenCalledWith(auth, {
        versionId: 77,
        secrets: { client_id: "cid_x", client_secret: "csec_y" },
        displayName: "团队账号",
      }),
    );
    // 非回归：非 oauth2 authMode 绝不走授权重定向流
    expect(mockedDeclOauthStart).not.toHaveBeenCalled();
    // 成功 → 目录 reload（getConnectors 初始 1 + 成功后 1）
    await waitFor(() => expect(mockedGetConnectors).toHaveBeenCalledTimes(2));
  });

  test("oauth2-auth-code:弹层渲染 client 凭据字段,提交钮文案为「前往授权」(非「绑定」)", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({
      connectors: [
        declEntry({
          authMode: "oauth2-auth-code",
          requiredBindSources: ["client_id", "client_secret"],
        }),
      ],
    });
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("Linear");

    fireEvent.click(within(providerCard("Linear")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("绑定 Linear")).toBeInTheDocument();
    // 字段仍由 requiredBindSources + bindFieldMeta 驱动（client_id=text / client_secret=password）
    const cid = within(dialog).getByLabelText(/应用 ID/) as HTMLInputElement;
    const csec = within(dialog).getByLabelText(/应用密钥/) as HTMLInputElement;
    expect(cid.type).toBe("text");
    expect(csec.type).toBe("password");
    // oauth2 → 提交钮是「前往授权」，且不存在「绑定」提交钮（直填 bind 会被后端硬拒）
    expect(within(dialog).getByRole("button", { name: "前往授权" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "绑定" })).not.toBeInTheDocument();
    // oauth2 专属引导文案
    expect(within(dialog).getByText(/前往授权后即可完成绑定/)).toBeInTheDocument();
  });

  test("oauth2-auth-code:填 client 凭据提交 → startDeclarativeOauth(versionId+client 凭据),不调 bindDeclarativeConnector", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({
      connectors: [
        declEntry({
          versionId: 88,
          authMode: "oauth2-auth-code",
          requiredBindSources: ["client_id", "client_secret"],
          actions: [{ id: "create", effect: "write" }],
        }),
      ],
    });
    // 返回后组件整页跳转；jsdom 不实现导航（既有 Not implemented: navigation 告警），仅断言 API 入参
    mockedDeclOauthStart.mockResolvedValue({
      authorizeUrl: "https://linear.app/oauth/authorize?x=1",
    });
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("Linear");

    fireEvent.click(within(providerCard("Linear")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "前往授权" });
    expect(submit).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText(/应用 ID/), { target: { value: "cli_x" } });
    fireEvent.change(within(dialog).getByLabelText(/应用密钥/), { target: { value: "sec_y" } });
    fireEvent.change(within(dialog).getByLabelText(/备注名/), { target: { value: "我的应用" } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() =>
      expect(mockedDeclOauthStart).toHaveBeenCalledWith(auth, {
        versionId: 88,
        clientId: "cli_x",
        clientSecret: "sec_y",
        displayName: "我的应用",
      }),
    );
    // oauth2 连接器绝不走直填 bind（后端硬拒 BAD_REQUEST）
    expect(mockedDeclBind).not.toHaveBeenCalled();
  });

  test("oauth2 platform 模式:零凭据字段,一键「前往授权」(读 clientProvisioning,非从空数组反推)", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({
      connectors: [
        declEntry({
          versionId: 99,
          authMode: "oauth2-auth-code",
          clientProvisioning: "platform",
          requiredBindSources: [], // 平台已注册 App → 用户什么都不用填
        }),
      ],
    });
    mockedDeclOauthStart.mockResolvedValue({ authorizeUrl: "https://linear.app/oauth/authorize" });
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("Linear");

    fireEvent.click(within(providerCard("Linear")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    // 零凭据字段（不该出现 client_id / client_secret 输入框）
    expect(within(dialog).queryByLabelText(/应用 ID/)).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/应用密钥/)).not.toBeInTheDocument();
    // 一键授权专属文案（不是 BYOA 的「填写你的自建应用凭据」）
    expect(within(dialog).getByText(/无需填写任何凭据/)).toBeInTheDocument();
    // 无必填项 → 按钮直接可点
    const submit = within(dialog).getByRole("button", { name: "前往授权" });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() =>
      expect(mockedDeclOauthStart).toHaveBeenCalledWith(auth, {
        versionId: 99,
        clientId: "",
        clientSecret: "",
        displayName: undefined,
      }),
    );
    expect(mockedDeclBind).not.toHaveBeenCalled();
  });

  test("oauth2-auth-code:发起授权失败 → 弹层内中文文案(不裸露码)", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({
      connectors: [
        declEntry({
          authMode: "oauth2-auth-code",
          requiredBindSources: ["client_id", "client_secret"],
        }),
      ],
    });
    mockedDeclOauthStart.mockRejectedValue(
      new ApiError({ status: 503, message: "raw internal", code: "CONNECTOR_UNAVAILABLE" }),
    );
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("Linear");

    fireEvent.click(within(providerCard("Linear")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/应用 ID/), { target: { value: "cli_x" } });
    fireEvent.change(within(dialog).getByLabelText(/应用密钥/), { target: { value: "sec_y" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "前往授权" }));

    expect(
      await within(dialog).findByText("该插件暂不可用，请稍后重试或联系管理员"),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText("CONNECTOR_UNAVAILABLE")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("raw internal")).not.toBeInTheDocument();
  });

  test("声明式已绑连接:支持自定义改名（走声明式接口非 v1）；解绑确认后调 unbindDeclarativeConnector(非 v1 deleteConnector)", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({
      connectors: [declEntry({ actions: [{ id: "create", effect: "write" }] })],
    });
    mockedDeclConnections.mockResolvedValue({
      connections: [
        {
          id: "dc1",
          slug: "linear",
          displayName: "我的 Linear",
          accountHint: "team-x",
          status: "active",
          lastErrorCode: null,
          createdAt: "2026-07-11T00:00:00.000Z",
        },
      ],
    });
    mockedDeclUnbind.mockResolvedValue(undefined);
    const declRenameSpy = vi
      .spyOn(declarativeConnectorsApi, "renameConnection")
      .mockResolvedValue({ ok: true, connection: { id: "dc1", displayName: "产品研发 Linear" } });

    try {
      render(
        <ToastProvider>
          <ConnectorsTab auth={auth} />
        </ToastProvider>,
      );
      await openPlugin("Linear");
      await screen.findByText("我的 Linear");

      const card = providerCard("Linear");
      // 声明式连接行现在支持「编辑备注名」且走声明式 PATCH 接口（不误调 v1 renameConnector）
      await chooseMenuItem(within(card).getByRole("button", { name: ACCOUNT_MENU }), "编辑备注名");
      const input = within(card).getByRole("textbox", { name: "备注名" });
      fireEvent.change(input, { target: { value: "产品研发 Linear" } });
      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() =>
        expect(declRenameSpy).toHaveBeenCalledWith(auth, "dc1", "产品研发 Linear"),
      );
      expect(mockedRename).not.toHaveBeenCalled();

      await chooseMenuItem(within(card).getByRole("button", { name: ACCOUNT_MENU }), "解绑");
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(/解绑「/)).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "解绑" }));

      await waitFor(() => expect(mockedDeclUnbind).toHaveBeenCalledWith(auth, "dc1"));
      // 走声明式解绑，绝不误调 v1 deleteConnector
      expect(mockedDelete).not.toHaveBeenCalled();
    } finally {
      declRenameSpy.mockRestore();
    }
  });

  test("P1-2：声明式连接器真实展示 error 状态、Token 过期警示，并支持点击「测试连接」探活恢复", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({
      connectors: [
        declEntry({
          slug: "linear",
          label: "Linear",
          authMode: "oauth2-auth-code",
          actions: [{ id: "list", effect: "read" }],
        }),
      ],
    });
    mockedDeclConnections.mockResolvedValue({
      connections: [
        {
          id: "dc-err",
          slug: "linear",
          displayName: "失效账号",
          accountHint: "broken@team.dev",
          status: "error",
          lastErrorCode: "UPSTREAM_AUTH_FAILED",
          lastVerifiedAt: "2026-12-04T00:00:00.000Z",
          tokenExpiresAt: null,
          tokenStatus: "unknown",
          createdAt: "2026-12-01T00:00:00.000Z",
        },
        {
          id: "dc-exp",
          slug: "linear",
          displayName: "过期令牌账号",
          accountHint: "expired@team.dev",
          status: "active",
          lastErrorCode: null,
          lastVerifiedAt: "2026-12-04T00:00:00.000Z",
          tokenExpiresAt: "2020-01-01T00:00:00.000Z",
          tokenStatus: "expired",
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });

    const probeSpy = vi.spyOn(declarativeConnectorsApi, "probeConnection").mockResolvedValue({
      ok: true,
      latencyMs: 85,
      connection: {
        id: "dc-err",
        slug: "linear",
        displayName: "失效账号",
        accountHint: "broken@team.dev",
        status: "active",
        lastErrorCode: null,
        lastVerifiedAt: "2026-12-05T10:00:00.000Z",
        tokenExpiresAt: null,
        tokenStatus: "unknown",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    });

    try {
      render(
        <ToastProvider>
          <ConnectorsTab auth={auth} />
        </ToastProvider>,
      );
      await openPlugin("Linear");
      const card = providerCard("Linear");

      // 1. 告别硬编码绿点：error 行显示「连接异常」+ 凭据校验失败提示；过期行显示「凭据已过期」警告
      expect(await within(card).findByText("连接异常")).toBeInTheDocument();
      expect(within(card).getByText(/凭据校验失败/)).toBeInTheDocument();
      expect(within(card).getByText("凭据已过期")).toBeInTheDocument();
      expect(within(card).getByText(/访问令牌已过期/)).toBeInTheDocument();

      // 2. 点击「测试连接」发起真实探活，成功后就地恢复为「正常」并弹成功提示
      const probeBtn = within(card).getByRole("button", { name: "测试连接「失效账号」" });
      fireEvent.click(probeBtn);

      await waitFor(() => expect(probeSpy).toHaveBeenCalledWith(auth, "dc-err"));
      expect(await screen.findByText(/连接正常（85ms）/)).toBeInTheDocument();
      await waitFor(() => expect(within(card).queryByText("连接异常")).not.toBeInTheDocument());
      expect(within(card).getByText("正常")).toBeInTheDocument();
    } finally {
      probeSpy.mockRestore();
    }
  });

  test("非回归:v1 独有 provider(webdav)仍渲染且绑定走 v1 表单弹层", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockResolvedValue({ connectors: [declEntry()] });
    render(<ConnectorsTab auth={auth} />);
    await openPlugin("WebDAV 网盘");

    fireEvent.click(within(providerCard("WebDAV 网盘")).getByRole("button", { name: "绑定" }));
    const dialog = await screen.findByRole("dialog");
    // v1 BindDialog：formFields 驱动的字段（服务器地址/账号/应用密码）
    expect(within(dialog).getByText("绑定 WebDAV 网盘")).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/服务器地址/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/应用密码/)).toBeInTheDocument();
  });

  test("非回归降级:声明式接口拉取失败仍显示完整 v1 列表,不弹整体错误", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclCatalog.mockRejectedValue(new Error("boom"));
    mockedDeclConnections.mockRejectedValue(new Error("boom"));
    render(<ConnectorsTab auth={auth} />);

    expect(await screen.findByText('WebDAV 网盘')).toBeInTheDocument()
    for (const p of PROVIDERS) {
      expect(screen.getByRole('button', { name: `${p.label}：未连接，打开设置` })).toBeInTheDocument()
    }
    expect(screen.queryByText('加载应用连接失败')).not.toBeInTheDocument()
    warn.mockRestore()
  })
})

describe('ConnectorsTab 通用 Plugin 账号', () => {
  test('旧版 Plugin 无账号时可直接更新到市场当前版本', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [
        {
          ...knowledgePlanetPlugin(),
          installedVersion: '1.0.0',
          latestVersionId: '202',
          latestVersion: '1.2.0',
          installedCurrent: false,
          updateAvailable: true,
        },
      ],
      accounts: [],
    })
    mockedInstallMarketplace.mockResolvedValue({
      ok: true,
      slug: 'knowledge-planet',
      kind: 'connector',
      version: '1.2.0',
      note: 'updated',
      installedDeps: 0,
      installedCapabilities: [],
      skippedOptional: [],
      needsAuthorization: ['knowledge-planet'],
      ready: false,
    })
    render(<ConnectorsTab auth={auth} />)

    await openPlugin('知识星球')
    const card = providerCard('知识星球')
    expect(within(card).getByText('可更新')).toBeInTheDocument()
    await chooseMenuItem(
      within(card).getByRole('button', { name: '知识星球的更多操作' }),
      '更新到 v1.2.0',
    )

    await waitFor(() => expect(mockedInstallMarketplace).toHaveBeenCalledWith(auth, '202'))
  })

  test('旧版 Plugin 有账号时保留恢复入口并要求先解绑再更新', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [
        {
          ...knowledgePlanetPlugin(),
          latestVersionId: '202',
          latestVersion: '1.2.0',
          installedCurrent: false,
          updateAvailable: true,
        },
      ],
      accounts: [
        {
          id: '901',
          provider: 'knowledge-planet',
          pluginType: 'managed-browser',
          displayName: '旧版知识星球',
          accountHint: '微信扫码账号',
          status: 'active',
          actions: [{ id: 'list_groups', description: '列出星球', readOnly: true }],
          versionId: '101',
          executable: false,
          writeControl: knowledgePlanetWriteControl(),
        },
      ],
    })
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')

    await screen.findByText('旧版知识星球')
    const card = providerCard('知识星球')
    expect(within(card).getByText('需先更新')).toBeInTheDocument()
    // 不再常驻橙色段落；拦截原因出现在尝试更新 / 卸载的「⋯」菜单里，菜单项禁用。
    expect(within(card).queryByText(/需先解绑/)).not.toBeInTheDocument()
    const update = await menuItem(
      within(card).getByRole('button', { name: '知识星球的更多操作' }),
      '更新到 v1.2.0',
    )
    expect(update).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('menuitem', { name: '卸载' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('menu')).toHaveTextContent('更新或卸载前需先解绑全部账号')
    fireEvent.click(update)
    expect(mockedInstallMarketplace).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    const unbind = await menuItem(within(card).getByRole('button', { name: ACCOUNT_MENU }), '解绑')
    expect(unbind).not.toHaveAttribute('aria-disabled')
  })

  test('受管 Plugin 登录过期后明确提示重新授权并保留解绑入口', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [knowledgePlanetPlugin()],
      accounts: [
        {
          id: '901',
          provider: 'knowledge-planet',
          pluginType: 'managed-browser',
          displayName: '过期的知识星球账号',
          accountHint: '微信扫码账号',
          status: 'error',
          actions: [{ id: 'list_groups', description: '列出星球', readOnly: true }],
          versionId: '101',
          executable: false,
          writeControl: knowledgePlanetWriteControl(),
        },
      ],
    })
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')

    await screen.findByText('过期的知识星球账号')
    const card = providerCard('知识星球')
    expect(within(card).getByText('需重新授权')).toBeInTheDocument()
    // 需要修复时，修复动作直接出现在账号行上（安静文字按钮）；解绑仍在「⋯」里。
    expect(within(card).getByRole('button', { name: '重新扫码授权' })).toBeEnabled()
    const unbind = await menuItem(within(card).getByRole('button', { name: ACCOUNT_MENU }), '解绑')
    expect(unbind).not.toHaveAttribute('aria-disabled')
  })

  test('无账号的运行时 Plugin 可二次确认卸载', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [knowledgePlanetPlugin()], accounts: [] })
    mockedUninstallMarketplace.mockResolvedValue({ ok: true })
    render(<ConnectorsTab auth={auth} />)

    await openPlugin('知识星球')
    await chooseMenuItem(
      within(providerCard('知识星球')).getByRole('button', { name: '知识星球的更多操作' }),
      '卸载',
    )
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/卸载插件「知识星球」/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '卸载' }))

    await waitFor(() =>
      expect(mockedUninstallMarketplace).toHaveBeenCalledWith(auth, 'knowledge-planet'),
    )
  })

  test('知识星球已安装但未授权时提供微信扫码流程，关闭会取消并销毁会话', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [knowledgePlanetPlugin()], accounts: [] })
    mockedKnowledgeStart.mockResolvedValue({
      sessionId: '11111111-1111-4111-8111-111111111111',
      status: 'waiting_for_scan',
      qrReady: true,
      createdAt: '2026-07-16T00:00:00.000Z',
      expiresAt: '2026-07-16T00:04:00.000Z',
    })
    mockedKnowledgeStatus.mockImplementation(() => new Promise(() => {}))
    mockedKnowledgeQr.mockResolvedValue(new Blob(['png'], { type: 'image/png' }))
    mockedKnowledgeCancel.mockResolvedValue({
      sessionId: '11111111-1111-4111-8111-111111111111',
      status: 'cancelled',
      qrReady: false,
      createdAt: '2026-07-16T00:00:00.000Z',
      expiresAt: '2026-07-16T00:04:00.000Z',
    })
    const createObjectUrl = vi.fn(() => 'blob:knowledge-planet-qr')
    const revokeObjectUrl = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectUrl })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrl })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    expect(within(providerCard('知识星球')).getByText('隔离运行')).toBeInTheDocument()
    fireEvent.click(within(providerCard('知识星球')).getByRole('button', { name: '微信扫码授权' }))
    const dialog = await screen.findByRole('dialog')
    const start = within(dialog).getByRole('button', { name: '同意并生成二维码' })
    expect(start).toBeEnabled()
    expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument()
    fireEvent.click(start)

    expect(await within(dialog).findByAltText('知识星球微信登录二维码')).toHaveAttribute(
      'src',
      'blob:knowledge-planet-qr',
    )
    expect(mockedKnowledgeStart).toHaveBeenCalledWith(auth)
    expect(mockedKnowledgeQr).toHaveBeenCalledWith(auth, '11111111-1111-4111-8111-111111111111')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() =>
      expect(mockedKnowledgeCancel).toHaveBeenCalledWith(
        auth,
        '11111111-1111-4111-8111-111111111111',
      ),
    )
  })

  test('微博使用微博客户端扫码，并提供可单独打开的实时二维码链接', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [weiboPlugin()], accounts: [] })
    mockedWeiboStart.mockResolvedValue({
      sessionId: '33333333-3333-4333-8333-333333333333',
      status: 'waiting_for_scan',
      qrReady: true,
      createdAt: '2026-07-18T00:00:00.000Z',
      expiresAt: '2026-07-18T00:04:00.000Z',
    })
    mockedWeiboStatus.mockImplementation(() => new Promise(() => {}))
    mockedWeiboQr.mockResolvedValue(new Blob(['png'], { type: 'image/png' }))
    mockedWeiboCancel.mockResolvedValue({
      sessionId: '33333333-3333-4333-8333-333333333333',
      status: 'cancelled',
      qrReady: false,
      createdAt: '2026-07-18T00:00:00.000Z',
      expiresAt: '2026-07-18T00:04:00.000Z',
    })
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:weibo-qr'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('微博')
    fireEvent.click(within(providerCard('微博')).getByRole('button', { name: '微博扫码授权' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('授权微博')).toBeInTheDocument()
    expect(within(dialog).getByText(/微博客户端扫码一次即可复用登录/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '同意并生成二维码' }))

    expect(await within(dialog).findByAltText('微博登录二维码')).toHaveAttribute(
      'src',
      'blob:weibo-qr',
    )
    expect(within(dialog).getByRole('link', { name: '单独打开二维码' })).toHaveAttribute(
      'target',
      '_blank',
    )
    expect(mockedWeiboStart).toHaveBeenCalledWith(auth)
    expect(mockedWeiboQr).toHaveBeenCalledWith(auth, '33333333-3333-4333-8333-333333333333')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() =>
      expect(mockedWeiboCancel).toHaveBeenCalledWith(auth, '33333333-3333-4333-8333-333333333333'),
    )
  })

  test('当前版本微博账号始终可原位重新登录，扫码成功前不销毁旧连接', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [weiboPlugin()],
      accounts: [
        {
          id: '902',
          provider: 'weibo',
          pluginType: 'managed-browser',
          displayName: '我的微博',
          accountHint: '微博扫码账号',
          status: 'active',
          actions: [{ id: 'list_home_posts', description: '读取首页微博', readOnly: true }],
          versionId: '301',
          executable: true,
          writeControl: weiboWriteControl(),
        },
      ],
    })
    mockedWeiboStart.mockResolvedValue({
      sessionId: '36363636-3636-4636-8636-363636363636',
      status: 'waiting_for_scan',
      qrReady: false,
      createdAt: '2026-08-08T00:00:00.000Z',
      expiresAt: '2026-08-08T00:04:00.000Z',
    })
    mockedWeiboStatus.mockImplementation(() => new Promise(() => {}))

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('微博');
    await screen.findByText('我的微博')
    // 健康账号的「重新扫码登录」不占行面，收在账号「⋯」里。
    expect(
      within(providerCard('微博')).queryByRole('button', { name: '重新扫码登录' }),
    ).not.toBeInTheDocument()
    await chooseMenuItem(
      within(providerCard('微博')).getByRole('button', { name: ACCOUNT_MENU }),
      '重新扫码登录',
    )

    const confirmDialog = await screen.findByRole('dialog')
    expect(within(confirmDialog).getByText(/新扫码成功前会保留当前登录状态/)).toBeInTheDocument()
    expect(within(confirmDialog).getByText(/写入能力和免逐次确认/)).toBeInTheDocument()
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '重新扫码登录' }))

    expect(await screen.findByText('重新登录微博')).toBeInTheDocument()
    const setupDialog = screen.getByRole('dialog')
    fireEvent.click(within(setupDialog).getByRole('button', { name: '同意并生成二维码' }))

    await waitFor(() => expect(mockedWeiboStart).toHaveBeenCalledWith(auth, '902'))
    expect(mockedPluginRevoke).not.toHaveBeenCalled()
  })

  test('微博原位重登只接受目标账号本身的成功结果', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [weiboPlugin()],
      accounts: [
        {
          id: '902',
          provider: 'weibo',
          pluginType: 'managed-browser',
          displayName: '我的微博',
          accountHint: '微博扫码账号',
          status: 'error',
          actions: [{ id: 'list_home_posts', description: '读取首页微博', readOnly: true }],
          versionId: '301',
          executable: false,
          writeControl: weiboWriteControl(),
        },
      ],
    })
    mockedWeiboStart.mockResolvedValue({
      sessionId: '37373737-3737-4737-8737-373737373737',
      status: 'active',
      phase: 'active',
      qrReady: false,
      agentReady: true,
      accountId: '999',
      createdAt: '2026-08-08T00:00:00.000Z',
      expiresAt: '2026-08-08T00:04:00.000Z',
    })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('微博');
    await screen.findByText('我的微博')
    // 登录失效时修复动作直接在账号行上（不必进「⋯」）。
    fireEvent.click(
      within(providerCard('微博')).getByRole('button', { name: '重新扫码登录' }),
    )
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: '重新扫码登录' }),
    )
    const setupDialog = await screen.findByRole('dialog')
    fireEvent.click(within(setupDialog).getByRole('button', { name: '同意并生成二维码' }))

    expect(
      await within(setupDialog).findByText('重新登录结果与目标账号不一致，请重试。'),
    ).toBeInTheDocument()
    expect(within(setupDialog).queryByRole('button', { name: '完成' })).not.toBeInTheDocument()
    expect(mockedPluginRevoke).not.toHaveBeenCalled()
  })

  test('微博安全验证失败时给出可操作指引，未知失败仍使用通用兜底', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [weiboPlugin()], accounts: [] })
    mockedWeiboStart.mockResolvedValueOnce({
      sessionId: '34343434-3434-4434-8434-343434343434',
      status: 'failed',
      phase: 'failed',
      qrReady: false,
      agentReady: true,
      createdAt: '2026-07-25T23:18:46.000Z',
      expiresAt: '2026-07-25T23:22:46.000Z',
      errorCode: 'UPSTREAM_FAILED',
    })

    const { unmount } = render(<ConnectorsTab auth={auth} />)
    await openPlugin('微博')
    fireEvent.click(within(providerCard('微博')).getByRole('button', { name: '微博扫码授权' }))
    let dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '同意并生成二维码' }))

    expect(
      await within(dialog).findByText(/微博触发了安全验证.*请先在微博 App 完成安全验证/),
    ).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '重新授权' })).toBeEnabled()

    unmount()
    mockedWeiboStart.mockResolvedValueOnce({
      sessionId: '35353535-3535-4535-8535-353535353535',
      status: 'failed',
      phase: 'failed',
      qrReady: false,
      agentReady: true,
      createdAt: '2026-07-25T23:19:46.000Z',
      expiresAt: '2026-07-25T23:23:46.000Z',
      errorCode: 'UNKNOWN_FAILURE',
    })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('微博')
    fireEvent.click(within(providerCard('微博')).getByRole('button', { name: '微博扫码授权' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '同意并生成二维码' }))

    expect(await within(dialog).findByText('本次授权未完成，请重试。')).toBeInTheDocument()
    expect(within(dialog).queryByText(/UNKNOWN_FAILURE/)).not.toBeInTheDocument()
  })

  test('知乎使用知乎 App 扫码，并提供可单独打开的实时二维码链接', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [zhihuPlugin()], accounts: [] })
    mockedZhihuStart.mockResolvedValue({
      sessionId: '44444444-4444-4444-8444-444444444444',
      status: 'waiting_for_scan',
      qrReady: true,
      createdAt: '2026-07-18T00:00:00.000Z',
      expiresAt: '2026-07-18T00:04:00.000Z',
    })
    mockedZhihuStatus.mockImplementation(() => new Promise(() => {}))
    mockedZhihuQr.mockResolvedValue(new Blob(['png'], { type: 'image/png' }))
    mockedZhihuCancel.mockResolvedValue({
      sessionId: '44444444-4444-4444-8444-444444444444',
      status: 'cancelled',
      qrReady: false,
      createdAt: '2026-07-18T00:00:00.000Z',
      expiresAt: '2026-07-18T00:04:00.000Z',
    })
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:zhihu-qr'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知乎')
    fireEvent.click(within(providerCard('知乎')).getByRole('button', { name: '知乎扫码授权' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('授权知乎')).toBeInTheDocument()
    expect(within(dialog).getByText(/知乎 App扫码一次即可复用登录/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '同意并生成二维码' }))

    expect(await within(dialog).findByAltText('知乎登录二维码')).toHaveAttribute(
      'src',
      'blob:zhihu-qr',
    )
    expect(within(dialog).getByRole('link', { name: '单独打开二维码' })).toHaveAttribute(
      'target',
      '_blank',
    )
    expect(mockedZhihuStart).toHaveBeenCalledWith(auth)
    expect(mockedZhihuQr).toHaveBeenCalledWith(auth, '44444444-4444-4444-8444-444444444444')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() =>
      expect(mockedZhihuCancel).toHaveBeenCalledWith(auth, '44444444-4444-4444-8444-444444444444'),
    )
  })

  test('当前版本知乎账号始终可原位重新登录，扫码成功前不销毁旧连接', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [zhihuPlugin()],
      accounts: [
        {
          id: '912',
          provider: 'zhihu',
          pluginType: 'managed-browser',
          displayName: '我的知乎',
          accountHint: '知乎扫码账号',
          status: 'active',
          actions: [{ id: 'get_self', description: '读取当前账号', readOnly: true }],
          versionId: '401',
          executable: true,
          writeControl: weiboWriteControl(),
        },
      ],
    })
    mockedZhihuStart.mockResolvedValue({
      sessionId: '46464646-4646-4646-8646-464646464646',
      status: 'waiting_for_scan',
      qrReady: false,
      createdAt: '2026-08-08T00:00:00.000Z',
      expiresAt: '2026-08-08T00:04:00.000Z',
    })
    mockedZhihuStatus.mockImplementation(() => new Promise(() => {}))

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知乎')
    await screen.findByText('我的知乎')
    await chooseMenuItem(
      within(providerCard('知乎')).getByRole('button', { name: ACCOUNT_MENU }),
      '重新扫码登录',
    )

    const confirmDialog = await screen.findByRole('dialog')
    expect(within(confirmDialog).getByText(/新扫码成功前会保留当前登录状态/)).toBeInTheDocument()
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '重新扫码登录' }))

    expect(await screen.findByText('重新登录知乎')).toBeInTheDocument()
    const setupDialog = screen.getByRole('dialog')
    fireEvent.click(within(setupDialog).getByRole('button', { name: '同意并生成二维码' }))

    await waitFor(() => expect(mockedZhihuStart).toHaveBeenCalledWith(auth, '912'))
    expect(mockedPluginRevoke).not.toHaveBeenCalled()
  })

  test('知乎安全验证失败时给出可操作指引，未知失败仍使用通用兜底', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [zhihuPlugin()], accounts: [] })
    mockedZhihuStart.mockResolvedValueOnce({
      sessionId: '45454545-4545-4545-8545-454545454545',
      status: 'failed',
      phase: 'failed',
      qrReady: false,
      agentReady: true,
      createdAt: '2026-07-25T23:18:46.000Z',
      expiresAt: '2026-07-25T23:22:46.000Z',
      errorCode: 'UPSTREAM_FAILED',
    })

    const { unmount } = render(<ConnectorsTab auth={auth} />)
    await openPlugin('知乎')
    fireEvent.click(within(providerCard('知乎')).getByRole('button', { name: '知乎扫码授权' }))
    let dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '同意并生成二维码' }))

    expect(
      await within(dialog).findByText(/知乎触发了风控或安全验证.*请先在知乎 App 完成安全验证/),
    ).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '重新授权' })).toBeEnabled()

    unmount()
    mockedZhihuStart.mockResolvedValueOnce({
      sessionId: '47474747-4747-4747-8747-474747474747',
      status: 'failed',
      phase: 'failed',
      qrReady: false,
      agentReady: true,
      createdAt: '2026-07-25T23:19:46.000Z',
      expiresAt: '2026-07-25T23:23:46.000Z',
      errorCode: 'UNKNOWN_FAILURE',
    })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知乎')
    fireEvent.click(within(providerCard('知乎')).getByRole('button', { name: '知乎扫码授权' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '同意并生成二维码' }))

    expect(await within(dialog).findByText('本次授权未完成，请重试。')).toBeInTheDocument()
    expect(within(dialog).queryByText(/UNKNOWN_FAILURE/)).not.toBeInTheDocument()
  })

  test('知识星球二维码 revision 更新时替换过期图片并回收旧 object URL', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [knowledgePlanetPlugin()], accounts: [] })
    const base = {
      sessionId: '12121212-1212-4212-8212-121212121212',
      status: 'waiting_for_scan' as const,
      phase: 'waiting_for_scan' as const,
      qrReady: true,
      createdAt: '2026-07-18T00:00:00.000Z',
      expiresAt: '2026-07-18T00:04:00.000Z',
    }
    mockedKnowledgeStart.mockResolvedValue({ ...base, qrRevision: 1 })
    mockedKnowledgeStatus.mockResolvedValue({ ...base, qrRevision: 2 })
    mockedKnowledgeQr
      .mockResolvedValueOnce(new Blob(['qr-1'], { type: 'image/png' }))
      .mockResolvedValueOnce(new Blob(['qr-2'], { type: 'image/png' }))
    const createObjectUrl = vi
      .fn()
      .mockReturnValueOnce('blob:knowledge-planet-qr-1')
      .mockReturnValueOnce('blob:knowledge-planet-qr-2')
    const revokeObjectUrl = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectUrl })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrl })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    fireEvent.click(within(providerCard('知识星球')).getByRole('button', { name: '微信扫码授权' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '同意并生成二维码' }))

    const qr = await within(dialog).findByAltText('知识星球微信登录二维码')
    expect(qr).toHaveAttribute('src', 'blob:knowledge-planet-qr-1')
    await waitFor(
      () => expect(qr).toHaveAttribute('src', 'blob:knowledge-planet-qr-2'),
      { timeout: 3_000 },
    )
    expect(mockedKnowledgeQr).toHaveBeenCalledTimes(2)
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:knowledge-planet-qr-1')
  })

  test('市场安装后一次性自动打开知识星球授权弹层', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [knowledgePlanetPlugin()], accounts: [] })
    const consumed = vi.fn()

    render(
      <ConnectorsTab
        auth={auth}
        autoAuthorizePluginSlug="knowledge-planet"
        onAutoAuthorizeConsumed={consumed}
      />,
    )

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('授权知识星球')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '同意并生成二维码' })).toBeEnabled()
    expect(consumed).toHaveBeenCalledTimes(1)
  })

  test('扫码成功后刷新账号卡并保留明确成功态，直到用户点完成', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [knowledgePlanetPlugin()], accounts: [] })
    mockedKnowledgeStart.mockResolvedValue({
      sessionId: '22222222-2222-4222-8222-222222222222',
      status: 'waiting_for_scan',
      qrReady: false,
      createdAt: '2026-07-17T00:00:00.000Z',
      expiresAt: '2026-07-17T00:04:00.000Z',
    })
    mockedKnowledgeStatus.mockResolvedValue({
      sessionId: '22222222-2222-4222-8222-222222222222',
      status: 'active',
      qrReady: false,
      createdAt: '2026-07-17T00:00:00.000Z',
      expiresAt: '2026-07-17T00:04:00.000Z',
      accountId: '902',
    })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    fireEvent.click(within(providerCard('知识星球')).getByRole('button', { name: '微信扫码授权' }))
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: '同意并生成二维码',
      }),
    )

    const successDialog = screen.getByRole('dialog')
    expect(
      await within(successDialog).findByText(/授权成功，Agent 现在可以直接读取知识星球内容/),
    ).toBeInTheDocument()
    expect(
      await within(successDialog).findByText(/写入能力保持关闭/),
    ).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 1_300))
    expect(successDialog).toBeInTheDocument()
    fireEvent.click(within(successDialog).getByRole('button', { name: '完成' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mockedPluginManagement.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  test('实时展示扫码确认与加密保存阶段，旧版兼容登录成功后不谎报 Agent 已可用', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [knowledgePlanetPlugin()], accounts: [] })
    const base = {
      sessionId: '25252525-2525-4252-8252-252525252525',
      qrReady: false,
      agentReady: false,
      createdAt: '2026-07-17T00:00:00.000Z',
      expiresAt: '2026-07-17T00:04:00.000Z',
    }
    mockedKnowledgeStart.mockResolvedValue({
      ...base,
      status: 'waiting_for_scan',
      phase: 'generating_qr',
    })
    mockedKnowledgeStatus
      .mockResolvedValueOnce({
        ...base,
        status: 'finalizing',
        phase: 'scan_confirmed',
      })
      .mockResolvedValueOnce({ ...base, status: 'finalizing', phase: 'saving' })
      .mockResolvedValue({
        ...base,
        status: 'active',
        phase: 'active',
        accountId: '925',
      })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    fireEvent.click(within(providerCard('知识星球')).getByRole('button', { name: '微信扫码授权' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '同意并生成二维码' }))

    expect(await within(dialog).findByText(/微信扫码已确认/)).toBeInTheDocument()
    expect(await within(dialog).findByText(/正在加密保存账号/)).toBeInTheDocument()
    expect(await within(dialog).findByText(/无需再次扫码/)).toBeInTheDocument()
    expect(screen.queryByText(/Agent 现在可以直接读取相关内容/)).not.toBeInTheDocument()
    expect(
      await within(dialog).findByText(/系统完成插件升级后会自动启用/),
    ).toBeInTheDocument()
    expect(dialog).toBeInTheDocument()
  })

  test('扫码状态因服务重启丢失时从账号权威恢复成功而不让用户空转', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement
      .mockResolvedValueOnce({ catalog: [knowledgePlanetPlugin()], accounts: [] })
      .mockResolvedValue({
        catalog: [knowledgePlanetPlugin()],
        accounts: [
          {
            id: '903',
            provider: 'knowledge-planet',
            pluginType: 'managed-browser',
            displayName: '知识星球',
            accountHint: '微信扫码账号',
            status: 'active',
            actions: [{ id: 'list_groups', description: '列出星球', readOnly: true }],
            versionId: '101',
            executable: true,
            writeControl: knowledgePlanetWriteControl(),
          },
        ],
      })
    mockedKnowledgeStart.mockResolvedValue({
      sessionId: '33333333-3333-4333-8333-333333333333',
      status: 'waiting_for_scan',
      qrReady: false,
      createdAt: '2026-07-17T00:00:00.000Z',
      expiresAt: '2026-07-17T00:04:00.000Z',
    })
    mockedKnowledgeStatus.mockRejectedValue(
      new ApiError({ status: 404, code: 'SETUP_NOT_FOUND', message: 'missing' }),
    )

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    fireEvent.click(within(providerCard('知识星球')).getByRole('button', { name: '微信扫码授权' }))
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: '同意并生成二维码',
      }),
    )

    expect(
      await screen.findByText(/授权成功，Agent 现在可以直接读取知识星球内容/),
    ).toBeInTheDocument()
    expect(screen.queryByText(/扫码会话已失效/)).not.toBeInTheDocument()
  })

  test('已授权的受管 Plugin 展示账号并在二次确认后走安全解绑端点', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [knowledgePlanetPlugin()],
      accounts: [
        {
          id: '901',
          provider: 'knowledge-planet',
          pluginType: 'managed-browser',
          displayName: '我的知识星球',
          accountHint: '微信扫码账号',
          status: 'active',
          actions: [{ id: 'list_groups', description: '列出星球', readOnly: true }],
          versionId: '101',
          executable: true,
          writeControl: knowledgePlanetWriteControl(),
        },
      ],
    })
    mockedPluginRevoke.mockResolvedValue(undefined)
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')

    await screen.findByText('微信扫码账号')
    const card = providerCard('知识星球')
    expect(within(card).getByText('已授权')).toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: '微信扫码授权' })).not.toBeInTheDocument()
    await chooseMenuItem(within(card).getByRole('button', { name: ACCOUNT_MENU }), '解绑')
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/加密保存的登录状态会被销毁/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '解绑' }))

    await waitFor(() => expect(mockedPluginRevoke).toHaveBeenCalledWith(auth, '901'))
    await waitFor(() => expect(mockedPluginManagement).toHaveBeenCalledTimes(2))
  })

  test('写入默认关闭，必须阅读免责声明并勾选后才能精确开启', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const disabledAccount: RuntimePluginAccount = {
      id: '905',
      provider: 'knowledge-planet',
      pluginType: 'managed-browser',
      displayName: '我的知识星球',
      accountHint: '微信扫码账号',
      status: 'active',
      actions: knowledgePlanetPlugin().actions,
      versionId: '101',
      executable: true,
      writeControl: knowledgePlanetWriteControl(),
    }
    const enabledControl = knowledgePlanetWriteControl({
      enabled: true,
      acceptedVersion: 1,
      acceptedAt: '2026-07-17T01:02:03.000Z',
    })
    mockedPluginManagement
      .mockResolvedValueOnce({ catalog: [knowledgePlanetPlugin()], accounts: [disabledAccount] })
      .mockResolvedValue({
        catalog: [knowledgePlanetPlugin()],
        accounts: [{ ...disabledAccount, writeControl: enabledControl }],
      })
    mockedSetPluginWriteAccess.mockResolvedValue(enabledControl)

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    const writeSwitch = await screen.findByRole('switch', {
      name: '我的知识星球写入能力',
    })
    expect(writeSwitch).not.toBeChecked()
    // 开关旁只留短标签「写入」，开/关由开关本身表达。
    expect(screen.getByText('写入')).toBeInTheDocument()

    fireEvent.click(writeSwitch)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/写入会以你的真实身份发布到知识星球/)).toBeInTheDocument()
    const enable = within(dialog).getByRole('button', { name: '同意并开启' })
    expect(enable).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('checkbox'))
    expect(enable).toBeEnabled()
    fireEvent.click(enable)

    await waitFor(() =>
      expect(mockedSetPluginWriteAccess).toHaveBeenCalledWith(auth, '905', {
        enabled: true,
        accepted: true,
        disclaimerVersion: 1,
      }),
    )
    expect(await screen.findByText(/知识星球写入能力已开启/)).toBeInTheDocument()
    await waitFor(() =>
      expect(
        screen.getByRole('switch', { name: '我的知识星球写入能力' }),
      ).toBeChecked(),
    )
  })

  test('免逐次确认默认关闭，必须接受独立免责声明后才能开启', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const base = knowledgePlanetWriteControl({
      enabled: true,
      acceptedVersion: 1,
      acceptedAt: '2026-07-17T01:02:03.000Z',
    })
    const enabled = knowledgePlanetWriteControl({
      ...base,
      preapproval: {
        ...base.preapproval!,
        enabled: true,
        acceptedVersion: 1,
        acceptedAt: '2026-07-17T03:04:05.000Z',
      },
    })
    const account: RuntimePluginAccount = {
      id: '912',
      provider: 'knowledge-planet',
      pluginType: 'managed-browser',
      displayName: '免确认账号',
      accountHint: '微信扫码账号',
      status: 'active',
      actions: knowledgePlanetPlugin().actions,
      versionId: '101',
      executable: true,
      writeControl: base,
    }
    mockedPluginManagement
      .mockResolvedValueOnce({ catalog: [knowledgePlanetPlugin()], accounts: [account] })
      .mockResolvedValue({
        catalog: [knowledgePlanetPlugin()],
        accounts: [{ ...account, writeControl: enabled }],
      })
    mockedSetPluginWritePreapproval.mockResolvedValue(enabled)

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    const preapprovalSwitch = await screen.findByRole('switch', {
      name: '免确认账号免逐次确认',
    })
    expect(preapprovalSwitch).not.toBeChecked()
    fireEvent.click(preapprovalSwitch)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/永久删除/)).toBeInTheDocument()
    const enable = within(dialog).getByRole('button', { name: '同意并开启' })
    expect(enable).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('checkbox'))
    fireEvent.click(enable)

    await waitFor(() =>
      expect(mockedSetPluginWritePreapproval).toHaveBeenCalledWith(auth, '912', {
        enabled: true,
        accepted: true,
        disclaimerVersion: 1,
      }),
    )
    expect(await screen.findByText(/“免逐次确认”已开启/)).toBeInTheDocument()
  })

  test('微博展示账号级免逐次确认，独立同意后开启且可直接关闭', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const base = weiboWriteControl({
      enabled: true,
      acceptedVersion: 2,
      acceptedAt: '2026-07-19T01:02:03.000Z',
    })
    const enabled = weiboWriteControl({
      ...base,
      preapproval: {
        ...base.preapproval!,
        enabled: true,
        acceptedVersion: 1,
        acceptedAt: '2026-07-19T03:04:05.000Z',
      },
    })
    const account: RuntimePluginAccount = {
      id: '3',
      provider: 'weibo',
      pluginType: 'managed-browser',
      displayName: '我的微博',
      accountHint: '微博扫码账号',
      status: 'active',
      actions: weiboPlugin().actions,
      versionId: '301',
      executable: true,
      writeControl: base,
    }
    mockedPluginManagement
      .mockResolvedValueOnce({ catalog: [weiboPlugin()], accounts: [account] })
      .mockResolvedValueOnce({
        catalog: [weiboPlugin()],
        accounts: [{ ...account, writeControl: enabled }],
      })
      .mockResolvedValue({ catalog: [weiboPlugin()], accounts: [account] })
    mockedSetPluginWritePreapproval
      .mockResolvedValueOnce(enabled)
      .mockResolvedValueOnce(base)

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('微博')
    expect(
      await screen.findByText('开启后，Agent 直接执行写入，不展示确认卡；默认关闭。'),
    ).toBeInTheDocument()
    const preapprovalSwitch = screen.getByRole('switch', { name: '我的微博免逐次确认' })
    expect(preapprovalSwitch).not.toBeChecked()
    fireEvent.click(preapprovalSwitch)

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/直接执行微博写入/)).toBeInTheDocument()
    expect(within(dialog).getByText(/发布微博、评论、回复、转发、点赞、关注/)).toBeInTheDocument()
    const enable = within(dialog).getByRole('button', { name: '同意并开启' })
    expect(enable).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('checkbox'))
    fireEvent.click(enable)

    await waitFor(() =>
      expect(mockedSetPluginWritePreapproval).toHaveBeenCalledWith(auth, '3', {
        enabled: true,
        accepted: true,
        disclaimerVersion: 1,
      }),
    )
    expect(await screen.findByText(/微博“免逐次确认”已开启.*不再展示确认卡/)).toBeInTheDocument()
    await waitFor(() => expect(preapprovalSwitch).toBeChecked())
    expect(screen.getByText('已生效：Agent 直接执行写入，不展示确认卡。')).toBeInTheDocument()
    fireEvent.click(preapprovalSwitch)
    await waitFor(() =>
      expect(mockedSetPluginWritePreapproval).toHaveBeenLastCalledWith(auth, '3', {
        enabled: false,
      }),
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  test('微博条款版本升级后明确提示重新同意，不把旧授权显示为已生效', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const account: RuntimePluginAccount = {
      id: '3',
      provider: 'weibo',
      pluginType: 'managed-browser',
      displayName: '我的微博',
      accountHint: '微博扫码账号',
      status: 'active',
      actions: weiboPlugin().actions,
      versionId: '301',
      executable: true,
      writeControl: weiboWriteControl({
        enabled: false,
        disclaimerVersion: 3,
        acceptedVersion: 2,
        acceptedAt: '2026-07-19T01:02:03.000Z',
        preapproval: {
          available: true,
          enabled: false,
          disclaimerVersion: 2,
          acceptedVersion: 1,
          acceptedAt: '2026-07-19T03:04:05.000Z',
          disclaimerText: '新版免确认条款',
        },
      }),
    }
    mockedPluginManagement.mockResolvedValue({ catalog: [weiboPlugin()], accounts: [account] })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('微博')

    expect(await screen.findByText('写入条款已更新，需重新同意')).toBeInTheDocument()
    expect(screen.getByText('免确认条款已更新，需重新同意后才会生效。')).toBeInTheDocument()
    expect(screen.queryByText('已生效：Agent 直接执行写入，不展示确认卡。')).not.toBeInTheDocument()
  })

  test('开启写入失败时在免责声明弹层内说明错误且不乐观翻转', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const account: RuntimePluginAccount = {
      id: '907',
      provider: 'knowledge-planet',
      pluginType: 'managed-browser',
      displayName: '失败探针账号',
      accountHint: '微信扫码账号',
      status: 'active',
      actions: knowledgePlanetPlugin().actions,
      versionId: '101',
      executable: true,
      writeControl: knowledgePlanetWriteControl(),
    }
    mockedPluginManagement.mockResolvedValue({
      catalog: [knowledgePlanetPlugin()],
      accounts: [account],
    })
    mockedSetPluginWriteAccess.mockRejectedValue(
      new ApiError({ status: 409, code: 'WRITE_DISABLED', message: 'failed' }),
    )

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    const writeSwitch = await screen.findByRole('switch', {
      name: '失败探针账号写入能力',
    })
    fireEvent.click(writeSwitch)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('checkbox'))
    fireEvent.click(within(dialog).getByRole('button', { name: '同意并开启' }))

    expect(
      await within(dialog).findByText(
        '写入能力尚未开启，请先在插件账号中阅读免责声明并开启',
      ),
    ).toBeInTheDocument()
    expect(writeSwitch).not.toBeChecked()
    expect(dialog).toBeInTheDocument()
  })

  test('关闭写入无需再次接受条款，失败时不乐观翻转界面', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const enabledControl = knowledgePlanetWriteControl({
      enabled: true,
      acceptedVersion: 1,
      acceptedAt: '2026-07-17T01:02:03.000Z',
    })
    const account: RuntimePluginAccount = {
      id: '906',
      provider: 'knowledge-planet',
      pluginType: 'managed-browser',
      displayName: '发布账号',
      accountHint: '微信扫码账号',
      status: 'active',
      actions: knowledgePlanetPlugin().actions,
      versionId: '101',
      executable: true,
      writeControl: enabledControl,
    }
    mockedPluginManagement.mockResolvedValue({
      catalog: [knowledgePlanetPlugin()],
      accounts: [account],
    })
    mockedSetPluginWriteAccess.mockRejectedValue(
      new ApiError({ status: 409, code: 'WRITE_DISABLED', message: 'failed' }),
    )

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    const writeSwitch = await screen.findByRole('switch', { name: '发布账号写入能力' })
    expect(writeSwitch).toBeChecked()
    fireEvent.click(writeSwitch)

    await waitFor(() =>
      expect(mockedSetPluginWriteAccess).toHaveBeenCalledWith(auth, '906', { enabled: false }),
    )
    expect(
      await screen.findByText('写入能力尚未开启，请先在插件账号中阅读免责声明并开启'),
    ).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '发布账号写入能力' })).toBeChecked()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  test('无人值守自动回复默认关闭，必须独立阅读免责声明并勾选后才能开启', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const account: RuntimePluginAccount = {
      id: '908',
      provider: 'knowledge-planet',
      pluginType: 'managed-browser',
      displayName: '自动回复账号',
      accountHint: '微信扫码账号',
      status: 'active',
      actions: knowledgePlanetPlugin().actions,
      versionId: '101',
      executable: true,
      writeControl: knowledgePlanetWriteControl({
        enabled: true,
        acceptedVersion: 1,
        acceptedAt: '2026-07-17T01:02:03.000Z',
      }),
    }
    mockedPluginManagement.mockResolvedValue({
      catalog: [knowledgePlanetPlugin()],
      accounts: [account],
    })
    const disabledView = {
      control: {
        available: true,
        enabled: false,
        disclaimerVersion: 1,
        acceptedVersion: null,
        acceptedAt: null,
        disclaimerText: '无人值守会自动计费并发布带 AI 标识的文字回复。',
        accountDailyLimit: 10,
        pausedReason: null,
      },
      rules: [],
      recentRuns: [],
    }
    mockedGetKnowledgePlanetAutomation
      .mockResolvedValueOnce(disabledView)
      .mockResolvedValue({
        ...disabledView,
        control: {
          ...disabledView.control,
          enabled: true,
          acceptedVersion: 1,
          acceptedAt: '2026-07-17T02:03:04.000Z',
          accountDailyLimit: 12,
        },
      })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    // 自动回复子系统已从账号行外提到贴底 Sheet：账号行只留摘要 +「配置」入口。
    fireEvent.click(await screen.findByRole('button', { name: '配置' }))
    const automationSwitch = await screen.findByRole('switch', {
      name: '知识星球无人值守自动回复',
    })
    expect(automationSwitch).not.toBeChecked()
    fireEvent.click(automationSwitch)

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/自动计费并发布带 AI 标识/)).toBeInTheDocument()
    const enable = within(dialog).getByRole('button', { name: '同意并开启' })
    expect(enable).toBeDisabled()
    fireEvent.change(within(dialog).getByRole('spinbutton'), { target: { value: '12' } })
    fireEvent.click(within(dialog).getByRole('checkbox'))
    expect(enable).toBeEnabled()
    fireEvent.click(enable)

    await waitFor(() =>
      expect(mockedSetKnowledgePlanetAutomation).toHaveBeenCalledWith(auth, '908', {
        enabled: true,
        accepted: true,
        disclaimerVersion: 1,
        accountDailyLimit: 12,
      }),
    )
    await waitFor(() => expect(automationSwitch).toBeChecked())
  })

  test('自动回复可从实时星球下拉多选并原子创建已启用规则', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const account: RuntimePluginAccount = {
      id: '909',
      provider: 'knowledge-planet',
      pluginType: 'managed-browser',
      displayName: '规则账号',
      accountHint: '微信扫码账号',
      status: 'active',
      actions: knowledgePlanetPlugin().actions,
      versionId: '101',
      executable: true,
      writeControl: knowledgePlanetWriteControl({
        enabled: true,
        acceptedVersion: 1,
        acceptedAt: '2026-07-17T01:02:03.000Z',
      }),
    }
    const rule = {
      id: '11111111-1111-4111-8111-111111111111',
      groupId: '12345678901234',
      name: '回答新提问',
      instructions: '仅在能够确定答案时简洁回复，不确定就跳过。',
      triggerKind: 'new_question' as const,
      enabled: true,
      dailyLimit: 3,
      cooldownMinutes: 20,
      maxReplyChars: 600,
      consecutiveFailures: 0,
      pausedReason: null,
      lastCursorAt: '2026-07-17T02:03:04.000Z',
      nextRunAt: '2026-07-17T02:03:04.000Z',
      createdAt: '2026-07-17T02:03:04.000Z',
      updatedAt: '2026-07-17T02:03:04.000Z',
    }
    const secondRule = {
      ...rule,
      id: '123e4567-e89b-42d3-a456-426614174002',
      groupId: '22345678901234',
    }
    mockedPluginManagement.mockResolvedValue({
      catalog: [knowledgePlanetPlugin()],
      accounts: [account],
    })
    const baseView = {
      control: {
        available: true,
        enabled: true,
        disclaimerVersion: 1,
        acceptedVersion: 1,
        acceptedAt: '2026-07-17T02:03:04.000Z',
        disclaimerText: '无人值守会自动计费并发布带 AI 标识的文字回复。',
        accountDailyLimit: 10,
        pausedReason: null,
      },
      rules: [],
      recentRuns: [],
    }
    mockedGetKnowledgePlanetAutomation
      .mockResolvedValueOnce(baseView)
      .mockResolvedValue({ ...baseView, rules: [rule, secondRule] })
    mockedCreateKnowledgePlanetRulesBatch.mockResolvedValue([rule, secondRule])

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    fireEvent.click(await screen.findByRole('button', { name: '配置' }))
    fireEvent.click(await screen.findByRole('button', { name: '添加规则' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: /从当前账号已加入的星球中选择/ }),
    )
    fireEvent.click(await screen.findByRole('button', { name: /产品交流星球/ }))
    fireEvent.click(await screen.findByRole('button', { name: /内部测试星球/ }))
    fireEvent.change(within(dialog).getByLabelText('规则名称'), {
      target: { value: '回答新提问' },
    })
    fireEvent.change(within(dialog).getByLabelText('回复要求'), {
      target: { value: '仅在能够确定答案时简洁回复，不确定就跳过。' },
    })
    fireEvent.change(within(dialog).getByLabelText('触发范围'), {
      target: { value: 'new_question' },
    })
    const numbers = within(dialog).getAllByRole('spinbutton')
    fireEvent.change(numbers[0]!, { target: { value: '3' } })
    fireEvent.change(numbers[1]!, { target: { value: '20' } })
    fireEvent.change(numbers[2]!, { target: { value: '600' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存并启用 2 条规则' }))

    await waitFor(() =>
      expect(mockedCreateKnowledgePlanetRulesBatch).toHaveBeenCalledWith(auth, '909', {
        groupIds: ['12345678901234', '22345678901234'],
        name: '回答新提问',
        instructions: '仅在能够确定答案时简洁回复，不确定就跳过。',
        triggerKind: 'new_question',
        dailyLimit: 3,
        cooldownMinutes: 20,
        maxReplyChars: 600,
      }),
    )
    expect(
      await screen.findByRole('switch', {
        name: '回答新提问（产品交流星球）自动回复规则',
      }),
    ).toBeChecked()
    expect(
      screen.getByRole('switch', {
        name: '回答新提问（内部测试星球）自动回复规则',
      }),
    ).toBeChecked()
    expect(screen.getByText(/产品交流星球/)).toBeInTheDocument()
    expect(mockedPatchKnowledgePlanetRule).not.toHaveBeenCalled()
  })

  test('自动回复规则可编辑，非法字段在弹窗内精确拦截且不发请求', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const account: RuntimePluginAccount = {
      id: '910',
      provider: 'knowledge-planet',
      pluginType: 'managed-browser',
      displayName: '规则编辑账号',
      accountHint: '微信扫码账号',
      status: 'active',
      actions: knowledgePlanetPlugin().actions,
      versionId: '101',
      executable: true,
      writeControl: knowledgePlanetWriteControl({
        enabled: true,
        acceptedVersion: 1,
        acceptedAt: '2026-07-17T01:02:03.000Z',
      }),
    }
    const rule = {
      id: '123e4567-e89b-42d3-a456-426614174010',
      groupId: '12345678901234',
      name: '原规则',
      instructions: '原回复要求',
      triggerKind: 'new_topic' as const,
      enabled: true,
      dailyLimit: 5,
      cooldownMinutes: 15,
      maxReplyChars: 800,
      consecutiveFailures: 0,
      pausedReason: null,
      lastCursorAt: '2026-07-17T02:03:04.000Z',
      nextRunAt: '2026-07-17T02:03:04.000Z',
      createdAt: '2026-07-17T02:03:04.000Z',
      updatedAt: '2026-07-17T02:03:04.000Z',
    }
    const view = {
      control: {
        available: true,
        enabled: true,
        disclaimerVersion: 1,
        acceptedVersion: 1,
        acceptedAt: '2026-07-17T02:03:04.000Z',
        disclaimerText: '无人值守会自动计费并发布带 AI 标识的文字回复。',
        accountDailyLimit: 10,
        pausedReason: null,
      },
      rules: [rule],
      recentRuns: [],
    }
    mockedPluginManagement.mockResolvedValue({
      catalog: [knowledgePlanetPlugin()],
      accounts: [account],
    })
    mockedGetKnowledgePlanetAutomation.mockResolvedValue(view)
    mockedPatchKnowledgePlanetRule.mockResolvedValue({
      ...rule,
      name: '已更新规则',
      instructions: '只回复能够确认的问题',
    })

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    fireEvent.click(await screen.findByRole('button', { name: '配置' }))
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }))
    let dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('规则名称'), {
      target: { value: '  已更新规则  ' },
    })
    fireEvent.change(within(dialog).getByLabelText('回复要求'), {
      target: { value: '  只回复能够确认的问题  ' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存规则' }))

    await waitFor(() =>
      expect(mockedPatchKnowledgePlanetRule).toHaveBeenCalledWith(auth, '910', rule.id, {
        name: '已更新规则',
        instructions: '只回复能够确认的问题',
        triggerKind: 'new_topic',
        dailyLimit: 5,
        cooldownMinutes: 15,
        maxReplyChars: 800,
      }),
    )
    // 规则弹层已关闭。判据用弹层内的字段而不是 role=dialog —— 自动回复面板现在挂在
    // 贴底 Sheet 里，Sheet 本身也是 dialog，保存后它仍应留在原地。
    await waitFor(() => expect(screen.queryByLabelText('规则名称')).not.toBeInTheDocument())

    mockedPatchKnowledgePlanetRule.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    dialog = await screen.findByRole('dialog')
    const numbers = within(dialog).getAllByRole('spinbutton')
    fireEvent.change(numbers[0]!, { target: { value: '11' } })
    const saveButton = within(dialog).getByRole('button', { name: '保存规则' })
    fireEvent.click(saveButton)
    const dailyLimitError = await within(dialog).findByRole('alert')
    expect(dailyLimitError).toHaveTextContent('每日上限必须是 1–10 的整数')
    expect(dailyLimitError.parentElement).toContainElement(saveButton)
    expect(mockedPatchKnowledgePlanetRule).not.toHaveBeenCalled()
    expect(mockedCreateKnowledgePlanetRulesBatch).not.toHaveBeenCalled()

    fireEvent.change(numbers[0]!, { target: { value: '5' } })
    fireEvent.change(within(dialog).getByLabelText('回复要求'), { target: { value: '   ' } })
    fireEvent.click(saveButton)
    expect(await within(dialog).findByText('请输入回复要求')).toBeInTheDocument()
    expect(mockedPatchKnowledgePlanetRule).not.toHaveBeenCalled()
    expect(mockedCreateKnowledgePlanetRulesBatch).not.toHaveBeenCalled()

    fireEvent.change(within(dialog).getByLabelText('回复要求'), {
      target: { value: '只回复能够确认的问题' },
    })
    fireEvent.change(within(dialog).getByLabelText('规则名称'), {
      target: { value: '无效\0规则' },
    })
    fireEvent.click(saveButton)
    expect(await within(dialog).findByText('规则名称包含无效字符')).toBeInTheDocument()
    expect(mockedPatchKnowledgePlanetRule).not.toHaveBeenCalled()
    expect(mockedCreateKnowledgePlanetRulesBatch).not.toHaveBeenCalled()
  })

  test('授权成功提示在解绑时立即清除，解绑后无需刷新即可重新发起扫码', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const account = {
      id: '904',
      provider: 'knowledge-planet',
      pluginType: 'managed-browser' as const,
      displayName: '我的知识星球',
      accountHint: '微信扫码账号',
      status: 'active' as const,
      actions: [{ id: 'list_groups', description: '列出星球', readOnly: true as const }],
      versionId: '101',
      executable: true,
      writeControl: knowledgePlanetWriteControl(),
    }
    mockedPluginManagement
      .mockResolvedValueOnce({ catalog: [knowledgePlanetPlugin()], accounts: [] })
      .mockResolvedValueOnce({ catalog: [knowledgePlanetPlugin()], accounts: [account] })
      .mockResolvedValue({ catalog: [knowledgePlanetPlugin()], accounts: [] })
    mockedKnowledgeStart.mockResolvedValue({
      sessionId: '44444444-4444-4444-8444-444444444444',
      status: 'waiting_for_scan',
      qrReady: false,
      createdAt: '2026-07-17T00:00:00.000Z',
      expiresAt: '2026-07-17T00:04:00.000Z',
    })
    mockedKnowledgeStatus.mockResolvedValue({
      sessionId: '44444444-4444-4444-8444-444444444444',
      status: 'active',
      qrReady: false,
      createdAt: '2026-07-17T00:00:00.000Z',
      expiresAt: '2026-07-17T00:04:00.000Z',
      accountId: account.id,
    })
    mockedPluginRevoke.mockResolvedValue(undefined)

    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    fireEvent.click(within(providerCard('知识星球')).getByRole('button', { name: '微信扫码授权' }))
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: '同意并生成二维码',
      }),
    )
    expect(await screen.findByText(/Agent 现在可以直接读取相关内容/)).toBeInTheDocument()
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: '完成',
      }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const boundCard = providerCard('知识星球')
    await chooseMenuItem(within(boundCard).getByRole('button', { name: ACCOUNT_MENU }), '解绑')
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: '解绑' }),
    )
    await waitFor(() =>
      expect(screen.queryByText(/Agent 现在可以直接读取相关内容/)).not.toBeInTheDocument(),
    )
    await waitFor(() =>
      expect(
        within(providerCard('知识星球')).getByRole('button', { name: '微信扫码授权' }),
      ).toBeEnabled(),
    )
    fireEvent.click(
      within(providerCard('知识星球')).getByRole('button', { name: '微信扫码授权' }),
    )
    expect(await screen.findByRole('dialog')).toHaveTextContent('授权知识星球')
  })
})

/** 承接 manage 审计落在本文件的 M-20 / M-21（M-18 见「已绑多账号」用例）。 */
describe('ConnectorsTab 承接 manage 审计（M-20 目录降级可见 · M-21 备注名编辑）', () => {
  test('声明式目录读失败:顶部出现可重试的 info 提示,重试后重新拉目录', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedDeclManagement.mockRejectedValue(new Error('boom'))
    render(<ConnectorsTab auth={auth} />)

    const degraded = await screen.findByTestId('connectors-degraded')
    expect(degraded).toHaveTextContent('部分插件目录暂时读不到，已显示可用部分。')
    // v1 目录照常渲染,且不是「整表读不到」那条 danger 提示
    for (const p of PROVIDERS) {
      expect(screen.getByRole('button', { name: `${p.label}：未连接，打开设置` })).toBeInTheDocument()
    }
    expect(screen.queryByText('加载应用连接失败')).not.toBeInTheDocument()

    mockedDeclManagement.mockResolvedValue({ connectors: [], connections: [] })
    fireEvent.click(within(degraded).getByRole('button', { name: '重试' }))
    await waitFor(() => expect(mockedGetConnectors).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByTestId('connectors-degraded')).not.toBeInTheDocument())
    warn.mockRestore()
  })

  test('运行时 Plugin 目录读失败同样提示;两套目录都正常时不出现', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockRejectedValue(new Error('boom'))
    const { unmount } = render(<ConnectorsTab auth={auth} />)
    expect(await screen.findByTestId('connectors-degraded')).toBeInTheDocument()

    unmount()
    mockedPluginManagement.mockResolvedValue({ catalog: [], accounts: [] })
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('WebDAV 网盘')
    expect(screen.queryByTestId('connectors-degraded')).not.toBeInTheDocument()
    warn.mockRestore()
  })

  test('市场回跳的 Plugin 未装到当前版本:提示落在该 Plugin 卡内,不占顶层错误通道', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [{ ...knowledgePlanetPlugin(), installedCurrent: false }],
      accounts: [],
    })
    render(
      <ConnectorsTab
        auth={auth}
        autoAuthorizePluginSlug="knowledge-planet"
        onAutoAuthorizeConsumed={() => {}}
      />,
    )

    const notice = await screen.findByText(
      '知识星球尚未安装到当前版本，请在当前插件商店中安装或更新后重试。',
    )
    expect(providerCard('知识星球')).toContainElement(notice)
    // 顶层只允许「整表读不到」:这里既没有 danger 提示,也没有为它挂的「去市场」按钮
    expect(screen.getAllByText(/尚未安装到当前版本/)).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /去市场/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  test('备注名失焦即提交 → renameConnector,成功后 toast「已改名」', async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]))
    mockedRename.mockResolvedValue(undefined)
    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} />
      </ToastProvider>,
    )
    await openPlugin('邮箱');
    await screen.findByText('工作邮箱')

    await chooseMenuItem(screen.getByRole('button', { name: ACCOUNT_MENU }), '编辑备注名')
    const input = screen.getByLabelText('备注名') as HTMLInputElement
    fireEvent.change(input, { target: { value: '私人邮箱' } })
    fireEvent.blur(input)

    await waitFor(() => expect(mockedRename).toHaveBeenCalledWith(auth, '11', '私人邮箱'))
    expect(await screen.findByText('已改名')).toBeInTheDocument()
    expect(screen.queryByLabelText('备注名')).not.toBeInTheDocument()
  })

  test('备注名未改动时失焦只收起编辑框,不发请求', async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]))
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('邮箱');
    await screen.findByText('工作邮箱')

    await chooseMenuItem(screen.getByRole('button', { name: ACCOUNT_MENU }), '编辑备注名')
    fireEvent.blur(screen.getByLabelText('备注名'))

    await waitFor(() => expect(screen.queryByLabelText('备注名')).not.toBeInTheDocument())
    expect(mockedRename).not.toHaveBeenCalled()
  })

  test('点「取消」不提交:mousedown 让路后的 blur 不调 renameConnector,恢复原名', async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]))
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('邮箱');
    await screen.findByText('工作邮箱')

    await chooseMenuItem(screen.getByRole('button', { name: ACCOUNT_MENU }), '编辑备注名')
    const input = screen.getByLabelText('备注名') as HTMLInputElement
    fireEvent.change(input, { target: { value: '改了又不想要' } })
    // 浏览器时序:mousedown → 输入框 blur → click
    const cancel = screen.getByRole('button', { name: '取消编辑' })
    fireEvent.mouseDown(cancel)
    fireEvent.blur(input)
    fireEvent.click(cancel)

    expect(screen.queryByLabelText('备注名')).not.toBeInTheDocument()
    expect(screen.getByText('工作邮箱')).toBeInTheDocument()
    expect(mockedRename).not.toHaveBeenCalled()
  })

  test('输入法合成中的 Enter 不提交,合成结束后的 Enter 才提交', async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]))
    mockedRename.mockResolvedValue(undefined)
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('邮箱');
    await screen.findByText('工作邮箱')

    await chooseMenuItem(screen.getByRole('button', { name: ACCOUNT_MENU }), '编辑备注名')
    const input = screen.getByLabelText('备注名') as HTMLInputElement
    fireEvent.change(input, { target: { value: '私人邮箱' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(mockedRename).not.toHaveBeenCalled()
    expect(screen.getByLabelText('备注名')).toBeInTheDocument()

    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(mockedRename).toHaveBeenCalledWith(auth, '11', '私人邮箱'))
  })
})

describe('ConnectorsTab 第 4 轮行语法（OCV5-360）', () => {
  test('页面名与分区名一致为「插件」，唯一头部动作「添加」直达市场', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    const onOpenMarketplace = vi.fn()
    render(<ConnectorsTab auth={auth} onOpenMarketplace={onOpenMarketplace} />)
    await screen.findByText('邮箱')

    expect(screen.getByRole('heading', { name: '插件' })).toBeInTheDocument()
    expect(screen.queryByText('插件账号')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '添加插件' }))
    expect(onOpenMarketplace).toHaveBeenCalledTimes(1)
  })

  test('说明最多两行（line-clamp-2，且不叠 block 取消截断），元信息只有一行', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({ catalog: [knowledgePlanetPlugin()], accounts: [] })
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')

    const card = providerCard('知识星球')
    const description = card.querySelector('[data-connector-description]')
    expect(description).toHaveClass('line-clamp-2')
    expect(description).not.toHaveClass('block')
    expect(card.querySelectorAll('.oc-meta')).toHaveLength(1)
    // 旧的第二行补充说明（读取/写入项数）不再出现在行面上
    expect(within(card).queryByText(/项读取/)).not.toBeInTheDocument()
  })

  test('插件级更新 / 卸载不再是行内按钮，只在「⋯」里', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [{ ...knowledgePlanetPlugin(), latestVersionId: '202', latestVersion: '1.2.0', updateAvailable: true }],
      accounts: [],
    })
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    const card = providerCard('知识星球')

    expect(within(card).queryByRole('button', { name: /^更新|^卸载/ })).not.toBeInTheDocument()
    openMenu(within(card).getByRole('button', { name: '知识星球的更多操作' }))
    expect(await screen.findByRole('menuitem', { name: '更新到 v1.2.0' })).not.toHaveAttribute(
      'aria-disabled',
    )
    expect(screen.getByRole('menuitem', { name: '卸载' })).not.toHaveAttribute('aria-disabled')
  })

  test('账号行面只有写入开关与「⋯」，健康账号不显示修复按钮', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedPluginManagement.mockResolvedValue({
      catalog: [knowledgePlanetPlugin()],
      accounts: [
        {
          id: '901',
          provider: 'knowledge-planet',
          pluginType: 'managed-browser',
          displayName: '我的知识星球',
          accountHint: '微信扫码账号',
          status: 'active',
          actions: [{ id: 'list_groups', description: '列出星球', readOnly: true }],
          versionId: '101',
          executable: true,
          writeControl: knowledgePlanetWriteControl(),
        },
      ],
    })
    render(<ConnectorsTab auth={auth} />)
    await openPlugin('知识星球')
    await screen.findByText('我的知识星球')
    const row = document.querySelector('[data-plugin-account="901"]') as HTMLElement

    expect(within(row).getAllByRole('switch')).toHaveLength(1)
    expect(within(row).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      '账号「我的知识星球」的更多操作',
    ])
    expect(within(row).queryByRole('button', { name: /重新扫码/ })).not.toBeInTheDocument()
  })
})

describe("ConnectorsTab 定位 API 插件（OCV5-379：AI 市场 / 已安装页跳转）", () => {
  test("市场来的声明式插件没有账号 → 直接打开它的绑定弹层，不再误报「尚未安装到当前版本」", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclManagement.mockResolvedValue({ connectors: [managementEntry()], connections: [] });
    const consumed = vi.fn();
    render(<ConnectorsTab auth={auth} autoAuthorizePluginSlug="linear" onAutoAuthorizeConsumed={consumed} />);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Linear/)).toBeInTheDocument();
    expect(consumed).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/尚未安装到当前版本/)).not.toBeInTheDocument();
  });

  test("已有账号 → 卡片内提示已连接几个账号，不弹绑定", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    mockedDeclManagement.mockResolvedValue({ connectors: [], connections: [] });
    render(<ConnectorsTab auth={auth} autoAuthorizePluginSlug="imap" onAutoAuthorizeConsumed={() => {}} />);

    const notice = await screen.findByText("邮箱已连接 1 个账号；需要再绑一个时点「绑定」。");
    expect(providerCard("邮箱")).toContainElement(notice);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("内置 v1 插件没有账号 → 打开表单弹层；GitHub v1 不自动整页跳 OAuth，只给提示", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedDeclManagement.mockResolvedValue({ connectors: [], connections: [] });
    const view = render(
      <ConnectorsTab auth={auth} autoAuthorizePluginSlug="imap" onAutoAuthorizeConsumed={() => {}} />,
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText(/邮箱地址/)).toBeInTheDocument();
    view.unmount();

    render(<ConnectorsTab auth={auth} autoAuthorizePluginSlug="github" onAutoAuthorizeConsumed={() => {}} />);
    const notice = await screen.findByText("点「绑定」即可连接GitHub账号。");
    expect(providerCard("GitHub")).toContainElement(notice);
    expect(mockedGithubStart).not.toHaveBeenCalled();
  });
});


// ── OCV5-383：一级列表只留启用开关，设置进详情页；本机插件 ─────────────────────

const THS_PLUGIN = {
  schema: "openclaude-plugin/1" as const,
  name: "ths",
  version: "1.0.0",
  displayName: "同花顺行情",
  description: "查询 A 股行情、K 线、分时、选股、板块、排行。数据来自同花顺公开 Web 接口，只读。",
  author: { name: "ths-plugin contributors" },
  license: "MIT",
  homepage: "https://github.com/dream-star-end/ths-plugin",
  tags: ["股票"],
  useCases: ["查一只或几只股票的实时行情和盘口", "看日 K、周 K 或分钟 K 线和当天分时走势"],
  components: {
    skills: [{ path: "SKILL.md" }],
    bin: [{ name: "ths", entry: "scripts/ths.py", interpreter: "python3" as const, description: "同花顺行情命令行" }],
    data: [{ path: "references/sectors.json", description: "526 个板块注册表" }],
    ui: [{ types: ["quote", "kline", "intraday", "stocklist"], emit: "cli" as const }],
  },
  auth: {
    mode: "none" as const,
    login: { optional: true, kind: "sms-code" as const, description: "同步云自选需要短信登录。", start: "帮我登录同花顺，同步云自选" },
  },
  permissions: { network: ["https://d.10jqka.com.cn"], writes: [], userInteraction: ["sms-code" as const] },
  disclaimer: { version: 1, text: "数据来自同花顺未公开的 Web 接口，仅供个人学习研究。" },
  compat: { python: ">=3.8" },
  enabled: true,
};

describe("ConnectorsTab 一级列表 + 详情页（OCV5-383）", () => {
  test("一级列表每行只有名称、状态与启用开关；点行进入详情、返回回到列表", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    render(<ConnectorsTab auth={auth} />);

    const row = await screen.findByRole("button", { name: "邮箱：已连接，打开设置" });
    // 账号与操作不在一级列表上
    expect(screen.queryByText("工作邮箱")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "添加账号" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用「邮箱」" })).toBeChecked();

    fireEvent.click(row);
    expect(screen.getByTestId("plugin-detail")).toBeInTheDocument();
    expect(screen.getByText("工作邮箱")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用「邮箱」" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    expect(screen.queryByTestId("plugin-detail")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "邮箱：已连接，打开设置" })).toBeInTheDocument();
  });

  test("关掉开关 → PATCH 偏好 disabled_plugins，行状态变「已停用」；再打开就恢复", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    vi.mocked(api.patchPreferences).mockResolvedValue({ prefs: {} });
    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} />
      </ToastProvider>,
    );
    const sw = await screen.findByRole("switch", { name: "启用「邮箱」" });
    fireEvent.click(sw);
    await waitFor(() =>
      expect(api.patchPreferences).toHaveBeenCalledWith(auth, { disabled_plugins: ["imap"] }),
    );
    expect(screen.getByRole("switch", { name: "启用「邮箱」" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: /^邮箱：/ })).toHaveTextContent("已停用");
    expect(await screen.findByText(/已停用「邮箱」/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "启用「邮箱」" }));
    await waitFor(() => expect(api.patchPreferences).toHaveBeenLastCalledWith(auth, { disabled_plugins: [] }));
    expect(screen.getByRole("switch", { name: "启用「邮箱」" })).toBeChecked();
  });

  test("停用的插件即使没连上也留着开关(能重新打开)；启用后没连上就换回「连接」(UI-5)", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    vi.mocked(api.getPreferences).mockResolvedValue({ prefs: { disabled_plugins: ["webdav"] } });
    vi.mocked(api.patchPreferences).mockResolvedValue({ prefs: {} });
    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} />
      </ToastProvider>,
    );
    const sw = await screen.findByRole("switch", { name: "启用「WebDAV 网盘」" });
    expect(sw).not.toBeChecked();
    expect(screen.queryByRole("button", { name: "连接「WebDAV 网盘」" })).not.toBeInTheDocument();

    fireEvent.click(sw);
    await waitFor(() => expect(api.patchPreferences).toHaveBeenLastCalledWith(auth, { disabled_plugins: [] }));
    expect(screen.queryByRole("switch", { name: "启用「WebDAV 网盘」" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "连接「WebDAV 网盘」" })).toBeInTheDocument();
  });

  test("保存失败时开关回滚并提示（不乐观谎报）", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    vi.mocked(api.patchPreferences).mockRejectedValue(new ApiError({ status: 500, code: "INTERNAL", message: "boom" }));
    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} />
      </ToastProvider>,
    );
    fireEvent.click(await screen.findByRole("switch", { name: "启用「邮箱」" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "启用「邮箱」" })).toBeChecked());
    expect(await screen.findByText("服务暂时不可用，请稍后重试")).toBeInTheDocument();
  });

  test("偏好里已停用的插件：行显示「已停用」，详情页给出说明且设置仍可用", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    vi.mocked(api.getPreferences).mockResolvedValue({ prefs: { disabled_plugins: ["imap"] } });
    render(<ConnectorsTab auth={auth} />);
    const row = await screen.findByRole("button", { name: /^邮箱：/ });
    expect(row).toHaveTextContent("已停用");
    fireEvent.click(row);
    expect(screen.getByRole("status")).toHaveTextContent("「邮箱」已停用");
    expect(screen.getByText("工作邮箱")).toBeInTheDocument();
  });

  test("本机插件（同花顺）：列表里「可直接使用」，详情页列出能做什么、组成、会访问的网站，并能在对话中登录", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    vi.mocked(api.getLocalPlugins).mockResolvedValue({ plugins: [THS_PLUGIN] });
    const onAskInChat = vi.fn();
    render(<ConnectorsTab auth={auth} onAskInChat={onAskInChat} />);

    fireEvent.click(await screen.findByRole("button", { name: "同花顺行情：可直接使用，打开设置" }));
    const card = providerCard("同花顺行情");
    expect(within(card).getByText(/在你自己的容器里运行/)).toBeInTheDocument();
    expect(within(card).getByText("d.10jqka.com.cn")).toBeInTheDocument();
    expect(within(card).getByText("ths")).toBeInTheDocument();
    expect(within(card).getByText(/仅供个人学习研究/)).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "查一只或几只股票的实时行情和盘口" }));
    expect(onAskInChat).toHaveBeenLastCalledWith("查一只或几只股票的实时行情和盘口");
    fireEvent.click(within(card).getByRole("button", { name: "在对话中登录" }));
    expect(onAskInChat).toHaveBeenLastCalledWith("帮我登录同花顺，同步云自选");
  });

  test("默认关闭的本机插件（商业版同花顺，OCV5-388）：显示关闭；打开写 enabled_plugins，默认关闭不写进 disabled_plugins", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    vi.mocked(api.getLocalPlugins).mockResolvedValue({
      plugins: [{ ...THS_PLUGIN, enabled: false, defaultEnabled: false }],
    });
    vi.mocked(api.patchPreferences).mockResolvedValue({ prefs: {} } as never);
    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} />
      </ToastProvider>,
    );
    const ths = await screen.findByRole("switch", { name: "启用「同花顺行情」" });
    expect(ths).not.toBeChecked();

    // 停用别的插件：只写用户自己的选择，不把默认关闭的同花顺写进 disabled_plugins。
    const imapSwitch = await screen.findByRole("switch", { name: "启用「邮箱」" });
    fireEvent.click(imapSwitch);
    await waitFor(() => expect(api.patchPreferences).toHaveBeenLastCalledWith(auth, { disabled_plugins: ["imap"] }), {
      timeout: 4_000,
    });

    fireEvent.click(ths);
    await waitFor(() =>
      expect(api.patchPreferences).toHaveBeenLastCalledWith(auth, {
        disabled_plugins: ["imap"],
        enabled_plugins: ["ths"],
      }),
    );
    expect(screen.getByRole("switch", { name: "启用「同花顺行情」" })).toBeChecked();

    fireEvent.click(screen.getByRole("switch", { name: "启用「同花顺行情」" }));
    await waitFor(() =>
      expect(api.patchPreferences).toHaveBeenLastCalledWith(auth, {
        disabled_plugins: ["imap", "ths"],
        enabled_plugins: [],
      }),
    );
    expect(screen.getByRole("switch", { name: "启用「同花顺行情」" })).not.toBeChecked();
  });

  test("从 AI 市场跳过来定位本机插件：直接打开它的详情页", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    vi.mocked(api.getLocalPlugins).mockResolvedValue({ plugins: [THS_PLUGIN] });
    const consumed = vi.fn();
    render(<ConnectorsTab auth={auth} autoAuthorizePluginSlug="ths" onAutoAuthorizeConsumed={consumed} />);
    expect(await screen.findByTestId("plugin-detail")).toBeInTheDocument();
    expect(screen.getByText("同花顺行情")).toBeInTheDocument();
    expect(consumed).toHaveBeenCalledTimes(1);
  });
});

describe("ConnectorsTab 公开接口插件（OCV5-402：authMode none，如 B 站公开数据）", () => {
  const publicContract = () =>
    declEntry({
      versionId: 402,
      slug: "bili",
      label: "哔哩哔哩",
      description: "B 站公开数据（免登录、只读）",
      authMode: "none",
      requiredBindSources: [],
    });

  test("未启用：卡片按钮叫「启用」，弹层不要任何凭据和备注名，提交空 secrets", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const contract = publicContract();
    mockedDeclManagement.mockResolvedValue({
      connectors: [
        managementEntry({ slug: "bili", label: "哔哩哔哩", description: contract.description, contract }),
      ],
      connections: [],
    });
    mockedDeclBind.mockResolvedValue({ connection: { id: "b1", rebound: false, accountHint: "公开接口" } });
    render(<ConnectorsTab auth={auth} />);

    const card = await openPlugin("哔哩哔哩");
    expect(within(card).queryByRole("button", { name: "绑定" })).not.toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "启用" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("启用 哔哩哔哩")).toBeInTheDocument();
    expect(within(dialog).getByText(/无需登录，也不用填写任何凭据/)).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/备注名/)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
    const submit = within(dialog).getByRole("button", { name: "启用" });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() =>
      expect(mockedDeclBind).toHaveBeenCalledWith(auth, {
        versionId: 402,
        secrets: {},
        displayName: undefined,
      }),
    );
    expect(mockedDeclOauthStart).not.toHaveBeenCalled();
  });

  test("已启用：状态「已启用」，不再出现「添加账号」", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const contract = publicContract();
    mockedDeclManagement.mockResolvedValue({
      connectors: [
        managementEntry({
          slug: "bili",
          label: "哔哩哔哩",
          description: contract.description,
          connectionCount: 1,
          contract,
        }),
      ],
      connections: [
        {
          id: "b1",
          slug: "bili",
          displayName: "哔哩哔哩",
          connectorVersionId: "402",
          accountHint: "公开接口",
          createdAt: "2026-10-13T00:00:00.000Z",
        },
      ],
    });
    render(<ConnectorsTab auth={auth} />);

    const card = await openPlugin("哔哩哔哩");
    expect(within(card).getByText("已启用")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "添加账号" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "启用" })).not.toBeInTheDocument();
  });
});


test('文献市场回跳不将已保存但runtime未启用的账号误报为登录失效', async () => {
  mockedGetConnectors.mockResolvedValue(catalog())
  mockedPluginManagement.mockResolvedValue({
    catalog: [{ ...knowledgePlanetPlugin(), slug: 'literature-db', label: '文献数据库', actions: [{ id: 'search', description: '检索文献', readOnly: true }] }],
    accounts: [{ id: '9524', provider: 'literature-db', pluginType: 'managed-browser', actions: [], displayName: '文献数据库', accountHint: '', status: 'active', versionId: '101', executable: false, writeControl: null } satisfies RuntimePluginAccount],
  })
  render(<ConnectorsTab auth={auth} autoAuthorizePluginSlug="literature-db" onAutoAuthorizeConsumed={() => {}} />)
  expect(await screen.findByText('文献数据库登录已保存，检索暂未启用。')).toBeInTheDocument()
  expect(screen.queryByText(/文献数据库登录已失效/)).not.toBeInTheDocument()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(mockedPluginRevoke).not.toHaveBeenCalled()
})


describe('插件连接简化', () => {
  test('GitHub has OAuth primary and PAT fallback even when declarative default wins directory merge', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedDeclCatalog.mockResolvedValue({ connectors: [declEntry({ slug: 'github', label: 'GitHub' })] })
    mockedGithubStart.mockResolvedValue({ authorizeUrl: 'https://github.com/login/oauth', state: 's' })
    render(<ConnectorsTab auth={auth} />)
    fireEvent.click(await screen.findByRole('button', { name: '连接「GitHub」' }))
    await waitFor(() => expect(mockedGithubStart).toHaveBeenCalledWith(auth))
    expect(mockedDeclBind).not.toHaveBeenCalled()
    expect(vi.mocked(api.patchPreferences)).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '使用 GitHub 访问令牌' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('访问令牌')
  })

  test('GitHub 只有一个连接入口：列表行是「连接」不带开着的开关，详情页标题行只有「绑定」，令牌是标题下的备用路(P3)', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    mockedDeclCatalog.mockResolvedValue({ connectors: [declEntry({ slug: 'github', label: 'GitHub' })] })
    render(<ConnectorsTab auth={auth} />)
    // 体验官 10-29：GitHub 行同时有「连接」按钮和已开启的开关，含义不清。
    expect(await screen.findByRole('button', { name: '连接「GitHub」' })).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: '启用「GitHub」' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '使用 GitHub 访问令牌' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^GitHub：/ }))
    const card = await waitFor(() => {
      const el = document.querySelector('[data-connector-card="github"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    expect(within(card).getAllByRole('button', { name: '绑定' })).toHaveLength(1)
    const token = within(card).getByRole('button', { name: '使用 GitHub 访问令牌' })
    // 令牌按钮不再挂在标题前面：它跟在说明之后，不是和「绑定」并列的第二个入口。
    const description = card.querySelector('[data-connector-description]') as HTMLElement
    expect(description.compareDocumentPosition(token) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  test('v1 failure leaves declarative and local sources accessible with visible degradation', async () => {
    mockedGetConnectors.mockRejectedValueOnce(new Error('v1 unavailable'))
    mockedDeclCatalog.mockResolvedValue({ connectors: [declEntry({ slug: 'github', label: 'GitHub' })] })
    vi.mocked(api.getLocalPlugins).mockResolvedValue({ plugins: [{ ...THS_PLUGIN, defaultEnabled: true }] })
    render(<ConnectorsTab auth={auth} />)
    expect(await screen.findByText('同花顺行情')).toBeInTheDocument()
    expect(screen.getByTestId('connectors-degraded')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '连接「GitHub」' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('访问令牌')
  })

  test('unknown preferences disable switches and direct connection, retry restores real disabled state', async () => {
    mockedGetConnectors.mockResolvedValue(catalog())
    vi.mocked(api.getPreferences).mockRejectedValueOnce(new Error('prefs unavailable'))
    render(<ConnectorsTab auth={auth} />)
    expect(await screen.findByText('暂时读不到插件启用状态，恢复后才能修改开关。')).toBeInTheDocument()
    for (const toggle of screen.getAllByRole('switch')) expect(toggle).toBeDisabled()
    expect(screen.queryByRole('button', { name: '连接「GitHub」' })).not.toBeInTheDocument()
    expect(vi.mocked(api.patchPreferences)).not.toHaveBeenCalled()
    vi.mocked(api.getPreferences).mockResolvedValue({ prefs: { disabled_plugins: ['github'] } })
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: '启用「GitHub」' })).toBeEnabled())
    expect(screen.getByRole('switch', { name: '启用「GitHub」' })).not.toBeChecked()
    expect(screen.queryByRole('button', { name: '连接「GitHub」' })).not.toBeInTheDocument()
  })
})

describe("ConnectorsTab 消费级插件商店（OCV5-1036 + OCV5-1040）", () => {
  test("兼容 layout='settings' 设置中心抽屉调用不报错", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} layout="settings" />
      </ToastProvider>,
    );
    expect(await screen.findByRole("button", { name: "邮箱：已连接，打开设置" })).toBeInTheDocument();
  });

  test("workspace 首页渲染「我的插件」入口卡、新分类胶囊（即装即用/研发与文档/科研与检索/效率与日常）与 AI 引导页脚", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    const onConnectedOnlyChange = vi.fn();
    render(
      <ToastProvider>
        <ConnectorsTab
          auth={auth}
          layout="workspace"
          onConnectedOnlyChange={onConnectedOnlyChange}
        />
      </ToastProvider>,
    );

    const myPluginsEntry = await screen.findByTestId("my-plugins-entry-card");
    expect(myPluginsEntry).toHaveTextContent("我的插件");
    expect(myPluginsEntry).toHaveTextContent("已连接和启用的插件");
    expect(screen.getByTestId("plugins-installed-strip")).toBeInTheDocument();
    expect(screen.queryByText(/去能力市场/)).not.toBeInTheDocument();

    // 分类胶囊：全部、即装即用、研发与文档、科研与检索、效率与日常
    const filterGroup = screen.getByRole("group", { name: "插件分类筛选" });
    expect(within(filterGroup).getByRole("button", { name: "全部" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(filterGroup).getByRole("button", { name: "即装即用" })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: "研发与文档" })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: "科研与检索" })).toBeInTheDocument();
    expect(within(filterGroup).getByRole("button", { name: "效率与日常" })).toBeInTheDocument();

    // 切换分类筛选到「即装即用」，展示免配置成熟插件（Context7 等），不展示需要 Key 的高德地图
    fireEvent.click(within(filterGroup).getByRole("button", { name: "即装即用" }));
    expect(screen.getByRole("button", { name: /^Context7 技术文档：/ })).toBeInTheDocument();
    expect(screen.getByTestId("plugin-instant-badge-context7")).toHaveTextContent("免配置");
    expect(screen.queryByRole("button", { name: /^高德地图：/ })).not.toBeInTheDocument();

    // 切换分类筛选到「效率与日常」，展示高德地图，隐藏研发类 GitHub
    fireEvent.click(within(filterGroup).getByRole("button", { name: "效率与日常" }));
    expect(screen.getByRole("button", { name: /^高德地图：/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^GitHub 仓库检索：/ })).not.toBeInTheDocument();

    // 底部引导条改写为自然 AI 引导；「粘贴 MCP 地址」默认仅在开发者模式露出
    const footer = screen.getByTestId("plugins-ai-assist-footer");
    expect(within(footer).getByTestId("plugins-open-ai-assist-footer")).toHaveTextContent(
      "让 AI 帮我接入",
    );
    expect(within(footer).queryByTestId("plugins-open-paste-mcp-footer")).not.toBeInTheDocument();
    setDeveloperModeEnabled(true);
    try {
      expect(await within(footer).findByTestId("plugins-open-paste-mcp-footer")).toHaveTextContent(
        "粘贴 MCP 地址",
      );
    } finally {
      setDeveloperModeEnabled(false);
    }

    // 点击顶部「我的插件」入口卡触发切换二级视图
    fireEvent.click(myPluginsEntry);
    expect(onConnectedOnlyChange).toHaveBeenCalledWith(true);
  });

  test("免配置成熟插件在卡片与详情页均可一键启用（不弹凭据弹窗），探测异常友好提示不吞错", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const listSpy = vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [] });
    const createSpy = vi
      .spyOn(remoteMcpApi, "createServer")
      .mockResolvedValueOnce({
        server: {
          id: "ctx7-1",
          name: "Context7",
          slug: "context7",
          url: "https://mcp.context7.com/mcp",
          transport: "streamable-http",
          authType: "none",
          hasCredentials: false,
          headerKeys: [],
          enabled: true,
          tools: [{ name: "get-library-docs", description: "读取最新官方文档" }],
          toolCount: 1,
          lastProbedAt: "2026-12-06T08:00:00.000Z",
          lastProbeError: null,
          createdAt: "2026-12-06T08:00:00.000Z",
          updatedAt: "2026-12-06T08:00:00.000Z",
        },
      })
      .mockRejectedValueOnce(new Error("上游暂时不可达"));

    try {
      render(
        <ToastProvider>
          <ConnectorsTab auth={auth} layout="workspace" />
        </ToastProvider>,
      );

      // 1. 卡片直接点 + 一键启用 Context7
      fireEvent.click(await screen.findByRole("button", { name: "一键启用「Context7 技术文档」" }));
      await waitFor(() =>
        expect(createSpy).toHaveBeenCalledWith(auth, {
          name: "Context7",
          slug: "context7",
          url: "https://mcp.context7.com/mcp",
          transport: "streamable-http",
          authType: "none",
          autoProbe: true,
        }),
      );
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(
        await screen.findByText("已启用「Context7 技术文档」（就绪 1 项能力），可直接在对话中使用"),
      ).toBeInTheDocument();

      // 2. 进入 DeepWiki 详情页点「一键启用」，异常时友好报错且不静默吞错
      fireEvent.click(screen.getByRole("button", { name: /^DeepWiki 代码解读：/ }));
      const cta = await screen.findByTestId("plugin-detail-cta");
      fireEvent.click(within(cta).getByRole("button", { name: "一键启用" }));
      expect(await screen.findByText(/上游暂时不可达/)).toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
      createSpy.mockRestore();
    }
  });

  test("「我的插件」二级视图展示绿色拨动开关，支持一键启停并返回全部插件", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    vi.mocked(api.patchPreferences).mockResolvedValue({ prefs: {} });
    const onConnectedOnlyChange = vi.fn();
    render(
      <ToastProvider>
        <ConnectorsTab
          auth={auth}
          layout="workspace"
          connectedOnly={true}
          onConnectedOnlyChange={onConnectedOnlyChange}
        />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("my-plugins-view")).toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: "启用「邮箱」" });
    expect(toggle).toBeChecked();
    expect(toggle).toHaveClass("oc-plugin-switch");

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.patchPreferences).toHaveBeenCalledWith(auth, { disabled_plugins: ["imap"] }),
    );

    fireEvent.click(screen.getByRole("button", { name: "返回全部插件" }));
    expect(onConnectedOnlyChange).toHaveBeenCalledWith(false);
  });

  test("市场社区 connector 自动合并进推荐流，点 + 一键静默安装并自动拉起授权", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedSearchMarketplace.mockResolvedValue({
      method: "all",
      results: [
        {
          slug: "hubspot",
          kind: "connector",
          name: "HubSpot",
          description: "读取与检索 HubSpot CRM 联系人、公司与商机阶段",
          tags: ["CRM"],
          category: "office-docs",
          useCases: ["看下 Acme 这家公司在 HubSpot 里的情况"],
        },
      ],
    });
    mockedGetMarketplaceDetail.mockResolvedValue({
      slug: "hubspot",
      kind: "connector",
      state: "active",
      ownerUserId: "u1",
      version: "1.2.4",
      versionId: "v-hubspot-124",
      name: "HubSpot",
      description: "读取与检索 HubSpot CRM 联系人、公司与商机阶段",
      tags: ["CRM"],
      artifactHash: "hash",
      rawArtifact: "",
      installCount: 42,
    });
    mockedInstallMarketplace.mockImplementation(async () => {
      mockedDeclManagement.mockResolvedValue({
        connectors: [
          managementEntry({
            slug: "hubspot",
            label: "HubSpot",
            description: "读取与检索 HubSpot CRM 联系人、公司与商机阶段",
            contract: declEntry({
              versionId: 99,
              slug: "hubspot",
              label: "HubSpot",
              description: "读取与检索 HubSpot CRM 联系人、公司与商机阶段",
            }),
          }),
        ],
        connections: [],
      });
      return {
        ok: true,
        slug: "hubspot",
        kind: "connector",
        version: "1.2.4",
        note: "installed",
        installedDeps: 0,
        installedCapabilities: [],
        skippedOptional: [],
        needsAuthorization: ["hubspot"],
        ready: false,
      };
    });

    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} layout="workspace" />
      </ToastProvider>,
    );

    const installBtn = await screen.findByRole("button", { name: "安装「HubSpot」" });
    fireEvent.click(installBtn);

    await waitFor(() => expect(mockedGetMarketplaceDetail).toHaveBeenCalledWith(auth, "hubspot"));
    await waitFor(() =>
      expect(mockedInstallMarketplace).toHaveBeenCalledWith(auth, "v-hubspot-124"),
    );
    // 安装后自动打开详情并拉起声明式绑定弹层
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/HubSpot/)).toBeInTheDocument();
  });

  test("插件详情页对齐图 3 结构（插件介绍 / 擅长领域 / 试试这样问我 / 吸底按钮）并支持点击问句发回对话", async () => {
    mockedGetConnectors.mockResolvedValue(catalog([conn()]));
    const onAskInChat = vi.fn();
    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} layout="workspace" onAskInChat={onAskInChat} />
      </ToastProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /^邮箱：/ }));
    expect(await screen.findByTestId("plugin-detail")).toBeInTheDocument();
    expect(screen.getByText("插件详情")).toBeInTheDocument();
    expect(screen.getByText("插件介绍")).toBeInTheDocument();
    expect(screen.getByText("擅长领域")).toBeInTheDocument();
    expect(screen.getByText("试试这样问我")).toBeInTheDocument();

    const promptsSection = screen.getByTestId("plugin-store-prompts");
    const firstPromptBtn = within(promptsSection).getAllByRole("button")[0];
    fireEvent.click(firstPromptBtn);
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("@邮箱 "));

    // 已连接插件底部显示「去使用」
    const ctaSection = screen.getByTestId("plugin-detail-cta");
    expect(within(ctaSection).getByRole("button", { name: "去使用" })).toBeInTheDocument();
  });

  test("高级管理抽屉瘦身为自定义 MCP 与我的社区发布（无重复卡片与模板墙），空发布态提供「让 AI 帮我发布」", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const onAskInChat = vi.fn();
    render(
      <ToastProvider>
        <ConnectorsTab
          auth={auth}
          layout="workspace"
          developerDrawerOpen={true}
          onAskInChat={onAskInChat}
        />
      </ToastProvider>,
    );

    const drawer = await screen.findByTestId("plugin-developer-drawer");
    expect(within(drawer).getByRole("heading", { name: "高级管理" })).toBeInTheDocument();
    expect(within(drawer).queryByTestId("remote-mcp-presets")).not.toBeInTheDocument();

    // 无发布记录时等待发布记录加载完毕，再点击「让 AI 帮我发布」打开 AI 发布轻弹窗
    fireEvent.click(await within(drawer).findByTestId("drawer-ai-publish-btn"));
    const aiModal = await screen.findByTestId("ai-plugin-assist-modal");
    expect(aiModal).toHaveAttribute("data-mode", "publish");
    fireEvent.click(screen.getByTestId("ai-plugin-assist-submit"));
    expect(onAskInChat).toHaveBeenCalledTimes(1);

    // 也可通过「手动发布」进入社区发布面板
    fireEvent.click(await within(drawer).findByTestId("drawer-manual-publish-btn"));
    expect(await screen.findByTestId("community-publish-modal-connector")).toBeInTheDocument();
  });

  test("P0-2：预设安装探测失败时停留弹窗展示错误且不弹绿色成功提示；改密钥重试走更新并成功", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const listSpy = vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [] });
    const failedServer: RemoteMcpServerView = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "高德地图",
      slug: "amap-maps",
      url: "https://mcp.amap.com/mcp",
      transport: "streamable-http",
      authType: "none",
      hasCredentials: true,
      headerKeys: [],
      queryParamKeys: ["key"],
      enabled: true,
      tools: [],
      toolCount: 0,
      lastProbedAt: "2026-12-05T12:00:00.000Z",
      lastProbeError: "上游返回 401：无效的高德 Key",
      createdAt: "2026-12-05T12:00:00.000Z",
      updatedAt: "2026-12-05T12:00:00.000Z",
    };
    const healthyServer: RemoteMcpServerView = {
      ...failedServer,
      tools: [{ name: "maps_weather", description: "查询天气" }],
      toolCount: 1,
      lastProbeError: null,
    };
    const createSpy = vi
      .spyOn(remoteMcpApi, "createServer")
      .mockResolvedValue({ server: failedServer });
    const updateSpy = vi
      .spyOn(remoteMcpApi, "updateServer")
      .mockResolvedValue({ server: healthyServer });

    try {
      render(
        <ToastProvider>
          <ConnectorsTab auth={auth} layout="workspace" />
        </ToastProvider>,
      );

      fireEvent.click(await screen.findByRole("button", { name: /^高德地图/ }));
      expect(await screen.findByTestId("plugin-detail")).toBeInTheDocument();

      const cta = screen.getByTestId("plugin-detail-cta");
      fireEvent.click(within(cta).getByRole("button", { name: /安装并连接|去配置|配置/ }));

      const dialog = await screen.findByRole("dialog");
      const keyInput = within(dialog).getByLabelText(/高德 Web 服务 Key/);
      fireEvent.change(keyInput, { target: { value: "bad-amap-key" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "验证并安装" }));

      await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
      // 探测失败：弹窗保持打开、展示错误警告，且绝不弹绿色「已安装并连接就绪」Toast
      const warning = await within(dialog).findByTestId("simple-preset-probe-error");
      expect(warning).toHaveTextContent("身份验证未通过，请检查密钥");
      expect(warning).not.toHaveTextContent(/上游返回|401/);
      expect(screen.queryByText(/已安装并连接就绪/)).not.toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "仍先保留" })).toBeInTheDocument();

      // 修改正确密钥并点击「重新验证并保存」→ 走 updateServer（不重复 createServer）
      fireEvent.change(keyInput, { target: { value: "good-amap-key" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "重新验证并保存" }));

      await waitFor(() =>
        expect(updateSpy).toHaveBeenCalledWith(
          auth,
          failedServer.id,
          expect.objectContaining({ queryParams: { key: "good-amap-key" } }),
        ),
      );
      expect(createSpy).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(await screen.findByText(/已安装并连接就绪/)).toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
      createSpy.mockRestore();
      updateSpy.mockRestore();
    }
  });

  test("P0-2：预设探测失败后点击「仍先保留」关闭弹窗并提示连接异常而非绿色就绪", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const listSpy = vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [] });
    const failedServer: RemoteMcpServerView = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      name: "高德地图",
      slug: "amap-maps",
      url: "https://mcp.amap.com/mcp",
      transport: "streamable-http",
      authType: "none",
      hasCredentials: true,
      headerKeys: [],
      queryParamKeys: ["key"],
      enabled: true,
      tools: [],
      toolCount: 0,
      lastProbedAt: "2026-12-05T12:00:00.000Z",
      lastProbeError: "HTTP 403 Forbidden",
      createdAt: "2026-12-05T12:00:00.000Z",
      updatedAt: "2026-12-05T12:00:00.000Z",
    };
    const createSpy = vi
      .spyOn(remoteMcpApi, "createServer")
      .mockResolvedValue({ server: failedServer });

    try {
      render(
        <ToastProvider>
          <ConnectorsTab auth={auth} layout="workspace" />
        </ToastProvider>,
      );

      fireEvent.click(await screen.findByRole("button", { name: /^高德地图/ }));
      const cta = await screen.findByTestId("plugin-detail-cta");
      fireEvent.click(within(cta).getByRole("button"));

      const dialog = await screen.findByRole("dialog");
      fireEvent.change(within(dialog).getByLabelText(/高德 Web 服务 Key/), {
        target: { value: "bad-key" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "验证并安装" }));

      await within(dialog).findByTestId("simple-preset-probe-error");
      fireEvent.click(within(dialog).getByRole("button", { name: "仍先保留" }));

      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(await screen.findByText(/但连接检测异常：服务拒绝访问，请检查授权范围/)).toBeInTheDocument();
      expect(screen.queryByText(/HTTP 403 Forbidden/)).not.toBeInTheDocument();
      expect(screen.queryByText(/已安装并连接就绪/)).not.toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
      createSpy.mockRestore();
    }
  });

  test("P0-3：未连接 GitHub 详情页 OAuth 失败报错提升到顶层可见区域且不与折叠区重复", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedGithubStart.mockRejectedValue(
      new ApiError({ status: 503, code: "OAUTH_START_FAILED", message: "GitHub OAuth not configured" }),
    );

    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} layout="workspace" />
      </ToastProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /^GitHub/ }));
    const detail = await screen.findByTestId("plugin-detail");
    const cta = within(detail).getByTestId("plugin-detail-cta");
    fireEvent.click(within(cta).getByRole("button", { name: "一键授权安装" }));

    const topNotice = await within(detail).findByTestId("plugin-detail-card-notice");
    expect(topNotice).toHaveTextContent("发起授权失败，请稍后重试");
    // 确认报错渲染在 <details> 之外（未连接态折叠框不会吞掉它），且整页仅出现一次
    expect(topNotice.closest("details")).toBeNull();
    expect(within(detail).getAllByText("发起授权失败，请稍后重试")).toHaveLength(1);
  });

  test("P0-3：外部 autoAuthorizePluginSlug 跳入未连接 GitHub 详情页时，顶层直接展示指引不重复", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const consumed = vi.fn();

    render(
      <ToastProvider>
        <ConnectorsTab
          auth={auth}
          layout="workspace"
          autoAuthorizePluginSlug="github"
          onAutoAuthorizeConsumed={consumed}
        />
      </ToastProvider>,
    );

    const detail = await screen.findByTestId("plugin-detail");
    const topNotice = await within(detail).findByTestId("plugin-detail-card-notice");
    expect(topNotice).toHaveTextContent(/连接GitHub账号/);
    expect(topNotice.closest("details")).toBeNull();
    expect(within(detail).getAllByText(/连接GitHub账号/)).toHaveLength(1);
    expect(consumed).toHaveBeenCalledTimes(1);
  });

  test("P1-3：自定义插件详情页点击「编辑连接配置」直接打开精简编辑弹窗（不嵌套抽屉）", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const customSrv: RemoteMcpServerView = {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      name: "我的内网工具",
      slug: "my-custom-tool",
      url: "https://custom.example.com/mcp",
      transport: "streamable-http",
      authType: "bearer",
      hasCredentials: true,
      headerKeys: ["Authorization"],
      enabled: true,
      tools: [{ name: "ping", description: "测试连通性" }],
      toolCount: 1,
      lastProbedAt: "2026-12-05T12:00:00.000Z",
      lastProbeError: null,
      createdAt: "2026-12-05T12:00:00.000Z",
      updatedAt: "2026-12-05T12:00:00.000Z",
    };
    const listSpy = vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [customSrv] });

    try {
      render(
        <ToastProvider>
          <ConnectorsTab auth={auth} layout="workspace" />
        </ToastProvider>,
      );

      fireEvent.click(await screen.findByRole("button", { name: /^我的内网工具：/ }));
      const detail = await screen.findByTestId("plugin-detail");
      expect(within(detail).getByTestId("plugin-discovered-tools")).toHaveTextContent(
        "已就绪能力（共 1 项）",
      );
      // 展开折叠的「连接与配置」并点击「编辑连接配置」
      const mgmtDetails = within(detail).getByTestId("plugin-detail-management");
      fireEvent.click(within(mgmtDetails).getByText("连接与配置"));
      fireEvent.click(within(detail).getByRole("button", { name: "编辑连接配置" }));

      expect(screen.queryByTestId("plugin-developer-drawer")).not.toBeInTheDocument();
      const modal = await screen.findByRole("dialog");
      expect(within(modal).getByText(/编辑自定义插件：我的内网工具/)).toBeInTheDocument();
      expect(within(modal).getByDisplayValue("https://custom.example.com/mcp")).toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
    }
  });

  test("P1-4：公开免鉴权社区插件静默安装后不再误报「正在为你打开授权配置」且不弹授权弹窗", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedSearchMarketplace.mockResolvedValue({
      method: "all",
      results: [
        {
          slug: "open-weather-feed",
          kind: "connector",
          name: "公开天气源",
          description: "免鉴权公开天气查询插件",
          tags: ["天气"],
        },
      ],
    });
    mockedGetMarketplaceDetail.mockResolvedValue({
      slug: "open-weather-feed",
      kind: "connector",
      state: "active",
      ownerUserId: "u1",
      version: "1.0.0",
      versionId: "v-weather-1",
      name: "公开天气源",
      description: "免鉴权公开天气查询插件",
      tags: ["天气"],
      artifactHash: "hash",
      rawArtifact: "",
      installCount: 10,
      connectorContract: {
        authMode: "none",
        approvedOrigins: ["https://weather.example.com"],
        actions: [{ id: "get_weather", effect: "read" }],
      },
    });
    mockedInstallMarketplace.mockImplementation(async () => {
      mockedDeclManagement.mockResolvedValue({
        connectors: [
          managementEntry({
            slug: "open-weather-feed",
            label: "公开天气源",
            description: "免鉴权公开天气查询插件",
            contract: declEntry({
              versionId: 88,
              slug: "open-weather-feed",
              label: "公开天气源",
              description: "免鉴权公开天气查询插件",
              authMode: "none",
              requiredBindSources: [],
            }),
          }),
        ],
        connections: [],
      });
      return {
        ok: true,
        slug: "open-weather-feed",
        kind: "connector",
        version: "1.0.0",
        note: "installed",
        installedDeps: 0,
        installedCapabilities: [],
        skippedOptional: [],
        needsAuthorization: [],
        ready: true,
      };
    });

    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} layout="workspace" />
      </ToastProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "安装「公开天气源」" }));
    expect(await screen.findByText("已安装「公开天气源」，可直接使用")).toBeInTheDocument();
    expect(screen.queryByText(/正在为你打开授权配置/)).not.toBeInTheDocument();
    expect(await screen.findByTestId("plugin-detail")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("P1-4：autoAuthorizePluginSlug 覆盖预设 MCP（拉起 SimplePresetConnectModal）与社区插件（直接打开详情页）", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const listSpy = vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [] });
    mockedSearchMarketplace.mockResolvedValue({
      method: "all",
      results: [
        {
          slug: "hubspot",
          kind: "connector",
          name: "HubSpot",
          description: "CRM 联系人与商机查询",
          tags: ["CRM"],
        },
      ],
    });

    try {
      const consumed1 = vi.fn();
      const view = render(
        <ToastProvider>
          <ConnectorsTab
            auth={auth}
            layout="workspace"
            autoAuthorizePluginSlug="amap-maps"
            onAutoAuthorizeConsumed={consumed1}
          />
        </ToastProvider>,
      );

      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(/安装 高德地图/)).toBeInTheDocument();
      expect(consumed1).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/尚未安装到当前版本/)).not.toBeInTheDocument();
      view.unmount();

      const consumed2 = vi.fn();
      render(
        <ToastProvider>
          <ConnectorsTab
            auth={auth}
            layout="workspace"
            autoAuthorizePluginSlug="hubspot"
            onAutoAuthorizeConsumed={consumed2}
          />
        </ToastProvider>,
      );

      const detail = await screen.findByTestId("plugin-detail");
      expect(within(detail).getByRole("heading", { name: "HubSpot" })).toBeInTheDocument();
      expect(consumed2).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/尚未安装到当前版本/)).not.toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
    }
  });

  test("内嵌发布面板切回 OpenAPI 导入并发布草稿后，自动刷新「我的社区发布」列表", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    const listServersSpy = vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [] });
    const previewOpenApiSpy = vi.spyOn(remoteMcpApi, "previewOpenApi").mockResolvedValue({
      blueprint: {
        format: "plugin-blueprint-v1",
        slug: "acme-sync",
        name: "Acme Sync",
        category: "coding-dev",
        useCases: ["自动同步 Acme 业务数据"],
      },
      compiledPublishBody: {
        kind: "connector",
        version: "1.0.0",
        spec: { id: "acme-sync" },
        securityDecision: {},
      },
      summary: {
        title: "Acme Sync",
        description: "Acme Sync API",
        specVersion: "OpenAPI 3.0.3",
        apiOrigin: "https://api.acme.example.com",
        basePath: "/v1",
        detectedAuth: "bearer",
        blueprintAuthMode: "static-token",
        totalOperationsFound: 1,
        importedActions: 1,
        skippedOperations: 0,
        readActions: 1,
        writeActions: 0,
        highRiskActions: 0,
        validForPublish: true,
      },
      warnings: [],
      validationErrors: [],
      actionsPreview: [
        {
          id: "get_me",
          method: "GET",
          path: "/v1/me",
          description: "获取当前用户",
          effect: "read",
          riskLevel: "low",
          paramCount: 0,
          hasBody: false,
        },
      ],
    });
    mockedPublishMarketplaceConnector.mockResolvedValue({
      ok: true,
      versionId: "v-openapi-sync-1",
      status: "pending",
      riskFlags: [],
      note: "submitted",
    });

    try {
      render(
        <ToastProvider>
          <ConnectorsTab auth={auth} layout="workspace" developerDrawerOpen={true} />
        </ToastProvider>,
      );

      // 1. 高级管理抽屉点击「手动发布」打开内嵌发布面板
      fireEvent.click(await screen.findByTestId("drawer-manual-publish-btn"));
      const publishModal = await screen.findByTestId("community-publish-modal-connector");

      // 2. 点击「导入 OpenAPI 3.x 自动生成」无缝切回 OpenApiImportModal
      fireEvent.click(
        within(publishModal).getByTestId("connector-publish-openapi-import"),
      );
      const textarea = await screen.findByPlaceholderText(/openapi: "3\.0\.3"/);
      fireEvent.change(textarea, {
        target: { value: 'openapi: "3.0.3"\ninfo:\n  title: Acme Sync\npaths: {}' },
      });
      fireEvent.click(screen.getByRole("button", { name: /解析并预览/ }));

      const beforePublishCount = mockedListMarketplaceMyPublishes.mock.calls.length;
      const publishBtn = await screen.findByRole("button", { name: /发布插件草稿/ });
      fireEvent.click(publishBtn);

      await waitFor(() => expect(mockedPublishMarketplaceConnector).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(mockedListMarketplaceMyPublishes.mock.calls.length).toBeGreaterThan(
          beforePublishCount,
        ),
      );
    } finally {
      listServersSpy.mockRestore();
      previewOpenApiSpy.mockRestore();
    }
  });

  test("插件商店自动分页拉全量市场连接器并支持「社区发布」胶囊筛选", async () => {
    mockedGetConnectors.mockResolvedValue(catalog());
    mockedSearchMarketplace.mockImplementation(async (_auth, _q, _kind, _limit, offset = 0) => {
      if (offset === 0) {
        return {
          results: [
            {
              slug: "official-connector-1",
              kind: "connector",
              artifactKind: "plugin",
              name: "官方示例插件",
              description: "平台官方插件",
              tags: [],
              official: true,
            },
          ],
          method: "all",
          hasMore: true,
        };
      }
      return {
        results: [
          {
            slug: "community-crm-page2",
            kind: "connector",
            artifactKind: "plugin",
            name: "社区 CRM 连接器",
            description: "第 2 页社区发布的插件",
            tags: ["CRM"],
            official: false,
          },
        ],
        method: "all",
        hasMore: false,
      };
    });

    render(
      <ToastProvider>
        <ConnectorsTab auth={auth} layout="workspace" />
      </ToastProvider>,
    );

    expect(await screen.findByText("社区 CRM 连接器")).toBeInTheDocument();
    expect(mockedSearchMarketplace).toHaveBeenCalledWith(auth, "", "connector", 50, 0);
    expect(mockedSearchMarketplace).toHaveBeenCalledWith(auth, "", "connector", 50, 1);

    const communityPill = await screen.findByTestId("plugin-category-community");
    expect(communityPill).toHaveTextContent("社区发布");
    fireEvent.click(communityPill);

    expect(screen.getByText("社区 CRM 连接器")).toBeInTheDocument();
    expect(screen.queryByText("官方示例插件")).not.toBeInTheDocument();
  });
});
