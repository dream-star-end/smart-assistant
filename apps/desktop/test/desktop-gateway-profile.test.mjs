import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { buildGatewayEnv } from '../src/host/gatewayProcess.mjs'

import {
  DESKTOP_EXEC_ENV_ENGINES,
  buildDesktopExecGatewayEnv,
  buildDesktopGatewayConfig,
  buildDesktopRemoteRelayUrl,
  packPolicyFromBuilderYaml,
  prepareDesktopGatewayProfile,
  resolveGatewayProfileDir,
  writeDesktopGatewayProfile,
} from '../src/host/desktopGatewayProfile.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

test('resolveGatewayProfileDir uses LOCALAPPDATA\\Clarvy\\gateway on win32', () => {
  assert.equal(
    resolveGatewayProfileDir({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    }),
    'C:\\Users\\u\\AppData\\Local\\Clarvy\\gateway',
  )
  const tmp = resolveGatewayProfileDir({
    platform: 'linux',
    env: {},
    tmpdir: '/tmp',
  })
  assert.equal(tmp, '/tmp/clarvy-gateway')
  assert.equal(
    resolveGatewayProfileDir({ env: { OPENCLAUDE_HOME: '/tmp/oc-home' } }),
    '/tmp/oc-home',
  )
})

test('writeDesktopGatewayProfile writes openclaude.json with loopback bind and ccb runtime', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clarvy-gw-profile-'))
  const cfg = buildDesktopGatewayConfig({
    gatewayPort: 18789,
    claudeCodePath: '/tmp/fake-ccb.mjs',
    claudeCodeRuntime: 'node',
    accessToken: 'tok',
  })
  const written = writeDesktopGatewayProfile(dir, cfg)
  const raw = JSON.parse(fs.readFileSync(written.configPath, 'utf8'))
  assert.equal(raw.gateway.bind, '127.0.0.1')
  assert.equal(raw.gateway.port, 18789)
  assert.equal(raw.auth.claudeCodeRuntime, 'node')
  assert.equal(raw.auth.mode, 'custom_platform')
  assert.equal(fs.existsSync(written.agentsPath), true)
})

test('unbound isolated sessions start with an existing private workspace per desktop account', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clarvy-account-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { OPENCLAUDE_HOME: path.join(root, 'first', 'gateway') }
  prepareDesktopGatewayProfile(env)
  const first = path.join(env.OPENCLAUDE_HOME, 'workspace')
  assert.equal(env.OPENCLAUDE_DEFAULT_WORKSPACE, first)
  assert.ok(fs.statSync(first).isDirectory())
  if (process.platform !== 'win32') assert.equal(fs.statSync(first).mode & 0o077, 0)
  assert.equal(env.OPENCLAUDE_ENGINE_CWD, undefined)
  assert.equal(env.OPENCLAUDE_ADD_DIRS, undefined)

  const file = path.join(first, 'keep')
  fs.writeFileSync(file, 'preserved')
  prepareDesktopGatewayProfile(env)
  assert.equal(fs.readFileSync(file, 'utf8'), 'preserved')

  const project = path.join(root, 'my project')
  const other = {
    ...env,
    OPENCLAUDE_HOME: path.join(root, 'second', 'gateway'),
    OPENCLAUDE_ENGINE_CWD: project,
    OPENCLAUDE_ADD_DIRS: project,
    OPENCLAUDE_PROJECT_ROOTS_FILE: path.join(root, 'projects.json'),
  }
  prepareDesktopGatewayProfile(other)
  assert.equal(other.OPENCLAUDE_DEFAULT_WORKSPACE, path.join(other.OPENCLAUDE_HOME, 'workspace'))
  assert.ok(!fs.existsSync(path.join(other.OPENCLAUDE_DEFAULT_WORKSPACE, 'keep')))
  assert.equal(other.OPENCLAUDE_ENGINE_CWD, project)
  assert.equal(other.OPENCLAUDE_ADD_DIRS, project)
  assert.equal(other.OPENCLAUDE_PROJECT_ROOTS_FILE, path.join(root, 'projects.json'))
  assert.ok(!fs.existsSync(project))
})

