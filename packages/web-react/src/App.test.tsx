import {fixtureSwitchQuote} from '../browser-tests/model-switch-cost-fixture.mjs';
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { App } from './App'
import { ChatSocket } from './lib/chat/socket'
import { ToastProvider } from './components/ui'
import { byteCacheKey, imageByteCache } from './lib/chat/imageBytes'
import { createMemoryImageDiskBackend, imageDiskCache } from './lib/chat/imageDiskCache'
import { setAuthHint } from './lib/authHint'
import { teardownComposerDrafts } from './lib/composerDraft'
import { prefetchMarkdownImpl } from './components/Markdown'
import { loadBeforeAll } from './test/moduleLoad'
import { preloadToolBody } from './components/tool/lazyToolBody'
import { preloadTimelineCards } from './components/chat/lazyTimelineCards'

// 渲染工具卡展开体的断言要等懒加载的 tool bodies;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(preloadToolBody)
loadBeforeAll(preloadTimelineCards)

// App 首屏后会在空闲期预取这些懒块(prefetchLazyCentersOnIdle);在用例窗口之外先取好,
// 冷加载就不计进某一个用例的 15s / findBy 5s(src/test/moduleLoad.ts)。
loadBeforeAll(() =>
  Promise.all([
    import('./AuthenticatedWorkspace'),
    import('./components/LandingTutorialOverlay'),
    prefetchMarkdownImpl(),
    import('./lib/modelSwitchCostClient'),
    import('./components/composer/ComposerGoalCard'),
    import('./components/Landing'),
    import('./components/AuthGate'),
    import('./components/AccountSwitchNotice'),
    import('./components/SettingsCenter'),
    import('./components/OrgCenter'),
    import('./components/org/OrgWorkspaceView'),
    import('./lib/api/orgApiImpl'),
    import('./lib/api/projectsLazyImpl'),
    import('./lib/api/memorySkillsLazyImpl'),
    import('./lib/api/integrationsLazyImpl'),
    import('./lib/api/devContractAssert'),
    import('./components/chat/AppChatLiveTimeline'),
    import('./components/chat/PinnedHudStack'),
    import('./components/AppDialogs'),
    import('./components/EmptyState'),
    import('./components/UpdateBanner'),
    import('./components/ErrorBanner'),
    import('./components/github/RepoStatusBanner'),
    import('./components/chat/BackgroundTurnBanner'),
    import('./components/lazyModelSelectorPanel').then((m) => m.preloadModelSelectorPanel()),
    import('./components/TutorialCenter'),
    import('./components/MediaTaskCenter'),
    import('./components/ImageViewer'),
    import('./components/sites/SitesWorkspaceView'),
    import('./components/library/LibraryWorkspaceView'),
    import('./components/manage/ExpertsWorkspaceView'),
    import('./components/manage/PluginsWorkspaceView'),
    import('./components/manage/SkillsWorkspaceView'),
    import('./components/manage/AutomationsWorkspaceView'),
    import('./components/manage/MemoryWorkspaceView'),
    import('./components/taskboard/TaskboardView'),
    import('./lib/taskboard'),
    import('./components/chat/roundtableUtils'),
  ]),
)

// ---------------------------------------------------------------------------
// v5 商业版前端骨架（P2）测试
//
// 三个表层：营销 Landing（home）、AuthGate 登录表单、登录后的工作区（侧栏 + 顶栏 +
// Composer）。鉴权是 v5：POST /api/auth/login 返回内存态 access_token（绝不落地）+ user，
// refresh 走 HttpOnly cookie。对话传输（WS）P4 才接入，本期发送回 P4 占位消息。
// `?demo=1` 用本地 fixtures 渲染工作区，无任何网络。
// ---------------------------------------------------------------------------

type FetchMock = ReturnType<typeof vi.fn>

function okJson(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body }
}
function errJson(status: number, body: unknown) {
  return { ok: false, status, headers: { get: () => null }, json: async () => body }
}

const LOGIN_OK = okJson({
  user: {
    id: 'u1',
    email: 'a@b.com',
    email_verified: true,
    role: 'user',
    display_name: 'Alice',
    avatar_url: null,
    credits: '300',
    created_at: '2026-01-01T00:00:00.000Z',
  },
  access_token: 'tok-1',
  access_exp: 1234,
  refresh_exp: 5678,
  remember: false,
})

// 公开配置：canary 默认 turnstile_bypass:true（AuthGate fail-closed，bypass 关闭才需真 widget）。
const PUBLIC_CONFIG = okJson({
  turnstile_site_key: '',
  turnstile_bypass: true,
  require_email_verified: false,
  feature_remote_ssh: false,
  feature_image2: false,
  feature_session_goals: true,
  allow_registration: true,
})

// 启动静默续期(App boot):无 refresh cookie → 400 VALIDATION。mock 必须显式处理本路径,否则
// catch-all 的 200 空体/LOGIN_OK 会让 boot 自动进工作区,登录流用例找不到 Landing。
const REFRESH_401 = errJson(400, { error: { code: 'VALIDATION', message: 'refresh_token is required' } })
// 静默续期成功(自动登录用例):v5 refresh 仅回 access token,user 由 GET /api/me 拿。
const REFRESH_OK = okJson({ access_token: 'tok-r', access_exp: 1234, remember: true })

// ─── P3 对话前置 fixtures（后端 wire 形态，snake_case） ────────────────────────
const MODELS = {
  models: [
    { id: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-5.6-terra', display_name: 'GPT-5.6-Terra', supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-5.6-luna', display_name: 'GPT-5.6-Luna', supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'glm-5.2', display_name: 'GLM-5.2', supported_efforts: ['high', 'max'] },
    { id: 'deepseek', display_name: 'DeepSeek' },
    { id: 'MiniMax-M3', display_name: 'MiniMax M3' },
  ],
}
const AGENT_READY = {
  runtime_ready: true,
  subscription: {
    id: 'sub1',
    plan: 'agent',
    status: 'active',
    start_at: '2026-01-01T00:00:00.000Z',
    end_at: '2026-07-01T00:00:00.000Z',
    auto_renew: false,
    last_renewed_at: null,
  },
  container: {
    id: 'c1',
    subscription_id: 'sub1',
    docker_id: 'd1',
    docker_name: 'n1',
    image: 'img',
    status: 'running',
    last_started_at: null,
    last_stopped_at: null,
    volume_gc_at: null,
    last_error: null,
  },
}
const AGENT_UNSUB = { runtime_ready: true, subscription: null, container: null }
const AGENT_OPEN_202 = {
  subscription_id: 'sub1',
  container_id: 'c1',
  status: 'provisioning',
  start_at: '2026-01-01T00:00:00.000Z',
  end_at: '2026-07-01T00:00:00.000Z',
  balance_after: '180',
  ledger_id: 'l1',
  docker_name: 'n1',
  workspace_volume: 'w1',
  home_volume: 'h1',
}

function collabDoc(over: Record<string, unknown> = {}) {
  return {
    rev: 0,
    defaultMode: 'solo',
    defaultAdvisorModel: 'gpt-6.2-astra',
    session: {
      mode: 'solo',
      advisorModel: null,
      configVersion: 'v1:solo:',
      source: 'default',
    },
    advisorModels: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', engine: 'codex' }],
    advisorConsultParents: ['ccb'],
    advisorConsultAllowed: true,
    parentEngine: 'ccb',
    ...over,
  }
}

/**
 * 按 URL 路由的 fetch mock。默认：login OK、模型 OK、agent 状态 ready。
 * overrides 可注入 unsubscribed 状态 / open 应答 / 让 open 后状态翻转为 ready。
 */
function routedFetch(over?: {
  status?: unknown
  statusAfterOpen?: unknown
  open?: unknown
  models?: unknown
  preferences?: unknown
  collaboration?: Record<string, unknown>
}) {
  let opened = false
  let collab = collabDoc(over?.collaboration)
  return vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url)
    const method = (init?.method ?? 'GET').toUpperCase()
    if(method==='POST'&&/\/api\/me\/sessions\/[^/]+\/model-switch-estimate$/.test(u))return okJson(fixtureSwitchQuote(JSON.parse(String(init?.body??'{}'))))
    if (u.includes('/api/auth/refresh')) return REFRESH_401
    if (u.includes('/api/auth/login')) return LOGIN_OK
    if (u.includes('/api/public/config')) return PUBLIC_CONFIG
    if (u.includes('/api/collaboration-config') && method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        mode?: string
        advisorModel?: string | null
        sessionId?: string
        asDefault?: boolean
      }
      const mode =
        body.mode === 'advisor' || body.mode === 'team' || body.mode === 'swarm'
          ? body.mode
          : 'solo'
      const advisorModel = mode === 'advisor' ? body.advisorModel || 'gpt-6.2-astra' : null
      collab = collabDoc({
        rev: Number(collab.rev ?? 0) + 1,
        defaultMode: body.asDefault ? mode : collab.defaultMode,
        defaultAdvisorModel:
          body.asDefault && mode === 'advisor' ? advisorModel : collab.defaultAdvisorModel,
        session: {
          mode,
          advisorModel,
          configVersion: mode === 'advisor' ? `v1:advisor:${advisorModel}` : `v1:${mode}:`,
          source: body.sessionId ? 'session' : 'default',
        },
      })
      return okJson(collab)
    }
    if (u.includes('/api/collaboration-config')) return okJson(collab)
    if (u.includes('/api/public/models')) return okJson(over?.models ?? MODELS)
    if (u.includes('/api/me/preferences')) return okJson(over?.preferences ?? { prefs: {} })
    // `/api/me` 是前缀；更具体的 usage/report、subscription 必须先匹配，
    // 否则 AccountTab 会把 {user} 当成 UsageReport，ledger 缺失即崩。
    if (u.includes('/api/me/usage/report'))
      return okJson({
        window: '30d',
        summary: {
          requests: '0',
          input_tokens: '0',
          output_tokens: '0',
          cache_read_tokens: '0',
          cache_write_tokens: '0',
          credits: '0',
        },
        trend: [],
        models: [],
        ledger: { trend: [], by_reason: [] },
      })
    if (u.includes('/api/me/usage'))
      return okJson({ ledger: { rows: [], next_before: null } })
    if (u.includes('/api/subscription'))
      return okJson({
        ok: true,
        data: {
          subscription: {
            plan_code: 'free',
            plan_name: 'Free',
            status: 'active',
            period_start: '2026-01-01T00:00:00.000Z',
            period_end: '2026-02-01T00:00:00.000Z',
            period_credits: '0',
            monthly_credits: '0',
            price_cents: '0',
            tier: 0,
            paid: false,
          },
          balance: { wallet: '300', period: '0', total: '300' },
        },
      })
    if (u.includes('/api/agent/open')) {
      opened = true
      return over?.open ?? okJson(AGENT_OPEN_202, 202)
    }
    if (u.includes('/api/agent/status')) {
      if (opened && over?.statusAfterOpen) return okJson(over.statusAfterOpen)
      return okJson(over?.status ?? AGENT_READY)
    }
    if (u.includes('/api/me'))
      return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
    return okJson({})
  }) as unknown as FetchMock
}

let fetchMock: FetchMock

beforeEach(() => {
  window.history.replaceState({}, '', '/')
  localStorage.clear()
  imageByteCache.clear()
  document.documentElement.classList.remove('dark')
})

afterEach(() => {
  cleanup()
  // Unmount flushes the last editor into sessionStorage. Give each app
  // fixture an independent login, including the in-memory draft queue.
  teardownComposerDrafts('u1')
  teardownComposerDrafts('u2')
  imageDiskCache.setBackendForTest(null)
  imageByteCache.clear({ clearPersistent: true })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.replaceState({}, '', '/')
  sessionStorage.removeItem('oc_v5_pending_case')
})

const LOGIN_B = okJson({
  user: {
    id: 'u2',
    email: 'b@c.com',
    email_verified: true,
    role: 'user',
    display_name: 'Bob',
    avatar_url: null,
    credits: '300',
    created_at: '2026-01-01T00:00:00.000Z',
  },
  access_token: 'tok-b',
  access_exp: 1234,
  refresh_exp: 5678,
  remember: false,
})

async function loginViaUi(email = 'a@b.com') {
  // 启动静默续期期间是 splash(无 Landing):等 refresh 401 落定、Landing 出现再点。
  const landingLogin = await screen.findByRole('button', { name: '登录' })
  fireEvent.click(landingLogin) // Landing 登录 → AuthGate
  fireEvent.change(await screen.findByLabelText('邮箱'), { target: { value: email } })
  fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password123' } })
  // 正常路径等公开配置（turnstile_bypass）就绪后提交；异常路径另有“点一次后自动恢复”用例。
  const submit = screen.getByRole('button', { name: '登录' })
  await waitFor(() => expect(submit).not.toBeDisabled())
  await act(async () => {
    fireEvent.click(submit)
  })
}

function requestToken(init?: RequestInit): string {
  const raw = (init?.headers as Record<string, string> | undefined)?.authorization
    ?? (init?.headers as Record<string, string> | undefined)?.Authorization
    ?? ''
  return String(raw).replace(/^Bearer\s+/i, '')
}

async function openModelCollabPanel() {
  const trigger = await screen.findByRole('button', { name: '选择对话模型' })
  fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' })
  fireEvent.click(trigger)
  await screen.findByTestId('model-picker-collab-section')
}

async function closeModelCollabPanel() {
  const menu =
    screen.queryByTestId('model-picker-two-col') ??
    screen.queryByTestId('model-picker-single-col')
  if (menu) {
    fireEvent.keyDown(menu, { key: 'Escape' })
  }
  await waitFor(() => expect(screen.queryByTestId('model-picker-collab-section')).not.toBeInTheDocument())
}

