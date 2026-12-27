/**
 * Minimal onboard profile so Host can spawn the real `Gateway` class (S3c leftover, E2).
 * Windows: %LOCALAPPDATA%\Clarvy\gateway\
 * Linux tests: tmp / OPENCLAUDE_HOME.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const GATEWAY_PROFILE_PRODUCT = 'Clarvy'
export const GATEWAY_PROFILE_DIRNAME = 'gateway'
export const DESKTOP_EXEC_ENV_ENGINES = 'ccb,codex,antigravity'

// The host consumes the gateway's native permission modes, not independent
// privilege flags. Invalid/missing values (including older settings) fail closed.
/** @returns {Extract<import('@openclaude/gateway').EnginePermissionMode, 'default' | 'bypassPermissions'>} */
export function normalizeDesktopPermissionMode(value) {
  return value === 'bypassPermissions' ? 'bypassPermissions' : 'default'
}

export function buildDesktopRemoteRelayUrl(masterProxyPort = 18792) {
  const port = Number(masterProxyPort) || 18792
  return `http://127.0.0.1:${port}/internal/v3/remote-relay`
}

export function buildDesktopExecGatewayEnv({
  masterProxyPort = 18792,
  localBridgeToken,
  engines = DESKTOP_EXEC_ENV_ENGINES,
} = {}) {
  const normalizedEngines = typeof engines === 'string' && engines.trim()
    ? engines.trim()
    : DESKTOP_EXEC_ENV_ENGINES
  return {
    OPENCLAUDE_DESKTOP_EXEC_ENV: '1',
    OPENCLAUDE_REMOTE_RELAY_URL: buildDesktopRemoteRelayUrl(masterProxyPort),
    ...(typeof localBridgeToken === 'string' && localBridgeToken
      ? { OPENCLAUDE_LOCAL_BRIDGE_TOKEN: localBridgeToken }
      : {}),
    OPENCLAUDE_ENGINES: normalizedEngines,
  }
}

export function resolveGatewayProfileDir({
  platform = process.platform,
  env = process.env,
  tmpdir = os.tmpdir(),
  homeDir,
} = {}) {
  if (typeof env.OPENCLAUDE_HOME === 'string' && env.OPENCLAUDE_HOME.trim()) {
    return env.OPENCLAUDE_HOME.trim()
  }
  const join = platform === 'win32' ? path.win32.join : path.posix.join
  if (platform === 'win32' && typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA) {
    return join(env.LOCALAPPDATA, GATEWAY_PROFILE_PRODUCT, GATEWAY_PROFILE_DIRNAME)
  }
  if (typeof env.CLARVY_GATEWAY_HOME === 'string' && env.CLARVY_GATEWAY_HOME.trim()) {
    return env.CLARVY_GATEWAY_HOME.trim()
  }
  if (platform === 'darwin') {
    const resolvedHome =
      (typeof homeDir === 'string' && homeDir.length > 0 ? homeDir : '') ||
      (typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : '') ||
      os.homedir()
    if (resolvedHome) {
      return join(
        resolvedHome,
        'Library',
        'Application Support',
        GATEWAY_PROFILE_PRODUCT,
        GATEWAY_PROFILE_DIRNAME,
      )
    }
  }
  if (platform === 'linux') {
    if (typeof env.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim()) {
      return join(env.XDG_DATA_HOME.trim(), 'clarvy', GATEWAY_PROFILE_DIRNAME)
    }
    const explicitHome =
      (typeof homeDir === 'string' && homeDir.length > 0 ? homeDir : '') ||
      (typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : '')
    if (explicitHome) {
      return join(explicitHome, '.local', 'share', 'clarvy', GATEWAY_PROFILE_DIRNAME)
    }
  }
  return join(tmpdir, 'clarvy-gateway')
}

export function randomGatewayAccessToken() {
  return crypto.randomBytes(24).toString('hex')
}

export function buildDesktopGatewayConfig({
  gatewayPort = 18789,
  claudeCodePath = '',
  claudeCodeEntry = '',
  claudeCodeRuntime = 'node',
  accessToken,
  permissionMode,
} = {}) {
  return {
    gateway: {
      bind: '127.0.0.1',
      port: Number(gatewayPort) || 18789,
      accessToken: accessToken || randomGatewayAccessToken(),
    },
    auth: {
      mode: 'custom_platform',
      claudeCodePath: claudeCodePath || '',
      ...(claudeCodeEntry ? { claudeCodeEntry } : {}),
      claudeCodeRuntime: claudeCodeRuntime === 'bun' ? 'bun' : 'node',
    },
    defaults: {
      model: 'claude-sonnet-4-6',
      permissionMode: normalizeDesktopPermissionMode(permissionMode),
    },
    channels: {
      webchat: { enabled: true },
    },
    terminal: {
      type: 'local',
    },
  }
}