test('a blocked private workspace never falls back to the installation or project directory', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clarvy-blocked-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'workspace'), 'not a directory')
  assert.throws(() => prepareDesktopGatewayProfile({ OPENCLAUDE_HOME: dir }))
})

test('profile setup never follows a dangling configuration link', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clarvy-link-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const outside = path.join(dir, 'unexpected')
  for (const filename of ['openclaude.json', 'agents.yaml']) {
    const file = path.join(dir, filename)
    fs.symlinkSync(outside, file)
    assert.throws(() => prepareDesktopGatewayProfile({ OPENCLAUDE_HOME: dir }), /Invalid desktop configuration/)
    assert.equal(fs.existsSync(outside), false)
    fs.unlinkSync(file)
  }
})

test('electron-builder unpacks Host modules, bakes runtime-manifest, and does not pack fake-ccb', () => {
  const yaml = fs.readFileSync(path.join(here, '../electron-builder.yml'), 'utf8')
  const policy = packPolicyFromBuilderYaml(yaml)
  assert.equal(policy.hasAsarTrue, true)
  assert.equal(policy.unpacksHost, true)
  assert.equal(policy.includesManifest, true)
  assert.equal(policy.packagesFakeCcb, false)
})

test('buildDesktopExecGatewayEnv injects desktop exec env, remote-relay loopback URL, bridge token, and remote pool engines', () => {
  assert.equal(DESKTOP_EXEC_ENV_ENGINES, 'ccb,codex,antigravity')
  assert.equal(buildDesktopRemoteRelayUrl(18792), 'http://127.0.0.1:18792/internal/v3/remote-relay')
  assert.equal(buildDesktopRemoteRelayUrl(29111), 'http://127.0.0.1:29111/internal/v3/remote-relay')

  const env = buildDesktopExecGatewayEnv({
    masterProxyPort: 29111,
    localBridgeToken: 'bb'.repeat(32),
  })
  assert.deepEqual(env, {
    OPENCLAUDE_DESKTOP_EXEC_ENV: '1',
    OPENCLAUDE_REMOTE_RELAY_URL: 'http://127.0.0.1:29111/internal/v3/remote-relay',
    OPENCLAUDE_LOCAL_BRIDGE_TOKEN: 'bb'.repeat(32),
    OPENCLAUDE_ENGINES: 'ccb,codex,antigravity',
  })

  const withoutBridge = buildDesktopExecGatewayEnv({ masterProxyPort: 18792 })
  assert.equal(withoutBridge.OPENCLAUDE_DESKTOP_EXEC_ENV, '1')
  assert.equal(withoutBridge.OPENCLAUDE_REMOTE_RELAY_URL, 'http://127.0.0.1:18792/internal/v3/remote-relay')
  assert.equal(withoutBridge.OPENCLAUDE_ENGINES, 'ccb,codex,antigravity')
  assert.equal(Object.hasOwn(withoutBridge, 'OPENCLAUDE_LOCAL_BRIDGE_TOKEN'), false)
})

test('desktop native profile accepts only explicit agent modes from the Host, not launch overlays', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clarvy-profile-mode-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const permissionMode of [undefined, 'acceptEdits', 'plan', 'default', 'bypassPermissions']) {
    const env = buildGatewayEnv({
      permissionMode,
      baseEnv: { OC_DESKTOP_PERMISSION_MODE: 'bypassPermissions' },
      extraEnv: {
        OPENCLAUDE_HOME: root,
        OC_DESKTOP_PERMISSION_MODE: 'bypassPermissions',
        oc_desktop_permission_mode: 'bypassPermissions',
      },
    })
    assert.equal(env.oc_desktop_permission_mode, undefined)
    const config = prepareDesktopGatewayProfile(env)
    const expected = permissionMode === 'bypassPermissions' ? permissionMode : 'default'
    assert.equal(config.defaults.permissionMode, expected)
    assert.equal(env.OC_DESKTOP_PERMISSION_MODE, undefined)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'openclaude.json'))).defaults.permissionMode, expected)
  }
})
