import { describe, expect, test } from 'vitest'
import {
  ADMIN_GROUP_ORDER,
  ADMIN_SIMPLE_GROUP_ORDER,
  SELFHOST_GOVERNANCE_PAGE,
  adminGroups,
  adminPages,
  adminTabKeys,
  getAdminHubPeers,
  getAdminPage,
  getSimpleAdminGroups,
  getVisibleAdminGroups,
  getVisibleAdminPage,
} from '../registry'
import { countAdvancedAdminPages } from '../routesMeta'

// 分组 → 期望 key 列表（权威源 = React registry 的运营信息架构）。
const EXPECTED: Record<string, string[]> = {
  经营驾驶舱: ['dashboard', 'statusWall', 'users'],
  账号与调度: ['pools', 'remotePools', 'accountGroups', 'egressProxies'],
  运行资源: ['containers', 'hosts', 'siteDbHosts'],
  财务与商业: ['ledger', 'orders', 'pricing', 'plans', 'org', 'modelGrants', 'sitePay'],
  用户声音与体验: ['feedback', 'autoDreamFindings', 'productFriction'],
  用户触达: ['inbox'],
  内容运营: ['marketplace', 'blog', 'tutorials'],
  系统配置: ['literature', 'settings'],
  运行与事故: ['health', 'alerts', 'selfheal'],
  审计与安全: ['contentReviews', 'audit', 'systemEval', 'traceWaterfall', 'rsiCockpit'],
}

describe('registry 完整性', () => {
  test('恰好 34 个页面，key 无重复', () => {
    expect(adminPages).toHaveLength(34)
    const keys = adminPages.map((p) => p.key)
    expect(new Set(keys).size).toBe(34)
    expect(adminTabKeys.size).toBe(34)
  })

  test('每个 key 都存在且分组正确', () => {
    for (const [group, keys] of Object.entries(EXPECTED)) {
      for (const key of keys) {
        const page = adminPages.find((p) => p.key === key)
        expect(page, `缺页面 ${key}`).toBeDefined()
        expect(page?.group).toBe(group)
      }
    }
  })

  test('分组顺序覆盖全部页面且顺序稳定', () => {
    expect(ADMIN_GROUP_ORDER).toEqual(Object.keys(EXPECTED))
    expect(adminGroups.map((g) => g.group)).toEqual(ADMIN_GROUP_ORDER)
    const flat = adminGroups.flatMap((g) => g.pages.map((p) => p.key))
    expect(flat).toEqual(Object.values(EXPECTED).flat())
    expect(flat).toHaveLength(34)
    expect(new Set(flat).size).toBe(34)
  })

  test('每页有标题/描述/图标/懒组件', () => {
    for (const p of adminPages) {
      expect(p.title.length).toBeGreaterThan(0)
      expect(p.desc.length).toBeGreaterThan(0)
      expect(p.icon).toBeTruthy()
      expect(p.Component).toBeTruthy()
    }
  })

  test('getAdminPage：命中返回本页，非法 key 回落 dashboard', () => {
    expect(getAdminPage('contentReviews').key).toBe('contentReviews')
    expect(getAdminPage('users').key).toBe('users')
    expect(getAdminPage('accountGroups').key).toBe('accountGroups')
    expect(getAdminPage('productFriction').key).toBe('productFriction')
    expect(getAdminPage('nope').key).toBe('dashboard')
    expect(getAdminPage('').key).toBe('dashboard')
    expect(getAdminPage('governance').key).toBe('dashboard')
  })

  test('商业版隔离：selfhostGovernance=false 时隐藏自治治理且深链回落 dashboard，为 true 时展示', () => {
    expect(getVisibleAdminPage('governance', { selfhostGovernance: false }).key).toBe('dashboard')
    expect(getVisibleAdminPage('governance').key).toBe('dashboard')
    expect(
      getVisibleAdminGroups({ selfhostGovernance: false }).flatMap((g) =>
        g.pages.map((p) => p.key),
      ),
    ).not.toContain('governance')

    expect(getVisibleAdminPage('governance', { selfhostGovernance: true })).toBe(
      SELFHOST_GOVERNANCE_PAGE,
    )
    const selfhostAuditGroup = getVisibleAdminGroups({ selfhostGovernance: true }).find(
      (g) => g.group === '审计与安全',
    )
    expect(selfhostAuditGroup?.pages.map((p) => p.key)).toContain('governance')
  })
})

