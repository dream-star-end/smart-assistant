import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDesktopReleaseSettings } from '../desktopReleaseSettings.js'
import { createSiteThumbnailPaths } from '../siteThumbnailPaths.js'
import { configRegistry, type ConfigOverrideEntry } from '../index.js'
import {
  isSharedPgListenHubDisabled,
  isTapeCompressWriteEnabled,
  resolvePgPoolMax,
  resolveTapeColdCasDir,
} from '../pgRuntime.js'
import {
  DEFAULT_CC5_BASE_ROOT,
  resolveCc5BaseRoot,
  resolveMarketplaceChannel,
  resolveRuntimeRelease,
} from '../runtimeLabels.js'
import {
  resolveMaxRetainedSiteDeployments,
  resolveRealtimeClientsPerSite,
  resolveSiteAdmissionLimits,
  resolveSiteOutboundFetchLimit,
  shouldStartDefaultSiteThumbnails,
  siteSqliteModuleCandidates,
} from '../siteRuntime.js'
import {
  isMasterAntigravityFailoverEnabled,
  isMasterEngineLocalTurnExempt,
  isPersistBacklogProbeEnabled,
  isPgOnlyMigrationInstallEnabled,
  isRoundtableRuntimeEnabled,
} from '../turnRouting.js'
import {
  isIdleSweepEnabled,
  isProviderHealthDisabled,
  resolveConfirmedContainerRebuildAutoResumeEnabled,
  resolveProviderHealthIntervalMs,
} from '../workerRuntime.js'

function withEnv(env: NodeJS.ProcessEnv, run: () => void): void {
  const original = process.env
  try {
    process.env = env
    run()
  } finally {
    process.env = original
  }
}

test('PG and tape read live values and retain the different emergency switch spellings', () => {
  withEnv({}, () => {
    assert.equal(resolvePgPoolMax(), 50)
    assert.equal(isTapeCompressWriteEnabled(), true)
    assert.equal(resolveTapeColdCasDir(), null)
    process.env.COMMERCIAL_PG_POOL_MAX = ' 5 '
    process.env.COMMERCIAL_PG_LISTEN_HUB_DISABLED = '1'
    process.env.COMMERCIAL_TAPE_COMPRESS_WRITE = ' FaLsE '
    process.env.COMMERCIAL_TAPE_COLD_CAS_DIR = ' /data/cas '
    assert.equal(resolvePgPoolMax(), 5)
    assert.equal(isSharedPgListenHubDisabled(), true)
    assert.equal(isSharedPgListenHubDisabled('true'), false)
    assert.equal(isTapeCompressWriteEnabled(), false)
    assert.equal(isTapeCompressWriteEnabled('off'), true)
    assert.equal(resolveTapeColdCasDir(), '/data/cas')
    assert.equal(resolveTapeColdCasDir({}), null)
    for (const raw of [4, 51, '5.5', 'none']) assert.throws(() => resolvePgPoolMax(raw), RangeError)
  })
})

