import { realpath } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { createLimitRegistry } from '@openclaude/kernel'
import { ASSISTANT_SESSIONS_INTERNAL_PATH, isCanonicalSessionId } from '@openclaude/protocol'
import { isPersonalMemoryRuntime, isSupportedMediaMime, paths } from '@openclaude/storage'
import { managedPendingOwner } from './ocDreamScopeClient.js'
import { masterChannelEndpoint } from './settings/containerRuntime.js'
import { postMasterJson } from './transport/masterRpc.js'

const limits = createLimitRegistry()
const check = 'gateway.memory_media.proof_ms'
limits.register({
  id: check,
  domain: 'gateway.memory_media',
  tier: 'L1_protocol',
  unit: 'ms',
  owner: 'gateway',
  value: 5000,
  onHit: 'fail_loud',
  rationale:
    'Deadline for one authoritative source check, independent of the actual media analysis',
})

export interface MediaSource {
  id: string
  sessionId: string | null
  messageId: string | null
  source: 'upload' | 'output' | 'project'
  name: string
  path: string
  mime: string
  digest: string
  at: number
  topic: string
  pinned: boolean
  chat: string | null
  projectName?: string
  locator: string
  versionKey: string
  latest: boolean
}
export type MediaBinding = {
  owner: string
  agent: string
  peer: string
  board: string | null
  chat: string | null
}
export type Catalog = MediaBinding | { owner: string; agent: 'main'; manage: true }
const sha = /^[a-f0-9]{64}$/u

/** A source and an object are different identities. A writable local index,
 * attachment caption or model-supplied path can never grant access. */
export function mediaSource(value: unknown, scope: Catalog) {
  if (!value || typeof value !== 'object') return
  const s = value as MediaSource
  if (
    !sha.test(s.id) ||
    !sha.test(s.digest) ||
    typeof s.locator !== 'string' ||
    !s.locator ||
    typeof s.path !== 'string' ||
    dirname(s.path) !== paths.uploadsDir ||
    !/^[a-f0-9]{64}\.[a-zA-Z0-9]{1,12}$/u.test(basename(s.path)) ||
    !basename(s.path).startsWith(`${s.digest}.`) ||
    !['upload', 'output', 'project'].includes(s.source) ||
    (s.sessionId !== null && !isCanonicalSessionId(s.sessionId)) ||
    (s.chat !== null && typeof s.chat !== 'string') ||
    ('chat' in scope && s.chat !== scope.chat) ||
    typeof s.topic !== 'string' ||
    typeof s.name !== 'string' ||
    typeof s.mime !== 'string' ||
    !isSupportedMediaMime(s.mime) ||
    !Number.isSafeInteger(s.at) ||
    typeof s.versionKey !== 'string' ||
    typeof s.latest !== 'boolean' ||
    typeof s.pinned !== 'boolean'
  )
    return
  return s
}

export async function mediaPage(
  scope: Catalog,
  signal?: AbortSignal,
  select?: { cursor?: string; rows?: readonly Pick<MediaSource, 'id' | 'locator' | 'sessionId'>[] },
): Promise<{ sources: MediaSource[]; next: string | null } | undefined> {
  const master = masterChannelEndpoint()
  const rows = select?.rows
  if (
    !master ||
    !isPersonalMemoryRuntime() ||
    !scope.owner ||
    managedPendingOwner() !== scope.owner ||
    (rows && (!rows.length || rows.length > 32)) ||
    signal?.aborted
  )
    return
  const request = {
    action: 'media_proof',
    agentId: scope.agent,
    ...('manage' in scope
      ? { manage: true }
      : { originId: scope.peer, project: scope.board ?? '' }),
    ...(rows
      ? {
          ids: rows.map((r) => r.id),
          locators: [...new Set(rows.map((r) => r.locator))],
          peers: [...new Set(rows.flatMap((r) => (r.sessionId ? [r.sessionId] : [])))],
        }
      : { cursor: select?.cursor }),
  }
  const deadline = AbortSignal.timeout(limits.resolve(check))
  try {
    const res = await postMasterJson(master.baseUrl + ASSISTANT_SESSIONS_INTERNAL_PATH, {
      bearer: master.bearer,
      body: JSON.stringify(request),
      utf8: true,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
    if (res.statusCode !== 200) {
      await res.body.dump({ limit: 65536 })
      return
    }
    const raw = (await res.body.json()) as Record<string, unknown>
    if (
      signal?.aborted ||
      raw?.ok !== true ||
      raw.owner !== `c:${scope.owner}` ||
      ('chat' in scope && raw.projectId !== scope.chat) ||
      !Array.isArray(raw.sources) ||
      raw.sources.length > 128 ||
      (raw.next != null && typeof raw.next !== 'string')
    )
      return
    return {
      next: raw.next || null,
      sources: raw.sources.flatMap((value) => mediaSource(value, scope) ?? []),
    }
  } catch {
    return
  }
}

export async function mediaCatalog(scope: Catalog, signal?: AbortSignal, id?: string) {
  let cursor: string | undefined
  const byId = new Map<string, MediaSource>()
  // Bound total metadata at the storage scorer's per-query capacity. Empty
  // pages may be filtered history; only the master's cursor means EOF.
  for (let page = 0; page < 16 && !signal?.aborted; page++) {
    const data = await mediaPage(scope, signal, { cursor })
    if (!data) {
      if ('manage' in scope) throw new Error('media inventory unavailable')
      break
    }
    for (const item of data.sources) byId.set(item.id, item)
    if (!data.next || cursor === data.next || (id && byId.has(id))) break
    cursor = data.next
  }
  return [...byId.values()]
}

export async function sourceCurrent(scope: Catalog, row: MediaSource, signal?: AbortSignal) {
  const page = await mediaPage(scope, signal, { rows: [row] })
  const fresh = page?.sources.find((s) => s.id === row.id)
  return (
    !!fresh &&
    fresh.digest === row.digest &&
    fresh.path === row.path &&
    fresh.chat === row.chat &&
    fresh.latest === row.latest &&
    fresh.versionKey === row.versionKey &&
    fresh.pinned === row.pinned &&
    fresh.topic === row.topic &&
    fresh.name === row.name &&
    fresh.mime === row.mime &&
    !signal?.aborted &&
    (await realpath(row.path).catch(() => '')) === row.path
  )
}
