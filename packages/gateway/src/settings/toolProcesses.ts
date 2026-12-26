// Inputs to local tools and engine adapters. Read at the point of use; an
// explicit environment replaces the ambient one, never augments it. Probe
// inputs and child process allowlists are deliberately separate.
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Env = NodeJS.ProcessEnv

export function visionBackendSetting(env: Env = process.env) {
  return env.OPENCLAUDE_VISION_BACKEND
}

export function visionRefreshDisabled(env: Env = process.env) {
  return env.OPENCLAUDE_VISION_CODEX_REFRESH_DISABLED
}

export function visionRefreshTimeout(env: Env = process.env) {
  return env.OPENCLAUDE_VISION_CODEX_REFRESH_TIMEOUT_MS
}

export function visionLockDir(env: Env = process.env) {
  return env.OPENCLAUDE_VISION_LOCK_DIR
}

export function visionConcurrency(env: Env = process.env) {
  return env.OPENCLAUDE_VISION_MAX_CONCURRENT
}

export function visionCommand(env: Env = process.env) {
  return env.OPENCLAUDE_VISION_CODEX_CMD
}

export function visionRequestSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_VISION_MAX_IMAGE_BYTES: env.OPENCLAUDE_VISION_MAX_IMAGE_BYTES,
    OPENCLAUDE_VISION_TIMEOUT_MS: env.OPENCLAUDE_VISION_TIMEOUT_MS,
    OPENCLAUDE_VISION_CODEX_MODEL: env.OPENCLAUDE_VISION_CODEX_MODEL,
  }
}

export function codexHomeSettings(env: Env = process.env) {
  return {
    CODEX_HOME: env.CODEX_HOME,
  }
}

/** Isolated local vision binary. No master bearer, login home or provider key. */
export function codexVisionChildSettings(defaultPath: string, source: Env = process.env): Env {
  const env: Env = {
    PATH: source.PATH || defaultPath,
    LANG: source.LANG || 'C.UTF-8',
    LC_ALL: source.LC_ALL || source.LC_CTYPE || source.LANG || 'C.UTF-8',
  }
  for (const key of [
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'https_proxy',
    'http_proxy',
    'all_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
  ]) {
    const value = source[key]
    if (value) env[key] = value
  }

  return env
}

export function webParserBin(env: Env = process.env) {
  return env.OPENCLAUDE_WEB_CONTEXT_BIN
}

export function webParserRoots(env: Env = process.env) {
  return env.OPENCLAUDE_WEB_CONTEXT_SAFE_ROOTS
}

export function webParserConcurrency(env: Env = process.env) {
  return env.OPENCLAUDE_WEB_CONTEXT_MAX_CONCURRENT
}

export function webArtifactSessionKey(env: Env = process.env) {
  return env.OPENCLAUDE_SESSION_KEY
}

export function browserLockDir(env: Env = process.env) {
  const explicit = env.OPENCLAUDE_WEB_CONTEXT_LOCK_DIR?.trim()
  if (explicit) return explicit
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user'
  return join(tmpdir(), `oc-webctx-browser-locks-${uid}`)
}

export function webBrowserConcurrency(env: Env = process.env) {
  return env.OPENCLAUDE_WEB_CONTEXT_BROWSER_CONCURRENT
}

export function webBrowserSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_WEB_CONTEXT_BROWSER: env.OPENCLAUDE_WEB_CONTEXT_BROWSER,
    PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH,
  }
}

/** The parser receives exactly five keys, including empty injected values. */
export function webParserChildSettings(env: Env = process.env): Env {
  return {
    PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: env.HOME,
    LANG: env.LANG ?? 'C.UTF-8',
    LC_ALL: env.LC_ALL ?? 'C.UTF-8',
    TMPDIR: env.TMPDIR ?? tmpdir(),
  }
}

export function grokKeepaliveMs(env: Env = process.env) {
  return env.OPENCLAUDE_GROK_PROCESS_KEEPALIVE_MS
}

