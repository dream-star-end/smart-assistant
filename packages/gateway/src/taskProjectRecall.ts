import { isCanonicalSessionId } from '@openclaude/protocol'
import * as storage from '@openclaude/storage'
import type { GatewayContextAuthority, ProjectMemoryOfficialRow } from '@openclaude/storage'
import { contextAuthorities } from './contextAuthority.js'
import { digest } from './contracts/engineRecallTopic.js'
import { bindProjectReader, projectPromptDb } from './context/projectResolution.js'
import { memoryRanker } from './engine/astraMemoryRanking.js'
import { mayProjectPersonalHints, memoryHintRevision } from './engine/memoryPromptPolicy.js'
import type { Candidate } from './engine/semanticIndex.js'
import { managedPendingOwner, fetchMasterAutoDreamScopesChecked } from './ocDreamScopeClient.js'
import { runtimeConfigClient } from './runtimeConfigClient.js'
import { contextFacadeSettings } from './settings/sessionPolicy.js'

/** The resident submitter supplies its admitted session, never model arguments. */
export interface TaskProjectBinding {
  projectId?: string | null
  turnChatProjectId?: string | null
  peerId?: string
  userId?: string | null
}

type ProjectCandidate = { row: Candidate; verify: () => Promise<boolean> }
const { isProjectContextRuntimeEnabled } = bindProjectReader(storage, runtimeConfigClient)

// Legacy denotes the current gateway's storage layout, NOT permission to load a
// loose Markdown index. Formal roots must never fall back to the writable board.
async function official(authority: GatewayContextAuthority, board: string, slugs?: string[]) {
  if (authority.mode === 'formal') {
    const locations = storage.createAuthorityPaths(authority.root)
    const meta = await storage.loadProjectContextReadonly(board, locations)
    if (meta.version !== authority.contextVersion) return []
    const ledger = storage.openProjectFormalReadonly(locations)
    try {
      return ledger.snapshot(board).official
    } finally {
      ledger.close()
    }
  }
  const db = await projectPromptDb()
  if (!db.prepare('SELECT 1 FROM tb_project WHERE id=? AND archived_at IS NULL').get(board)) return []
  const ledger = new storage.ProjectMemoryLedger(db)
  if (!slugs) return ledger.listOfficial(board)
  return slugs.flatMap(slug => ledger.getOfficial(board, slug) ?? [])
}

function eligible(note: ProjectMemoryOfficialRow) {
  return !note.deprecated && storage.MEMORY_FILE_RE.test(note.slug) &&
    !storage.isMemoryExpired(note.expires ?? undefined, storage.memoryCalendarDate())
}

function sameVersion(initial: ProjectMemoryOfficialRow, fresh?: ProjectMemoryOfficialRow) {
  return !!fresh && eligible(fresh) && fresh.version === initial.version &&
    fresh.eventId === initial.eventId && fresh.contentSha256 === initial.contentSha256 &&
    fresh.expires === initial.expires && fresh.sourceSession === initial.sourceSession
}

function sourcePeer(note: ProjectMemoryOfficialRow) {
  const peer = note.sourceSession?.match(/^agent:[^:]+:webchat:dm:(.+)$/u)?.[1]
  return isCanonicalSessionId(peer) ? peer : undefined
}

async function readSummary(dir: storage.ProjectMemoryDir, note: ProjectMemoryOfficialRow) {
  const read = await dir.readOfficial(note.slug, note.contentSha256)
  if (!read || !storage.canEmbedMemoryText(read.content)) return
  const { fm } = storage.parseMemoryFrontmatter(read.content)
  if (storage.isMemoryExpired(fm.expires, storage.memoryCalendarDate()) ||
      storage.parseMemoryAceMeta(fm).status === 'superseded') return
  // readOfficial.description can be the first *body* line. Only explicit
  // frontmatter may become a scoring or decision input.
  const title = fm.name?.trim()
  const hook = fm.description?.trim() ?? ''
  if (!title || !storage.canEmbedMemoryText(title) || (hook && !storage.canEmbedMemoryText(hook))) return
  const peer = fm.source === 'auto' ? sourcePeer(note) : undefined
  if (fm.source === 'auto' && !peer) return
  return { title, hook, peer }
}

/** Batch verification for each actual page, not a cache across model calls.
 * A file changed between scoring and delivery cannot borrow its old score. */
