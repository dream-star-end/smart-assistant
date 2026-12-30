import { basename, dirname } from 'node:path'
import { sha256Hex } from '@openclaude/kernel'
import {
  ASSISTANT_SESSIONS_INTERNAL_PATH,
  isCanonicalSessionId,
  parseSessionKey,
} from '@openclaude/protocol'
import {
  getSessionsDb,
  isManagedAgentRuntime,
  isPersonalMemoryRuntime,
  paths,
} from '@openclaude/storage'
import type { MediaSearchHit } from './mediaTools.js'
import {
  currentProjectId,
  policySessionKey,
  readContainerToken,
  semanticMasterBase,
  skillIdentitySettings,
  taskAgentId,
} from './memoryRuntimeSettings.js'
import { SearchBudget } from './searchBudget.js'
import { postSemanticBatch } from './transport/memoryHttp.js'

type Env = Readonly<NodeJS.ProcessEnv> | undefined
type Row = {
  id: string
  sessionId: string | null
  locator: string
  path: string
  digest: string
  chat: string | null
}
type Page = {
  ok: boolean
  owner: string
  projectId: string | null
  sources: Row[]
  next: string | null
}
type Scope = {
  candidates?: Map<string, string>
  verify(hits: MediaSearchHit[]): Promise<MediaSearchHit[] | undefined>
}
const hex = /^[0-9a-f]{64}$/u

function valid(row: Row, chat: string | null) {
  return (
    !!row &&
    typeof row.path === 'string' &&
    dirname(row.path) === paths.uploadsDir &&
    typeof row.digest === 'string' &&
    hex.test(row.digest) &&
    typeof row.id === 'string' &&
    hex.test(row.id) &&
    basename(row.path).startsWith(`${row.digest}.`) &&
    /^[a-f0-9]{64}\.[A-Za-z0-9]{1,12}$/u.test(basename(row.path)) &&
    (row.sessionId === null || isCanonicalSessionId(row.sessionId)) &&
    row.chat === chat &&
    typeof row.locator === 'string' &&
    !!row.locator &&
    row.locator.length <= 320
  )
}

async function localVeto(hits: MediaSearchHit[]) {
  if (!hits.length) return []
  const db = await getSessionsDb()
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_media_withdrawn'")
      .get()
  )
    return hits
  const blocked = db.prepare('SELECT 1 FROM memory_media_withdrawn WHERE sha256=?')
  return hits.filter((hit) => !blocked.get(hit.sha256))
}

/** Explicit searches keep their existing deep-turn guard. Personal sessions with a
 * master binding MUST narrow before KNN and renew grants for the winners. Neither
 * queries, files nor task text are forwarded to the master. An absent master in
 * standalone CLI mode is not the same as a configured master failing a request. */
export async function explicitMediaScope(
  env: Env,
  current: () => Promise<boolean>,
): Promise<Scope | undefined> {
  if (!isPersonalMemoryRuntime(env) && !isPersonalMemoryRuntime())
    return { verify: async (hits) => hits }
  if (
    !isManagedAgentRuntime(undefined, env) ||
    !(semanticMasterBase(env) || semanticMasterBase())
  ) {
    return { verify: localVeto }
  }
  try {
    const base = semanticMasterBase(env)?.trim().replace(/\/+$/, '')
    const owner = skillIdentitySettings(env).OC_USER_ID
    const agentId = taskAgentId(env) || 'main'
    const project = currentProjectId(env) ?? ''
    const session = parseSessionKey(policySessionKey(env) ?? '')
    const originId = session.peerId
    if (
      !base ||
      !owner ||
      !/^[1-9]\d{0,18}$/u.test(owner) ||
      agentId !== session.agentId ||
      session.channel !== 'webchat' ||
      session.scope !== 'dm' ||
      !isCanonicalSessionId(originId)
    )
      return
    const body = { action: 'media_proof', originId, agentId, project }
    const budget = SearchBudget.lookup()
    let chat: string | null | undefined
    const request = async (fields: object) => {
      if (!(await current())) return
      const token = readContainerToken(env)
      if (!token) return
      const res = await budget.run((signal) =>
        postSemanticBatch(
          base + ASSISTANT_SESSIONS_INTERNAL_PATH,
          token,
          JSON.stringify({ ...body, ...fields }),
          5000,
          signal,
        ),
      )
      if (res.statusCode !== 200 || !(await current())) return
      const page = JSON.parse(res.body) as Page
      if (
        page?.ok !== true ||
        page.owner !== `c:${owner}` ||
        (chat !== undefined && page.projectId !== chat) ||
        (page.projectId !== null && (typeof page.projectId !== 'string' || !page.projectId)) ||
        (project && !page.projectId) ||
        !Array.isArray(page.sources) ||
        page.sources.length > 128 ||
        (page.next !== null &&
          (typeof page.next !== 'string' || !page.next || page.next.length > 1024))
      )
        return
      chat = page.projectId
      return page
    }
    const db = await getSessionsDb()
    const visible = (rows: Row[]) => {
      if (
        !db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_media_control'")
          .get()
      )
        return rows
      const revoked = db.prepare('SELECT 1 FROM memory_media_control WHERE ref=? AND hidden<>0')
      return rows.filter(
        (r) =>
          !revoked.get(sha256Hex(JSON.stringify(['media', owner, r.id, r.digest])).slice(0, 32)),
      )
    }
    const all: Row[] = []
    let cursor: string | undefined
    for (let i = 0; i < 16; i++) {
      const page = await request({ cursor })
      if (!page || page.next === cursor) return
      all.push(...page.sources.filter((row) => valid(row, page.projectId)))
      if (!page.next) break
      cursor = page.next
    }
    const rows = visible(all)
    const candidates = new Map(rows.map((row) => [row.path, row.digest]))
    return {
      candidates,
      async verify(hits) {
        try {
          const wanted = new Map(hits.map((hit) => [hit.filePath, hit.sha256]))
          const pending = rows.filter((row) => wanted.get(row.path) === row.digest)
          const fresh: Row[] = []
          for (let i = 0; i < pending.length; i += 32) {
            const slice = pending.slice(i, i + 32)
            const page = await request({
              ids: slice.map((r) => r.id),
              locators: [...new Set(slice.map((r) => r.locator))],
              peers: [...new Set(slice.flatMap((r) => (r.sessionId ? [r.sessionId] : [])))],
            })
            if (!page) return
            for (const row of page.sources) {
              if (
                valid(row, page.projectId) &&
                slice.some(
                  (r) =>
                    r.id === row.id &&
                    r.digest === row.digest &&
                    r.path === row.path &&
                    r.sessionId === row.sessionId,
                )
              )
                fresh.push(row)
            }
          }
          const granted = new Map(visible(fresh).map((row) => [row.path, row.digest]))
          return hits.filter(
            (hit) => granted.has(hit.filePath) && granted.get(hit.filePath) === hit.sha256,
          )
        } catch {
          return
        }
      },
    }
  } catch {
    return
  }
}
