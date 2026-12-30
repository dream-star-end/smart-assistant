import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { api } from '../../lib/api'
import * as desktopClientEnv from '../../lib/desktopClientEnv'
import * as desktopNotifyPref from '../../lib/desktopNotifyPref'
import { createMemoryAuthSession } from '../../lib/authSession'
import type { PrefsView } from '../../lib/modelPreferences'
import type { AuthSession } from '../../lib/types'
import { ToastProvider } from '../ui'
import { BuiltinHotkeysTable, PreferencesTab } from './PreferencesTab'

const auth: AuthSession = createMemoryAuthSession(() => {}, 'tok')

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('PreferencesTab · 对话行为', () => {
  test('默认模型切到 1M 前确认长上下文累计计费风险', async () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({
      models: [
        { id: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol' },
        { id: 'gpt-6.1-sol-1m', display_name: 'GPT-6.1-Sol' },
      ],
      lockedModels: [],
    })
    const onPatch = vi.fn(async () => {})
    render(
      <PreferencesTab
        auth={auth}
        prefs={{ default_model: 'gpt-6.1-sol' }}
        theme="system"
        onSetTheme={() => {}}
        onPatch={onPatch}
      />,
    )

    const select = await screen.findByRole('combobox', { name: '默认模型' })
    fireEvent.click(select)
    fireEvent.click(document.querySelector('[role="option"][data-value="gpt-6.1-sol-1m"]')!)
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('实际总费用不一定只增加 50%')
    expect(onPatch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '仍要切换' }))
    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ default_model: 'gpt-6.1-sol-1m' }))
  })

  test('不再提供自动继续执行设置', () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    render(
      <PreferencesTab
        auth={auth}
        prefs={{}}
        theme="system"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )

    expect(screen.queryByRole('switch', { name: '自动继续执行' })).not.toBeInTheDocument()
    expect(screen.queryByText('自动继续执行')).not.toBeInTheDocument()
  })
})

describe('PreferencesTab · 已下线入口', () => {
  test('API Key 管理已迁到「API 接入」分区,偏好页不再挂载', () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    render(
      <PreferencesTab
        auth={auth}
        prefs={{}}
        theme="system"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )
    expect(screen.queryByText('API Key')).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/新密钥名称/)).not.toBeInTheDocument()
  })

  test('「全面优化」开关、同意弹窗与「查看优化建议」入口随管理中心「优化」分区下线', () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    const onPatch = vi.fn(async () => {})
    render(
      <PreferencesTab
        auth={auth}
        prefs={{ auto_optimizer_enabled: true }}
        theme="system"
        onSetTheme={() => {}}
        onPatch={onPatch}
      />,
    )
    expect(screen.queryByRole('switch', { name: 'Auto-Dream' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看优化建议' })).not.toBeInTheDocument()
    expect(screen.queryByText(/开启 Auto‑Dream 全面优化/)).not.toBeInTheDocument()
    expect(screen.queryByText(/全面审计/)).not.toBeInTheDocument()
    expect(onPatch).not.toHaveBeenCalled()
  })
})

describe('PreferencesTab · 已退役优化功能', () => {
  test.each([[{}], [{ auto_optimizer_enabled: false }], [{ auto_optimizer_enabled: true }]])('历史偏好（%o）不显示旧版开关或关闭提示', (prefs) => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    render(
      <PreferencesTab
        auth={auth}
        prefs={prefs}
        theme="system"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )
    expect(screen.queryByText('全面优化已下线')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止后台优化' })).toBeNull()
    expect(screen.queryByRole('button', { name: '关闭' })).not.toBeInTheDocument()
  })

  test('后台优化仍实际生效时可以撤销，不改长期记忆开关', async () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    const onPatch = vi.fn(async () => {})
    render(<PreferencesTab auth={auth} prefs={{ auto_optimizer_enabled: true }} theme="system"
      autoDreamFeature={{ enabled: true, optimizer_enabled: true, effective: true, eligible: true,
        available: true, minimum_plan_code: 'pro', min_interval_hours: 1, min_new_sessions: 1 }}
      onSetTheme={() => {}} onPatch={onPatch} />)
    expect(onPatch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '停止后台优化' }))
    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ auto_optimizer_enabled: false }))
  })
})

