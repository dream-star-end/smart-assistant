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

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid response')
  return input as Record<string, unknown>
}

function safeText(value: unknown, size: number) {
  if (typeof value !== 'string' || value.length > size || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) ||
      /(?:https?:\/\/[^\s<>]*[?@]|\bbearer\s+\S+|(?:session|access|refresh)[_-]?token\s*[:=]|\beyJ[\w-]+\.[\w-]+\.)/i.test(value)) {
    throw new Error('Unsafe content')
  }
  return value
}

function projectDetail(raw: unknown) {
  const item = record(raw)
  const release = record(item.release)
  const info = record(release.interface)
  if (item.id !== PLUGIN_ID || item.scope !== 'GLOBAL' ||
      (item.status !== 'ENABLED' && item.status !== 'AVAILABLE') ||
      (item.installation_policy !== 'AVAILABLE' && item.installation_policy !== 'INSTALLED_BY_DEFAULT') ||
      item.authentication_policy !== 'ON_USE' || item.disabled_reason != null ||
      (item.must_show_installation_interstitial ?? false) !== false ||
      (item.enabled ?? true) !== true || item.discoverability != null ||
      release.display_name !== 'SVG & 3D Design' || info.developer_name !== 'OpenAI' ||
      typeof item.name !== 'string' || !SKILL.test(item.name) ||
      !Array.isArray(release.skills) || !release.skills.length || release.skills.length > 48 ||
      ['app_manifest', 'app_ids', 'app_templates', 'unavailable_app_templates', 'mcp_servers', 'scheduled_tasks', 'hooks']
        .some(key => release[key] != null && (!Array.isArray(release[key]) || release[key].length))) {
    throw new Error('Unavailable release')
  }
  const names = new Set<string>()
  const skills = release.skills.map((value: unknown) => {
    const skill = record(value)
    if (typeof skill.name !== 'string' || !SKILL.test(skill.name) || names.has(skill.name) ||
        (skill.enabled ?? true) !== true) throw new Error('Invalid skill')
    names.add(skill.name)
    return { name: skill.name, description: safeText(skill.description, 4096) }
  })
  return {
    id: item.id, name: item.name, scope: item.scope, status: item.status,
    installation_policy: item.installation_policy, authentication_policy: item.authentication_policy,
    release: {
      display_name: release.display_name, version: safeText(release.version, 96),
      description: safeText(release.description, 8192), skills,
      interface: { developer_name: info.developer_name, capabilities: [] },
    },
  }
}

type Readers = Required<Pick<CodexRelayDeps, 'readBoundAccountAccessToken' | 'resolveDispatcher' | 'fetchImpl'>>

// Called only after the normal container identity and active binding checks.
// A failed metadata lookup must never trigger a model retry, auth handoff or pool mutation.
export async function readSvgPlugin(req: IncomingMessage, binding: CodexRelayBindingRow,
  skill: string | null, deps: Readers, signal: AbortSignal): Promise<string | null> {
  const id = binding.codexAccountId
  const auth = req.headers[CODEX_UPSTREAM_AUTH_HEADER]
  if (binding.userId !== 3n || !id || binding.provider !== 'codex' || binding.accountStatus !== 'active' ||
      typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null
  const egress = await deps.resolveDispatcher(id)
  if (!egress.dispatcher || egress.accountId !== id) return null
  const headers = new Headers({
    accept: 'application/json', 'accept-encoding': 'identity',
    'user-agent': CODEX_EXTERNAL_DEFAULT_USER_AGENT, originator: CODEX_EXTERNAL_DEFAULT_ORIGINATOR,
  })
  const token = await deps.readBoundAccountAccessToken(id)
  if (!token) return null
  const presented = Buffer.from(auth.slice(7))
  try {
    if (!token.length || token.length !== presented.length || !timingSafeEqual(token, presented) ||
        !projectReplacement(headers, token)) return null
  } finally {
    zeroBuffer(presented)
    zeroBuffer(token)
  }
  const workspace = headers.get('chatgpt-account-id')
  if (req.headers['chatgpt-account-id'] !== undefined && req.headers['chatgpt-account-id'] !== workspace) return null
  const read = async (url: string): Promise<unknown> => {
    const init = { dispatcher: egress.dispatcher, method: 'GET', signal, headers, redirect: 'error' as const }
    const response = await deps.fetchImpl(url, init)
    if (response.status !== 200 || response.redirected ||
        !/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel()
      throw new Error('Not available')
    }
    const body = await readBoundedResponseBody(response, 512 * 1024)
    return JSON.parse(body.toString('utf8'))
  }
  const detail = projectDetail(await read(OFFICIAL_URL))
  let output: string
  if (skill === null) {
    output = JSON.stringify(detail)
  } else {
    // No cached permissions: verify the live manifest under the same account for each skill.
    if (!detail.release.skills.some(s => s.name === skill)) return null
    const data = record(await read(OFFICIAL_URL + '/skills/' + skill))
    if (data.plugin_id !== PLUGIN_ID || data.name !== skill) return null
    const contents = safeText(data.skill_md_contents, 256 * 1024)
    if (!contents.trim()) return null
    output = JSON.stringify({ plugin_id: data.plugin_id, name: data.name, skill_md_contents: contents })
  }
  if (output.includes(auth.slice(7)) || (workspace && workspace.length >= 8 && output.includes(workspace))) return null
  return output
}