export function grokFirstStdoutMs(env: Env = process.env) {
  return env.OPENCLAUDE_GROK_FIRST_STDOUT_MS
}

export function grokCliBin(env: Env = process.env) {
  return env.OC_GROK_CLI_BIN
}

export function zcodeCliBin(env: Env = process.env) {
  return env.OC_ZCODE_CLI_BIN
}

export function zcodeHookCollector(env: Env = process.env) {
  return env.OC_ZCODE_HOOK_COLLECTOR_BIN
}

export function processHome(env: Env = process.env) {
  return env.HOME
}

export function antigravityCliBin(env: Env = process.env) {
  return env.OC_ANTIGRAVITY_CLI_BIN?.trim() || undefined
}

/** Grok trims the path; ZCode intentionally propagates the raw nonempty value. */
export function grokChildHome(fallback: string | undefined, env: Env = process.env): Record<string, string> {
  const home = env.OPENCLAUDE_HOME?.trim() || fallback
  return home ? { OPENCLAUDE_HOME: home } : {}
}

export function zcodeChildHome(env: Env = process.env): Record<string, string> {
  const home = env.OPENCLAUDE_HOME
  return home ? { OPENCLAUDE_HOME: home } : {}
}

export function allowZcodeTestHook(env: Env = process.env) {
  return env.OC_ZCODE_TEST_ALLOW_UNTRUSTED_HOOK === '1'
}

export function zcodeHookNode(env: Env = process.env): string {
  return (allowZcodeTestHook(env) && env.OC_ZCODE_TEST_NODE_BIN?.trim()) || '/usr/local/bin/node'
}

export function antigravityStickyHomeSettings(env: Env = process.env) {
  return {
    OC_ANTIGRAVITY_STICKY_LAUNCH_HOME: env.OC_ANTIGRAVITY_STICKY_LAUNCH_HOME,
  }
}

export function antigravityPromptSettings(env: Env = process.env) {
  return {
    OC_ANTIGRAVITY_DEDUP_CONTEXT: env.OC_ANTIGRAVITY_DEDUP_CONTEXT,
  }
}

export function codexRouteSettings(env: Env = process.env) {
  return {
    OC_CODEX_MODEL_PROVIDER: env.OC_CODEX_MODEL_PROVIDER,
    OC_CODEX_BASE_URL: env.OC_CODEX_BASE_URL,
    OC_CODEX_PROVIDER_NAME: env.OC_CODEX_PROVIDER_NAME,
    OC_CODEX_WIRE_API: env.OC_CODEX_WIRE_API,
  }
}

export function windowsGitBashSettings(env: Env = process.env) {
  return {
    CLAUDE_CODE_GIT_BASH_PATH: env.CLAUDE_CODE_GIT_BASH_PATH,
    ProgramFiles: env.ProgramFiles,
    'ProgramFiles(x86)': env['ProgramFiles(x86)'],
    LOCALAPPDATA: env.LOCALAPPDATA,
    USERPROFILE: env.USERPROFILE,
    PATH: env.PATH,
    Path: env.Path,
  }
}

export function ccbEgressSettings(env: Env = process.env) {
  return {
    ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
  }
}

export function claudeCodeLaunchSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_CLAUDE_CODE_PATH: env.OPENCLAUDE_CLAUDE_CODE_PATH,
    OPENCLAUDE_CLAUDE_CODE_ENTRY: env.OPENCLAUDE_CLAUDE_CODE_ENTRY,
    OPENCLAUDE_CLAUDE_CODE_RUNTIME: env.OPENCLAUDE_CLAUDE_CODE_RUNTIME,
  }
}

export function ccbHarnessSettings(env: Env = process.env) {
  return {
    OC_CCB_OFFICIAL_CC: env.OC_CCB_OFFICIAL_CC,
  }
}

export function claudeTranscriptSettings(env: Env = process.env) {
  return {
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
  }
}