describe('BuiltinHotkeysTable · 快捷键只读表', () => {
  test('独立渲染内置说明,不发任何请求,没有可编辑 input', () => {
    const models = vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    render(<BuiltinHotkeysTable />)
    expect(screen.getByText('搜索与跳转（项目、会话、文件）')).toBeInTheDocument()
    expect(screen.getByText('新建会话')).toBeInTheDocument()
    expect(screen.getByText("停止生成（2 秒内按两次）")).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText('动作名')).not.toBeInTheDocument()
    expect(models).not.toHaveBeenCalled()
  })

  test('修饰键随平台:非 mac 显示 Ctrl', () => {
    // jsdom 的 navigator.platform 为空串,isMacPlatform 走 userAgent 判定 → 非 mac。
    render(<BuiltinHotkeysTable />)
    expect(screen.getByText('Ctrl+K')).toBeInTheDocument()
    expect(screen.queryByText('⌘+K')).not.toBeInTheDocument()
  })
})

describe('PreferencesTab · 通知分区', () => {
  test('通用通知仅保留桌面与邮件，不加载 QQ 绑定，也不渲染 Telegram', async () => {
    const qq = vi.spyOn(api, 'getQqBinding').mockResolvedValue({available:true,bound:true})
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    render(
      <PreferencesTab
        auth={auth}
        prefs={{ notify_email: true, notify_telegram: true }}
        theme="system"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )
    expect(await screen.findByText('邮件通知')).toBeInTheDocument()
    expect(screen.getByText(/发送到账号邮箱/)).toBeInTheDocument()
    expect(screen.queryByText('Telegram 通知')).not.toBeInTheDocument()
    expect(screen.getByText('桌面通知')).toBeInTheDocument()
    expect(qq).not.toHaveBeenCalled()
    expect(screen.queryByText(/QQ/)).not.toBeInTheDocument()
  })

  test('模型列表返回体缺 models 时退化为空列表而不崩', async () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({} as never)
    render(
      <PreferencesTab
        auth={auth}
        prefs={{ default_model: 'cursor-x' }}
        theme="system"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )
    const select = await screen.findByRole('combobox', { name: '默认模型' })
    expect(select).toHaveAttribute('data-value', 'cursor-x')
  })
})

describe('PreferencesTab · 输入分区', () => {
  test('切换字号和发送键即时生效，不弹成功提示', async () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    render(<ToastProvider><PreferencesTab auth={auth} prefs={{}} theme="system" onSetTheme={() => {}} onPatch={async () => {}} /></ToastProvider>)
    const large = await screen.findByRole('button', { name: '大' })
    const modified = screen.getByRole('button', { name: 'Ctrl+Enter 发送' })
    fireEvent.click(large)
    fireEvent.click(modified)
    expect(large).toHaveAttribute('aria-pressed', 'true')
    expect(modified).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText(/已切换为大字号|已保存发送键/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '默认' }))
    fireEvent.click(screen.getByRole('button', { name: 'Enter 发送' }))
  })

  test('偏好首屏渲染「输入」分区与本设备说明', async () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    render(
      <PreferencesTab
        auth={auth}
        prefs={{}}
        theme="system"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )
    expect(await screen.findByText('输入与显示')).toBeInTheDocument()
    expect(screen.getByText('仅本设备生效')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Enter 发送' })).toBeInTheDocument()
    // 修饰键随平台(审计 SET-20);jsdom 非 mac → Ctrl。
    expect(screen.getByRole('button', { name: 'Ctrl+Enter 发送' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '⌘+Enter 发送' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '默认' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '大' })).toBeInTheDocument()
  })
})

