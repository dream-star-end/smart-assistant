import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDesktopPublicHost } from '../../desktop/publicHost.js'
import { readDesktopInstanceAddr, isDesktopOwnerSqlEnabled } from '../../desktop/instance.js'
import { resolveBridgeMaxFrameBytes, MAX_BRIDGE_MAX_FRAME_BYTES } from '../../ws/bridgeFrameBudget.js'
import { readDesktopPublicTlsPort, resolveDesktopTlsEndpoint } from '../desktopNetwork.js'
import { readNodeBootstrapSettings, runtimeImageTag, imageDistributionConcurrency } from '../computeSettings.js'
import { deviceCaDir, leafDays, masterCertIpSansRaw } from '../certificateSettings.js'
import { boxReplayDirectory, preferInteractiveBoxRunner } from '../boxSettings.js'
import { previewTunnelEnvironment, grokCliEnvironment } from '../hostProcessSettings.js'
import { tutorialVisionReader, isIntelligentUiServerEnabled, legacyImage2Enabled } from '../experienceSettings.js'
import { latencyProbeIntervalMs, recoveryProbeIntervalMs } from '../providerMonitoring.js'
import { accountQuotaBackoffPct, codexSessionDurationMs, parseSlotLeaseTtlEnv } from '../sessionBudgets.js'
import { defaultOffPlugins, hasLiteratureKmsKey, literatureCaptchaDirectory } from '../pluginSettings.js'
import { metricRollupLabels } from '../telemetrySettings.js'
import { remoteCutoverDirectory, remotePoolKeyDirectory } from '../remotePoolSettings.js'
import { currentQaConfig, qaConfigFromEnv, studioQaAttemptsOverride } from '../studioSettings.js'

function isolated(env: NodeJS.ProcessEnv, run: () => void): void {
  const saved = process.env
  try {
    process.env = env
    run()
  } finally {
    process.env = saved
  }
}

test('desktop bind and public port intentionally have different validation; no ambient merge', () => {
  const env = {
    OC_DESKTOP_TLS_BIND: ' local ',
    OC_DESKTOP_TLS_PORT: '72000',
    OC_DESKTOP_EGRESS_TLS_PORT: '0',
    OC_DESKTOP_PUBLIC_HOST: ' [::1] ',
  }
  assert.deepEqual(resolveDesktopTlsEndpoint('egress', env), { bind: 'local', port: 18446 })
  assert.equal(readDesktopInstanceAddr(env), 'local:72000')
  assert.equal(readDesktopPublicTlsPort(env), 18445)
  assert.equal(readDesktopPublicHost(env), null)
  assert.equal(readDesktopPublicHost({ OC_DESKTOP_PUBLIC_HOST: ' ::1 ' }), '::1')
  isolated({ OC_DESKTOP_VIRTUAL_CONTAINER: '1' }, () => {
    assert.equal(isDesktopOwnerSqlEnabled(), true)
    assert.equal(isDesktopOwnerSqlEnabled({}), false)
  })
})

test('bootstrap takes one snapshot; image, certificate and rollout settings stay live', () => {
  const env = { OPENCLAUDE_NODE_AGENT_BIN: '', OC_RUNTIME_IMAGE: ' old ', OPENCLAUDE_CA_DIR: 'root' }
  isolated(env, () => {
    const boot = readNodeBootstrapSettings()
    assert.equal(runtimeImageTag(), 'old')
    env.OPENCLAUDE_NODE_AGENT_BIN = 'other'
    env.OC_RUNTIME_IMAGE = ' new '
    assert.equal(boot.localBin, '')
    assert.equal(runtimeImageTag(), 'new')
    assert.equal(deviceCaDir(), 'root/device-ca')
    process.env.OPENCLAUDE_DEVICE_CA_DIR = ' override '
    process.env.OPENCLAUDE_LEAF_DAYS = '6'
    process.env.OPENCLAUDE_MASTER_CERT_IP_SANS = '127.0.0.1, bad'
    assert.equal(deviceCaDir(), 'override')
    assert.equal(leafDays(), 90)
    assert.equal(masterCertIpSansRaw(), '127.0.0.1, bad')
    process.env.OPENCLAUDE_MASTER_CERT_IP_SANS = '  , '
    assert.equal(masterCertIpSansRaw(), '  , ')
    delete process.env.OPENCLAUDE_MASTER_CERT_IP_SANS
    assert.equal(masterCertIpSansRaw(), '')
  })
  assert.equal(imageDistributionConcurrency({ OC_IMAGE_DISTRIBUTE_CONCURRENCY: '3abc' }), 3)
  assert.equal(remoteCutoverDirectory({ OC_REMOTE_CUTOVER_SNAPSHOT_DIR: '' }), '')
  assert.equal(remotePoolKeyDirectory({ OC_REMOTE_POOL_SSH_KEY_DIR: ' ' }), '/etc/openclaude/remote-pool-keys')
})

