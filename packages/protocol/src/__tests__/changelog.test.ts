import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  bumpChangelogVersion,
  compareChangelogVersions,
  filterChangelogForEdition,
  findInternalLeakViolations,
  formatDisplayVersion,
  isSafeChangelogMediaSrc,
  parseChangelogVersion,
  resolveReleaseChannel,
  type ChangelogRelease,
} from '../changelog.js'

describe('changelog version parsing and formatting', () => {
  test('parses canonical 4-part versions with and without v prefix', () => {
    assert.deepEqual(parseChangelogVersion('1.0.0.0'), {
      major: 1,
      minor: 0,
      patch: 0,
      internal: 0,
      canonical: '1.0.0.0',
      display: 'v1.0.0.0',
      channel: 'public',
      isLegacy: false,
    })
    assert.deepEqual(parseChangelogVersion('v2.3.4.5'), {
      major: 2,
      minor: 3,
      patch: 4,
      internal: 5,
      canonical: '2.3.4.5',
      display: 'v2.3.4.5',
      channel: 'preview',
      isLegacy: false,
    })
  })

  test('parses legacy 3-part versions as public with internal=0 and isLegacy=true', () => {
    assert.deepEqual(parseChangelogVersion('v1.0.361'), {
      major: 1,
      minor: 0,
      patch: 361,
      internal: 0,
      canonical: '1.0.361.0',
      display: 'v1.0.361.0',
      channel: 'public',
      isLegacy: true,
    })
    assert.deepEqual(parseChangelogVersion('1.2.3'), {
      major: 1,
      minor: 2,
      patch: 3,
      internal: 0,
      canonical: '1.2.3.0',
      display: 'v1.2.3.0',
      channel: 'public',
      isLegacy: true,
    })
  })

  test('rejects invalid version strings', () => {
    for (const bad of ['', '   ', 'PENDING', 'v1.0', '1.2.3.4.5', 'v1.0.0.-1', 'v1.0.0.a', 'v3-20260625T1200Z-abc123']) {
      assert.equal(parseChangelogVersion(bad), null, `expected null for ${bad}`)
    }
  })

  test('compares versions numerically across all 4 segments', () => {
    assert.equal(compareChangelogVersions('1.0.0.2', '1.0.0.10'), -1)
    assert.equal(compareChangelogVersions('1.0.0.10', '1.0.0.2'), 1)
    assert.equal(compareChangelogVersions('v1.0.361', '1.0.361.0'), 0)
    assert.equal(compareChangelogVersions('1.0.9.9', '1.1.0.0'), -1)
    assert.equal(compareChangelogVersions('1.9.9.9', '2.0.0.0'), -1)
    assert.equal(compareChangelogVersions('1.0.0.0', 'PENDING'), 1)
    assert.equal(compareChangelogVersions('PENDING', '1.0.0.0'), -1)
  })

  test('bumps major, minor, patch, and internal segments properly', () => {
    assert.equal(bumpChangelogVersion('v1.2.3.4', 'internal'), '1.2.3.5')
    assert.equal(bumpChangelogVersion('1.2.3.4', 'patch'), '1.2.4.0')
    assert.equal(bumpChangelogVersion('1.2.3.4', 'minor'), '1.3.0.0')
    assert.equal(bumpChangelogVersion('1.2.3.4', 'major'), '2.0.0.0')
    assert.equal(bumpChangelogVersion('v1.0.361', 'internal'), '1.0.361.1')
    assert.throws(() => bumpChangelogVersion('PENDING', 'patch'), /Invalid changelog version/)
  })

  test('formats display version and preserves unparseable strings', () => {
    assert.equal(formatDisplayVersion('1.0.0.1'), 'v1.0.0.1')
    assert.equal(formatDisplayVersion('v1.0.0.1'), 'v1.0.0.1')
    assert.equal(formatDisplayVersion('v1.0.361'), 'v1.0.361.0')
    assert.equal(formatDisplayVersion('PENDING'), 'PENDING')
  })
})

