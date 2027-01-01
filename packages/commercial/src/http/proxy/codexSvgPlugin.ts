// Exact, read-only adapter for the public OpenAI SVG & 3D Design release.
// Never proxy arbitrary catalog URLs, display assets, signed archives or account state.
import type { IncomingMessage } from 'node:http'
import { projectBoundCodexHeaders } from '../../codex-auth/projectBoundHeaders.js'
import { timingSafeBufEqual } from '../../crypto/digest.js'
import { zeroBuffer } from '../../crypto/keys.js'
import { isCodexAccountProvider } from '../../providers/accountCapabilities.js'
import type { CodexRelayBindingRow, CodexRelayDeps } from '../internalCodexRelay.js'
import { CODEX_EXTERNAL_DEFAULT_ORIGINATOR, CODEX_EXTERNAL_DEFAULT_USER_AGENT, CODEX_UPSTREAM_AUTH_HEADER } from './upstreamCodexHeaders.js'
import { CODEX_OFFICIAL_UPSTREAM_BASE_URL, readBoundedResponseBody } from './upstreamCodexImage.js'

const PLUGIN_ID = 'Plugin_13c5903473e081919917a1070fad1dd1'
const SUFFIX = '/ps/plugins/' + PLUGIN_ID
const OFFICIAL_URL = new URL('/backend-api' + SUFFIX, CODEX_OFFICIAL_UPSTREAM_BASE_URL).href
// Fixed server-side lookup only. Never forward a client inventory query or a cursor.
const INSTALLED_URL = new URL('/backend-api/ps/plugins/installed?scope=GLOBAL&limit=200&includeDisplayAssets=false',
  CODEX_OFFICIAL_UPSTREAM_BASE_URL).href
const SKILL = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/

export function svgPluginRead(req: IncomingMessage, base: string) {
  // Match the raw request target, *before* URL parsing or percent decoding.
  if (req.method !== 'GET' || req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] ?? '0') !== '0') return
  const url = req.url ?? ''
  const prefix = base + SUFFIX
  if (url === prefix) return { skill: null }
  if (!url.startsWith(prefix + '/skills/')) return
  const skill = url.slice((prefix + '/skills/').length)
  if (SKILL.test(skill)) return { skill }
}

// All public failures stay identical. Only fixed local labels (never the
// exception, request, body, account, skill name or upstream headers) reach logs.
type Failure =
  | 'binding' | 'auth_missing' | 'dispatcher' | 'bound_token' | 'auth_mismatch' | 'workspace'
  | 'metadata_http' | 'skill_http' | 'content_type' | 'body' | 'schema' | 'unsafe_text'
  | 'identity' | 'availability' | 'install_policy' | 'auth_policy' | 'interstitial' | 'visibility'
  | 'inventory_http' | 'inventory_incomplete' | 'install_disabled' | 'skill_disabled' | 'skill_size'
  | 'display_name' | 'publisher' | 'plugin_name' | 'dependencies' | 'skill_list'
  | 'skill_name' | 'skill_unlisted' | 'skill_identity' | 'skill_empty' | 'sensitive'
class SvgReadIssue extends Error {
  constructor(readonly reason: Failure, readonly status?: number) { super('Official SVG guide unavailable') }
}

export function svgFailureFields(err: unknown, signal: AbortSignal) {
  if (signal.aborted) return { reason: 'aborted' }
  if (!(err instanceof SvgReadIssue)) return { reason: 'transport' }
  const status = err.status
  return { reason: err.reason, ...(status && Number.isInteger(status) && status >= 100 && status <= 599
    ? { upstreamStatus: status } : {}) }
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SvgReadIssue('schema')
  return input as Record<string, unknown>
}

function safeText(value: unknown, size: number) {
  if (typeof value !== 'string' || value.length > size || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) ||
      /(?:https?:\/\/[^\s<>]*[?@]|\bbearer\s+\S+|(?:session|access|refresh)[_-]?token\s*[:=]|\beyJ[\w-]+\.[\w-]+\.)/i.test(value)) {
    throw new SvgReadIssue('unsafe_text')
  }
  return value
}

