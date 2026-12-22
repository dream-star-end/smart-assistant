import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '../lib/api/http'
import type { User } from '../lib/types'

const { mockGetGovernanceOverview, mockUseAdminRoute, MOCK_DASHBOARD, MOCK_GOVERNANCE } = vi.hoisted(() => ({
  mockGetGovernanceOverview: vi.fn(),
  mockUseAdminRoute: vi.fn(),
  MOCK_DASHBOARD: { key: 'dashboard', title: '总览', group: '经营驾驶舱', desc: '总览', icon: () => null, Component: () => <div>总览内容</div> },
  MOCK_GOVERNANCE: { key: 'governance', title: '自治治理', group: '审计与安全', desc: '治理', icon: () => null, dogfoodOnly: true, Component: () => <div>自治治理页内容</div> },
}))

vi.mock('../lib/api/governanceApi', () => ({
  getGovernanceOverview: (...args: unknown[]) => mockGetGovernanceOverview(...args),
}))
vi.mock('./registry', () => ({
  adminGroups: [{ group: '经营驾驶舱', pages: [MOCK_DASHBOARD] }],
  getAdminPage: () => MOCK_DASHBOARD,
  getVisibleAdminGroups: (opts?: { selfhostGovernance?: boolean }) =>
    opts?.selfhostGovernance
      ? [{ group: '经营驾驶舱', pages: [MOCK_DASHBOARD] }, { group: '审计与安全', pages: [MOCK_GOVERNANCE] }]
      : [{ group: '经营驾驶舱', pages: [MOCK_DASHBOARD] }],
  getVisibleAdminPage: (tab: string, opts?: { selfhostGovernance?: boolean }) =>
    opts?.selfhostGovernance && tab === 'governance' ? MOCK_GOVERNANCE : MOCK_DASHBOARD,
}))
vi.mock('./router', () => ({
  useAdminRoute: (...args: unknown[]) => mockUseAdminRoute(...args),
}))

import { ADMIN_NAV_COLLAPSED_STORAGE_KEY, AdminShell } from './AdminShell'

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  mockUseAdminRoute.mockReturnValue({ tab: 'dashboard', navigate: vi.fn() })
})

afterEach(cleanup)

test('管理后台移动抽屉提供可见的 44px 关闭按钮', () => {
  render(<AdminShell user={null} onLogout={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: '打开导航' }))
  const close = screen.getByRole('button', { name: '关闭导航' })
  expect(close).toHaveClass('size-11')
  fireEvent.click(close)
  expect(screen.queryByRole('button', { name: '关闭导航' })).not.toBeInTheDocument()
  expect(mockGetGovernanceOverview).not.toHaveBeenCalled()
})

test('B8: 非 uid3 管理员不发起治理探测且深链 #tab=governance 强制回落总览', () => {
  mockUseAdminRoute.mockImplementation((opts?: { selfhostGovernance?: boolean }) => ({
    tab: opts?.selfhostGovernance ? 'governance' : 'dashboard',
    navigate: vi.fn(),
  }))
  const nonUid3 = { id: '42', email: 'other@example.com', role: 'admin' } as unknown as User
  render(<AdminShell user={nonUid3} onLogout={() => {}} />)
  expect(mockGetGovernanceOverview).not.toHaveBeenCalled()
  expect(screen.getByText('总览内容')).toBeInTheDocument()
  expect(screen.queryByText('自治治理')).not.toBeInTheDocument()
  expect(screen.queryByText('自治治理页内容')).not.toBeInTheDocument()
})

test('B8: 商业版 uid3 探测 404 时仅探测一次、不展示入口且深链绝不挂载治理页', async () => {
  mockUseAdminRoute.mockImplementation((opts?: { selfhostGovernance?: boolean }) => ({
    tab: opts?.selfhostGovernance ? 'governance' : 'dashboard',
    navigate: vi.fn(),
  }))
  mockGetGovernanceOverview.mockRejectedValueOnce(new ApiError({ status: 404, message: 'disabled', code: 'SELFHOST_GOVERNANCE_DISABLED' }))
  const uid3 = { id: '3', email: 'owner@example.com', role: 'admin' } as unknown as User
  render(<AdminShell user={uid3} onLogout={() => {}} />)
  await waitFor(() => expect(mockGetGovernanceOverview).toHaveBeenCalledTimes(1))
  expect(screen.getByText('总览内容')).toBeInTheDocument()
  expect(screen.queryByText('自治治理')).not.toBeInTheDocument()
  expect(screen.queryByText('自治治理页内容')).not.toBeInTheDocument()
})