function teamChoice() {
  return screen
    .getByTestId('model-picker-collab-section')
    .querySelector('[data-collab-mode="team"]') as HTMLButtonElement
}

function soloChoice() {
  return screen
    .getByTestId('model-picker-collab-section')
    .querySelector('[data-collab-mode="solo"]') as HTMLButtonElement
}

describe('Aurora v5 skeleton — landing (de-branded)', () => {
  test('renders neutral brand, no legacy 乾元 / v4-trial branding', async () => {
    fetchMock = vi.fn(async () => REFRESH_401) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    render(<App />)
    // 启动续期 401 落定后 Landing 才出现(splash → Landing)。
    expect((await screen.findAllByText('从简')).length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toContain('乾元')
    expect(document.body.textContent).not.toContain('易经')
  })
})

describe('Aurora v5 skeleton — auth → workspace', () => {
  test('接受组织邀请失败走统一中文错误收口，不外露后端英文', async () => {
    window.history.replaceState({}, '', '/?orgInvite=invite-token')
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_OK
      if (u.includes('/api/org/invitations/preview?token=invite-token')) {
        return okJson({
          valid: true, kind: 'link', org_name: '邀请测试组织', org_role: 'member',
          expires_at: '2099-12-31T00:00:00Z', allowed_email_domains: [],
        })
      }
      if (u.includes('/api/org/invitations/accept')) {
        return {
          ok: false,
          status: 500,
          headers: { get: (h: string) => (h === 'x-request-id' ? 'req-org-invite' : null) },
          json: async () => ({ error: { code: 'INTERNAL', message: 'database unavailable' } }),
        }
      }
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/me/preferences')) return okJson({ prefs: {} })
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me')) {
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      }
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    // boot 静默续期场景：模拟「登录过的浏览器」（oc_auth_hint），否则匿名访客不再发 refresh。
    setAuthHint()
    // 连接状态也可合法使用 alert；邀请失败校验不能要求全页只有一个提示。
    render(<><div role="alert" aria-label="连接状态">连接中…</div><ToastProvider><App /></ToastProvider></>)
    // 预览请求会用加载态替换首帧按钮，等名片就绪后再点当前挂载的按钮。
    expect(await screen.findByText('邀请测试组织')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '接受邀请' }))

    const alert = (await screen.findByText('接受组织邀请失败')).closest('[role="alert"]')
    expect(alert).toBeInTheDocument()
    expect(alert).toHaveAttribute('aria-live', 'assertive')
    // 只在原邀请卡提示一次；不能同时在浮层再播报一次。
    expect(screen.getByTestId('org-invitation-preview-card')).toContainElement(alert as HTMLElement)
    expect(screen.getAllByText('接受组织邀请失败')).toHaveLength(1)
    // 追踪号不进正文,收进「复制追踪号」按钮(UI-SPEC §1.1 C6)。
    expect(alert).not.toHaveTextContent('req-org-invite')
    expect(within(alert as HTMLElement).getByRole('button', { name: '复制追踪号' })).toHaveAttribute(
      'title',
      '追踪号 req-org-invite',
    )
    expect(alert).not.toHaveTextContent('database unavailable')
    expect(document.body).not.toHaveTextContent('database unavailable')
    expect(screen.getByRole('alert', { name: '连接状态' })).toHaveTextContent('连接中…')
  })

  test('登录与退出清空图片 Blob 缓存（含磁盘持久化），跨账号相同容器路径不得复用', async () => {
    const disk = createMemoryImageDiskBackend()
    imageDiskCache.setBackendForTest(disk)
    const key = byteCacheKey('/home/agent/same-path.png', null)!
    imageByteCache.set(key, new Blob(['account-a']))
    await imageDiskCache.flush()
    expect(disk.size()).toBe(1)

    fetchMock = routedFetch()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()
    // 侧栏空态(暂无会话)有顶部+空态 CTA 两个「新建会话」按钮,断言任一存在即工作区可见。
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    expect(imageByteCache.get(key)).toBeNull()
    await imageDiskCache.flush()
    expect(disk.size()).toBe(0)

    imageByteCache.set(key, new Blob(['account-b']))
    await imageDiskCache.flush()
    expect(disk.size()).toBe(1)

    fireEvent.pointerDown(screen.getByRole('button', { name: '账号菜单' }), {
      button: 0,
      pointerType: 'mouse',
    })
    fireEvent.click(await screen.findByRole('menuitem', { name: '退出登录' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '登录' })).toBeInTheDocument())
    expect(imageByteCache.get(key)).toBeNull()
    await imageDiskCache.flush()
    expect(disk.size()).toBe(0)
  })

  test('onBootAuthed（F5 重载静默续期）仅清内存 LRU，保留磁盘图片缓存', async () => {
    const disk = createMemoryImageDiskBackend()
    imageDiskCache.setBackendForTest(disk)
    const key = byteCacheKey('u1\u0000/home/agent/keep-on-reload.png', 640)!
    imageByteCache.set(key, new Blob(['cached-before-reload']))
    await imageDiskCache.flush()
    expect(disk.size()).toBe(1)

    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_OK
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me'))
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    setAuthHint()
    render(<App />)

    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    // onBootAuthed 清内存 LRU，但必须保留磁盘缓存供刷新后秒出
    expect(imageByteCache.get(key)).toBeNull()
    await imageDiskCache.flush()
    expect(disk.size()).toBe(1)
    expect((await imageDiskCache.get(key))?.size).toBe('cached-before-reload'.length)
  })

  test('login posts to v5 /api/auth/login (credentials include) and enters workspace', async () => {
    fetchMock = vi.fn(async (url: string) =>
      String(url).includes('/api/auth/refresh')
        ? REFRESH_401
        : String(url).includes('/api/public/config')
          ? PUBLIC_CONFIG
          : LOGIN_OK,
    ) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()

    // 侧栏空态有顶部+空态 CTA 两个「新建会话」按钮,断言任一存在即工作区可见。
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    // sidebar-B S-13 起零会话零项目渲染一块引导空态(data-testid=sidebar-empty-all,「还没有会话」),
    // 不再是单独的「暂无会话」占位文本。
    expect(screen.getByTestId('sidebar-empty-all')).toHaveTextContent('还没有会话')

    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/auth/login')
    expect(call).toBeTruthy()
    expect((call![1] as RequestInit).credentials).toBe('include')
  })

  test('公开安全配置首次失败时点一次登录，自动恢复后完成登录', async () => {
    let configCalls = 0
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_401
      if (u.includes('/api/public/config')) {
        configCalls += 1
        return configCalls === 1
          ? errJson(503, { error: { code: 'UPSTREAM_UNAVAILABLE', message: 'temporary outage' } })
          : PUBLIC_CONFIG
      }
      if (u.includes('/api/auth/login')) return LOGIN_OK
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '登录' }))
    fireEvent.change(await screen.findByLabelText('邮箱'), { target: { value: 'a@b.com' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password123' } })

    await waitFor(() => expect(configCalls).toBe(1))
    const login = screen.getByRole('button', { name: '登录' })
    expect(login).not.toBeDisabled()
    fireEvent.click(login)
    await waitFor(() => expect(configCalls).toBe(2))
    // 侧栏空态(暂无会话)有顶部+空态 CTA 两个「新建会话」按钮,断言任一存在即工作区可见。
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    const loginCalls = fetchMock.mock.calls.filter(([url]) => String(url) === '/api/auth/login')
    expect(loginCalls).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /重试.*配置/ })).not.toBeInTheDocument()
  })

  test('boot silent refresh: 有效 refresh cookie → 免登录直接恢复工作区', async () => {
    // refresh 200 + getMe 200 → 不显示 Landing/AuthGate,直接进工作区(F5 不掉登录)。
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_OK
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me'))
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    // 模拟「登录过的浏览器」：静默续期只在有 oc_auth_hint 时发起。
    setAuthHint()
    render(<App />)

    // 工作区标志(新建会话按钮)直接出现,全程没有点过任何登录 UI。
    // 侧栏空态(暂无会话)有顶部+空态 CTA 两个「新建会话」按钮,断言任一存在即工作区可见。
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    expect(screen.queryByLabelText('邮箱')).not.toBeInTheDocument()
    // refresh 走了 cookie(credentials include)。
    const refreshCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/auth/refresh'))
    expect(refreshCall).toBeTruthy()
    expect((refreshCall![1] as RequestInit).credentials).toBe('include')
    // OCV5-636：页面在 refresh 途中卸载也要让轮换后的 Set-Cookie 落地。
    expect((refreshCall![1] as RequestInit).keepalive).toBe(true)
  })

  test('用着用着被判失效：直接给登录表单 +「登录已过期」，不静默落到营销首页（OCV5-636）', async () => {
    let refreshCalls = 0
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) {
        refreshCalls += 1
        // 启动续期成功；之后同一 cookie 被服务端判 theft（整族吊销）。
        return refreshCalls === 1
          ? REFRESH_OK
          : errJson(401, { error: { code: 'INVALID_REFRESH', message: 'refresh token invalid or expired' } })
      }
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me/preferences')) return errJson(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } })
      if (u.includes('/api/me'))
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    setAuthHint()
    render(<App />)
    expect(await screen.findByText('登录已过期，请重新登录')).toBeInTheDocument()
    expect(screen.getByLabelText('邮箱')).toBeInTheDocument()
    expect(refreshCalls).toBeGreaterThanOrEqual(2)
    expect(screen.queryByRole('button', { name: '免费开始' })).not.toBeInTheDocument()
  })

  test('深链 /p/x 启动续期失效：提示登录已过期，登录后回到该项目', async () => {
    window.history.replaceState({}, '', '/p/p1')
    const project = {
      projects: [{ id: 'p1', name: '论文综述', sortOrder: 0, createdAt: 1, updatedAt: 1, sessionCount: 0 }],
    }
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) {
        return errJson(401, { error: { code: 'INVALID_REFRESH', message: 'refresh token invalid or expired' } })
      }
      if (u.includes('/api/auth/login')) return LOGIN_B
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/chat-projects')) return okJson(project)
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me/preferences')) return okJson({ prefs: {} })
      if (u.includes('/api/me')) {
        return okJson({ user: { id: 'u2', email: 'b@c.com', role: 'user', display_name: 'Bob', credits: '300' } })
      }
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    setAuthHint()
    render(<App />)
    expect(await screen.findByText('登录已过期，请重新登录')).toBeInTheDocument()
    expect(screen.getByLabelText('邮箱')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '免费开始' })).not.toBeInTheDocument()
    expect(screen.queryByText('网络较慢，正在加载…')).not.toBeInTheDocument()
    expect(window.location.pathname).toBe('/p/p1')

    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'b@c.com' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password123' } })
    const submit = screen.getByRole('button', { name: '登录' })
    await waitFor(() => expect(submit).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(submit)
    })
    expect(await screen.findByTestId('project-home')).toBeInTheDocument()
    expect(window.location.pathname).toBe('/p/p1')
  }, 30000)

  test('boot transient refresh failure stays in recovery and does not flash the login page', async () => {
    let refreshCalls = 0
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) {
        refreshCalls += 1
        if (refreshCalls === 1) {
          return errJson(503, { error: { code: 'UPSTREAM_UNAVAILABLE', message: 'temporary outage' } })
        }
        return REFRESH_OK
      }
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me'))
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    // 模拟「登录过的浏览器」：静默续期只在有 oc_auth_hint 时发起。
    setAuthHint()
    render(<App />)
    expect(screen.queryByRole('button', { name: '登录' })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0), { timeout: 4_000 })
    expect(refreshCalls).toBe(2)
    expect(screen.queryByLabelText('邮箱')).not.toBeInTheDocument()
  })

  test('boot repeated transient failures surface a manual recovery action instead of false logout', async () => {
    let refreshCalls = 0
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) {
        refreshCalls += 1
        return errJson(503, { error: { code: 'UPSTREAM_UNAVAILABLE', message: 'temporary outage' } })
      }
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    // 模拟「登录过的浏览器」：静默续期只在有 oc_auth_hint 时发起。
    setAuthHint()
    render(<App />)
    await waitFor(
      () => expect(screen.getByRole('button', { name: '重试恢复登录状态' })).toBeInTheDocument(),
      { timeout: 4_000 },
    )
    expect(refreshCalls).toBe(2)
    expect(screen.getByText('登录状态恢复失败，请检查网络后重试')).toBeInTheDocument()
  })

  test('StrictMode effect replay shares the same boot refresh flight', async () => {
    let refreshCalls = 0
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) {
        refreshCalls += 1
        return REFRESH_OK
      }
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me'))
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    // 模拟「登录过的浏览器」：静默续期只在有 oc_auth_hint 时发起。
    setAuthHint()
    render(<StrictMode><App /></StrictMode>)
    // 侧栏空态(暂无会话)有顶部+空态 CTA 两个「新建会话」按钮,断言任一存在即工作区可见。
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    expect(refreshCalls).toBe(1)
  })

  test('login error localizes the backend code to friendly Chinese (no raw English / trace id)', async () => {
    // 生产实况：后端 message 是英文 "invalid credentials" + x-request-id 头（追踪号来源）。
    // 登录 401 必须是独立响应对象：catch-all 复用同一 401 会被 callWithRefresh 打 fence，
    // beginIdentity 后 throwApi 会把 INVALID_CREDENTIALS 误报成 AuthEpochStaleError 英文。
    const login401 = () => ({
      ok: false,
      status: 401,
      headers: { get: (h: string) => (h === 'x-request-id' ? '0f0ac9caa' : null) },
      json: async () => ({ error: { code: 'INVALID_CREDENTIALS', message: 'invalid credentials' } }),
    })
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_401
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      if (u.includes('/api/auth/login')) return login401()
      if (u.includes('/api/collaboration-config')) return okJson(collabDoc())
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()

    // 红条展示友好中文；绝不把后端英文 message / 追踪号怼给用户。
    await waitFor(() => expect(screen.getByText('邮箱或密码错误')).toBeInTheDocument())
    expect(screen.queryByText(/invalid credentials/)).toBeNull()
    expect(screen.queryByText(/auth identity changed/)).toBeNull()
    expect(screen.queryByText(/追踪号/)).toBeNull()
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/auth/login'))).toBe(true)
  })

  test('Landing「免费开始」进入注册表单（register）', async () => {
    fetchMock = vi.fn(async (url: string) =>
      String(url).includes('/api/auth/refresh')
        ? REFRESH_401
        : String(url).includes('/api/public/config')
          ? PUBLIC_CONFIG
          : okJson({}),
    ) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    // splash → Landing：等「免费开始」CTA 出现再点（nav 按钮为首个匹配）。
    const start = (await screen.findAllByRole('button', { name: /免费开始/ }))[0]
    fireEvent.click(start)

    await waitFor(() => expect(screen.getByRole('button', { name: /创建账号/ })).toBeInTheDocument())
  })

  test('authenticated send goes through the real WS engine — optimistic user bubble, no SSE/v4 chat', async () => {
    // P4：对话经 WS user-chat-bridge（ChatSocket service）。容器就绪门放行后 Composer 可用。
    // jsdom 无 WebSocket，connect() 优雅降级 → 消息进离线队列（status=queued），但用户气泡
    // 仍乐观渲染。关键不变量：绝不走 SSE /api/chat、绝不走 v4-trial 端点。
    fetchMock = routedFetch()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()

    const ta = await screen.findByPlaceholderText('和「全能助手」对话…')
    await waitFor(() => expect(ta).not.toBeDisabled())

    fireEvent.change(ta, { target: { value: '你好' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
    })

    // 用户消息乐观入流（"你好" 至少出现一处：会话标题 / 用户气泡）。
    await waitFor(() => expect(screen.getAllByText('你好').length).toBeGreaterThan(0))
    // 不再有 P2 占位回复文案。
    expect(screen.queryByText(/对话传输将在后续版本接入/)).not.toBeInTheDocument()
    // 关键不变量：无 SSE /api/chat、无 v4-trial 端点（对话走 WS，不走这些 REST）。
    const chatLike = fetchMock.mock.calls.filter(([url]) =>
      /\/api\/chat(?:[/?#]|$)|\/api\/v4/.test(String(url)),
    )
    expect(chatLike.length).toBe(0)
  })

  test('ordinary New prepares a memory draft then first send uses that exact identity and effective effort', async () => {
    const sendSpy = vi.spyOn(ChatSocket.prototype, 'sendMessage')
    fetchMock = routedFetch({
      models: { models: [{ id: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', supported_efforts: ['low', 'high'] }] },
      preferences: { prefs: { default_model: 'gpt-6.1-sol', default_effort: 'high' } },
    })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    render(<App />)
    await loginViaUi()
    const drafts = () => fetchMock.mock.calls.filter(([url, init]) =>
      String(url) === '/api/agent/prepare' && !!(init as RequestInit)?.body)
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>)
    await waitFor(() => expect(drafts().filter(h => !h.cancel).length).toBeGreaterThan(0))
    const prepared = drafts().filter(h => !h.cancel).at(-1)!
    expect(prepared).toMatchObject({ modelId: 'gpt-6.1-sol', effortLevel: 'high' })
    expect(fetchMock.mock.calls.some(([url, init]) =>
      /\/api\/sessions\/[^/]+$/.test(String(url)) && (init as RequestInit)?.method === 'PUT')).toBe(false)
    fireEvent.click(screen.getAllByRole('button', { name: /新建会话/ })[0]!)
    expect(drafts().filter(h => !h.cancel).at(-1)?.sessionId).toBe(prepared.sessionId)
    const ta = await screen.findByPlaceholderText('和「全能助手」对话…')
    fireEvent.change(ta, { target: { value: '你好' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({
      sessId: prepared.sessionId, model: prepared.modelId, effortLevel: prepared.effortLevel,
    })))
    expect(drafts().some(h => h.sessionId === prepared.sessionId && h.cancel === true)).toBe(true)
  })

  test.each([false, true])('goal auto-start keeps its session/model when navigation during save=%s', async (navigate) => {
    const sendSpy = vi.spyOn(ChatSocket.prototype, 'sendMessage')
    let releaseSave!: () => void
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve })
    const base = routedFetch({ preferences: { prefs: { default_effort: 'high' } } })
    const mutations: string[] = []
    const sessionBodies: Array<Record<string, unknown>> = []
    const patchBodies: Array<Record<string, unknown>> = []
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url)
      const method = init?.method ?? 'GET'
      if (/\/api\/session-goals\/[^/]+$/.test(u) && method === 'GET') {
        return okJson({ goal: null })
      }
      if (/\/api\/sessions\/[^/]+$/.test(u) && method === 'PUT') {
        mutations.push('session')
        sessionBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return okJson({ ok: true })
      }
      if (/\/api\/sessions\/[^/]+$/.test(u) && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        patchBodies.push(body)
        mutations.push(typeof body.title === 'string' ? 'title' : 'model')
        return okJson({ ok: true, updatedAt: Date.now() })
      }
      if (/\/api\/session-goals\/[^/]+$/.test(u) && method === 'PUT') {
        mutations.push('goal')
        if (navigate) await saveGate
        const sessionId = decodeURIComponent(u.slice(u.lastIndexOf('/') + 1))
        return okJson({
          goal: {
            sessionId,
            goalId: '11111111-1111-4111-8111-111111111111',
            objective: '先设目标再执行',
            status: 'active',
            tokenBudget: null,
            creditBudget: null,
            tokensUsed: 0,
            creditsUsed: '0',
            timeUsedSeconds: 0,
            stateRevision: 1,
            snapshotRevision: 1,
            createdAt: '2026-07-16T00:00:00.000Z',
            updatedAt: '2026-07-16T00:00:00.000Z',
            statusChangedAt: '2026-07-16T00:00:00.000Z',
          },
        })
      }
      return (base as unknown as (url: string, init?: RequestInit) => Promise<unknown>)(url, init)
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()
    fireEvent.click((await screen.findAllByRole('button', { name: /新建会话/ }))[0])
    // 空白态显式换模：随后 Goal 物化会话也必须定格该选择，不能因 activeId 改变回落默认。
    const modelTrigger = screen.getByRole('button', { name: '选择对话模型' })
    fireEvent.pointerDown(modelTrigger, { button: 0, pointerType: 'mouse' })
    await screen.findAllByRole('menuitem')
    // Commercial still serves the GPT-5.6 families: Terra/Luna live in the collapsed "更多 GPT 模型"
    // group (selfhost retired them in 573b7c88b, so its copy of this case has no group to open).
    const collapsed = document.querySelector('[data-collapsed-group]')
    expect(collapsed).toBeTruthy()
    if (collapsed) fireEvent.click(collapsed)
    const modelTarget = (await screen.findAllByRole('menuitem'))
      .find((item) => item.textContent?.includes('GPT-5.6-Terra'))
    expect(modelTarget).toBeTruthy()
    fireEvent.click(modelTarget!)
    expect(modelTrigger.textContent).toContain('GPT-5.6-Terra')
    // 目标入口在输入框「+」选项菜单:点「会话目标」点亮输入框目标标签，在主输入框直接输入并发送即创建目标。
    // Radix DropdownMenu trigger 在 jsdom 下需要 pointerdown 序列才会开菜单。
    const plusTrigger = await screen.findByRole('button', { name: '更多选项' })
    fireEvent.pointerDown(plusTrigger, { button: 0, pointerType: 'mouse' })
    fireEvent.click(plusTrigger)
    const goalItem = await screen.findByTestId('composer-menu-goal')
    expect(goalItem).toHaveTextContent('会话目标')
    fireEvent.click(goalItem)
    expect(await screen.findByTestId('composer-goal-draft-chip')).toBeInTheDocument()
    const composerInput = screen.getByLabelText('消息输入框')
    fireEvent.change(composerInput, {
      target: { value: '先设目标再执行' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(mutations).toContain('goal'))
    expect(mutations.indexOf('session')).toBeLessThan(mutations.indexOf('goal'))
    expect(sessionBodies[0]?.modelId).toBe('gpt-5.6-terra')
    expect(modelTrigger.textContent).toContain('GPT-5.6-Terra')
    expect(screen.queryByText(/会话尚未创建成功/)).toBeNull()

    if (navigate) {
      fireEvent.click(screen.getAllByRole('button', { name: /新建会话/ })[0]!)
      await act(async () => { releaseSave() })
    }
    // No extra "start" message is needed; the goal itself becomes the first prompt/title.
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(
      patchBodies.some((body) => body.title === '先设目标再执行'),
    ).toBe(true))
    expect(sendSpy).toHaveBeenCalledTimes(1)
    const savedGoalUrl = fetchMock.mock.calls.find(([url, init]) =>
      String(url).includes('/api/session-goals/') && (init as RequestInit)?.method === 'PUT',
    )?.[0]
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({
      sessId: decodeURIComponent(String(savedGoalUrl).split('/').at(-1)!),
      model: 'gpt-5.6-terra',
      effortLevel: 'high',
      text: '先设目标再执行',
    }))
    // fc1219307 (INC-20260923-QUEUE-ABOVE-COMPOSER): a prompt the socket has not started yet is
    // listed above the composer, not in the transcript. jsdom has no live socket, so it waits there.
    if (!navigate) {
      await waitFor(() => expect(screen.getAllByTestId('queued-send-row')).toHaveLength(1))
      expect(screen.getByTestId('queued-send-row').querySelector('p')?.textContent).toBe('先设目标再执行')
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toHaveValue(''))
      expect(screen.queryByTestId('composer-goal-draft-chip')).toBeNull()
    } else expect(screen.queryAllByTestId('queued-send-row')).toHaveLength(0)
    expect(screen.queryAllByTestId('user-row')).toHaveLength(0)
  })

  test('OCV5-1056: 设定长目标取消后切到资料库再返回对话，不误弹窗且不重现目标标签', async () => {
    fetchMock = routedFetch()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()
    fireEvent.click((await screen.findAllByRole('button', { name: /新建会话/ }))[0])

    const starterGoalBtns = await screen.findAllByRole('button', { name: /设定长目标/ })
    fireEvent.click(starterGoalBtns[0]!)
    expect(await screen.findByTestId('composer-goal-draft-chip')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('composer-goal-draft-dismiss'))
    expect(screen.queryByTestId('composer-goal-draft-chip')).toBeNull()

    fireEvent.click(screen.getByTestId('library-nav'))
    const backBtn = await screen.findByRole('button', { name: '返回对话' })
    fireEvent.click(backBtn)

    await screen.findByLabelText('消息输入框')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('composer-goal-draft-chip')).toBeNull()
  })

  test('team mode switch persists while reopening the model selector and legacy AgentPicker entry points are retired', async () => {
    fetchMock = routedFetch()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()
    const ta = await screen.findByPlaceholderText('和「全能助手」对话…')
    await waitFor(() => expect(ta).not.toBeDisabled())
    fireEvent.change(ta, { target: { value: '开场' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
    })
    await waitFor(() => expect(screen.getAllByText('开场').length).toBeGreaterThan(0))

    // OCV5-1068: 顶栏不再渲染专家选择芯片、侧栏不再渲染「选择专家后新建」split 箭头、聊天页不唤起旧 AgentPicker 弹窗
    expect(screen.queryByTestId('chat-agent-chip')).toBeNull()
    expect(screen.queryByRole('button', { name: '选择专家后新建' })).toBeNull()
    expect(screen.queryByRole('dialog', { name: '选择专家' })).toBeNull()

    await openModelCollabPanel()
    expect(teamChoice()).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(teamChoice())
    await waitFor(() => expect(teamChoice()).toHaveAttribute('aria-pressed', 'true'))
    expect(localStorage.getItem('oc_v5_team_mode')).toBeNull()
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes('/api/collaboration-config') &&
          ((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase() === 'PUT' &&
          JSON.parse(String((init as RequestInit).body)).mode === 'team',
      )
      expect(put).toBeTruthy()
      expect(JSON.parse(String((put![1] as RequestInit).body))).toEqual(
        expect.objectContaining({ mode: 'team' }),
      )
    })

    await closeModelCollabPanel()

    await openModelCollabPanel()
    expect(teamChoice()).toHaveAttribute('aria-pressed', 'true')
    const lastPut = [...fetchMock.mock.calls].reverse().find(
      ([url, init]) =>
        String(url).includes('/api/collaboration-config') &&
        ((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase() === 'PUT',
    )
    expect(JSON.parse(String((lastPut![1] as RequestInit).body)).mode).toBe('team')
  })

  test('team mode restores from server config after a fresh App mount', async () => {
    localStorage.setItem('oc_v5_team_mode', '1')
    fetchMock = routedFetch({
      collaboration: collabDoc({
        defaultMode: 'team',
        session: { mode: 'team', advisorModel: null, configVersion: 'v1:team:', source: 'default' },
      }),
    })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes('/api/collaboration-config')),
      ).toBe(true),
    )
    await openModelCollabPanel()
    expect(teamChoice()).toHaveAttribute('aria-pressed', 'true')
  })

  test('unauthenticated App does not GET collaboration-config; login then loads current identity', async () => {
    const calls: string[] = []
    const base = routedFetch()
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      calls.push(`${method} ${String(url)}`)
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_401
      if (u.includes('/api/auth/login')) return LOGIN_OK
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      if (u.includes('/api/collaboration-config')) {
        return okJson(
          collabDoc({
            session: { mode: 'team', advisorModel: null, configVersion: 'v1:team:', source: 'default' },
            defaultMode: 'team',
          }),
        )
      }
      return (base as unknown as (url: string, init?: RequestInit) => Promise<unknown>)(url, init)
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await screen.findByRole('button', { name: '登录' })
    expect(calls.filter((row) => row.includes('/api/collaboration-config'))).toEqual([])

    await loginViaUi()
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    await waitFor(() =>
      expect(calls.filter((row) => row.startsWith('GET ') && row.includes('/api/collaboration-config')).length).toBeGreaterThan(
        0,
      ),
    )
    await openModelCollabPanel()
    expect(teamChoice()).toHaveAttribute('aria-pressed', 'true')
  })

  test('logout drops in-flight collaboration GET so it cannot paint the next identity', async () => {
    let release!: () => void
    const hang = new Promise<void>((resolve) => {
      release = resolve
    })
    let collabGets = 0
    const base = routedFetch()
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (u.includes('/api/auth/refresh')) return REFRESH_401
      if (u.includes('/api/auth/login')) return LOGIN_OK
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      if (u.includes('/api/collaboration-config') && method === 'GET') {
        collabGets += 1
        const thisGet = collabGets
        if (thisGet === 1) await hang
        return okJson(
          collabDoc({
            session: {
              mode: thisGet === 1 ? 'team' : 'solo',
              advisorModel: null,
              configVersion: thisGet === 1 ? 'v1:team:' : 'v1:solo:',
              source: 'default',
            },
            defaultMode: thisGet === 1 ? 'team' : 'solo',
          }),
        )
      }
      return (base as unknown as (url: string, init?: RequestInit) => Promise<unknown>)(url, init)
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()
    await waitFor(() => expect(collabGets).toBe(1))
    fireEvent.pointerDown(screen.getByRole('button', { name: '账号菜单' }), {
      button: 0,
      pointerType: 'mouse',
    })
    fireEvent.click(await screen.findByRole('menuitem', { name: '退出登录' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '登录' })).toBeInTheDocument())
    await loginViaUi()
    await waitFor(() => expect(collabGets).toBeGreaterThan(1))
    release()
    await act(async () => {
      await Promise.resolve()
    })
    await openModelCollabPanel()
    expect(soloChoice()).toHaveAttribute('aria-pressed', 'true')
    expect(teamChoice()).toHaveAttribute('aria-pressed', 'false')
  })

  test('stale CAS reread after logout cannot restore previous team into the next identity', { timeout: 45_000 }, async () => {
    let releaseReread!: () => void
    const hangReread = new Promise<void>((resolve) => {
      releaseReread = resolve
    })
    let casArmed = false
    let rereadStarted = false
    let bLoaded = false
    const collabPuts: Array<{ token: string; body: Record<string, unknown> }> = []
    const base = routedFetch({
      models: {
        models: [
          ...MODELS.models,
          { id: 'glm-5.2', display_name: 'GLM-5.2', engine: 'ccb' },
        ],
      },
    })
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const token = requestToken(init)
      if (u.includes('/api/auth/refresh')) return REFRESH_401
      if (u.includes('/api/auth/login')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { email?: string }
        return body.email === 'b@c.com' ? LOGIN_B : LOGIN_OK
      }
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      if (u.includes('/api/me') && !u.includes('/api/me/')) {
        if (token === 'tok-b') {
          return okJson({ user: { id: 'u2', email: 'b@c.com', role: 'user', display_name: 'Bob', credits: '300' } })
        }
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      }
      if (/\/api\/sessions\/[^/]+$/.test(u) && method === 'PUT') return okJson({ ok: true, applied: true })
      if (u.includes('/api/collaboration-config') && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        collabPuts.push({ token, body })
        if (body.mode === 'solo' && body.asDefault === true) {
          casArmed = true
          return errJson(409, { error: 'cas conflict' })
        }
        return okJson(
          collabDoc({
            rev: 2,
            session: {
              mode: body.mode,
              advisorModel: null,
              configVersion: `v1:${String(body.mode)}:`,
              source: body.sessionId ? 'session' : 'default',
            },
          }),
        )
      }
      if (u.includes('/api/collaboration-config') && method === 'GET') {
        if (casArmed && token === 'tok-1') {
          rereadStarted = true
          await hangReread
          return okJson(
            collabDoc({
              session: { mode: 'team', advisorModel: null, configVersion: 'v1:team:', source: 'session' },
              defaultMode: 'team',
            }),
          )
        }
        if (token === 'tok-b') {
          bLoaded = true
          return okJson(
            collabDoc({
              session: { mode: 'solo', advisorModel: null, configVersion: 'v1:solo:', source: 'default' },
              defaultMode: 'solo',
            }),
          )
        }
        return okJson(
          collabDoc({
            session: { mode: 'team', advisorModel: null, configVersion: 'v1:team:', source: 'default' },
            defaultMode: 'team',
          }),
        )
      }
      return (base as unknown as (url: string, init?: RequestInit) => Promise<unknown>)(url, init)
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi('a@b.com')
    const ta = await screen.findByPlaceholderText('和「全能助手」对话…')
    await waitFor(() => expect(ta).not.toBeDisabled())
    fireEvent.change(ta, { target: { value: 'A 开场' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
    })
    await waitFor(() => expect(screen.getAllByText('A 开场').length).toBeGreaterThan(0))
    await openModelCollabPanel()
    expect(teamChoice()).toHaveAttribute('aria-pressed', 'true')
    const asDefaultBox = screen.getByLabelText(/同时设为新对话的默认协作方式/)
    fireEvent.click(asDefaultBox)
    await waitFor(() => expect(asDefaultBox).toBeChecked())
    fireEvent.click(soloChoice())
    try {
    await waitFor(() => expect(casArmed && rereadStarted).toBe(true))
    await closeModelCollabPanel()

    fireEvent.pointerDown(screen.getByRole('button', { name: '账号菜单' }), {
      button: 0,
      pointerType: 'mouse',
    })
    fireEvent.click(await screen.findByRole('menuitem', { name: '退出登录' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '登录' })).toBeInTheDocument())
    await loginViaUi('b@c.com')
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    await waitFor(() => expect(bLoaded).toBe(true))
    await openModelCollabPanel()
    expect(soloChoice()).toHaveAttribute('aria-pressed', 'true')
    expect(teamChoice()).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByLabelText(/同时设为新对话的默认协作方式/)).not.toBeChecked()

    const putsBeforeRelease = collabPuts.filter((row) => row.token === 'tok-b').length
    releaseReread()
    await act(async () => {
      await Promise.resolve()
    })
    expect(soloChoice()).toHaveAttribute('aria-pressed', 'true')
    expect(teamChoice()).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByLabelText(/同时设为新对话的默认协作方式/)).not.toBeChecked()

    await closeModelCollabPanel()
    const tb = await screen.findByPlaceholderText('和「全能助手」对话…')
    fireEvent.change(tb, { target: { value: 'B 新消息' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
    })
    await waitFor(() => expect(screen.getAllByText('B 新消息').length).toBeGreaterThan(0))
    const ordinaryBPuts = collabPuts.filter((row) => row.token === 'tok-b').slice(putsBeforeRelease)
    expect(ordinaryBPuts).toHaveLength(1)
    expect(ordinaryBPuts[0]!.body).toEqual(expect.objectContaining({ mode: 'solo', sessionId: expect.any(String) }))
    expect(ordinaryBPuts[0]!.body.asDefault).not.toBe(true)
    await openModelCollabPanel()
    expect(screen.getByLabelText(/同时设为新对话的默认协作方式/)).not.toBeChecked()
    fireEvent.click(teamChoice())
    await waitFor(() =>
      expect(collabPuts.filter((row) => row.token === 'tok-b').length).toBeGreaterThan(putsBeforeRelease),
    )
    const actual = collabPuts.filter((row) => row.token === 'tok-b').at(-1)!
    expect(actual.token).toBe('tok-b')
    expect(actual.body.mode).toBe('team')
    expect(actual.body.asDefault).not.toBe(true)
    expect(actual.body.sessionId).toBeTruthy()
    } finally {
      releaseReread()
    }
  })

  test('server collaboration config wins over legacy localStorage team flag', async () => {
    localStorage.setItem('oc_v5_team_mode', '1')
    fetchMock = routedFetch({
      collaboration: collabDoc({
        defaultMode: 'solo',
        session: { mode: 'solo', advisorModel: null, configVersion: 'v1:solo:', source: 'default' },
      }),
    })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes('/api/collaboration-config')),
      ).toBe(true),
    )
    await openModelCollabPanel()
    expect(soloChoice()).toHaveAttribute('aria-pressed', 'true')
    expect(teamChoice()).toHaveAttribute('aria-pressed', 'false')
  })
})