describe('PreferencesTab · 主题同步与无障碍锚点', () => {
  test('不再渲染冗余的「任务运行时的默认发送行为」下拉设置项（OCV5-998）', () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    const { container } = render(
      <PreferencesTab
        auth={auth}
        prefs={{ running_send_behavior: 'steer' } as PrefsView}
        theme="light"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )

    expect(screen.queryByRole('combobox', { name: '任务运行时的默认发送行为' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('chat-task-preferences')).not.toBeInTheDocument()
    expect(container.querySelector('#settings-pref-running-send')).toBeNull()
  })

  test('切换主题同步调 onSetTheme 与 onPatch(system → auto)，旧 prefs 重渲染不覆盖已选主题', async () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    const onSetTheme = vi.fn()
    const onPatch = vi.fn(async () => {})
    const { rerender } = render(
      <PreferencesTab
        auth={auth}
        prefs={{ theme: 'light' }}
        theme="light"
        onSetTheme={onSetTheme}
        onPatch={onPatch}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '深色' }))
    expect(onSetTheme).toHaveBeenCalledWith('dark')
    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ theme: 'dark' }))

    fireEvent.click(screen.getByRole('button', { name: '跟随系统' }))
    expect(onSetTheme).toHaveBeenCalledWith('system')
    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ theme: 'auto' }))

    rerender(
      <PreferencesTab
        auth={auth}
        prefs={{ theme: 'light' }}
        theme="dark"
        onSetTheme={onSetTheme}
        onPatch={onPatch}
      />,
    )
    expect(screen.getByRole('button', { name: '深色' })).toHaveAttribute('aria-pressed', 'true')
  })

  test('各子区块具备稳定 DOM id 锚点；快捷键录制外框具 focus-within 环与触屏按钮尺寸', () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    const { container } = render(
      <PreferencesTab
        auth={auth}
        prefs={{}}
        theme="system"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )
    for (const id of [
      'settings-pref-theme',
      'settings-pref-model',
      'settings-pref-iui',
      'settings-pref-send-key',
      'settings-pref-notify',
    ]) {
      expect(container.querySelector(`#${id}`)).not.toBeNull()
    }
    expect(container.querySelector('#settings-pref-privacy')).toBeNull()

    const hotkeysView = render(<BuiltinHotkeysTable />)
    expect(hotkeysView.container.querySelector('#settings-pref-hotkeys')).not.toBeNull()
    expect(hotkeysView.getByRole('heading', { name: '可自定义快捷键' })).toBeInTheDocument()
    expect(hotkeysView.getByRole('heading', { name: '系统保留快捷键' })).toBeInTheDocument()
    expect(hotkeysView.getByTestId('hotkeys-customizable-section')).toBeInTheDocument()
    expect(hotkeysView.getByTestId('hotkeys-reserved-section')).toBeInTheDocument()
    const recordBtn = hotkeysView.getByRole('button', { name: '录制快捷键：新建会话' })
    expect(recordBtn.parentElement).toHaveClass('focus-within:border-border-strong', 'focus-within:ring-2')
    const clearBtn = hotkeysView.getByRole('button', { name: '清除 新建会话' })
    expect(clearBtn).toHaveClass('[@media(hover:none)]:size-9')
  })

  test('通用偏好不再重复渲染单会话称呼与 Auto-Dream 开关', () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    render(
      <PreferencesTab
        auth={auth}
        activeSessionId="s1"
        prefs={{ auto_dream_enabled: false }}
        theme="light"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )

    expect(screen.queryByRole('switch', { name: /Auto-Dream/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: '本会话使用称呼' })).not.toBeInTheDocument()
  })

  test('桌面客户端下通知被拒提示改为系统通知设置而非地址栏站点设置', () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    vi.spyOn(desktopClientEnv, 'isRunningInDesktopApp').mockReturnValue(true)
    vi.spyOn(desktopNotifyPref, 'getDesktopNotifyState').mockReturnValue({
      enabled: false,
      permission: 'denied',
    })
    render(
      <PreferencesTab
        auth={auth}
        prefs={{}}
        theme="system"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )

    expect(screen.getByText('请在系统通知设置中允许「从简」发送通知')).toBeInTheDocument()
    expect(screen.queryByText(/地址栏站点设置/)).not.toBeInTheDocument()
  })

  test('外观主题三张缩略图使用固定明暗预览色值，浅色模式下深色与跟随系统不发白', () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    const { container } = render(
      <PreferencesTab
        auth={auth}
        prefs={{ theme: 'light' }}
        theme="light"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )
    const lightPreview = container.querySelector('[data-theme-preview="light"]')
    const darkPreview = container.querySelector('[data-theme-preview="dark"]')
    const systemPreview = container.querySelector('[data-theme-preview="system"]')
    expect(lightPreview?.className).toContain('oc-theme-light')
    expect(darkPreview?.className).toContain('dark')
    expect(systemPreview?.innerHTML).toContain('oc-theme-light')
    expect(systemPreview?.innerHTML).toContain('class="dark ')
  })

  test('思考深度使用药丸圆点滑块渲染并写入 default_effort', async () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({
      models: [
        {
          id: 'gpt-6.2-sol',
          display_name: 'GPT-6.2 Sol',
          supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
      ],
      lockedModels: [],
    })
    const onPatch = vi.fn(async () => {})
    render(
      <PreferencesTab
        auth={auth}
        prefs={{ default_model: 'gpt-6.2-sol', default_effort: 'medium' }}
        theme="light"
        onSetTheme={() => {}}
        onPatch={onPatch}
      />,
    )

    const slider = await screen.findByTestId('settings-default-effort-slider')
    expect(slider).toHaveAttribute('data-slider-count', '6')
    expect(slider).toHaveAttribute('data-slider-index', '2')
    fireEvent.click(screen.getByRole('button', { name: '高' }))
    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ default_effort: 'high' }))
  })

  test('默认模型属于 forced-unattended 引擎时展示全自动执行能力提示，原生引擎不展示', async () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({
      models: [
        { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', engine: 'codex' },
        { id: 'grok-build-fast', display_name: 'Grok Build Fast', engine: 'grok' },
      ],
      lockedModels: [],
    })
    const { rerender } = render(
      <PreferencesTab
        auth={auth}
        prefs={{ default_model: 'grok-build-fast' }}
        theme="light"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )
    expect(await screen.findByTestId('settings-forced-unattended-hint')).toHaveTextContent(
      '全自动无人值守引擎驱动',
    )

    rerender(
      <PreferencesTab
        auth={auth}
        prefs={{ default_model: 'gpt-6.2-sol' }}
        theme="light"
        onSetTheme={() => {}}
        onPatch={async () => {}}
      />,
    )
    await waitFor(() =>
      expect(screen.queryByTestId('settings-forced-unattended-hint')).not.toBeInTheDocument(),
    )
  })

  test('外观主题保存失败自动回滚原值，并明确标注仅本设备与跨设备同步范围', async () => {
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({ models: [], lockedModels: [] })
    const onSetTheme = vi.fn()
    const onPatch = vi.fn().mockRejectedValueOnce(new Error('network error'))
    render(
      <ToastProvider>
        <PreferencesTab
          auth={auth}
          prefs={{ theme: 'light' }}
          theme="light"
          onSetTheme={onSetTheme}
          onPatch={onPatch}
        />
      </ToastProvider>,
    )

    expect(screen.getAllByText('随账号跨设备同步').length).toBeGreaterThanOrEqual(3)
    expect(screen.getByText('仅本设备')).toBeInTheDocument()
    expect(screen.getByText('跨设备同步')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '深色' }))
    expect(onSetTheme).toHaveBeenNthCalledWith(1, 'dark')
    await waitFor(() => expect(onSetTheme).toHaveBeenNthCalledWith(2, 'light'))
    expect(await screen.findByRole('alert')).toHaveTextContent('保存失败')
  })
})