function checkPolicy(item: Record<string, unknown>) {
  if (item.id !== PLUGIN_ID || item.scope !== 'GLOBAL') throw new SvgReadIssue('identity')
  if ((item.status !== 'ENABLED' && item.status !== 'AVAILABLE') || item.disabled_reason != null ||
      (item.enabled ?? true) !== true) throw new SvgReadIssue('availability')
  if (item.installation_policy !== 'AVAILABLE' && item.installation_policy !== 'INSTALLED_BY_DEFAULT') {
    throw new SvgReadIssue('install_policy')
  }
  // Codex 0.180 plugin/read and plugin/skill/read are catalog reads, not
  // plugin/install or connector use. Preserve the declared timing verbatim.
  if (item.authentication_policy !== 'ON_USE' && item.authentication_policy !== 'ON_INSTALL') {
    throw new SvgReadIssue('auth_policy')
  }
  if ((item.must_show_installation_interstitial ?? false) !== false) throw new SvgReadIssue('interstitial')
  if (item.discoverability != null && item.discoverability !== 'LISTED') throw new SvgReadIssue('visibility')
}

function requireReadableSkill(skill: Record<string, unknown>) {
  if ((skill.enabled ?? true) !== true || skill.disabled_reason != null ||
      (skill.status != null && skill.status !== 'ENABLED' && skill.status !== 'AVAILABLE')) {
    throw new SvgReadIssue('skill_disabled')
  }
}

function projectDetail(raw: unknown) {
  const item = record(raw)
  checkPolicy(item)
  const release = record(item.release)
  const info = record(release.interface)
  if (release.display_name !== 'SVG & 3D Design') throw new SvgReadIssue('display_name')
  if (info.developer_name !== 'OpenAI') throw new SvgReadIssue('publisher')
  if (typeof item.name !== 'string' || !SKILL.test(item.name)) throw new SvgReadIssue('plugin_name')
  if (!Array.isArray(release.skills) || !release.skills.length || release.skills.length > 48) {
    throw new SvgReadIssue('skill_list')
  }
  if (['app_manifest', 'app_ids', 'app_templates', 'unavailable_app_templates', 'mcp_servers', 'scheduled_tasks', 'hooks']
    .some(key => release[key] != null && (!Array.isArray(release[key]) || release[key].length))) {
    throw new SvgReadIssue('dependencies')
  }
  const names = new Set<string>()
  const skills = release.skills.map((value: unknown) => {
    const skill = record(value)
    requireReadableSkill(skill)
    if (typeof skill.name !== 'string' || !SKILL.test(skill.name) || names.has(skill.name)) throw new SvgReadIssue('skill_name')
    names.add(skill.name)
    return { name: skill.name, description: safeText(skill.description, 4096) }
  })
  return {
    id: item.id, name: item.name, scope: item.scope, status: item.status,
    installation_policy: item.installation_policy, authentication_policy: item.authentication_policy,
    release: {
      display_name: release.display_name,
      // RemotePluginReleaseResponse.version is optional in Codex 0.180.
      ...(release.version == null ? {} : { version: safeText(release.version, 96) }),
      description: safeText(release.description, 8192), skills,
      interface: { developer_name: info.developer_name, capabilities: [] },
    },
  }
}

// The generic /installed stub deliberately exposes no account data. It is NOT
// evidence of an uninstalled plugin. Check opt-outs under the same binding on
// both reads and disclose only the remaining public skill descriptors.
function respectOptOuts(detail: ReturnType<typeof projectDetail>, raw: unknown) {
  const page = record(raw)
  const pagination = record(page.pagination)
  if (!Array.isArray(page.plugins) || page.plugins.length > 200 || pagination.next_page_token !== null) {
    throw new SvgReadIssue('inventory_incomplete')
  }
  let matched = false
  for (const entry of page.plugins) {
    const item = record(entry)
    if (typeof item.id !== 'string' || !item.id) throw new SvgReadIssue('inventory_incomplete')
    if (item.id !== PLUGIN_ID) continue
    if (matched || item.name !== detail.name) throw new SvgReadIssue('inventory_incomplete')
    matched = true
    if (item.enabled !== true) throw new SvgReadIssue('install_disabled')
    checkPolicy(item)
    const disabled = item.disabled_skill_names === undefined ? [] : item.disabled_skill_names
    if (!Array.isArray(disabled) || disabled.some(v => typeof v !== 'string' || !SKILL.test(v))) {
      throw new SvgReadIssue('inventory_incomplete')
    }
    detail.release.skills = detail.release.skills.filter(s => !disabled.includes(s.name))
    if (!detail.release.skills.length) throw new SvgReadIssue('skill_disabled')
  }
}

