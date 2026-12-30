// Exact, read-only adapter for the public OpenAI SVG & 3D Design release.
// Never proxy arbitrary catalog URLs, display assets, signed archives or account state.
import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { zeroBuffer } from '../../crypto/keys.js'
import { projectReplacement } from '../../middleware/codexRelayHandoff.js'
import type { CodexRelayBindingRow, CodexRelayDeps } from '../internalCodexRelay.js'
import { CODEX_EXTERNAL_DEFAULT_ORIGINATOR, CODEX_EXTERNAL_DEFAULT_USER_AGENT, CODEX_UPSTREAM_AUTH_HEADER } from './upstreamCodexHeaders.js'
import { CODEX_OFFICIAL_UPSTREAM_BASE_URL, readBoundedResponseBody } from './upstreamCodexImage.js'

const PLUGIN_ID = 'Plugin_13c5903473e081919917a1070fad1dd1'
const SUFFIX = '/ps/plugins/' + PLUGIN_ID
const OFFICIAL_URL = new URL('/backend-api' + SUFFIX, CODEX_OFFICIAL_UPSTREAM_BASE_URL).href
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

function projectDetail(raw: unknown) {
  const item = record(raw)
  const release = record(item.release)
  const info = record(release.interface)
  if (item.id !== PLUGIN_ID || item.scope !== 'GLOBAL') throw new SvgReadIssue('identity')
  if ((item.status !== 'ENABLED' && item.status !== 'AVAILABLE') || item.disabled_reason != null ||
      (item.enabled ?? true) !== true) throw new SvgReadIssue('availability')
  if (item.installation_policy !== 'AVAILABLE' && item.installation_policy !== 'INSTALLED_BY_DEFAULT') {
    throw new SvgReadIssue('install_policy')
  }
  if (item.authentication_policy !== 'ON_USE') throw new SvgReadIssue('auth_policy')
  if ((item.must_show_installation_interstitial ?? false) !== false) throw new SvgReadIssue('interstitial')
  if (item.discoverability != null) throw new SvgReadIssue('visibility')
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
    if (typeof skill.name !== 'string' || !SKILL.test(skill.name) || names.has(skill.name) ||
        (skill.enabled ?? true) !== true) throw new SvgReadIssue('skill_name')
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

type Readers = Required<Pick<CodexRelayDeps, 'readBoundAccountAccessToken' | 'resolveDispatcher' | 'fetchImpl'>>

// Called only after the normal container identity and active binding checks.
// A failed metadata lookup must never trigger a model retry, auth handoff or pool mutation.
export async function readSvgPlugin(req: IncomingMessage, binding: CodexRelayBindingRow,
  skill: string | null, deps: Readers, signal: AbortSignal): Promise<string> {
  const id = binding.codexAccountId
  const auth = req.headers[CODEX_UPSTREAM_AUTH_HEADER]
  if (binding.userId !== 3n || !id || binding.provider !== 'codex' || binding.accountStatus !== 'active') {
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
    if (!token.length || token.length !== presented.length || !timingSafeEqual(token, presented) ||
        !projectReplacement(headers, token)) throw new SvgReadIssue('auth_mismatch')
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
      throw new SvgReadIssue(url === OFFICIAL_URL ? 'metadata_http' : 'skill_http', response.status)
    }
    try {
      const body = await readBoundedResponseBody(response, 512 * 1024)
      return JSON.parse(body.toString('utf8'))
    } catch {
      throw new SvgReadIssue('body')
    }
  }
  const detail = projectDetail(await read(OFFICIAL_URL))
  let output: string
  if (skill === null) {
    output = JSON.stringify(detail)
  } else {
    // No cached permissions: verify the live manifest under the same account for each skill.
    if (!detail.release.skills.some(s => s.name === skill)) throw new SvgReadIssue('skill_unlisted')
    const data = record(await read(OFFICIAL_URL + '/skills/' + skill))
    if (data.plugin_id !== PLUGIN_ID || data.name !== skill) throw new SvgReadIssue('skill_identity')
    const contents = safeText(data.skill_md_contents, 256 * 1024)
    if (!contents.trim()) throw new SvgReadIssue('skill_empty')
    output = JSON.stringify({ plugin_id: data.plugin_id, name: data.name, skill_md_contents: contents })
  }
  if (output.includes(auth.slice(7)) || (workspace && workspace.length >= 8 && output.includes(workspace))) throw new SvgReadIssue('sensitive')
  return output
}