describe('changelog channel resolution and edition filtering', () => {
  test('prefers explicit channel and falls back to 4th version segment', () => {
    assert.equal(resolveReleaseChannel({ version: '1.0.0.0' }), 'public')
    assert.equal(resolveReleaseChannel({ version: '1.0.0.1' }), 'preview')
    assert.equal(resolveReleaseChannel({ version: 'v1.0.361' }), 'public')
    assert.equal(resolveReleaseChannel({ version: '1.0.0.1', channel: 'public' }), 'public')
    assert.equal(resolveReleaseChannel({ version: '1.0.0.0', channel: 'preview' }), 'preview')
    assert.equal(resolveReleaseChannel({ version: 'PENDING' }), 'preview')
  })

  test('filters preview releases for commercial and sorts descending with safe media', () => {
    const raw = {
      currentVersion: 'v1.0.0.2',
      releases: [
        {
          version: 'v1.0.0.0',
          date: '2026-12-01',
          title: '首个正式版',
          cover: { src: '/changelog/v1-cover.webp', alt: '正式版封面' },
          highlights: [
            {
              tag: 'feature' as const,
              title: '安全配图与危险配图过滤',
              description: '保留合法相对路径图片',
              image: { src: 'https://evil.example/x.png', alt: '外链' },
            },
            {
              tag: 'improvement' as const,
              title: '教程配图保留',
              description: '教程路径允许展示',
              image: { src: '/tutorials/demo.png', alt: '教程图' },
            },
          ],
        },
        {
          version: 'v1.0.0.2',
          date: '2026-12-06',
          title: '抢先体验新功能',
          cover: { src: '/changelog/../secret.png', alt: '路径穿越' },
        },
        {
          version: 'v1.0.1.0',
          date: '2026-12-05',
          title: '正式小版本',
          items: ['优化响应速度'],
        },
      ],
    }

    const commercial = filterChangelogForEdition(raw, { includePreview: false })
    assert.equal(commercial.schemaVersion, 2)
    assert.equal(commercial.currentVersion, 'v1.0.1.0')
    assert.deepEqual(
      commercial.releases.map((r) => r.version),
      ['v1.0.1.0', 'v1.0.0.0'],
    )
    assert.equal(commercial.releases[1]?.cover?.src, '/changelog/v1-cover.webp')
    assert.equal(commercial.releases[1]?.highlights?.[0]?.image, undefined)
    assert.equal(commercial.releases[1]?.highlights?.[1]?.image?.src, '/tutorials/demo.png')

    const selfhost = filterChangelogForEdition(raw, { includePreview: true })
    assert.equal(selfhost.schemaVersion, 2)
    assert.equal(selfhost.currentVersion, 'v1.0.1.0')
    assert.deepEqual(
      selfhost.releases.map((r) => r.version),
      ['v1.0.1.0', 'v1.0.0.2', 'v1.0.0.0'],
    )
    // Path traversal cover was stripped
    assert.equal(selfhost.releases[1]?.cover, undefined)
    assert.equal(selfhost.releases[1]?.channel, 'preview')
  })

  test('recomputes currentVersion to empty string when all releases are filtered out', () => {
    const res = filterChangelogForEdition(
      {
        currentVersion: 'v1.0.0.1',
        releases: [{ version: 'v1.0.0.1', date: '2026-12-06', title: '仅抢先体验' }],
      },
      { includePreview: false },
    )
    assert.equal(res.currentVersion, '')
    assert.deepEqual(res.releases, [])
  })
})

describe('changelog media src safety', () => {
  test('allows relative paths under /changelog/ and /tutorials/', () => {
    assert.equal(isSafeChangelogMediaSrc('/changelog/v1-0-0-1/hero.webp'), true)
    assert.equal(isSafeChangelogMediaSrc('/tutorials/guide-1.png'), true)
    assert.equal(isSafeChangelogMediaSrc('/changelog/banner.jpg?v=2'), true)
  })

  test('rejects traversal, external URLs, scripts, and other prefixes', () => {
    for (const unsafe of [
      '',
      '/changelog/',
      '/tutorials/',
      '/changelog/../etc/passwd',
      '/changelog/%2e%2e/secret.png',
      '/changelog/a\\b.png',
      '/changelog//double.png',
      '/other/pic.png',
      'changelog/no-leading-slash.png',
      'https://example.com/a.png',
      'http://localhost:3000/changelog/a.png',
      '//evil.example/changelog/a.png',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
    ]) {
      assert.equal(isSafeChangelogMediaSrc(unsafe), false, `expected unsafe: ${unsafe}`)
    }
  })
})