test('preview and device children receive disjoint allowlists, not a copy of the parent', () => {
  const env = { PATH: '', HOME: 'parent', EXTRA: 'private', SSL_CERT_DIR: 'certs', LANG: 'C' }
  assert.deepEqual(previewTunnelEnvironment('child', env), {
    PATH: '', HOME: 'child', XDG_CONFIG_HOME: 'child', SSL_CERT_DIR: 'certs', SSL_CERT_FILE: undefined,
  })
  assert.deepEqual(grokCliEnvironment(env), { PATH: '', LANG: 'C', TERM: 'xterm-256color' })
})

test('probe disable checks short-circuit, interval clamps and metric caps stay distinct', () => {
  assert.equal(latencyProbeIntervalMs({
    COMMERCIAL_LATENCY_PROBE_DISABLED: '1',
    get COMMERCIAL_LATENCY_PROBE_INTERVAL_MS(): string { throw new Error('unreachable') },
  }), null)
  assert.equal(latencyProbeIntervalMs({ COMMERCIAL_LATENCY_PROBE_INTERVAL_MS: '1' }), 30_000)
  assert.equal(recoveryProbeIntervalMs({ OC_PROVIDER_HEALTH_RECOVERY_PROBE_INTERVAL_MS: '1' }), 15_000)
  assert.equal(recoveryProbeIntervalMs({ OC_PROVIDER_HEALTH_RECOVERY_PROBE_INTERVAL_MS: '0' }), 60_000)
  assert.deepEqual(metricRollupLabels({ OC_INSTANCE_ID: 'x'.repeat(140), OC_SLOT: '', OC_EGRESS_PROCESS: '1' }),
    { instanceId: 'x'.repeat(128), slot: '', component: 'egress' })
})

test('lease values require strict integers while session duration accepts numeric syntax', () => {
  assert.equal(codexSessionDurationMs(600_000, '1e3'), 1000)
  assert.equal(codexSessionDurationMs(600_000, '999'), 600_000)
  assert.equal(accountQuotaBackoffPct(95, '01'), 95)
  assert.equal(accountQuotaBackoffPct(95, '100'), 100)
  assert.equal(parseSlotLeaseTtlEnv('1e3'), undefined)
  assert.equal(parseSlotLeaseTtlEnv('9007199254740993'), undefined)
  assert.equal(resolveBridgeMaxFrameBytes({ OC_WS_MAX_PAYLOAD_BYTES: '999999999' }), MAX_BRIDGE_MAX_FRAME_BYTES)
})

test('moderation retains request source, not value; UI, relay and studio switches are independent', () => {
  const env = { OC_TUTORIAL_MODERATION_VISION: 'off', OC_IMAGE2_ENABLED: '1', OC_INTELLIGENT_UI: ' NO ' }
  isolated(env, () => {
    const read = tutorialVisionReader()
    process.env = { OC_STUDIO_QA: 'off' }
    assert.equal(read(), false)
    env.OC_TUTORIAL_MODERATION_VISION = 'on'
    assert.equal(read(), true)
    assert.equal(legacyImage2Enabled(env), false)
    assert.equal(isIntelligentUiServerEnabled(env), false)
    assert.equal(currentQaConfig(true).enabled, false)
    assert.equal(qaConfigFromEnv({}, true).enabled, true)
    assert.equal(studioQaAttemptsOverride('confirm', { OC_STUDIO_QA_ATTEMPTS: '4', OC_STUDIO_QA_ATTEMPTS_CONFIRM: '' }), '')
  })
})

test('explicit invalid paths cannot fall back; Box runner requires both flags; plugin defaults are isolated', () => {
  assert.equal(boxReplayDirectory('/data/slot', { OC_BOX_REPLAY_DIR: 'relative' }), null)
  assert.equal(boxReplayDirectory('/data/slot', {}), '/data/box-replay-messages')
  assert.equal(preferInteractiveBoxRunner({ OC_BOX_API_RUNNER: 'interactive' }), false)
  assert.equal(preferInteractiveBoxRunner({ OC_BOX_API_RUNNER: 'interactive', OC_BOX_INTERACTIVE_RUNNER: '1' }), true)
  assert.equal(literatureCaptchaDirectory({ OPENCLAUDE_LITERATURE_CAPTCHA_BUNDLE_ROOT: ' ' }), '')
  assert.equal(literatureCaptchaDirectory({}), null)
  assert.deepEqual([...defaultOffPlugins({ OC_PLUGINS_DEFAULT_OFF: ' a, b-c,!,a ' })], ['a', 'b-c'])
  isolated({ OPENCLAUDE_KMS_KEY: 'synthetic' }, () => {
    assert.equal(hasLiteratureKmsKey({}), false)
    assert.equal(hasLiteratureKmsKey(), true)
  })
})