type Readers = Required<Pick<CodexRelayDeps, 'readBoundAccountAccessToken' | 'resolveDispatcher' | 'fetchImpl'>>

// Called only after the normal container identity and active binding checks.
// A failed metadata lookup must never trigger a model retry, auth handoff or pool mutation.
export async function readSvgPlugin(req: IncomingMessage, binding: CodexRelayBindingRow,
  skill: string | null, deps: Readers, signal: AbortSignal): Promise<string> {
  const id = binding.codexAccountId
  const auth = req.headers[CODEX_UPSTREAM_AUTH_HEADER]
  if (binding.userId !== 3n || !id || !isCodexAccountProvider(binding.provider) || binding.accountStatus !== 'active') {
    throw new SvgReadIssue('binding')
  }
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) throw new SvgReadIssue('auth_missing')
  const egress = await deps.resolveDispatcher(id)
  if (!egress.dispatcher || egress.accountId !== id) throw new SvgReadIssue('dispatcher')
  const headers = new Headers({
    accept: 'application/json', 'accept-encoding': 'identity',
    'user-agent': CODEX_EXTERNAL_DEFAULT_USER_AGENT, originator: CODEX_EXTERNAL_DEFAULT_ORIGINATOR,
  })
  const token = await deps.readBoundAccountAccessToken(id)
  if (!token) throw new SvgReadIssue('bound_token')
  const presented = Buffer.from(auth.slice(7))
  try {
    if (!token.length || !timingSafeBufEqual(token, presented) ||
        !projectBoundCodexHeaders(headers, token)) throw new SvgReadIssue('auth_mismatch')
  } finally {
    zeroBuffer(presented)
    zeroBuffer(token)
  }
  const workspace = headers.get('chatgpt-account-id')
  if (req.headers['chatgpt-account-id'] !== undefined && req.headers['chatgpt-account-id'] !== workspace) throw new SvgReadIssue('workspace')
  const read = async (url: string): Promise<unknown> => {
    const init = { dispatcher: egress.dispatcher, method: 'GET', signal, headers, redirect: 'error' as const }
    const response = await deps.fetchImpl(url, init)
    if (response.status !== 200 || response.redirected ||
        !/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel()
      if (response.status === 200 && !response.redirected) throw new SvgReadIssue('content_type')
      const reason = url === INSTALLED_URL ? 'inventory_http' : url === OFFICIAL_URL ? 'metadata_http' : 'skill_http'
      throw new SvgReadIssue(reason, response.status)
    }
    try {
      const body = await readBoundedResponseBody(response, 512 * 1024)
      return JSON.parse(body.toString('utf8'))
    } catch {
      throw new SvgReadIssue('body')
    }
  }
  const detail = projectDetail(await read(OFFICIAL_URL))
  if (skill !== null && !detail.release.skills.some(s => s.name === skill)) throw new SvgReadIssue('skill_unlisted')
  respectOptOuts(detail, await read(INSTALLED_URL))
  let output: string
  if (skill === null) {
    output = JSON.stringify(detail)
  } else {
    // No cached permissions: verify the live manifest under the same account for each skill.
    if (!detail.release.skills.some(s => s.name === skill)) throw new SvgReadIssue('skill_disabled')
    const data = record(await read(OFFICIAL_URL + '/skills/' + skill))
    if (data.plugin_id !== PLUGIN_ID || data.name !== skill) throw new SvgReadIssue('skill_identity')
    requireReadableSkill(data)
    const contents = safeText(data.skill_md_contents, 256 * 1024)
    if (!contents.trim()) throw new SvgReadIssue('skill_empty')
    if (Buffer.byteLength(contents) > 64 * 1024) throw new SvgReadIssue('skill_size')
    output = JSON.stringify({ plugin_id: data.plugin_id, name: data.name, skill_md_contents: contents })
  }
  if (output.includes(auth.slice(7)) || (workspace && workspace.length >= 8 && output.includes(workspace))) throw new SvgReadIssue('sensitive')
  return output
}