describe('简洁导航与聚合组（信息架构降噪）', () => {
  test('15 个高频核心页分属 5 个简洁分组，其余 19 个低频页收进高级菜单且均配白话关键词', () => {
    const essentialKeys = adminPages.filter((p) => p.essential === true).map((p) => p.key)
    expect(essentialKeys).toEqual([
      'dashboard',
      'statusWall',
      'users',
      'pools',
      'orders',
      'pricing',
      'plans',
      'org',
      'feedback',
      'inbox',
      'marketplace',
      'settings',
      'health',
      'alerts',
      'audit',
    ])
    expect(essentialKeys.length).toBeLessThanOrEqual(15)
    expect(countAdvancedAdminPages()).toBe(19)

    for (const p of adminPages) {
      expect(p.simpleGroup).toBeDefined()
      expect(p.keywords?.length).toBeGreaterThan(0)
    }

    const simpleGroups = getSimpleAdminGroups()
    expect(simpleGroups.map((g) => g.group)).toEqual([...ADMIN_SIMPLE_GROUP_ORDER])
    expect(simpleGroups.flatMap((g) => g.pages.map((p) => p.key)).sort()).toEqual(
      [...essentialKeys].sort(),
    )
  })

  test('当前处于低频高级页时，简洁分组临时附带该页并标出聚合组主入口，绝不迷路', () => {
    const groups = getSimpleAdminGroups({ activeTab: 'ledger' })
    const finance = groups.find((g) => g.group === '财务与企业')
    expect(finance?.pages.map((p) => p.key)).toContain('ledger')
    expect(finance?.transientKey).toBe('ledger')
    expect(finance?.transientParentKey).toBe('orders')

    const sitePayGroups = getSimpleAdminGroups({ activeTab: 'sitePay' })
    const sitePayFinance = sitePayGroups.find((g) => g.group === '财务与企业')
    expect(sitePayFinance?.pages.map((p) => p.key)).toContain('sitePay')
    expect(sitePayFinance?.transientKey).toBe('sitePay')
    expect(sitePayFinance?.transientParentKey).toBe('orders')
  })

  test('getAdminHubPeers 按域返回聚合组成员，并遵守自治治理可见性隔离', () => {
    expect(getAdminHubPeers('pricing').map((p) => p.key)).toEqual(['pricing', 'modelGrants'])
    expect(getAdminHubPeers('remotePools').map((p) => p.key)).toEqual([
      'pools',
      'remotePools',
      'accountGroups',
      'egressProxies',
    ])
    expect(getAdminHubPeers('ledger').map((p) => p.key)).toEqual([
      'orders',
      'ledger',
      'plans',
      'org',
      'sitePay',
    ])
    expect(getAdminHubPeers('sitePay').map((p) => p.key)).toEqual([
      'orders',
      'ledger',
      'plans',
      'org',
      'sitePay',
    ])
    expect(getAdminHubPeers('blog').map((p) => p.key)).toEqual(['marketplace', 'tutorials', 'blog'])
    expect(getAdminHubPeers('productFriction').map((p) => p.key)).toEqual([
      'feedback',
      'autoDreamFindings',
      'productFriction',
    ])
    expect(getAdminHubPeers('containers').map((p) => p.key)).toEqual([
      'health',
      'alerts',
      'containers',
      'hosts',
      'siteDbHosts',
      'selfheal',
    ])
    expect(getAdminHubPeers('settings').map((p) => p.key)).toEqual(['settings', 'literature'])
    expect(getAdminHubPeers('audit', { selfhostGovernance: false }).map((p) => p.key)).toEqual([
      'audit',
      'contentReviews',
      'systemEval',
      'traceWaterfall',
      'rsiCockpit',
    ])
    expect(getAdminHubPeers('audit', { selfhostGovernance: true }).map((p) => p.key)).toEqual([
      'audit',
      'contentReviews',
      'systemEval',
      'traceWaterfall',
      'rsiCockpit',
      'governance',
    ])
    expect(getAdminHubPeers('dashboard')).toEqual([])
    expect(getAdminHubPeers('inbox')).toEqual([])
  })
})