export function writeDesktopGatewayProfile(profileDir, config) {
  if (typeof profileDir !== 'string' || profileDir.length === 0) {
    throw new TypeError('profileDir required')
  }
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(profileDir).isDirectory()) throw new Error('Invalid desktop profile')
  const configPath = path.join(profileDir, 'openclaude.json')
  const agentsPath = path.join(profileDir, 'agents.yaml')
  // existsSync follows links and reports a dangling link as an unused name.
  const previous = fs.lstatSync(configPath, { throwIfNoEntry: false })
  const agents = fs.lstatSync(agentsPath, { throwIfNoEntry: false })
  if ((previous && !previous.isFile()) || (agents && !agents.isFile())) throw new Error('Invalid desktop configuration')
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: previous ? 'w' : 'wx' })
  if (!agents) {
    fs.writeFileSync(agentsPath, 'agents:\n  - id: main\nroutes: []\ndefault: main\n', { mode: 0o600, flag: 'wx' })
  }
  return { configPath, agentsPath, profileDir }
}

/** Shared startup for the packaged gateway and the development entry. */
export function prepareDesktopGatewayProfile(env) {
  const profileDir = resolveGatewayProfileDir({ env })
  const config = buildDesktopGatewayConfig({
    gatewayPort: Number(env.OPENCLAUDE_GATEWAY_PORT) || 18789,
    claudeCodePath: env.OPENCLAUDE_CLAUDE_CODE_PATH || '',
    claudeCodeEntry: env.OPENCLAUDE_CLAUDE_CODE_ENTRY || '',
    claudeCodeRuntime: env.OPENCLAUDE_CLAUDE_CODE_RUNTIME || 'node',
    accessToken: env.OPENCLAUDE_GATEWAY_TOKEN || undefined,
    permissionMode: env.OC_DESKTOP_PERMISSION_MODE,
  })
  Reflect.deleteProperty(env, 'OC_DESKTOP_PERMISSION_MODE')
  writeDesktopGatewayProfile(profileDir, config)

  // isolated_v1 needs an existing base before the gateway can create sessions/<id>.
  // Keep it account-local, distinct from user-authorized folders and the shell cwd.
  const workspace = path.join(profileDir, 'workspace')
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(workspace).isDirectory()) throw new Error('Invalid desktop gateway workspace')
  env.OPENCLAUDE_HOME = profileDir
  env.OPENCLAUDE_DEFAULT_WORKSPACE = workspace
  env.OPENCLAUDE_DESKTOP_EXEC_ENV ||= '1'
  env.OPENCLAUDE_ENGINES ||= DESKTOP_EXEC_ENV_ENGINES
  Reflect.deleteProperty(env, 'OPENCLAUDE_TRUST_BRIDGE_IP')
  Reflect.deleteProperty(env, 'OC_BRIDGE_NONCE')
  Reflect.deleteProperty(env, 'COMMERCIAL_ENABLED')
  return config
}

export function packPolicyFromBuilderYaml(yamlText) {
  const text = String(yamlText || '').replace(/#.*$/gm, '')
  const hasAsarTrue = /^\s*asar:\s*true\s*$/m.test(text)
  const unpacksHost = /asarUnpack:[\s\S]*src\/host/m.test(text)
  const unpacksBundledGateway = /asarUnpack:[\s\S]*dist\/desktop-gateway/m.test(text)
  const includesBundledGateway = /files:[\s\S]*dist\/desktop-gateway/m.test(text)
  const includesManifest = /runtime-manifest\.json/.test(text)
  const includesNsisInstaller = /include:\s*build\/installer\.nsh/m.test(text)
  const filesIncludeTest = /(?:^|\n)\s*-\s*test\//.test(text)
  const filesIncludeFakeCcb = /(?:^|\n)\s*-\s*.*fake-ccb/.test(text)
  return {
    hasAsarTrue,
    unpacksHost,
    unpacksBundledGateway,
    includesBundledGateway,
    includesManifest,
    includesNsisInstaller,
    packagesFakeCcb: filesIncludeTest || filesIncludeFakeCcb,
  }
}