describe('Aurora v5 skeleton — demo mode (no network)', () => {
  test('renders workspace from local fixtures with no fetch', async () => {
    window.history.replaceState({}, '', '/?demo=1')
    const noFetch = vi.fn(() => {
      throw new Error('demo mode must not hit the network')
    })
    vi.stubGlobal('fetch', noFetch as unknown as typeof fetch)

    render(<App />)
    // 工作区直接从 fixtures 渲染：Composer 占位可见，且全程零网络（lib/demo 按需动态加载不进线上首屏）。
    expect(screen.getByPlaceholderText('和「全能助手」对话…')).toBeInTheDocument()
    expect(await screen.findByText('锂金属负极枝晶抑制机理综述')).toBeInTheDocument()
    expect(noFetch).not.toHaveBeenCalled()
  })

  // misc-p3 D-02:demo 会话按 id 取本地 fixture。此前 onDemoSelect 只认 s1、其余会话既标着有消息
  // 又点开一片空白(还先出历史骨架);现在 s2–s6 是干净空会话,切回 s1 恢复两条消息,全程零网络。
  test('demo 切换会话按 id 取 fixture:其余会话为空会话且不出历史骨架,切回 s1 恢复消息(D-02)', async () => {
    window.history.replaceState({}, '', '/?demo=1')
    const noFetch = vi.fn(() => {
      throw new Error('demo mode must not hit the network')
    })
    vi.stubGlobal('fetch', noFetch as unknown as typeof fetch)

    render(<App />)
    expect(await screen.findByText(/帮我把商业版聊天界面基于 ChatGPT 的设计语言完全重做/)).toBeInTheDocument()

    fireEvent.click(screen.getByText('锂金属负极枝晶抑制机理综述'))
    await waitFor(() =>
      expect(screen.queryByText(/帮我把商业版聊天界面基于 ChatGPT 的设计语言完全重做/)).toBeNull(),
    )
    // 空会话:不是「有 N 条消息但还没到」的骨架,也不是加载中。
    expect(screen.queryByLabelText('正在加载会话历史')).toBeNull()
    expect(screen.queryByTestId('partial-history-skeleton')).toBeNull()

    fireEvent.click(screen.getByText('把商业版重做成 ChatGPT 风格'))
    await waitFor(() =>
      expect(screen.getByText(/帮我把商业版聊天界面基于 ChatGPT 的设计语言完全重做/)).toBeInTheDocument(),
    )
    expect(noFetch).not.toHaveBeenCalled()
  })

  // P4: ⌘K opens the quick-switch palette (lazy chunk) instead of focusing the sidebar search.
  // Desktop: no mobile drawer may open (shell S-01: a hidden Radix modal would freeze the page).
  test('⌘K 桌面视口:打开快速跳转面板,再按一次关闭,不打开移动抽屉', async () => {
    window.history.replaceState({}, '', '/?demo=1')
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('demo mode must not hit the network') }) as unknown as typeof fetch)
    const realMatchMedia = window.matchMedia
    window.matchMedia = (q: string) =>
      ({ ...realMatchMedia(q), media: q, matches: q.includes('min-width: 768px') }) as MediaQueryList
    try {
      render(<App />)
      fireEvent.keyDown(window, { key: 'k', metaKey: true })
      const input = await screen.findByRole('combobox', { name: '搜索与跳转' })
      await waitFor(() => expect(input).toHaveFocus())
      expect(screen.queryByRole('dialog', { name: '会话导航' })).toBeNull()
      fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
      await waitFor(() => expect(screen.queryByTestId('command-palette')).toBeNull())
    } finally {
      window.matchMedia = realMatchMedia
    }
  })

  test('⌘K 键盘直达:输入会话标题,Enter 打开该会话', async () => {
    window.history.replaceState({}, '', '/?demo=1')
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('demo mode must not hit the network') }) as unknown as typeof fetch)
    render(<App />)
    const title = '锂金属负极枝晶抑制机理综述'
    expect((await screen.findAllByRole('button', { name: title })).some((b) => b.getAttribute('aria-current') === 'true')).toBe(false)
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const input = await screen.findByRole('combobox', { name: '搜索与跳转' })
    fireEvent.change(input, { target: { value: '锂金属' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(screen.queryByTestId('command-palette')).toBeNull())
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: title }).some((b) => b.getAttribute('aria-current') === 'true')).toBe(true),
    )
  })

  // P1 项目主页:点侧栏项目名进主页;主页开始框在该项目开新会话并只发送一次首条消息。
  test('项目主页:侧栏项目名打开主页,开始框发出的首条消息只发一次并回到对话', async () => {
    window.history.replaceState({}, '', '/?demo=1')
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('demo mode must not hit the network') }) as unknown as typeof fetch)
    render(<App />)
    fireEvent.click(screen.getAllByRole('button', { name: '新建项目' })[0])
    fireEvent.change(await screen.findByPlaceholderText('例如：博士论文第三章'), { target: { value: '论文综述' } })
    fireEvent.click(screen.getByRole('button', { name: '创建并开始' }))
    fireEvent.click(screen.getAllByTestId('sidebar-view-projects')[0])
    const open = await screen.findByRole('button', { name: '论文综述' })
    fireEvent.click(open)
    expect(await screen.findByTestId('project-home')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: '论文综述' })).toBeInTheDocument()

    const box = await screen.findByRole('textbox', { name: '在「论文综述」里开始' })
    fireEvent.change(box, { target: { value: '整理文献清单' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(screen.queryByTestId('project-home')).toBeNull())
    await waitFor(
      () => expect(screen.getAllByText(/收到，关于「整理文献清单」/)).toHaveLength(1),
      { timeout: 8000 },
    )
    // 等回放结束后再确认没有第二次发送。
    await new Promise((r) => setTimeout(r, 300))
    expect(screen.getAllByText(/收到，关于「整理文献清单」/)).toHaveLength(1)
  }, 20000)

  test('窄屏:抽屉里的搜索与跳转按钮关闭抽屉并打开全屏面板', async () => {
    window.history.replaceState({}, '', '/?demo=1')
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('demo mode must not hit the network') }) as unknown as typeof fetch)
    // setup.ts 的 matchMedia 桩恒 matches=false → 视为 <md
    render(<App />)
    fireEvent.click(screen.getAllByRole('button', { name: /^打开菜单/ })[0])
    const drawer = await screen.findByRole('dialog', { name: '会话导航' })
    fireEvent.click(within(drawer).getByTestId('sidebar-search-toggle'))
    fireEvent.click(within(drawer).getByRole('button', { name: '搜索与跳转（项目、会话、文件）' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '会话导航' })).toBeNull())
    expect(await screen.findByTestId('command-palette')).toBeInTheDocument()
  })
})