test('turn flags: explicit failover overrides local fallback; other rollback toggles only match exact 0', () => {
  const local = { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' }
  assert.equal(isMasterEngineLocalTurnExempt({ OC_SELFHOST_ENGINE_LOCAL_TURNS: ' 1 ' }), false)
  assert.equal(isMasterAntigravityFailoverEnabled({ ...local, OC_ANTIGRAVITY_FAILOVER: ' OFF ' }), false)
  assert.equal(isMasterAntigravityFailoverEnabled({ ...local, OC_ANTIGRAVITY_FAILOVER: '?' }), true)
  assert.equal(isMasterAntigravityFailoverEnabled({ OC_ANTIGRAVITY_FAILOVER: 'on' }), true)
  assert.equal(isMasterAntigravityFailoverEnabled({}), false)
  assert.equal(isPersistBacklogProbeEnabled({ OC_V5_PERSIST_BACKLOG_PROBE: '0' }), false)
  assert.equal(isPgOnlyMigrationInstallEnabled({ OC_V5_PG_ONLY_MIGRATION_INSTALL: '0' }), false)
  assert.equal(isRoundtableRuntimeEnabled({ OPENCLAUDE_ROUNDTABLE_RUNTIME: '0' }), false)
  assert.equal(isRoundtableRuntimeEnabled({ OPENCLAUDE_ROUNDTABLE_RUNTIME: 'false' }), true)
})

test('runtime path, release and marketplace channel retain independent fallback rules', () => {
  assert.equal(resolveCc5BaseRoot({ OC_REMOTE_RELAY_BASE_ROOT: ' /x/../y ' }), DEFAULT_CC5_BASE_ROOT)
  assert.equal(resolveCc5BaseRoot({ OC_REMOTE_RELAY_BASE_ROOT: ' /run/cc5/ ' }), '/run/cc5')
  assert.equal(resolveRuntimeRelease(' ', '/opt/runtime/rel-a/'), 'rel-a')
  assert.equal(resolveRuntimeRelease('x'.repeat(170), 'fallback'), 'x'.repeat(160))
  assert.equal(resolveMarketplaceChannel({}), 'v3')
  assert.equal(resolveMarketplaceChannel({ OC_RUNTIME_CHANNEL: ' unknown ' }), 'unknown')
})

test('edge instances re-read current limits and fall back to startup snapshots on invalid values', () => {
  withEnv({ OC_SITES_GLOBAL_MAX_QUEUE: '123', OC_SITES_REALTIME_MAX_CLIENTS: '91' }, () => {
    const limits = resolveSiteAdmissionLimits()
    const clients = resolveRealtimeClientsPerSite()
    assert.equal(clients, 91)
    assert.equal(limits.globalMaxQueue, 123)
    assert.equal(resolveSiteOutboundFetchLimit(), 64)
    process.env.OC_SITES_GLOBAL_MAX_CONCURRENT = '10000'
    process.env.OC_SITES_GLOBAL_MAX_QUEUE = '0'
    process.env.OC_SITES_PER_SITE_MAX_CONCURRENT = '10000'
    process.env.OC_SITES_PER_SITE_MAX_QUEUE = '10000'
    process.env.OC_SITES_REALTIME_MAX_CLIENTS = '1.5'
    process.env.OC_SITES_GLOBAL_MAX_OUTBOUND_FETCHES = '10000'
    assert.deepEqual(resolveSiteAdmissionLimits(limits), {
      globalMaxConcurrent: 512, globalMaxQueue: 123, perSiteMaxConcurrent: 256, perSiteMaxQueue: 1024,
    })
    assert.equal(resolveRealtimeClientsPerSite(clients), 91)
    process.env.OC_SITES_REALTIME_MAX_CLIENTS = '10000'
    assert.equal(resolveRealtimeClientsPerSite(clients), 4096)
    assert.equal(resolveSiteOutboundFetchLimit(), 512)
    assert.equal(resolveMaxRetainedSiteDeployments('-3'), 2)
    assert.equal(resolveMaxRetainedSiteDeployments('3.2'), 5)
    assert.equal(resolveMaxRetainedSiteDeployments('999'), 20)
    process.env.NODE_TEST_CONTEXT = 'child-v8'
    assert.equal(shouldStartDefaultSiteThumbnails(), false)
    assert.equal(siteSqliteModuleCandidates()[0], 'better-sqlite3')
    process.env.OC_SITES_SQLITE_MODULE_PATH = ' /custom/sqlite '
    assert.equal(siteSqliteModuleCandidates()[0], '/custom/sqlite')
  })
})

test('worker settings respect live DB overrides, isolated injected env and the v5-only gate', () => {
  const entries = new Map<string, ConfigOverrideEntry>()
  for (const [key, value] of Object.entries({
    idle_sweep_enabled: false,
    provider_health_disabled: true,
    provider_health_interval_ms: 31000,
    service_restart_auto_continue: true,
  })) {
    entries.set(key, { value, updatedAt: '2026-12-09T00:00:00.000Z', updatedBy: '1' })
  }
  const commercial = { status: 'ok', flavor: 'commercial' }
  configRegistry.applyDbSnapshot(entries, 20000n)
  try {
    assert.equal(isIdleSweepEnabled(process.env), false)
    assert.equal(isIdleSweepEnabled({}), true)
    assert.equal(isProviderHealthDisabled(process.env), true)
    assert.equal(isProviderHealthDisabled({ OC_PROVIDER_HEALTH_DISABLED: 'true' }), false)
    assert.equal(resolveProviderHealthIntervalMs(process.env), 31000)
    assert.equal(resolveProviderHealthIntervalMs({ OC_PROVIDER_HEALTH_INTERVAL_MS: '9999' }), 60000)
    assert.equal(resolveProviderHealthIntervalMs({ OC_PROVIDER_HEALTH_INTERVAL_MS: '10000' }), 10000)
    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(commercial, 'v5'), true)
    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(commercial, 'v3'), false)
    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(commercial, 'v5', {}), false)
  } finally {
    configRegistry.applyDbSnapshot(new Map(), 20001n)
  }
})