describe('changelog internal leak detection', () => {
  test('catches internal ticket ids, infra terms, paths, and Chinese ops jargon', () => {
    const leaky: ChangelogRelease = {
      version: 'v1.0.0.1',
      date: '2026-12-06',
      title: 'OCV5-999 修复 selfhost 宿主机双槽切流',
      summary: '解决 INC-42 在 claudeai.chat 和 docker postgres 上的 egress 问题',
      cover: { src: '/changelog/a.png', alt: 'aurora worktree', caption: '查看 /var/log 与 localhost:8080' },
      items: [
        '通过 biome、vitest、tsc、playwright 门禁与棘轮检查',
        '支持 /api/admin/settings 与 /api/internal/health 调优，避免容器重建与回退熔断',
      ],
      highlights: [
        {
          tag: 'fix',
          title: '清理 ccb sqlite 与 systemd caddy nginx 配置',
          description: '不再依赖 /opt/openclaude 与 127.0.0.1',
          tip: '不要在个人版内部、商业版生产或自用实例做搭车发布与保命门绕过',
          image: { src: '/changelog/b.png', alt: 'postgresql 监控', caption: 'OCV5-100' },
        },
      ],
    }

    const violations = findInternalLeakViolations(leaky)
    assert.ok(violations.length >= 20, `expected many violations, got ${violations.length}: ${violations.join('; ')}`)
    const joined = violations.join('\n')
    for (const expected of [
      'OCV5-999',
      'INC-42',
      'selfhost',
      'aurora',
      'openclaude',
      'claudeai.chat',
      'ccb',
      'egress',
      'worktree',
      'docker',
      'postgres',
      'postgresql',
      'sqlite',
      'systemd',
      'caddy',
      'nginx',
      'tsc',
      'biome',
      'vitest',
      'playwright',
      'localhost:',
      '127.0.0.1',
      '/opt/',
      '/var/',
      '/api/admin/',
      '/api/internal/',
      '个人版内部',
      '商业版生产',
      '自用实例',
      '宿主机',
      '容器重建',
      '双槽',
      '切流',
      '门禁',
      '保命门',
      '棘轮',
      '搭车发布',
      '回退熔断',
    ]) {
      assert.ok(joined.includes(expected), `expected violation for ${expected}`)
    }
  })

  test('does not false-positive on normal user-facing Chinese release notes', () => {
    const clean: ChangelogRelease = {
      version: 'v1.0.0.1',
      date: '2026-12-06',
      title: '全新图文更新日志上线，随时回看产品每一次进步',
      summary: '我们重新设计了更新日志页面，支持按新功能、体验优化与问题修复分类浏览，点击配图即可放大查看细节。',
      cover: {
        src: '/changelog/v1-0-0-1-cover.webp',
        alt: '更新日志全新界面预览',
        caption: '在账号菜单即可随时查看近期更新',
      },
      highlights: [
        {
          tag: 'feature',
          title: '账号菜单新增更新日志入口',
          description: '在左下角账号菜单中点开「更新日志」，就能看到每个版本的亮点说明与使用小贴士，有新版本时还会贴心提示。',
          tip: '点击图片可全屏放大查看，按 Esc 键即可快速关闭。',
          image: {
            src: '/changelog/v1-0-0-1-menu.webp',
            alt: '账号菜单入口示意图',
            caption: '位于意见反馈正下方',
          },
        },
        {
          tag: 'improvement',
          title: '对话切换模型更顺滑，长文阅读更轻松',
          description: '优化了设置弹窗的排版留白与移动端的滑动体验，界面响应更轻快。',
        },
      ],
      items: ['修复浅色主题下部分弹窗边距不一致的问题', '优化图片预览关闭时的焦点恢复'],
    }

    assert.deepEqual(findInternalLeakViolations(clean), [])
  })
})
