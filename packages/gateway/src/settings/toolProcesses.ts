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

/** Shutdown budgets are nonnegative and zero is meaningful (do not wait). */
export function processShutdownTimeout(name: string, fallback: number, env: Env = process.env) {
  const raw = Number(env[name])
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback
}

/** Inheritance for each launch target remains intentionally distinct. */
export function piChildSettings(projection: { launchAgentDir: string; sessionDir: string }, env: Env = process.env): Env {
  return {
    ...env,
    PI_CODING_AGENT_DIR: projection.launchAgentDir,
    PI_CODING_AGENT_SESSION_DIR: projection.sessionDir,
  }
}

export function gitCloneChildSettings(askpass: string, env: Env = process.env): Env {
  return {
    ...env,
    GIT_ASKPASS: askpass,
    GIT_TERMINAL_PROMPT: '0',
    // Do not consult an interactive system credential helper or an invalid HOME.
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: '/home/agent',
  }
}

export function webBrowserChildSettings(home: string, env: Env = process.env): Env {
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
  }
}

export function liveBrowserHome(env: Env = process.env) {
  return env.OPENCLAUDE_HOME ?? '/home/agent/.openclaude'
}

export function liveBrowserChildSettings(agentId: string, env: Env = process.env): Env {
  return {
    ...env,
    OPENCLAUDE_AGENT_ID: agentId,
    OC_AGENT_ID: agentId,
    OPENCLAUDE_LIVE_BROWSER_INTERNAL: '1',
  }
}

/** Env keys scrubbed from the codex subprocess environment.
 *  Rationale: codex CLI uses ChatGPT oauth from ~/.codex/auth.json — it has
 *  no need for Anthropic / CCB / gateway auth tokens, and passing them
 *  through would silently leak secrets to a different provider's process.
 *  Matched as exact keys OR as prefixes (for the _TOKEN/_KEY families).
 *
 *  安全红线:这条 scrub 与 promptSlots 的 `provider !== 'codex-native'`
 *  literature gate 成对 —— 一个断凭证 env,一个断"会用但调不通"的提示注入。
 *  任何一侧松动都要过安全评审。 */
const ENV_SCRUB_KEYS = new Set<string>([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'OPENCLAUDE_GATEWAY_TOKEN',
  'OPENCLAUDE_ACCESS_TOKEN',
  'GATEWAY_AUTH_TOKEN',
  'MINIMAX_API_KEY',
  'DEEPSEEK_API_KEY',
  'EMBEDDING_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'SKILL_EMBEDDING_API_KEY',
  'DASHSCOPE_API_KEY',
])
const ENV_SCRUB_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_', 'OPENCLAUDE_']

/** Proxy env keys scrubbed from the codex subprocess(v5 telemetry-block nit1,
 *  A 网络面 fail-closed 的前提)。
 *
 *  容器把 HTTP(S)_PROXY 指向内部 Anthropic egress 代理(supervisor.ts 注入
 *  HTTP_PROXY/HTTPS_PROXY=172.31.0.1:18892)。codex reqwest 若继承,它对
 *  chatgpt.com / ab.chatgpt.com 的遥测直连会先 CONNECT 到内部代理 —— 于是
 *  host 侧网络层 A(按 dst IP 匹配 chatgpt 网段)看到的 TCP dst 是代理 IP
 *  而非 chatgpt,规则不命中 → 不 fail-closed → 遥测经代理外泄破坏账号 IP 纯净。
 *  剥掉全大小写变体后,codex 的唯一合法出口 = 容器 loopback relay(127.0.0.1
 *  直连),其余对外遥测走直连 → 落进网络层 A 的 dst 匹配 → REJECT。 */
const ENV_SCRUB_PROXY_KEYS = new Set<string>([
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
])

/** codex 子进程强制 NO_PROXY:loopback + v5 网关。正向声明直连,不能只靠
 *  scrub —— 即便某代理键漏网/被下游重设,loopback relay(数据面)与网关仍直连,
 *  绝不被代理劫走。172.31.0.1 = v5 桥网关(与本封堵方案同为 v5-image 作用域)。 */
const CODEX_FORCED_NO_PROXY = '127.0.0.1,localhost,172.31.0.1'

/**
 * Build the env passed to a codex subprocess. Shared scrubbing rules for any
 * codex CLI spawn shape (`codex app-server` today) — codex's own CLI must not
 * see OpenClaude/Anthropic credentials, nor inherit the container-wide egress
 * proxy(遥测直连必须走直连,才能被 host 网络层 A 按 dst 匹配封堵)。
 */