test('thumbnail service binds its source once but lazily resolves paths and explicit browser overrides', () => {
  const env: NodeJS.ProcessEnv = { HOME: ' /home/a ', OC_E2E_BROWSER: ' /fallback ' }
  withEnv(env, () => {
    const paths = createSiteThumbnailPaths()
    assert.equal(paths.storageDir(), '/home/a/.openclaude/site-thumbnails')
    assert.equal(paths.preferredBrowser(), undefined)
    assert.equal(paths.fallbackBrowser(), '/fallback')
    process.env = {}
    env.OC_SITES_THUMB_BROWSER = ' /custom/chrome '
    env.OPENCLAUDE_HOME = ' /custom/data '
    assert.equal(paths.preferredBrowser(), '/custom/chrome')
    assert.equal(paths.storageDir(), '/custom/data/site-thumbnails')
    assert.equal(paths.cacheDirectories()[0], '/home/a/.cache/ms-playwright')
  })
})

test('desktop settings bind at request start, read after the gate and never synthesize over a bad URL', () => {
  const env = { OC_DESKTOP_RELEASE_PUBLIC: 'yes', OC_DESKTOP_RELEASE_VERSION: '0.5.2' }
  withEnv(env, () => {
    const settings = createDesktopReleaseSettings()
    process.env = {}
    env.OC_DESKTOP_RELEASE_VERSION = '0.5.3'
    assert.equal(settings.readManifest().version, '0.5.3')
    assert.equal(settings.readManifest().allowWinFallback, true)
    const broken = createDesktopReleaseSettings({
      ...env,
      OC_DESKTOP_WIN_DOWNLOAD_URL: 'not-a-link',
      get OC_DESKTOP_WIN_SHA512(): string { throw new Error('JSON must not read updater checksum') },
    }).readManifest()
    assert.equal(broken.win.url, null)
    assert.equal(broken.allowWinFallback, false)
  })
})

test('process-only SDK, broker and remote MCP inputs cannot become public runtime settings', () => {
  const restricted = new Set([
    'OPENCLAUDE_LOCAL_BRIDGE_TOKEN',
    'OPENCLAUDE_TOOL_BROKER_MCP_TOKEN',
    'OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE',
    'OPENCLAUDE_TOOL_BROKER_LEASE_ID',
    'OPENCLAUDE_MCP_CONFIG',
    'OPENCLAUDE_CURSOR_MCP_CONFIG',
  ])
  for (const key of [
    ...restricted,
    'OC_V5_RELEASE_BRIDGE_CLI',
    'OPENCLAUDE_REMOTE_MCP_ALLOW_HTTP_HOSTS',
    'OPENCLAUDE_REMOTE_MCP_LIST_TTL_MS',
    'OPENCLAUDE_REMOTE_MCP_LIST_TIMEOUT_MS',
    'OPENCLAUDE_REMOTE_MCP_CALL_TIMEOUT_MS',
    'OPENCLAUDE_TOOL_BROKER_REQUIRED',
    'OPENCLAUDE_PROVIDER',
    'ANDROID_HOME',
    'ANDROID_SDK_ROOT',
    'HARMONYOS_SDK_HOME',
    'DEVECO_SDK_HOME',
    'OHOS_SDK_HOME',
  ]) {
    const spec = configRegistry.getSpec(key)
    assert.ok(spec, key)
    assert.equal(spec.envKey, key)
    assert.equal(spec.tier, 'L0', key)
    assert.equal(spec.settingKey, undefined, key)
    assert.equal(spec.containerProjection, undefined, key)
    if (restricted.has(key)) assert.equal(spec.sensitivity, 'secret', key)
  }
})