describe('Aurora v5 skeleton — theme', () => {
  test('cycling theme toggle persists oc_theme', async () => {
    fetchMock = vi.fn(async () => REFRESH_401) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    render(<App />)
    const toggles = await screen.findAllByRole('button', { name: /主题|theme/i })
    fireEvent.click(toggles[0])
    expect(['light', 'dark', 'system']).toContain(localStorage.getItem('oc_theme'))
  })
})

// ---------------------------------------------------------------------------
// P3 对话前置：模型选择器（GET /api/public/models 驱动）+ Agent 订阅/容器就绪门
// （GET /api/agent/status、POST /api/agent/open 202/402）。WS 对话本体是 P4。
// ---------------------------------------------------------------------------
describe('Aurora v5 — P3 对话前置（模型选择器 + 订阅/容器门）', () => {
  test('model selector reflects GET /api/public/models (no hardcoded list)', async () => {
    fetchMock = routedFetch() // ready + MODELS（首项 GPT-5.6-Sol）
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()

    // 顶栏模型选择器与 Composer 底部均展示后端返回的首个模型名。
    await waitFor(() => expect(screen.getAllByText('GPT-5.6-Sol').length).toBeGreaterThan(0))
    const modelsCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/public/models'))
    expect(modelsCall).toBeTruthy()
  })

  test('default_model preference wins over the first public model during one-shot hydrate', async () => {
    fetchMock = routedFetch({
      preferences: { prefs: { default_model: 'gpt-5.6-terra', default_effort: 'max' } },
    })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()

    await waitFor(() => {
      const trigger = screen.getByRole('button', { name: '选择对话模型' })
      expect(trigger.textContent).toContain('GPT-5.6-Terra')
    })
  })

  test('unsubscribed → 开通智能体 calls /api/agent/open then provisions to ready', async () => {
    // 初次 status=未订阅；open 之后 status 翻转为 running。
    fetchMock = routedFetch({ status: AGENT_UNSUB, statusAfterOpen: AGENT_READY })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()

    // 未订阅 → 引导面板 + 开通 CTA（Composer 仍禁用）。
    const openBtn = await screen.findByRole('button', { name: /开通专家/ })
    expect(screen.getByPlaceholderText('和「全能助手」对话…')).toBeDisabled()

    await act(async () => {
      fireEvent.click(openBtn)
    })

    // open 受理 → 轮询容器至 running → 放行（Composer 可用）。
    await waitFor(() =>
      expect(screen.getByPlaceholderText('和「全能助手」对话…')).not.toBeDisabled(),
    )
    const openCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/agent/open'))
    expect(openCall).toBeTruthy()
    expect((openCall![1] as RequestInit).method).toBe('POST')
  })

  test('402 余额不足 surfaces insufficient panel with top-up CTA', async () => {
    fetchMock = routedFetch({
      status: AGENT_UNSUB,
      open: errJson(402, {
        error: {
          code: 'INSUFFICIENT_CREDITS',
          message: '积分余额不足',
          issues: [{ path: 'shortfall', message: '120' }],
        },
      }),
    })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()

    const openBtn = await screen.findByRole('button', { name: /开通专家/ })
    await act(async () => {
      fireEvent.click(openBtn)
    })

    // 402 → 余额不足面板（含缺口积分）+ 去充值入口，绝不放行 Composer。
    await waitFor(() => expect(screen.getByText('余额不足')).toBeInTheDocument())
    expect(screen.getByText(/120/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /去充值/ })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('和「全能助手」对话…')).toBeDisabled()
  })

  test('locked model row → 说明对话框先弹出;暂不 → 不开设置;前往订阅 → 打开设置中心', async () => {
    const LOCKED_MODELS = {
      ...MODELS,
      locked_models: [
        {
          id: 'cursor-opus-5-high',
          display_name: 'Opus 5 High',
          min_plan_code: 'lite',
          min_plan_name: 'Lite',
        },
      ],
    }
    fetchMock = routedFetch({ models: LOCKED_MODELS })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()
    await waitFor(() => expect(screen.getAllByText('GPT-5.6-Sol').length).toBeGreaterThan(0))

    const openLocked = async () => {
      const trigger = screen.getAllByRole('button', { name: '选择对话模型' })[0]
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
      await screen.findAllByRole('menuitem')
      const locked = document.querySelector('[data-locked="true"]')
      expect(locked).toBeTruthy()
      await act(async () => {
        if (locked) fireEvent.click(locked)
      })
      return screen.findByTestId('locked-model-unlock-notice')
    }

    // 1) 先弹说明,而不是直接跳订阅。
    const notice = await openLocked()
    expect(notice.textContent).toContain('任意订阅套餐')
    expect(notice.textContent).toContain('即可解锁')
    // cursor 家族锁定行上抛的是家族名(Opus 5),标题据此生成。
    expect(screen.getByText('「Opus 5」为订阅专享模型')).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()

    // 2) 暂不 → 对话框关、设置中心不开。
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '暂不' }))
    })
    await waitFor(() => expect(screen.queryByTestId('locked-model-unlock-notice')).toBeNull())
    expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()

    // 3) 前往订阅 → 设置中心打开并直达账户页。
    await openLocked()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '前往订阅' }))
    })
    await waitFor(() => expect(screen.queryByTestId('locked-model-unlock-notice')).toBeNull())
    expect(await screen.findByTestId('settings-mobile-detail-title')).toHaveTextContent('账户')
    expect(screen.getByRole('heading', { name: '设置', hidden: true })).toBeInTheDocument()
  })
})