export function transcriptProbeSettings(env: Env = process.env) {
  return {
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: env.CODEX_HOME,
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
  }
}

export function trajectoryVerificationSettings(env: Env = process.env) {
  return {
    OC_ANTIGRAVITY_EXTRA_CLI_SHA256: env.OC_ANTIGRAVITY_EXTRA_CLI_SHA256,
  }
}

export function researchCliSettings(env: Env = process.env) {
  return {
    OC_RESEARCH_WORKSPACE: env.OC_RESEARCH_WORKSPACE,
    OC_RESEARCH_PROJECT: env.OC_RESEARCH_PROJECT,
  }
}

export function figureTurnSettings(env: Env = process.env) {
  return {
    OC_FIGCHECK_TURN_ID: env.OC_FIGCHECK_TURN_ID,
    CLAUDE_CODE_EXTRA_METADATA: env.CLAUDE_CODE_EXTRA_METADATA,
  }
}

export function toolCatalogSettings(env: Env = process.env) {
  return {
    HOME: env.HOME,
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
  }
}

export function playwrightPackageSetting(env: Env = process.env) {
  return env.OPENCLAUDE_PLAYWRIGHT_MCP_PACKAGE_JSON
}

export function claudeProjectsDirectory(env: Env = process.env) {
  const dir = env.CLAUDE_CONFIG_DIR
  return dir ? join(dir, 'projects') : undefined
}

export function stickyLaunchMode(raw: string | undefined): 'on' | 'off' {
  const normalized = raw?.trim().toLowerCase()
  return normalized === 'off' || normalized === '0' || normalized === 'false' ? 'off' : 'on'
}

export function windowsGitInstallations(env: Env) {
  const roots: string[] = []
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (base?.trim()) roots.push(join(base.trim(), 'Git'))
  }
  const local = env.LOCALAPPDATA?.trim()
  if (local) roots.push(join(local, 'Programs', 'Git'))
  const profile = env.USERPROFILE?.trim()
  if (profile) roots.push(join(profile, 'scoop', 'apps', 'git', 'current'))
  return roots
}

/** Used only to form RPC argv. Auth fingerprint and subprocess inheritance have separate inputs. */
export function codexTransportSettings(env: Env = process.env) {
  return {
    ...codexRouteSettings(env),
    OC_CODEX_REASONING_SUMMARY: env.OC_CODEX_REASONING_SUMMARY,
    OC_CODEX_NATIVE_MULTI_AGENT: env.OC_CODEX_NATIVE_MULTI_AGENT,
  }
}

export function playwrightPackageCandidates() {
  return [
    '/usr/lib/node_modules/@playwright/mcp/package.json',
    '/usr/local/lib/node_modules/@playwright/mcp/package.json',
  ]
}

const ZCODE_HOTCFG_WRAPPER_BIN = '/run/oc/platform/current/bin/oc-zcode'
const ZCODE_IMAGE_WRAPPER_BIN = '/usr/local/bin/oc-zcode'
const ZCODE_IMAGE_BIN = '/opt/zcode-cli/versions/0.18.4/zcode.cjs'
/** Previous image's CLI: a container keeps its image until recycled while this code arrives first. */
const ZCODE_PREVIOUS_IMAGE_BIN = '/opt/zcode-cli/versions/0.18.3/zcode.cjs'

export const zcodePaths = {
  hotWrapper: ZCODE_HOTCFG_WRAPPER_BIN,
  imageWrapper: ZCODE_IMAGE_WRAPPER_BIN,
  candidates: [ZCODE_IMAGE_WRAPPER_BIN, ZCODE_IMAGE_BIN, ZCODE_PREVIOUS_IMAGE_BIN],
  override(wrapper = process.env.OC_ZCODE_WRAPPER_BIN, cli = zcodeCliBin()) {
    return wrapper?.trim() || cli?.trim() || undefined
  },
} as const