describe('BuiltinHotkeysTable · 系统键拦截、无修饰键提示与重置确认', () => {
  test('拦截 Ctrl+C 等系统保留键并解释为何拒绝单键，重置为默认值需二次确认', async () => {
    const onSave = vi.fn(async () => {})
    render(
      <ToastProvider>
        <BuiltinHotkeysTable hotkeys={{ new: 'mod+shift+y' }} onSaveHotkeys={onSave} />
      </ToastProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '录制快捷键：新建会话' }))

    // 单键无修饰键给出清晰原因
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK' })
    expect(screen.getByTestId('hotkey-conflict-alert')).toHaveTextContent('干扰正常打字')
    expect(onSave).not.toHaveBeenCalled()

    // 系统保留键 Ctrl+C 拦截
    fireEvent.keyDown(window, { key: 'c', code: 'KeyC', ctrlKey: true })
    expect(screen.getByTestId('hotkey-conflict-alert')).toHaveTextContent('系统/浏览器保留快捷键')
    expect(onSave).not.toHaveBeenCalled()

    // Esc 退出录制
    fireEvent.keyDown(window, { key: 'Escape' })

    // 重置为默认值弹确认框
    fireEvent.click(screen.getByRole('button', { name: '重置为默认值' }))
    const dialog = await screen.findByRole('dialog', { name: '重置所有快捷键为默认值？' })
    expect(onSave).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '确认重置' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({}))
    expect(await screen.findByRole('status')).toHaveTextContent('已重置为默认快捷键')
  })
})