// ---------------------------------------------------------------------------
// P6 历史会话加载：登录后 listSessions 填侧栏；selectSession → getSession 拉历史并
// 合并进 WS service（server canonical）。jsdom 无 IndexedDB，本地注水降级 no-op，
// 故此用例验证的是 server 历史链路（listSessions + getSession + 渲染）。
// ---------------------------------------------------------------------------
const HIST_META = {
  sessions: [
    {
      id: 'webhist01',
      agentId: 'main',
      title: '历史会话甲',
      pinned: false,
      createdAt: 1,
      lastAt: 2,
      messageCount: 1,
      updatedAt: 2,
    },
  ],
}
const HIST_DETAIL = {
  id: 'webhist01',
  userId: 'u1',
  agentId: 'main',
  title: '历史会话甲',
  pinned: false,
  createdAt: 1,
  lastAt: 2,
  messages: [{
    id: 'mm1', role: 'assistant', text: '历史答复正文', ts: 1,
    _source: 'server', _orderSeq: 1, _timelineRecord: true,
    _timelineUnitKey: 'outer:1:mm1',
  }],
  updatedAt: 2,
  historyRevision: 1,
  timelineGeneration: 1,
  timelineCursor: null,
  timelineHasMore: false,
  timelineSnapshotMaxSeq: 5,
  isPartial: false,
  totalMessageCount: 1,
  maxSeq: 5,
}

describe('Aurora v5 — P6 历史会话加载', () => {
  test('listSessions 填侧栏；选中会话 → getSession 拉历史并渲染', async () => {
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_401
      if (u.includes('/api/auth/login')) return LOGIN_OK
      if (u.includes('/api/public/config')) return okJson({ turnstile_bypass: true })
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/sessions/list')) return okJson(HIST_META)
      if (/\/api\/sessions\/webhist01/.test(u)) return okJson(HIST_DETAIL)
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me'))
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()

    // listSessions 填侧栏：历史会话标题出现。
    await waitFor(() => expect(screen.getByText('历史会话甲')).toBeInTheDocument())

    // 选中 → getSession 拉历史。
    await act(async () => {
      fireEvent.click(screen.getByText('历史会话甲'))
    })
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => /\/api\/sessions\/webhist01/.test(String(u))),
      ).toBe(true),
    )
    // 合并进 WS service 后渲染历史正文。
    await waitFor(() => expect(screen.getByText('历史答复正文')).toBeInTheDocument())
  })

  test('已有会话(非 Opus/Fable)超上下文水位切 Opus → 弹「仅新会话可用」说明;留在当前会话不切;新建会话以 Opus 起手', async () => {
    const MODELS_WITH_OPUS = {
      models: [
        ...MODELS.models,
        { id: 'cursor-opus-5-high', display_name: 'Opus 5 High' },
      ],
    }
    const HEAVY_HIST_DETAIL = {
      ...HIST_DETAIL,
      messages: [
        {
          ...HIST_DETAIL.messages[0],
          usage: { inputTokens: 165_000, outputTokens: 2_000 },
        },
      ],
    }
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_401
      if (u.includes('/api/auth/login')) return LOGIN_OK
      if (u.includes('/api/public/config')) return okJson({ turnstile_bypass: true })
      if (u.includes('/api/public/models')) return okJson(MODELS_WITH_OPUS)
      if (u.includes('/api/sessions/list')) return okJson(HIST_META)
      if (/\/api\/sessions\/webhist01/.test(u)) return okJson(HEAVY_HIST_DETAIL)
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me/preferences')) return okJson({ prefs: {} })
      if (u.includes('/api/me'))
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()
    await waitFor(() => expect(screen.getByText('历史会话甲')).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByText('历史会话甲'))
    })
    await waitFor(() => expect(screen.getByText('历史答复正文')).toBeInTheDocument())
    // 会话模型 = 默认首项 GPT-5.6-Sol(非 Opus/Fable)。
    await waitFor(() => expect(screen.getAllByText('GPT-5.6-Sol').length).toBeGreaterThan(0))

    const pickOpus = async () => {
      const trigger = screen.getAllByRole('button', { name: '选择对话模型' })[0]
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
      await screen.findAllByRole('menuitem')
      const row = document.querySelector('[data-model-id="cursor-opus-5-high"]:not([data-locked])')
      expect(row).toBeTruthy()
      await act(async () => {
        if (row) fireEvent.click(row)
      })
      return screen.findByTestId('fresh-session-switch-notice')
    }

    // 1) 弹说明,不切换;不出现压缩确认。
    const notice = await pickOpus()
    expect(screen.getByText('「Opus 5」仅支持在新会话中使用')).toBeTruthy()
    expect(notice.textContent).toContain('无法命中提示缓存')
    expect(screen.queryByText('切换模型？')).toBeNull()
    expect(fetchMock.mock.calls.some(([u, init]) =>
      /\/api\/sessions\/webhist01/.test(String(u)) && (init as RequestInit | undefined)?.method === 'PATCH',
    )).toBe(false)

    // 2) 留在当前会话 → 对话框关、仍在历史会话、模型不变。
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '留在当前会话' }))
    })
    await waitFor(() => expect(screen.queryByTestId('fresh-session-switch-notice')).toBeNull())
    expect(screen.getByText('历史答复正文')).toBeInTheDocument()
    expect(screen.getAllByText('GPT-5.6-Sol').length).toBeGreaterThan(0)

    // 3) 新建会话 → 离开历史会话(空白草稿),选择器以 Opus 5 起手。
    const notice2 = await pickOpus()
    const dialog = notice2.closest('[role="dialog"]') as HTMLElement
    const goNew = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === '新建会话')
    expect(goNew).toBeTruthy()
    await act(async () => {
      if (goNew) fireEvent.click(goNew)
    })
    await waitFor(() => expect(screen.queryByTestId('fresh-session-switch-notice')).toBeNull())
    await waitFor(() => expect(screen.queryByText('历史答复正文')).toBeNull())
    await waitFor(() => {
      const trigger = screen.getAllByRole('button', { name: '选择对话模型' })[0]
      expect(trigger.textContent ?? '').toMatch(/Opus/)
    })
  })
})