export function buildCodexEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (ENV_SCRUB_KEYS.has(k)) continue
    if (ENV_SCRUB_PROXY_KEYS.has(k)) continue
    if (ENV_SCRUB_PREFIXES.some((p) => k.startsWith(p))) continue
    out[k] = v
  }
  // nit1:正向覆盖 NO_PROXY(大小写两变体,reqwest/undici 各认不同大小写)。
  out.NO_PROXY = CODEX_FORCED_NO_PROXY
  out.no_proxy = CODEX_FORCED_NO_PROXY
  return out
}

const CCB_TRANSPORT_INTERNAL_KEYS = [
  'OPENCLAUDE_CCB_HTTPS_PROXY',
  'OPENCLAUDE_CCB_NO_PROXY',
  'OPENCLAUDE_CCB_TZ',
] as const

function assertCredentialFreeHttpProxy(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('OPENCLAUDE_CCB_HTTPS_PROXY must be a valid URL')
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    !parsed.hostname ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('OPENCLAUDE_CCB_HTTPS_PROXY must be a credential-free http(s) origin')
  }
  return parsed.toString().replace(/\/$/, '')
}

/**
 * Build the inherited CCB environment while keeping platform-only transport
 * controls out of the child. When enabled, the same HTTPS proxy is written in
 * both cases, legacy HTTP/ALL proxy variables are removed, and the current
 * internal ANTHROPIC_BASE_URL host must be explicitly present in NO_PROXY.
 */
export function buildCcbSpawnProcessEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source }
  for (const key of CCB_TRANSPORT_INTERNAL_KEYS) delete env[key]

  const proxyRaw = source.OPENCLAUDE_CCB_HTTPS_PROXY?.trim()
  const noProxyRaw = source.OPENCLAUDE_CCB_NO_PROXY?.trim()
  if (proxyRaw) {
    const proxy = assertCredentialFreeHttpProxy(proxyRaw)
    if (!noProxyRaw) {
      throw new Error('OPENCLAUDE_CCB_NO_PROXY is required with OPENCLAUDE_CCB_HTTPS_PROXY')
    }
    const noProxyHosts = new Set(
      noProxyRaw
        .split(',')
        .map((part) => part.trim().replace(/^\[|\]$/g, ''))
        .filter(Boolean),
    )
    const anthropicBase = source.ANTHROPIC_BASE_URL?.trim()
    if (anthropicBase) {
      let internalHost: string
      try {
        internalHost = new URL(anthropicBase).hostname
      } catch {
        throw new Error('ANTHROPIC_BASE_URL must be valid when CCB HTTPS proxying is enabled')
      }
      if (!noProxyHosts.has(internalHost)) {
        throw new Error('OPENCLAUDE_CCB_NO_PROXY must include the ANTHROPIC_BASE_URL host')
      }
    }
    // biome-ignore lint/performance/noDelete: moved verbatim from subprocessRunner.ts (OCV5-478)
    delete env.HTTP_PROXY
    // biome-ignore lint/performance/noDelete: moved verbatim from subprocessRunner.ts (OCV5-478)
    delete env.http_proxy
    // biome-ignore lint/performance/noDelete: moved verbatim from subprocessRunner.ts (OCV5-478)
    delete env.ALL_PROXY
    // biome-ignore lint/performance/noDelete: moved verbatim from subprocessRunner.ts (OCV5-478)
    delete env.all_proxy
    env.HTTPS_PROXY = proxy
    env.https_proxy = proxy
    env.NO_PROXY = noProxyRaw
    env.no_proxy = noProxyRaw
  }

  return env
}

/** Only the local desktop bridge may restore its identity after provider overlays. */
export function ccbDesktopHostPin(env: Env = process.env) {
  const token = env.ANTHROPIC_AUTH_TOKEN
  return typeof token === 'string' && /^oc-lah\.[0-9a-f]{64}$/i.test(token)
    ? { token, origin: env.ANTHROPIC_BASE_URL } : undefined
}

/** Local compatibility entry only. RemoteToolHost strips NODE_OPTIONS for
 * injected sources as well. Never use this in place of lane/standby filtering. */
export function localToolHostInheritance(source: Env = process.env): Env {
  const { NODE_OPTIONS: _preloads, ...inherited } = source
  return inherited
}
