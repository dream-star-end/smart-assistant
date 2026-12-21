/**
 * envProbe — 稳定环境事实注入。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/envProbe.test.ts
 */
import * as assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'envprobe-home-'))
process.env.OPENCLAUDE_HOME = TEST_HOME
delete process.env.OPENCLAUDE_PLATFORM_PROMPTS_DIR

const {
  ENV_SLOT_MAX_BYTES,
  buildEnvSlot,
  computeEnvFacts,
  probeEnvFacts,
  renderEnvSlot,
  resetEnvFactsCache,
} = await import('../envProbe.js')
const { buildPromptContext } = await import('../promptSlots.js')
type EnvProbeDeps = import('../envProbe.js').EnvProbeDeps

const HOST_BIN = '/home/agent/.local/bin/host'
const MANIFEST = '/opt/openclaude/MANIFEST.json'
const LEGACY_GIT = '/opt/openclaude/openclaude/.git'
const COMMIT = '70aa2637d1435aa711a42bfc3e6aee8a044d03ce'
const CLAUDE_MD = '/run/oc/claude-config/CLAUDE.md'

type FakeFile = { exec?: boolean; content?: string }

interface FakeDeps extends EnvProbeDeps {
  exists: (path: string) => boolean
  _existsPaths: string[]
  _readPaths: string[]
}

function fakeDeps(opts: {
  env?: NodeJS.ProcessEnv
  files?: Record<string, FakeFile>
  initEnvironPath?: string | null
}): FakeDeps {
  const files = opts.files ?? {}
  const existsPaths: string[] = []
  const readPaths: string[] = []
  return {
    env: opts.env ?? {},
    initEnvironPath: opts.initEnvironPath === undefined ? null : opts.initEnvironPath,
    exists: (p: string) => {
      existsPaths.push(p)
      return p in files
    },
    isExecutable: (p: string) => !!files[p]?.exec,
    readPrefix: (p: string, maxBytes: number) => {
      readPaths.push(p)
      const content = files[p]?.content
      return content == null ? null : content.slice(0, maxBytes)
    },
    _existsPaths: existsPaths,
    _readPaths: readPaths,
  }
}

const selfhostEnv: NodeJS.ProcessEnv = {
  OC_USER_ID: '3',
  OC_CONTAINER_ID: '20',
  CLAUDE_CONFIG_DIR: '/run/oc/claude-config',
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
  OPENCLAUDE_HOME: '/home/agent/.openclaude',
  HOME: '/tmp/openclaude-cursor.fake-home',
}

const selfhostFiles: Record<string, FakeFile> = {
  [HOST_BIN]: { exec: true },
  [MANIFEST]: { content: `{\n  "schemaVersion": 1,\n  "sourceCommit": "${COMMIT}"\n}` },
}