// ---------------------------------------------------------------------------
// P7 最小路由（无路由库）：会话可链接（/s/<id> 镜像;会话间导航 pushState,后退=上一个
// 会话）、boot 深链恢复（URL 指定 > 最近会话）、popstate 切会话、面板深链（?panel=…）。
// ---------------------------------------------------------------------------
// 两个历史会话：乙（webother02）updatedAt 更新 = "最近会话"，甲（webhist01）较旧。
const HIST_META_TWO = {
  sessions: [
    {
      id: 'webother02',
      agentId: 'main',
      title: '更近的会话乙',
      pinned: false,
      createdAt: 3,
      lastAt: 4,
      messageCount: 1,
      updatedAt: 4,
    },
    {
      id: 'webhist01',
      agentId: 'main',
      title: '历史会话甲',
      pinned: false,
      createdAt: 1,
      lastAt: 2,
      messageCount: 1,
      updatedAt: 2,
    },
  ],
}
const OTHER_DETAIL = {
  ...HIST_DETAIL,
  id: 'webother02',
  title: '更近的会话乙',
  messages: [{
    id: 'mm2', role: 'assistant', text: '乙会话正文', ts: 3,
    _source: 'server', _orderSeq: 1, _timelineRecord: true,
    _timelineUnitKey: 'outer:1:mm2',
  }],
}

/** boot 静默续期成功 + 双历史会话的路由用 fetch mock。 */
function routedFetchTwoSessions() {
  // 路由用例全部基于「F5 后恢复登录」：模拟登录过的浏览器（oc_auth_hint），否则不发 refresh。
  setAuthHint()
  return vi.fn(async (url: string,init?:RequestInit) => {
    const u = String(url)
    if(init?.method==='POST'&&/\/api\/me\/sessions\/[^/]+\/model-switch-estimate$/.test(u))return okJson(fixtureSwitchQuote(JSON.parse(String(init.body??'{}'))))
    if (u.includes('/api/auth/refresh')) return REFRESH_OK
    if (u.includes('/api/public/models')) return okJson(MODELS)
    if (u.includes('/api/sessions/list')) return okJson(HIST_META_TWO)
    if (u.includes('/api/sessions/webhist01')) return okJson(HIST_DETAIL)
    if (u.includes('/api/sessions/webother02')) return okJson(OTHER_DETAIL)
    if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
    if (u.includes('/api/me'))
      return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
    return okJson({})
  }) as unknown as FetchMock
}

/** React.lazy 块在 CI 冷 transform 下会把 heading findBy 变成时长竞态；先预热模块缓存。 */
async function preloadLazyPanels() {
  await Promise.all([
    import('./components/Landing'),
    import('./components/TutorialCenter'),
    import('./components/SettingsCenter'),
  ])
}

describe('Aurora v5 — P7 最小路由', () => {
  test('同步历史期间仅可编辑：不误发、保留光标和草稿，完成后手动发送', async () => {
    window.history.replaceState({}, '', '/s/webhist01')
    let finish!: (value: ReturnType<typeof okJson>) => void
    const pending = new Promise<ReturnType<typeof okJson>>((resolve) => { finish = resolve })
    const base = routedFetchTwoSessions()
    fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      /\/api\/sessions\/webhist01(?:\?|$)/.test(String(url))
        ? pending
        : (base as unknown as (url: string, init?: RequestInit) => Promise<unknown>)(url, init),
    ) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    render(<App />)
    await screen.findByLabelText('正在加载会话历史')
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement
    expect(ta).toBeEnabled()
    ta.focus()
    fireEvent.change(ta, { target: { value: '周报草稿' } })
    ta.setSelectionRange(2, 2)
    const send = () => screen.getByRole('button', { name: '发送' })
    expect(send()).toBeDisabled()
    expect(screen.getByTestId('history-sync-status').textContent).toBe('正在同步历史消息')
    fireEvent.keyDown(ta, { key: 'Enter' })
    fireEvent.click(send())
    expect(ta).toHaveValue('周报草稿')
    await act(async () => { finish(okJson(HIST_DETAIL)); await pending })
    await screen.findByText('历史答复正文')
    expect(screen.queryByTestId('history-sync-status')).toBeNull()
    expect(screen.getByLabelText('消息输入框')).toBe(ta)
    expect(ta).toHaveFocus()
    expect(ta.selectionStart).toBe(2)
    expect(ta).toHaveValue('周报草稿')
    expect(send()).toBeEnabled()
    expect(screen.queryByText('周报草稿', { selector: ':not(textarea)' })).toBeNull()
  })

  test('boot 深链列表迟到前点新建：保持空白草稿，不被目标会话抢回', async () => {
    window.history.replaceState({}, '', '/s/webhist01')
    let resolveList!: (value: ReturnType<typeof okJson>) => void
    const list = new Promise<ReturnType<typeof okJson>>((resolve) => { resolveList = resolve })
    const base = routedFetchTwoSessions()
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/sessions/list')) return list
      return (base as unknown as (url: string, init?: RequestInit) => Promise<unknown>)(url, init)
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    fireEvent.click((await screen.findAllByRole('button', { name: /新建会话/ }))[0])
    await waitFor(() => expect(window.location.pathname).toBe('/'))

    await act(async () => {
      resolveList(okJson(HIST_META_TWO))
      await list
    })
    await waitFor(() => expect(screen.getByText('历史会话甲')).toBeInTheDocument())
    expect(window.location.pathname).toBe('/')
    expect(screen.queryByText('历史答复正文')).toBeNull()
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('/api/sessions/webhist01')),
    ).toBe(false)
  })

  test('boot 恢复 /s/<id>：URL 指定的会话优先于"最近会话"自动选中', async () => {
    // 深链到较旧的甲：若按"最近会话"逻辑会选中乙 —— 本用例锁定 URL 指定 > 最近会话。
    window.history.replaceState({}, '', '/s/webhist01')
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await waitFor(() => expect(screen.getByText('历史答复正文')).toBeInTheDocument())
    expect(window.location.pathname).toBe('/s/webhist01')
    // 乙没有被自动选中拉历史（深链恢复期间自动选中被暂停，之后 activeId 已有值不再接管）。
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('/api/sessions/webother02')),
    ).toBe(false)
  })

  test('boot 深链会话不存在：listSessions 落定后回落，自动选中最近会话', async () => {
    window.history.replaceState({}, '', '/s/nosuchsession99')
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    // 放弃深链（瞬间回 /）后"自动选中上次会话"解锁 → 选中最近的乙，URL 镜像之。
    await waitFor(() => expect(screen.getByText('乙会话正文')).toBeInTheDocument())
    await waitFor(() => expect(window.location.pathname).toBe('/s/webother02'))
  })

  test('popstate：按 URL 切会话（后退/前进）', async () => {
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    // 自动选中最近会话乙，URL 镜像 /s/webother02。
    await waitFor(() => expect(screen.getByText('乙会话正文')).toBeInTheDocument())
    await waitFor(() => expect(window.location.pathname).toBe('/s/webother02'))

    // 模拟浏览器后退/前进：URL 变为 /s/webhist01 并派发 popstate。
    await act(async () => {
      window.history.replaceState({}, '', '/s/webhist01')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await waitFor(() => expect(screen.getByText('历史答复正文')).toBeInTheDocument())
    expect(window.location.pathname).toBe('/s/webhist01')

    // popstate 回 /：清选中回空会话态。
    await act(async () => {
      window.history.replaceState({}, '', '/')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await waitFor(() => expect(window.location.pathname).toBe('/'))
  })

  test('选中会话 → URL 镜像 /s/<id>；新建会话 → 回 /', async () => {
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    // 先等 boot 自动选中最近会话乙落定(与兄弟用例同套路):否则点击与自动选中赛跑,
    // 起点不确定(CI 实证曾停在 /s/webother02 断言超时),push/replace 分支也随之漂移。
    await waitFor(() => expect(window.location.pathname).toBe('/s/webother02'))
    await waitFor(() => expect(screen.getByText('历史会话甲')).toBeInTheDocument())
    // 点侧栏选中甲 → URL 镜像。
    await act(async () => {
      fireEvent.click(screen.getByText('历史会话甲'))
    })
    await waitFor(() => expect(window.location.pathname).toBe('/s/webhist01'))
    // 新建会话（空 draft 不占 URL）→ 回 /。
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: /新建会话/ })[0])
    })
    await waitFor(() => expect(window.location.pathname).toBe('/'))
  })

  test('会话间导航压栈：history.back() 回上一个会话（首次自动选中不压栈）', async () => {
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    // boot 自动选中最近会话乙（replace，不压栈）。
    await waitFor(() => expect(window.location.pathname).toBe('/s/webother02'))
    const baseLen = window.history.length

    // 用户切到甲 → pushState 压一条。
    await act(async () => {
      fireEvent.click(screen.getByText('历史会话甲'))
    })
    await waitFor(() => expect(window.location.pathname).toBe('/s/webhist01'))
    expect(window.history.length).toBe(baseLen + 1)

    // 后退 = 回上一个会话乙（jsdom back() 异步派发 popstate）。
    await act(async () => {
      window.history.back()
    })
    await waitFor(() => expect(window.location.pathname).toBe('/s/webother02'))
    await waitFor(() => expect(screen.getByText('乙会话正文')).toBeInTheDocument())
  })

  test('面板深链：?panel=settings boot 后自动打开设置中心并保参', async () => {
    await preloadLazyPanels()
    window.history.replaceState({}, '', '/?panel=settings')
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    // boot 读到 ?panel=settings → 设置中心随工作区打开（Dialog.Title「设置」）。
    // SettingsCenter 是 React.lazy 懒块(App.tsx:87),测试内 idle 预取(3s setTimeout)等不到 →
    // 冷 chunk 在本测试内现取现 transform;机器有后台负载时 >1s 即超 waitFor 默认超时。
    // 实证:canonical 树(96f08ecb,无本批改动)同环境同样 3/5 失败——纯环境时序,非应用回归。
    // 与 MessageRenderer.test.tsx markdown 懒块测试同款处理:给足 5s 余量(隔离/静载秒过)。
    await waitFor(
      () => expect(screen.getByRole('heading', { name: '设置' })).toBeInTheDocument(),
      { timeout: 5000 },
    )
    // 打开态与 URL 参数一致（同步 effect no-op 保参）。
    expect(window.location.search).toContain('panel=settings')
  })

  test('OCV5-1025 路由兼容：直接访问 /memory 自动打开设置中心「记忆」分区', async () => {
    await preloadLazyPanels()
    window.history.replaceState({}, '', '/memory')
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await waitFor(
      () => expect(screen.getByRole('heading', { name: '设置' })).toBeInTheDocument(),
      { timeout: 5000 },
    )
    expect(screen.getByTestId('settings-mobile-detail-title')).toHaveTextContent('个性化')
    await waitFor(
      () => expect(screen.getByTestId('memory-workspace')).toBeInTheDocument(),
      { timeout: 5000 },
    )
    expect(window.location.search).toContain('panel=settings')
  })

  test('OCV5-1025 路由兼容：直接访问 /automations 自动跳转至「我的任务」定时任务页（/board?view=scheduled）', async () => {
    await preloadLazyPanels()
    window.history.replaceState({}, '', '/automations')
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await waitFor(
      () => {
        expect(window.location.pathname).toBe('/board')
        expect(window.location.search).toContain('view=scheduled')
      },
      { timeout: 5000 },
    )
  })

  test('教程深链：?panel=help&topic=<稳定 id> 打开对应教程并保留可分享 URL', async () => {
    await preloadLazyPanels()
    window.history.replaceState({}, '', '/?campaign=docs&panel=help&topic=models-reasoning')
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await waitFor(
      () => expect(screen.getByRole('heading', { name: '选择模型与思考深度' })).toBeInTheDocument(),
      { timeout: 5000 },
    )
    expect(window.location.search).toContain('panel=help')
    expect(window.location.search).toContain('topic=models-reasoning')
    expect(window.location.search).toContain('campaign=docs')
  })

  test('未登录首页的案例深链在 Landing 上方打开详情，并可转入登录后试用', async () => {
    await preloadLazyPanels()
    window.history.replaceState(
      {},
      '',
      '/?campaign=docs&panel=help&case=research-bike-demand',
    )
    fetchMock = routedFetch()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    expect(
      await screen.findByRole('heading', { name: '一堆出行数据，变成看得懂的需求规律。' }, { timeout: 15000 }),
    ).toBeInTheDocument()
    expect(screen.getByText(/公开数据实作 · 非完整会话回放/)).toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: '你不用守着它。回来时，过程和成果都还在。' }),
    ).not.toBeInTheDocument()
    expect(window.location.search).toContain('campaign=docs')
    expect(window.location.search).toContain('case=research-bike-demand')

    fireEvent.click(screen.getByRole('button', { name: /登录后做我的版本/ }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '欢迎使用 从简' })).toBeInTheDocument(),
    )
    expect(window.location.search).toContain('campaign=docs')
    expect(window.location.search).not.toContain('panel=help')
    expect(window.location.search).not.toContain('case=')
  }, 30000)

  test('未登录跑案例后登录会带入指令且不自动发送', async () => {
    await preloadLazyPanels()
    sessionStorage.removeItem('oc_v5_pending_case')
    window.history.replaceState(
      {},
      '',
      '/?campaign=docs&panel=help&case=research-bike-demand',
    )
    fetchMock = routedFetch()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    )
    expect(
      await screen.findByRole('heading', { name: '一堆出行数据，变成看得懂的需求规律。' }, { timeout: 15000 }),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /登录后做我的版本/ }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '欢迎使用 从简' })).toBeInTheDocument(),
    )
    const pending = JSON.parse(sessionStorage.getItem('oc_v5_pending_case') || 'null') as {
      caseId?: string
      starterPrompt?: string
    } | null
    expect(pending?.caseId).toBe('research-bike-demand')
    expect(typeof pending?.starterPrompt).toBe('string')
    expect((pending?.starterPrompt ?? '').length).toBeGreaterThan(20)

    fireEvent.change(await screen.findByLabelText('邮箱'), { target: { value: 'a@b.com' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password123' } })
    const submit = screen.getByRole('button', { name: '登录' })
    await waitFor(() => expect(submit).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(submit)
    })

    await waitFor(() => expect(sessionStorage.getItem('oc_v5_pending_case')).toBeNull(), {
      timeout: 15000,
    })
    const box = await screen.findByPlaceholderText('和「全能助手」对话…', {}, { timeout: 15000 })
    expect(box).toHaveValue(pending!.starterPrompt)
    expect(screen.getByText('已带入案例指令，不会自动发送')).toBeInTheDocument()
    sessionStorage.removeItem('oc_v5_pending_case')
  }, 30000)

  test('首页输入框写下的任务：登录后带入输入框且不自动发送（OCV5-342）', async () => {
    sessionStorage.removeItem('oc_v5_pending_case')
    fetchMock = routedFetch()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    )
    const input = await screen.findByLabelText('描述你想完成的任务', {}, { timeout: 15000 })
    fireEvent.change(input, { target: { value: '  帮我写一份产品发布会的演讲稿  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // 「免费开始」落到注册表单;任务已按案例同一个 pending 键暂存
    await waitFor(() => expect(screen.getByRole('button', { name: /创建账号/ })).toBeInTheDocument())
    const pending = JSON.parse(sessionStorage.getItem('oc_v5_pending_case') || 'null') as {
      source?: string
      starterPrompt?: string
    } | null
    expect(pending).toEqual({ source: 'landing', starterPrompt: '帮我写一份产品发布会的演讲稿' })

    // 已有账号:注册表单「返回登录」改走登录(与注册成功后进入工作区是同一个消费点)
    fireEvent.click(screen.getByRole('button', { name: '返回登录' }))
    fireEvent.change(await screen.findByLabelText('邮箱'), { target: { value: 'a@b.com' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password123' } })
    const submit = screen.getByRole('button', { name: '登录' })
    await waitFor(() => expect(submit).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(submit)
    })
    await waitFor(() => expect(sessionStorage.getItem('oc_v5_pending_case')).toBeNull(), {
      timeout: 15000,
    })
    const box = await screen.findByPlaceholderText('和「全能助手」对话…', {}, { timeout: 15000 })
    expect(box).toHaveValue('帮我写一份产品发布会的演讲稿')
    expect(screen.getByText('已带入你在首页写下的任务，不会自动发送')).toBeInTheDocument()
  }, 30000)

  test('教程 CTA 联动真实功能：反馈教程直达设置·反馈，且不会自动提交', async () => {
    await preloadLazyPanels()
    window.history.replaceState({}, '', '/?panel=help&topic=feedback-support')
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await waitFor(
      () =>
        expect(
          screen.getByRole('heading', { name: '提交问题、建议与体验反馈' }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    )
    fireEvent.click(screen.getByRole('button', { name: '打开设置' }))

    await waitFor(() => expect(screen.getByRole('form', { name: '反馈表单' })).toBeInTheDocument())
    expect(screen.getByLabelText('反馈内容')).toHaveValue('')
    expect(window.location.search).toContain('panel=settings')
    expect(window.location.search).not.toContain('topic=')
  })

  test('教程 CTA 回到页面功能时，把键盘焦点交给真实入口', async () => {
    await preloadLazyPanels()
    window.history.replaceState({}, '', '/?panel=help&topic=chat-basics')
    fetchMock = routedFetchTwoSessions()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getClientRects')
      .mockImplementation(function getClientRects(this: HTMLElement) {
        return (this.hasAttribute('data-product-feature') ? [{}] : []) as unknown as DOMRectList
      })

    try {
      render(<App />)
      await waitFor(
        () =>
          expect(screen.getByRole('heading', { name: '开始一场高质量对话' })).toBeInTheDocument(),
        { timeout: 5000 },
      )
      fireEvent.click(screen.getByRole('button', { name: '回到功能位置' }))

      await waitFor(
        () =>
          expect((document.activeElement as HTMLElement | null)?.dataset.productFeature).toBe(
            'chat-basics',
          ),
        { timeout: 3000 },
      )
      expect(window.location.search).not.toContain('panel=help')
    } finally {
      rectSpy.mockRestore()
    }
  })

  test('教程工作室深链：?panel=help&community= 打开详情，popstate 关闭 help 清 community', async () => {
    await preloadLazyPanels()
    window.history.replaceState({}, '', '/?campaign=docs&panel=help&community=tut-7')
    const base = routedFetchTwoSessions()
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url)
      if (/\/api\/tutorials\/tut-7(?:\?|$)/.test(u) || u.endsWith('/api/tutorials/tut-7')) {
        return okJson({
          tutorial: {
            id: 'tut-7',
            title: '公开会话快照教程',
            summary: '深链详情',
            category: 'general',
            authorName: '作者',
            publishedAt: '2026-08-20T00:00:00.000Z',
            bodyMarkdown: '说明正文',
            kind: 'markdown',
          },
        })
      }
      if (u.includes('/api/tutorials')) {
        return okJson({ tutorials: [], nextCursor: null })
      }
      return (base as unknown as (url: string, init?: RequestInit) => Promise<unknown>)(url, init)
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await waitFor(
      () => expect(screen.getByRole('heading', { name: '公开会话快照教程' })).toBeInTheDocument(),
      { timeout: 5000 },
    )
    expect(window.location.search).toContain('community=tut-7')
    expect(window.location.search).toContain('panel=help')
    expect(window.location.search).toContain('campaign=docs')

    await act(async () => {
      window.history.replaceState({}, '', '/?campaign=docs')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: '公开会话快照教程' })).not.toBeInTheDocument(),
    )
    expect(window.location.search).not.toContain('community=')
    expect(window.location.search).not.toContain('panel=help')
  })
})

describe('Aurora v5 — desktop enroll 特判', () => {
  const ENROLL_ID = '550e8400-e29b-41d4-a716-446655440000'

  test('/desktop/enroll 未登录：走 AuthGate，不进 Landing/工作区', async () => {
    window.history.replaceState({}, '', `/desktop/enroll?enrollment_id=${ENROLL_ID}`)
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_401
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    render(<App />)
    expect(await screen.findByLabelText('邮箱')).toBeInTheDocument()
    expect(screen.getByLabelText('密码')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '确认这台电脑' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /新建会话/ })).not.toBeInTheDocument()
    expect(window.location.pathname).toBe('/desktop/enroll')
  })

  test('/desktop/enroll 已登录：渲染确认页，不进工作区', async () => {
    window.history.replaceState({}, '', `/desktop/enroll?enrollment_id=${ENROLL_ID}`)
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_OK
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/me/preferences')) return okJson({ prefs: {} })
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me')) {
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      }
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    setAuthHint()
    render(<App />)
    expect(await screen.findByRole('heading', { name: '授权这台电脑' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '授权这台电脑' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /新建会话/ })).not.toBeInTheDocument()
    expect(window.location.pathname).toBe('/desktop/enroll')
  })

  test('?demo=1 不启用 /desktop/enroll 特判', async () => {
    window.history.replaceState({}, '', `/desktop/enroll?demo=1&enrollment_id=${ENROLL_ID}`)
    vi.stubGlobal('fetch', () => {
      throw new Error('demo mode must not hit the network')
    })
    render(<App />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    expect(screen.queryByRole('heading', { name: '授权这台电脑' })).not.toBeInTheDocument()
  })
})