function verifier(authority: GatewayContextAuthority, board: string, peer: string, live: () => boolean) {
  const dir = new storage.ProjectMemoryDir(board, authority.mode === 'formal'
    ? storage.createAuthorityPaths(authority.root) : storage.paths)
  const check = async (notes: ProjectMemoryOfficialRow[]) => {
    if (!live()) return []
    const ids = [peer, ...notes.flatMap(note => sourcePeer(note) ?? [])]
    const scopes = await fetchMasterAutoDreamScopesChecked(ids, authority.domainId)
    const bound = (id: string) => scopes?.get(id)?.boardProjectId === board
    if (!live() || !bound(peer)) return []
    const files = await Promise.all(notes.map(note => readSummary(dir, note)))
    if (!live()) return []
    const fresh = await official(authority, board, notes.map(note => note.slug))
    const bySlug = new Map(fresh.map(row => [row.slug, row]))
    return notes.map((note, i) => {
      const file = files[i]
      if (!file || (file.peer && !bound(file.peer)) || !sameVersion(note, bySlug.get(note.slug))) return
      return file
    })
  }
  let pending: ProjectMemoryOfficialRow[] = []
  let inFlight: ReturnType<typeof check> | undefined
  return async (note: ProjectMemoryOfficialRow) => {
    if (!live()) return
    const batch = pending
    const index = batch.push(note) - 1
    inFlight ??= Promise.resolve().then(() => check(batch))
    const result = inFlight
    if (index === 0) queueMicrotask(() => { pending = []; inFlight = undefined })
    const values = await result
    return live() ? values[index] : undefined
  }
}

export async function taskProjectCandidates(
  sessionKey: string, query: string, current: () => boolean, binding?: TaskProjectBinding,
): Promise<ProjectCandidate[]> {
  try {
    if (!binding || !current()) return []
    const { projectId: board, turnChatProjectId: chat, peerId: peer, userId } = binding
    const authority = contextAuthorities.mintTurn(sessionKey)?.authority
    if (!authority || !board || !chat || !storage.BOARD_PROJECT_ID_RE.test(board) ||
        !isCanonicalSessionId(peer) || sessionKey !== `agent:${authority.effectiveAgentId}:webchat:dm:${peer}` ||
        (authority.mode === 'formal' && authority.boardProjectId !== board)) return []
    const owner = managedPendingOwner()
    if (!owner || owner !== authority.domainId ||
        ![owner, `c:${owner}`, 'default'].includes(userId ?? '') ||
        !contextAuthorities.activeTurns(authority.effectiveAgentId)
          .some(turn => turn.sessionId === sessionKey && turn.chatProjectId === chat)) return []
    const revision = memoryHintRevision()
    const live = () => current() && binding.projectId === board && binding.turnChatProjectId === chat &&
      binding.peerId === peer && binding.userId === userId && managedPendingOwner() === owner &&
      mayProjectPersonalHints(authority.effectiveAgentId, sessionKey, revision) &&
      isProjectContextRuntimeEnabled() && storage.contextAccess(authority, {
        enabled: !/^(?:0|off)$/i.test(contextFacadeSettings().OC_CONTEXT_FACADE?.trim() ?? ''),
        today: storage.memoryCalendarDate(),
      }).allowed
    if (!live()) return []
    const membership = await fetchMasterAutoDreamScopesChecked([peer], owner)
    if (!live() || membership?.get(peer)?.boardProjectId !== board) return []
    const notes = await official(authority, board)
    const rank = memoryRanker(query)
    const read = verifier(authority, board, peer, live)
    const rows: ProjectCandidate[] = []
    for (let i = 0; i < notes.length && live(); i += 64) {
      const page = notes.slice(i, i + 64).filter(eligible)
      const files = await Promise.all(page.map(read))
      files.forEach((file, n) => {
        if (!file) return
        const note = page[n]!
        const { title, hook } = file
        rows.push({
          row: {
            file: `project:${note.slug}`, title, hook, rank: rank(title, hook),
            feedbackVersion: digest(JSON.stringify([note.eventId, note.version, note.contentSha256])),
          },
          verify: async () => !!(await read(note).catch(() => undefined)),
        })
      })
    }
    return live() ? rows.sort((a, b) => b.row.rank - a.row.rank) : []
  } catch {
    return []
  }
}