describe('envProbe', () => {
  beforeEach(() => {
    resetEnvFactsCache()
  })
  afterEach(() => {
    resetEnvFactsCache()
  })

  it('renders selfhost facts from measured env/files and stays under budget', () => {
    const deps = fakeDeps({ env: selfhostEnv, files: selfhostFiles })
    const slot = buildEnvSlot({ agentId: 'main' }, deps)
    assert.ok(slot)
    assert.equal(slot.name, 'ENV')
    assert.match(slot.content, /^# Env · 勿重探$/m)
    assert.match(slot.content, /^uid=3 agent=main$/m)
    assert.match(slot.content, /^inst=新个人版V5自用$/m)
    assert.match(slot.content, /^host=yes HOME=\/home\/agent host 'cmd'$/m)
    assert.match(
      slot.content,
      new RegExp(
        `^snap=${COMMIT.slice(0, 8)}\\(/opt/openclaude ro,无web-react/src,勿读MANIFEST\\) host:/opt/openclaude/openclaude-v5-selfhost$`,
        'm',
      ),
    )
    assert.doesNotMatch(slot.content, / -> /)
    assert.match(
      slot.content,
      /^rt=\/home\/agent\/\.openclaude gen=\/home\/agent\/\.openclaude\/generated up=\/home\/agent\/\.openclaude\/uploads$/m,
    )
    assert.doesNotMatch(slot.content, /openclaude-cursor/)
    assert.doesNotMatch(slot.content, /商业版容器/)
    const bytes = Buffer.byteLength(slot.content, 'utf8')
    assert.ok(bytes <= ENV_SLOT_MAX_BYTES, `env slot ${bytes} bytes exceeds ${ENV_SLOT_MAX_BYTES}`)
    // Realistic longer agentId (e.g. personal-butler) must also keep snap= & rt= under budget.
    const butlerSlot = buildEnvSlot({ agentId: 'personal-butler' }, fakeDeps({ env: selfhostEnv, files: selfhostFiles }))
    assert.ok(butlerSlot)
    assert.match(butlerSlot.content, /^snap=/m)
    assert.match(butlerSlot.content, /^rt=/m)
    assert.ok(
      Buffer.byteLength(butlerSlot.content, 'utf8') <= ENV_SLOT_MAX_BYTES,
      `personal-butler env slot exceeds ${ENV_SLOT_MAX_BYTES}`,
    )
    const traced = deps
    assert.equal(traced._existsPaths.includes(CLAUDE_MD), false)
    assert.equal(traced._readPaths.includes(CLAUDE_MD), false)
    assert.equal(
      traced._existsPaths.some((p) => p.startsWith('/tmp/openclaude-cursor')),
      false,
    )
  })

  it('does not treat Cursor HOME as agent home or host path', () => {
    const deps = fakeDeps({
      env: { ...selfhostEnv, HOME: '/tmp/openclaude-cursor.fyym9OSC' },
      files: selfhostFiles,
    })
    const facts = computeEnvFacts(deps)
    assert.equal(facts.hostHome, '/home/agent')
    assert.equal(facts.runtimeDir, '/home/agent/.openclaude')
    assert.equal(facts.hostBin, HOST_BIN)
    const traced = deps
    assert.equal(
      traced._existsPaths.some((p) => p.includes('openclaude-cursor')),
      false,
    )
  })

  it('classifies commercial production without host channel and omits the git tree', () => {
    const slot = buildEnvSlot(
      { agentId: 'main' },
      fakeDeps({
        env: {
          OC_USER_ID: '1',
          OC_CONTAINER_ID: '9',
          CLAUDE_CONFIG_DIR: '/run/oc/claude-config',
          OPENCLAUDE_HOME: '/home/agent/.openclaude',
        },
        files: {
          [MANIFEST]: { content: `{"sourceCommit":"${COMMIT}"}` },
        },
      }),
    )
    assert.ok(slot)
    assert.match(slot.content, /uid=1/)
    assert.match(slot.content, /inst=V5商业版生产/)
    assert.match(slot.content, /^host=no$/m)
    assert.match(
      slot.content,
      new RegExp(`^snap=${COMMIT.slice(0, 8)}\\(/opt/openclaude ro,无web-react/src,勿读MANIFEST\\)$`, 'm'),
    )
    assert.doesNotMatch(slot.content, /openclaude-v5-selfhost/)
    assert.doesNotMatch(slot.content, /openclaude-v5-aurora/)
  })

  it('classifies legacy personal only when the host git tree exists', () => {
    const slot = buildEnvSlot(
      { agentId: 'main' },
      fakeDeps({
        env: { OPENCLAUDE_HOME: '/root/.openclaude' },
        files: { [LEGACY_GIT]: {} },
      }),
    )
    assert.ok(slot)
    assert.match(slot.content, /inst=老个人版/)
    assert.match(slot.content, /^tree=\/opt\/openclaude\/openclaude$/m)
    assert.doesNotMatch(slot.content, /^uid=/)
  })

  it('omits instance when signals are ambiguous and omits the whole slot when nothing is known', () => {
    const ambiguous = buildEnvSlot(
      { agentId: 'main' },
      fakeDeps({
        env: { OPENCLAUDE_HOME: '/home/agent/.openclaude' },
        files: {},
      }),
    )
    assert.ok(ambiguous)
    assert.doesNotMatch(ambiguous.content, /^inst=/)
    assert.doesNotMatch(ambiguous.content, /^uid=/)

    const empty = buildEnvSlot(
      { agentId: 'main' },
      fakeDeps({ env: {}, files: {} }),
    )
    assert.equal(empty, null)
  })

  it('omits uid/snap lines when values are missing or malformed', () => {
    const slot = buildEnvSlot(
      { agentId: 'main' },
      fakeDeps({
        env: {
          OC_USER_ID: 'not-a-uid',
          OC_CONTAINER_ID: '20',
          CLAUDE_CONFIG_DIR: '/run/oc/claude-config',
          OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
          OPENCLAUDE_HOME: '/home/agent/.openclaude',
        },
        files: {
          [HOST_BIN]: { exec: true },
          [MANIFEST]: { content: '{"digest":"abc"}' },
        },
      }),
    )
    assert.ok(slot)
    assert.doesNotMatch(slot.content, /^uid=/)
    assert.doesNotMatch(slot.content, /^snap=/)
    assert.match(slot.content, /inst=新个人版V5自用/)
  })

  it('does not read /proc/1/environ when env is passed explicitly', () => {
    const facts = computeEnvFacts(
      fakeDeps({
        env: { OPENCLAUDE_HOME: '/home/agent/.openclaude' },
        files: {},
      }),
    )
    assert.equal(facts.uid, null)
    assert.equal(facts.instance, null)
  })

  it('fills allowlisted keys from init environ when process env was scrubbed', () => {
    const initPath = join(TEST_HOME, 'init-environ')
    writeFileSync(
      initPath,
      Buffer.from(
        [
          'OC_USER_ID=3',
          'OC_CONTAINER_ID=20',
          'CLAUDE_CONFIG_DIR=/run/oc/claude-config',
          'OC_SELFHOST_ENGINE_LOCAL_TURNS=1',
          'OPENCLAUDE_HOME=/home/agent/.openclaude',
          'HOME=/should-not-copy',
          'OPENCLAUDE_V3_CONTAINER_TOKEN=secret-must-not-copy',
        ].join('\0') + '\0',
      ),
    )
    const facts = computeEnvFacts(
      fakeDeps({
        env: { HOME: '/tmp/openclaude-cursor.x' },
        files: selfhostFiles,
        initEnvironPath: initPath,
      }),
    )
    assert.equal(facts.uid, '3')
    assert.equal(facts.instance, 'v5-selfhost')
    assert.equal(facts.runtimeDir, '/home/agent/.openclaude')
    assert.equal(facts.hostHome, '/home/agent')
  })

  it('caches the first probe so the second call does not re-read disk', () => {
    let existsCalls = 0
    const deps = fakeDeps({ env: selfhostEnv, files: selfhostFiles })
    const counting = {
      ...deps,
      exists: (p: string) => {
        existsCalls++
        return deps.exists(p)
      },
    }
    const first = probeEnvFacts(counting)
    assert.ok(existsCalls > 0)
    const afterFirst = existsCalls
    const second = probeEnvFacts({
      ...counting,
      exists: () => {
        throw new Error('cache miss re-read disk')
      },
      readPrefix: () => {
        throw new Error('cache miss re-read manifest')
      },
    })
    assert.equal(existsCalls, afterFirst)
    assert.equal(second, first)
    assert.equal(second.uid, '3')
  })

  it('injects ENV at the tail after the stable static prefix so deploys do not bust KV cache', async () => {
    probeEnvFacts(fakeDeps({ env: selfhostEnv, files: selfhostFiles }))
    const result = await buildPromptContext({ agentId: 'wired-agent' })
    assert.equal(result.applied.at(-1)?.name, 'ENV')
    assert.notEqual(result.applied[0]?.name, 'ENV')
    assert.match(result.content, /uid=3 agent=wired-agent/)
    assert.match(result.content, /inst=新个人版V5自用/)
    // OCV5-166:容器引擎子进程(网页/cron 会话都走这里)拿到用户面时区,而非出口 TZ。
    assert.match(result.content, /^user_tz=Asia\/Shanghai UTC\+08:00 /m)

    // Changing release sourceCommit must keep the entire prompt prefix before ENV 100% byte-identical
    // in both legacy and static-first layouts.
    const nextCommit = 'deadbeefcafebabe11223344556677889900aabb'
    const nextFiles = {
      ...selfhostFiles,
      [MANIFEST]: { content: JSON.stringify({ sourceCommit: nextCommit }) },
    }
    for (const cacheLayout of ['legacy', 'static-first'] as const) {
      resetEnvFactsCache()
      probeEnvFacts(fakeDeps({ env: selfhostEnv, files: selfhostFiles }))
      const before = await buildPromptContext({ agentId: 'wired-agent', cacheLayout })
      resetEnvFactsCache()
      probeEnvFacts(fakeDeps({ env: selfhostEnv, files: nextFiles }))
      const after = await buildPromptContext({ agentId: 'wired-agent', cacheLayout })

      assert.equal(before.applied.at(-1)?.name, 'ENV', cacheLayout)
      assert.equal(after.applied.at(-1)?.name, 'ENV', cacheLayout)
      const [beforePrefix] = before.content.split('# Env · 勿重探')
      const [afterPrefix] = after.content.split('# Env · 勿重探')
      assert.ok(beforePrefix && beforePrefix.length > 0, cacheLayout)
      assert.equal(beforePrefix, afterPrefix, `${cacheLayout} prefix before ENV must be byte-stable across deploys`)
      assert.notEqual(before.content, after.content, `${cacheLayout} live ENV tail still reflects the new release stamp`)
    }
  })

  // ─── OCV5-166 用户面时区(与出口对齐的 OPENCLAUDE_CCB_TZ/TZ 正交) ───

  it('user_tz defaults to Asia/Shanghai with +08:00 when OC_USER_TZ is absent', () => {
    const slot = buildEnvSlot({ agentId: 'main' }, fakeDeps({ env: selfhostEnv, files: selfhostFiles }))
    assert.ok(slot)
    assert.match(slot.content, /^user_tz=Asia\/Shanghai UTC\+08:00 \(shell date\/TZ=出口时区,勿当用户时间\)$/m)
    assert.doesNotMatch(slot.content, /\d{2}:\d{2}:\d{2}|user local time/) // 不带时刻,免撑爆 prompt 缓存
  })

  it('user_tz honours a valid OC_USER_TZ and computes the offset at the probe instant (DST-aware)', () => {
    const winter = new Date('2026-01-15T12:00:00Z')
    const summer = new Date('2026-07-15T12:00:00Z')
    const env = { ...selfhostEnv, OC_USER_TZ: 'America/New_York' }
    const w = computeEnvFacts({ ...fakeDeps({ env, files: selfhostFiles }), now: winter })
    const s = computeEnvFacts({ ...fakeDeps({ env, files: selfhostFiles }), now: summer })
    assert.equal(w.userTz, 'America/New_York')
    assert.equal(w.userTzOffset, 'UTC-05:00')
    assert.equal(s.userTzOffset, 'UTC-04:00')
    const half = computeEnvFacts(fakeDeps({ env: { ...selfhostEnv, OC_USER_TZ: 'Asia/Kolkata' }, files: selfhostFiles }))
    assert.equal(half.userTzOffset, 'UTC+05:30')
    const utc = computeEnvFacts(fakeDeps({ env: { ...selfhostEnv, OC_USER_TZ: 'UTC' }, files: selfhostFiles }))
    assert.equal(utc.userTzOffset, 'UTC+00:00')
  })

  it('user_tz offset is recomputed at render time, so a cached probe does not freeze DST', () => {
    const env = { ...selfhostEnv, OC_USER_TZ: 'America/New_York' }
    const facts = computeEnvFacts({ ...fakeDeps({ env, files: selfhostFiles }), now: new Date('2026-01-15T12:00:00Z') })
    assert.equal(facts.userTzOffset, 'UTC-05:00') // 探针在冬季
    const summer = renderEnvSlot(facts, 'main', new Date('2026-07-15T12:00:00Z'))
    assert.ok(summer)
    assert.match(summer.content, /^user_tz=America\/New_York UTC-04:00 /m) // 渲染在夏季 → 现算
    const winter = renderEnvSlot(facts, 'main', new Date('2026-01-15T12:00:00Z'))
    assert.match(winter!.content, /^user_tz=America\/New_York UTC-05:00 /m)
  })

  it('user_tz ignores an invalid or shell-unsafe OC_USER_TZ and never throws', () => {
    for (const bad of ['Not/AZone', '   ', 'Asia/Shanghai; rm -rf /', 'x'.repeat(65)]) {
      const facts = computeEnvFacts(fakeDeps({ env: { ...selfhostEnv, OC_USER_TZ: bad }, files: selfhostFiles }))
      assert.equal(facts.userTz, 'Asia/Shanghai', bad)
      assert.equal(facts.userTzOffset, 'UTC+08:00', bad)
    }
  })

  it('user_tz is never the egress TZ: OPENCLAUDE_CCB_TZ / TZ=Asia/Tokyo do not leak into the slot', () => {
    const slot = buildEnvSlot(
      { agentId: 'main' },
      fakeDeps({ env: { ...selfhostEnv, TZ: 'Asia/Tokyo', OPENCLAUDE_CCB_TZ: 'Asia/Tokyo' }, files: selfhostFiles }),
    )
    assert.ok(slot)
    assert.match(slot.content, /^user_tz=Asia\/Shanghai UTC\+08:00 /m)
    assert.doesNotMatch(slot.content, /Tokyo/)
  })

  it('all engines (ccb / claude-subscription / grok) unify user_tz on OC_USER_TZ and ignore OPENCLAUDE_CCB_TZ', () => {
    const env = {
      ...selfhostEnv,
      OC_USER_TZ: 'Asia/Taipei',
      TZ: 'Asia/Tokyo',
      OPENCLAUDE_CCB_TZ: 'Asia/Tokyo',
    }
    for (const provider of ['ccb', 'claude-subscription', 'grok']) {
      const slot = buildEnvSlot(
        { agentId: 'main', provider },
        fakeDeps({ env, files: selfhostFiles }),
      )
      assert.ok(slot, provider)
      assert.match(slot.content, /^user_tz=Asia\/Taipei UTC\+08:00 /m, provider)
      assert.doesNotMatch(slot.content, /Tokyo/, provider)
    }
  })

  it('CCB provider defaults to Asia/Shanghai when OC_USER_TZ is absent even if OPENCLAUDE_CCB_TZ is set', () => {
    const slot = buildEnvSlot(
      { agentId: 'main', provider: 'ccb' },
      fakeDeps({ env: { ...selfhostEnv, OPENCLAUDE_CCB_TZ: 'Asia/Tokyo' }, files: selfhostFiles }),
    )
    assert.ok(slot)
    assert.match(slot.content, /^user_tz=Asia\/Shanghai UTC\+08:00 /m)
    assert.doesNotMatch(slot.content, /Tokyo/)
  })

  it('user_tz is backfilled from init environ when the engine scrubbed process env', () => {
    const initPath = join(TEST_HOME, 'init-environ-tz')
    writeFileSync(initPath, Buffer.from(`${['OC_USER_ID=3', 'OC_USER_TZ=Europe/Berlin'].join('\0')}\0`))
    const facts = computeEnvFacts(
      fakeDeps({ env: { HOME: '/tmp/openclaude-cursor.x' }, files: selfhostFiles, initEnvironPath: initPath }),
    )
    assert.equal(facts.userTz, 'Europe/Berlin')
  })

  it('user_tz survives the over-budget trim (paths are dropped first) and the slot stays under budget', () => {
    const longEnv = {
      ...selfhostEnv,
      OC_USER_TZ: 'America/Argentina/Buenos_Aires',
      OPENCLAUDE_HOME: '/home/agent/.openclaude',
    }
    const slot = buildEnvSlot({ agentId: 'a-rather-long-agent-identifier-to-push-the-budget' }, fakeDeps({ env: longEnv, files: selfhostFiles }))
    assert.ok(slot)
    assert.match(slot.content, /^user_tz=America\/Argentina\/Buenos_Aires UTC-03:00 /m)
    assert.ok(Buffer.byteLength(slot.content, 'utf8') <= ENV_SLOT_MAX_BYTES)
  })
})