test('桌面助手只把本机的文字交给主输入框，未连通时保留草稿且不覆盖', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('ClarvyDesktop/0.7.0 (win32; x64) ClarvyLocal/1')
  const fallback = routedFetch() as unknown as typeof fetch
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes('/api/auth/refresh')) return REFRESH_OK
    if (String(url).includes('/api/desktop/devices')) return okJson({
      local_mode_available: true, active_routing_mode: 'desktop', kill_switch: false,
      native_local: { version: 1, account: 'u1', device_id: 'pc', state: 'ready' },
      devices: [{ id: 'pc', public_name: '我的电脑', online: true, routing_mode: 'desktop', project_roots: [] }],
    })
    return fallback(url, init)
  }) as unknown as FetchMock
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
  setAuthHint()
  const receipts: string[] = []
  const onReceipt = (event: Event) => receipts.push((event as CustomEvent).detail.status)
  window.addEventListener('clarvy:computer-receipt', onReceipt)
  const request = (id: string, text: string) => window.dispatchEvent(new CustomEvent('clarvy:computer-input', {
    detail: { account: 'u1', deviceId: 'pc', requestId: id, intent: 'act', text },
  }))
  try {
    render(<App />)
    const textarea = await screen.findByPlaceholderText('和「全能助手」对话…')
    await waitFor(() => expect(textarea).not.toBeDisabled())
    await screen.findByTestId('chat-header-execution')
    expect(textarea).toHaveValue('')
    await act(async () => { request('pc-first', '打开记事本') })
    expect(textarea).toHaveValue('打开记事本')
    await act(async () => { request('pc-second', '打开计算器') })
    expect(textarea).toHaveValue('打开记事本')
    expect(receipts).toEqual(['staged', 'rejected'])
  } finally {
    window.removeEventListener('clarvy:computer-receipt', onReceipt)
  }
}, 20000)

describe('Aurora v5 — 项目主页(P1 review)', () => {
  test('桌面版项目按钮先选文件夹，不建占位项；原生绑定和服务端读回后再打开项目输入框', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('ClarvyDesktop/0.6.2 (win32; x64) ClarvyLocal/1')
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const project = { id: 'paper-01', name: '论文', sortOrder: 1, createdAt: 1, updatedAt: 1, sessionCount: 0 }
    let bound = false
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_OK
      if (u.includes('/api/public/config')) return PUBLIC_CONFIG
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me/preferences')) return okJson({ prefs: {} })
      if (u.includes('/api/chat-projects')) return okJson({ projects: bound ? [project] : [] })
      if (u.includes('/api/desktop/devices')) {
        return okJson({
          local_mode_available: true, active_routing_mode: 'desktop', kill_switch: false,
          native_local: { version: 1, account: 'u1', device_id: 'pc', state: 'ready' },
          devices: [{ id: 'pc', public_name: '电脑', online: true, routing_mode: 'desktop',
            project_roots: bound ? [{ project_id: project.id, folder_name: '论文', path: '论文' }] : [] }],
        })
      }
      if (u.includes('/api/me')) return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    setAuthHint()
    render(<App />)
    const create = await screen.findByRole('button', { name: '打开文件夹' })
    expect(screen.getByRole('button', { name: '新建云端项目' })).toBeInTheDocument()
    fireEvent.click(create)
    expect(open).toHaveBeenCalledWith('/__desktop/open-folder-project', '_blank')
    expect(screen.queryByTestId('project-home')).toBeNull()
    expect(screen.queryByPlaceholderText('例如：博士论文第三章')).toBeNull()
    bound = true
    await act(async () => {
      window.dispatchEvent(new CustomEvent('clarvy:project-folder-bound', {
        detail: { action: 'open', ok: true, projectId: project.id, folderName: project.name, deviceId: 'pc' },
      }))
    })
    expect(await screen.findByRole('textbox', { name: '在「论文」里开始' })).toBeInTheDocument()
    expect(screen.getByTestId('project-local-folder-chip')).toHaveTextContent('论文（这台电脑）')
    expect(window.location.pathname).toBe('/p/paper-01')
    fireEvent.click(screen.getByRole('button', { name: '打开项目文件夹' }))
    expect(open).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).endsWith('/api/chat-projects') && init?.method === 'POST')).toBe(false)
  }, 20000)

  const PROJECTS = { projects: [{ id: 'p1', name: '论文综述', sortOrder: 0, createdAt: 1, updatedAt: 1, sessionCount: 0 }] }
  function withProjects(list: Promise<ReturnType<typeof okJson>> | ReturnType<typeof okJson> = okJson(PROJECTS)) {
    const base = routedFetchTwoSessions()
    return vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/chat-projects')) return list
      return (base as unknown as (url: string, init?: RequestInit) => Promise<unknown>)(url, init)
    }) as unknown as FetchMock
  }

  test('开始框的首条消息用新会话的默认模型，不沿用刚才会话的模型', async () => {
    const sendSpy = vi.spyOn(ChatSocket.prototype, 'sendMessage')
    fetchMock = withProjects()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    render(<App />)
    await waitFor(() => expect(screen.getByText('历史会话甲')).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByText('历史会话甲'))
    })
    await waitFor(() => expect(screen.getByText('历史答复正文')).toBeInTheDocument())

    // 当前会话换到 Terra(B)；全局默认仍是首个模型 Sol(A)。
    const trigger = screen.getAllByRole('button', { name: '选择对话模型' })[0]
    fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' })
    // Commercial keeps Terra in the collapsed "更多 GPT 模型" group (selfhost retired the family).
    const collapsedGroup = document.querySelector('[data-collapsed-group]')
    expect(collapsedGroup).toBeTruthy()
    if (collapsedGroup) fireEvent.click(collapsedGroup)