test('B8: 个人版 uid3 仅在挂载时探测一次（切 tab 不重复探测），展示入口、角标与治理页', async () => {
  let currentTab = 'governance'
  mockUseAdminRoute.mockImplementation((opts?: { selfhostGovernance?: boolean }) => ({
    tab: currentTab === 'governance' && !opts?.selfhostGovernance ? 'dashboard' : currentTab,
    navigate: vi.fn(),
  }))
  mockGetGovernanceOverview.mockResolvedValueOnce({
    enabled: true,
    pendingApprovals: [{ id: 'gov-blast_20261127_001' }, { id: 'gov-a0_20261127_002' }],
  })
  const uid3 = { id: '3', email: 'owner@example.com', role: 'admin' } as unknown as User
  const { rerender } = render(<AdminShell user={uid3} onLogout={() => {}} />)
  expect(await screen.findByText('自治治理页内容')).toBeInTheDocument()
  expect(screen.getAllByText('自治治理').length).toBeGreaterThanOrEqual(1)
  expect(screen.getByLabelText('2 项待拍板')).toHaveTextContent('2')
  expect(mockGetGovernanceOverview).toHaveBeenCalledTimes(1)

  currentTab = 'dashboard'
  rerender(<AdminShell user={uid3} onLogout={() => {}} />)
  expect(screen.getByText('总览内容')).toBeInTheDocument()
  expect(mockGetGovernanceOverview).toHaveBeenCalledTimes(1)
})

test('顶栏提供 ⌘K 快捷搜索与 AI 运维专家入口（窄屏触控热区 >= 44px）且侧栏默认开启简洁模式', () => {
  render(<AdminShell user={null} onLogout={() => {}} />)
  const searchBtn = screen.getByRole('button', { name: '搜索功能 / 快捷跳转 (⌘K)' })
  const copilotBtn = screen.getByRole('button', { name: 'AI 运维专家' })
  expect(searchBtn).toHaveClass('size-11')
  expect(copilotBtn).toHaveClass('size-11')
  const nav = screen.getByRole('navigation', { name: '管理导航' })
  expect(nav).toHaveAttribute('data-nav-mode', 'simple')
  // 顶栏不再重复渲染「返回工作台」链接，统一收口在侧栏底部
  const backLinks = screen.getAllByRole('link', { name: '返回工作台' })
  expect(backLinks).toHaveLength(1)
})

test('桌面侧栏折叠态持久化到 localStorage 且切页重置 main 滚动位置', () => {
  let currentTab = 'dashboard'
  mockUseAdminRoute.mockImplementation(() => ({ tab: currentTab, navigate: vi.fn() }))
  const { container, rerender } = render(<AdminShell user={null} onLogout={() => {}} />)

  fireEvent.click(screen.getByRole('button', { name: '收起导航栏' }))
  expect(window.localStorage.getItem(ADMIN_NAV_COLLAPSED_STORAGE_KEY)).toBe('1')
  expect(screen.getByRole('button', { name: '展开导航栏' })).toBeInTheDocument()

  const main = container.querySelector('main')!
  main.scrollTop = 320
  currentTab = 'governance'
  rerender(<AdminShell user={null} onLogout={() => {}} />)
  expect(main.scrollTop).toBe(0)
})

test('全局 / 快捷键在非输入框焦点时自动聚焦页内 [data-admin-search="true"] 搜索框', () => {
  const prevComponent = MOCK_DASHBOARD.Component
  MOCK_DASHBOARD.Component = () => <input data-admin-search="true" aria-label="页内快搜" />
  try {
    render(<AdminShell user={null} onLogout={() => {}} />)
    const searchInput = screen.getByLabelText('页内快搜')
    expect(document.activeElement).not.toBe(searchInput)
    fireEvent.keyDown(window, { key: '/' })
    expect(document.activeElement).toBe(searchInput)
  } finally {
    MOCK_DASHBOARD.Component = prevComponent
  }
})