const terra = (await screen.findAllByRole('menuitem')).find((item) => item.textContent?.includes('GPT-5.6-Terra'))
    await act(async () => {
      fireEvent.click(terra!)
    })
    const direct = screen.queryByRole('button', { name: '直接切换' })
    if (direct) await act(async () => { fireEvent.click(direct) })
    await waitFor(() => expect(trigger.textContent).toContain('GPT-5.6-Terra'))

    fireEvent.click(screen.getAllByTestId('sidebar-view-projects')[0])
    fireEvent.click(await screen.findByRole('button', { name: '论文综述' }))
    const box = await screen.findByRole('textbox', { name: '在「论文综述」里开始' })
    fireEvent.change(box, { target: { value: '整理文献清单' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    await waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1))
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-5.6-sol', text: '整理文献清单' }))
    expect(sendSpy.mock.calls[0]![0]).not.toHaveProperty('sessId', 'webhist01')
    await act(async () => { await new Promise((r) => setTimeout(r, 100)) })
    expect(sendSpy).toHaveBeenCalledTimes(1)
  }, 30000)

  test('boot /p/<id> 列表迟到前点新建：保持空白草稿，不被项目主页抢回', async () => {
    window.history.replaceState({}, '', '/p/p1')
    let resolveList!: (value: ReturnType<typeof okJson>) => void
    const list = new Promise<ReturnType<typeof okJson>>((resolve) => { resolveList = resolve })
    fetchMock = withProjects(list)
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    render(<App />)
    fireEvent.click((await screen.findAllByRole('button', { name: /新建会话/ }))[0])
    await waitFor(() => expect(window.location.pathname).toBe('/'))
    await act(async () => {
      resolveList(okJson(PROJECTS))
      await list
    })
    fireEvent.click(screen.getAllByTestId('sidebar-view-projects')[0])
    await waitFor(() => expect(screen.getByRole('button', { name: '论文综述' })).toBeInTheDocument())
    expect(screen.queryByTestId('project-home')).toBeNull()
    expect(window.location.pathname).toBe('/')
  }, 30000)

  test('boot /p/<id>：列表到达后打开项目主页并保留 URL', async () => {
    window.history.replaceState({}, '', '/p/p1/chats')
    fetchMock = withProjects()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    render(<App />)
    expect(await screen.findByTestId('project-home')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /会话/ })).toHaveAttribute('aria-selected', 'true')
    expect(window.location.pathname).toBe('/p/p1/chats')
  }, 30000)
})

describe('经验分享入口跟随 feature_community_blog（OCV5-577）', () => {
  function bootLoggedIn(featureCommunityBlog: boolean) {
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_OK
      if (u.includes('/api/public/config')) {
        return okJson({
          turnstile_site_key: '',
          turnstile_bypass: true,
          require_email_verified: false,
          feature_remote_ssh: false,
          feature_image2: false,
          allow_registration: true,
          feature_community_blog: featureCommunityBlog,
        })
      }
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/me/preferences')) return okJson({ prefs: {} })
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me')) {
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      }
      if (u.includes('/api/tutorials')) return okJson({ tutorials: [], nextCursor: null, total: 0 })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    setAuthHint()
    render(<App />)
  }

  test('已登录（静默续期）且开关打开：经验分享收口至帮助与案例，侧栏常驻核心入口且展开「更多工具」分别展示插件/技能/专家，不重复渲染 blog-nav', async () => {
    bootLoggedIn(true)
    expect(await screen.findByTestId('library-nav')).toBeInTheDocument()
    const moreToggle = screen.getByTestId('workspace-section-toggle')
    expect(moreToggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(moreToggle)
    expect(screen.getByTestId('experts-nav')).toBeInTheDocument()
    expect(screen.getByTestId('plugins-nav')).toBeInTheDocument()
    expect(screen.getByTestId('skills-nav')).toBeInTheDocument()
    expect(screen.queryByTestId('plugins-skills-nav')).toBeNull()
    expect(screen.queryByTestId('manage-nav')).toBeNull()
    expect(screen.queryByTestId('marketplace-nav')).toBeNull()
    expect(screen.queryByTestId('blog-nav')).toBeNull()
    const accountTrigger = screen.getByRole('button', { name: '账号菜单' })
    fireEvent.pointerDown(accountTrigger, { button: 0, pointerType: 'mouse' })
    const helpSub = await screen.findByTestId('account-menu-help-feedback')
    fireEvent.pointerMove(helpSub)
    fireEvent.click(helpSub)
    fireEvent.click(await screen.findByRole('menuitem', { name: /帮助与案例/ }))
    expect(await screen.findByRole('tab', { name: '经验分享' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: '经验分享' })).toBeInTheDocument()
  })

  test('未登录访客打开 tab=blog 深链：开关打开时进入经验分享', async () => {
    window.history.replaceState({}, '', '/?panel=help&tab=blog')
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_401
      if (u.includes('/api/public/config')) {
        return okJson({
          turnstile_site_key: '',
          turnstile_bypass: true,
          require_email_verified: false,
          feature_remote_ssh: false,
          feature_image2: false,
          allow_registration: true,
          feature_community_blog: true,
        })
      }
      if (u.includes('/api/tutorials')) return okJson({ tutorials: [], nextCursor: null, total: 0 })
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    render(<App />)
    expect(await screen.findByRole('heading', { name: '经验分享' })).toBeInTheDocument()
    window.history.replaceState({}, '', '/')
  })

  test('已登录但开关关闭：没有「经验分享」入口', async () => {
    bootLoggedIn(false)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /新建会话/ }).length).toBeGreaterThan(0))
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/public/config'))).toBe(true),
    )
    expect(screen.queryByTestId('blog-nav')).toBeNull()
  })
})

describe('OCV5-845: 订阅弹窗关闭不级联关设置，再次点设置不误弹订阅', () => {
  test('顶栏打开订阅 → 点订阅关闭仅关订阅保留设置 → 关设置后再点「设置」不误弹订阅弹窗', async () => {
    fetchMock = routedFetch()
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    render(<App />)
    await loginViaUi()
    await waitFor(() => expect(screen.getByTestId('header-subscription-btn')).toBeInTheDocument())

    // 1) 点击顶栏订阅入口：设置中心与套餐订阅弹窗同时打开。
    fireEvent.click(screen.getByTestId('header-subscription-btn'))
    const subDialog = await screen.findByRole('dialog', { name: '套餐订阅' })
    expect(screen.getByRole('heading', { name: '设置', hidden: true })).toBeInTheDocument()

    // 等 Radix DismissableLayer 的 setTimeout(0) 完成 document pointerdown 绑定。
    await act(async () => {
      await new Promise((r) => window.setTimeout(r, 20))
    })

    // 2) 点击套餐订阅弹窗的关闭按钮（模拟真实指针事件序列）：只关订阅弹窗，设置中心保持打开。
    const closeSubBtn = within(subDialog).getByRole('button', { name: '关闭' })
    fireEvent.pointerDown(closeSubBtn, { button: 0, pointerType: 'mouse', isPrimary: true })
    fireEvent.mouseDown(closeSubBtn, { button: 0 })
    fireEvent.pointerUp(closeSubBtn, { button: 0, pointerType: 'mouse', isPrimary: true })
    fireEvent.mouseUp(closeSubBtn, { button: 0 })
    fireEvent.click(closeSubBtn, { button: 0 })
    await act(async () => {
      await new Promise((r) => window.setTimeout(r, 20))
    })

    expect(screen.queryByRole('dialog', { name: '套餐订阅' })).toBeNull()
    const settingsDialog = screen.getByRole('dialog', { name: '设置' })
    expect(settingsDialog).toBeInTheDocument()

    // 3) 关闭设置中心（SettingsCenter 被卸载）。
    const closeSettingsBtn = within(settingsDialog).getByRole('button', { name: '关闭' })
    fireEvent.click(closeSettingsBtn)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull())

    // 4) 从侧栏账号菜单再次点击「设置」：应直接进入设置（偏好页），不得再次自动弹出套餐订阅弹窗。
    const accountTrigger = screen.getByRole('button', { name: '账号菜单' })
    fireEvent.pointerDown(accountTrigger, { button: 0, pointerType: 'mouse' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /^设置$/ }))

    await screen.findByRole('dialog', { name: '设置' })
    await act(async () => {
      await new Promise((r) => window.setTimeout(r, 20))
    })
    expect(screen.queryByRole('dialog', { name: '套餐订阅' })).toBeNull()
  })
})

describe('极简个人助理模式入口跟随 feature_assistant_mode', () => {
  function bootWithAssistantFlag(featureAssistantMode: boolean, paired = false) {
    fetchMock = vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/auth/refresh')) return REFRESH_OK
      if (u.includes('/api/public/config')) {
        return okJson({
          turnstile_site_key: '',
          turnstile_bypass: true,
          require_email_verified: false,
          feature_remote_ssh: false,
          feature_image2: false,
          allow_registration: true,
          feature_assistant_mode: featureAssistantMode,
          feature_session_goals: false,
        })
      }
      if (u.includes('/api/desktop/devices')) {
        return okJson({
          local_mode_available: true,
          active_routing_mode: 'cloud',
          kill_switch: false,
          devices: paired ? [{ id: 'pc-1', public_name: '书房电脑', online: true, routing_mode: 'desktop' }] : [],
        })
      }
      if (u.includes('/api/public/models')) return okJson(MODELS)
      if (u.includes('/api/me/preferences')) return okJson({ prefs: {} })
      if (u.includes('/api/agent/status')) return okJson(AGENT_READY)
      if (u.includes('/api/me')) {
        return okJson({ user: { id: 'u1', email: 'a@b.com', role: 'user', display_name: 'Alice', credits: '300' } })
      }
      return okJson({})
    }) as unknown as FetchMock
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    setAuthHint()
    render(<App />)
  }

  test('feature_assistant_mode=false 时屏蔽个人助理按钮，即使 localStorage 为 1 也不进入个人助理模式', async () => {
    window.localStorage.setItem('oc_v5_assistant_mode', '1')
    bootWithAssistantFlag(false)
    expect(await screen.findByTestId('library-nav')).toBeInTheDocument()
    expect(screen.queryByTestId('assistant-mode-toggle')).toBeNull()
    expect(screen.queryByTestId('assistant-mode-exit')).toBeNull()
    window.localStorage.removeItem('oc_v5_assistant_mode')
  })

  test('个人版精简聊天：顶部按钮样式一致、无绑定电脑不露运行位置入口、没有会话目标入口及写请求', async () => {
    window.localStorage.removeItem('oc_v5_assistant_mode')
    bootWithAssistantFlag(true)
    const assistant = await screen.findByTestId('assistant-mode-toggle')
    const subscription = await screen.findByTestId('header-subscription-btn')
    for (const action of [assistant, subscription]) {
      expect(action).toHaveClass('min-h-11', 'min-w-11', 'text-muted')
      expect(action).not.toHaveClass('border')
      expect(action.querySelector('svg')).toHaveAttribute('width', '18')
    }
    expect(screen.queryByText('设定长目标')).toBeNull()
    expect(screen.queryByTestId('execution-env-trigger')).toBeNull()
    const more = await screen.findByRole('button', { name: '更多选项' })
    fireEvent.pointerDown(more, { button: 0, pointerType: 'mouse' })
    fireEvent.click(more)
    expect(await screen.findByTestId('composer-plus-menu-content')).toBeInTheDocument()
    expect(screen.queryByTestId('composer-menu-execution')).toBeNull()
    expect(screen.queryByTestId('composer-menu-goal')).toBeNull()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('composer-plus-menu-content')).toBeNull())
    const input = screen.getByLabelText('消息输入框')
    fireEvent.change(input, { target: { value: '/goal 旧快捷指令' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toHaveValue('/goal 旧快捷指令')
    expect(screen.queryByTestId('composer-goal-draft-chip')).toBeNull()
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/session-goals/'))).toBe(false)
  })

  test('已绑定电脑时，云端和本机选择只在＋菜单内，工具栏不再单列', async () => {
    bootWithAssistantFlag(true, true)
    const toolbar = await screen.findByTestId('composer-tool-row')
    const more = within(toolbar).getByRole('button', { name: '更多选项' })
    fireEvent.pointerDown(more, { button: 0, pointerType: 'mouse' })
    fireEvent.click(more)
    const menu = await screen.findByTestId('composer-plus-menu-content')
    const entry = await within(menu).findByRole('menuitem', { name: /运行位置.*云端/ })
    // 等已配对设备加载、入口确实可用后，再验证底栏没有第二个入口。
    expect(toolbar.querySelector('[data-execution-env]')).toBeNull()
    expect(toolbar).not.toHaveTextContent(/运行位置|运行环境|云端|书房电脑/)
    fireEvent.click(entry)
    expect(await within(menu).findByRole('radio', { name: /云端/, checked: true })).toBeInTheDocument()
    expect(within(menu).getByRole('radio', { name: /书房电脑/ })).toBeInTheDocument()
  })

  test('feature_assistant_mode=true 时正常展示顶栏个人助理切换按钮', async () => {
    window.localStorage.removeItem('oc_v5_assistant_mode')
    bootWithAssistantFlag(true)
    expect(await screen.findByTestId('assistant-mode-toggle')).toBeInTheDocument()
  })
})
