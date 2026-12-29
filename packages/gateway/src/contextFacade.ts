/**
 * OpenViking P1 (B1): gateway-only context façade.
 *
 * In-process gateway callers read context sources here, under an authority
 * minted by `contextAuthorities`; nothing is taken from request parameters or
 * env. CLI callers stay `cli_lease_blocked` (P0 contextAccess). The view sent
 * to MemoryPanel carries source metadata only, never source content.
 */
import { contextFacadeSettings } from './settings/sessionPolicy.js'
import { readFile } from 'node:fs/promises'
import {
  MEMORY_FILE_RE, canEmbedMemoryText, isMemoryExpired, parseMemoryFrontmatter, parseMemoryAceMeta, scanMemoryContent,
  MemoryDir, memoryReferenceCandidates, memoryReferenceIds,
  isIdentityAssetsError,
  memoryCalendarDate,
  readCoreContextSource,
  readFormalProjectContextSources,
  type ContextRejection,
  type ContextSources,
  type GatewayContextAuthority,
  type IdentityCompatAssets,
  type MemoryTurnPolicyDecision,
} from '@openclaude/storage'
import { generalQuestion, implicitMemoryTask, wantsPersonalRecall, type TurnSemanticIndex, type RecallProof } from './engine/semanticIndex.js'
import { digest } from './contracts/engineRecallTopic.js'
import { memoryRanker } from './engine/astraMemoryRanking.js'
import { referenceProbe } from './engine/astraReferenceHints.js'
import { mayProjectPersonalHints, memoryHintRevision, type HintDelivery } from './engine/memoryPromptPolicy.js'
import { contextAuthorities, type ContextAuthorityRegistry } from './contextAuthority.js'

/** Gateway config only (the model cannot change the gateway's env). `0`/`off` turns the façade off. */
export function contextFacadeEnabled(env: NodeJS.ProcessEnv = contextFacadeSettings()): boolean {
  const raw = env.OC_CONTEXT_FACADE?.trim().toLowerCase()
  return raw !== '0' && raw !== 'off'
}

export interface ContextFacadeDeps {
  enabled?: boolean
  now?: () => number
  today?: string
  reader?: (agentId: string) => Pick<MemoryDir, 'renderForInjectionReadonly'>
}

export async function readGatewayContext(
  authority: GatewayContextAuthority,
  deps: ContextFacadeDeps = {},
  identityCompat?: IdentityCompatAssets,
): Promise<ContextSources> {
  const options = {
    enabled: deps.enabled ?? contextFacadeEnabled(),
    today: deps.today ?? memoryCalendarDate(),
    ...(deps.now ? { now: deps.now } : {}),
  }
  const reader = (deps.reader ?? ((agentId: string) => new MemoryDir(agentId)))(authority.effectiveAgentId)
  let core: ContextSources
  try {
    core = await readCoreContextSource(authority, options, { reader, ...(identityCompat ? { identityCompat } : {}) })
  } catch (err) {
    if (isIdentityAssetsError(err)) return { status: 'unavailable', reason: 'authority_unavailable' }
    throw err
  }
  if (core.status !== 'ready' || authority.mode !== 'formal') return core
  const formal = await readFormalProjectContextSources(authority, options)
  if (formal.status !== 'ready') return formal
  return { status: 'ready', sources: Object.freeze([...core.sources, ...formal.sources]) }
}

/** Read under the session's live turn authority; null when that session has no live turn. */
export async function readTurnContext(
  sessionId: string,
  deps: ContextFacadeDeps & { registry?: ContextAuthorityRegistry } = {},
): Promise<ContextSources | null> {
  const minted = (deps.registry ?? contextAuthorities).mintTurn(sessionId)
  if (!minted) return null
  return readGatewayContext(minted.authority, deps, minted.identityAssets)
}

const PERSONAL_DM_CHANNELS = new Set([
  'webchat', 'wechat', 'wecom', 'feishu', 'dingtalk', 'qq', 'telegram', 'discord', 'slack',
])

function isPersonalDirectSession(agentId: string, sessionId: string): boolean {
  const prefix = `agent:${agentId}:`
  if (!sessionId.startsWith(prefix)) return false
  const rest = sessionId.slice(prefix.length)
  const idx = rest.indexOf(':dm:')
  return idx > 0 && PERSONAL_DM_CHANNELS.has(rest.slice(0, idx))
}

/**
 * A filtered view of the same turn-scoped, read-only core index. Only the
 * strongest matches need expiry checks; readTurnContext still owns the
 * authority, identity, scanning and post-read revocation checks.
 */
export async function readRankedTurnContext(
  sessionId: string, pointer: RegExp, query: string,
  semantic: HintDelivery['semantic'], find: TurnSemanticIndex['find'],
): Promise<ContextSources | null> {
  let selected: string | undefined
  const revision = memoryHintRevision()
  let owner: string | undefined
  const score = memoryRanker(query)
  const refs = referenceProbe(query, memoryReferenceIds)
  const factual = !refs.wanted.size && generalQuestion(query)
  const context = await readTurnContext(sessionId, {
    reader: agentId => ({
      async renderForInjectionReadonly(maxChars, maxLines, opts) {
        if (!mayProjectPersonalHints(agentId, sessionId, revision)) return null
        owner = agentId
        const dir = new MemoryDir(agentId)
        refs.bind(dir.indexPath())
        const [raw, cold] = await Promise.all([
          readFile(dir.indexPath(), 'utf8').catch(() => ''),
          memoryReferenceCandidates(dir.indexPath(), refs.wanted),
        ])
        if (!mayProjectPersonalHints(agentId, sessionId, revision)) return null
        const today = opts?.today ?? memoryCalendarDate()
        const entries = raw.slice(0, maxChars).split(/\r?\n/).slice(0, maxLines)
          .flatMap(row => {
            const m = pointer.exec(row)
            if (!m || !MEMORY_FILE_RE.test(m[2]!) || !scanMemoryContent(row).ok) return []
            const rank = score(m[1]!, m[3] ?? '')
            const possible = refs.possible(row) || cold?.(m[2]!) === true
            return [{ file: m[2]!, title: m[1]!, hook: m[3] ?? '', row, rank, possible }]
          })
        const referenceKey = (file: string, content: string) =>
          digest(JSON.stringify([sessionId, agentId, revision, file, digest(content)]))
        const authority = contextAuthorities.mintTurn(sessionId)?.authority
        const direct = isPersonalDirectSession(agentId, sessionId)
        const implicit = !!(semantic?.implicit && !refs.wanted.size && direct && authority &&
          implicitMemoryTask(query, authority.memoryPolicy))
        // A decision concerns this exact version, not a replacement which
        // happens to have the same title and summary. Digests are per turn.
        const versions = new Map<string, string>()
        let exactSource: string | undefined
        // An obsolete high keyword score must not shadow a valid semantic
        // result. Keep identifiers on the exact route, including on a miss.
        const render = async ({ file, title, hook, row, rank }: (typeof entries)[number]) => {
          const note = await dir.readReadonly(file)
          if (!note || !scanMemoryContent(note.content).ok) return null
          const { fm, body } = parseMemoryFrontmatter(note.content)
          if (file === selected && versions.has(file) && versions.get(file) !== digest(note.content)) return null
          if (implicit && !selected && (fm.type === 'user' || fm.type === 'feedback')) return null
          if (isMemoryExpired(fm.expires, today) || parseMemoryAceMeta(fm).status === 'superseded') return null
          if (factual && (fm.type === 'user' || fm.type === 'feedback')) return null
          const ref = refs.verify(row, body)
          if (ref) return `- [${title}](memory/${file}) — ${ref} · ${hook}`
          if (rank >= 6 && ((title.length >= 2 && query.includes(title)) || (!!fm.name && fm.name.length >= 2 && query.includes(fm.name))))
            exactSource = referenceKey(file, note.content)
          return rank >= 6 || file === selected ? row : null
        }
        const strong = entries.filter(r => r.rank >= 6 || r.possible)
          .sort((a, b) => Number(b.possible) - Number(a.possible) || b.rank - a.rank).slice(0, 6)
        const lexical = (await Promise.all(strong.map(render))).filter(Boolean).join('\n')
        // Only the user's own unambiguous title mention can corroborate
        // the next question. A semantic guess never reinforces itself.
        const named = strong.length === 1 ? strong[0] : undefined
        if (semantic && named && lexical === named.row) semantic.named = exactSource
        // In implicit mode, strong lexical hits only include project/reference notes
        // (user/feedback notes are deferred to semantic+Decision). Never let a
        // project/reference lexical hit short-circuit同轮 user/feedback recall.
        if (refs.wanted.size || !semantic || (lexical && !implicit)) return lexical || null
        const weak = implicit ? entries : entries.filter(r => r.rank < 6 && !r.possible)
        if (weak.length) {
          const current = () => !!authority && !authority.revoked && authority.expiresAt > Date.now() &&
            mayProjectPersonalHints(agentId, sessionId, revision)
          // Verify that the backing file is still live, safe and un-expired.
          // MEMORY.md intentionally stores compact display titles and hooks
          // that may differ from frontmatter name/description.
          let corroborated: string | undefined
          const proof: RecallProof | undefined = authority && direct &&
            (implicit || wantsPersonalRecall(query, authority.memoryPolicy)) ? {
              sessionId, implicit,
              signal: semantic.signal,
              observe: semantic.observe,
              namedLastTurn: row => row.file === corroborated,
              async verify(row) {
                if (!current()) return false
                const note = await dir.readReadonly(row.file)
                if (!note || !current() || !scanMemoryContent(note.content).ok || !canEmbedMemoryText(note.content))
                  return false
                const { fm } = parseMemoryFrontmatter(note.content)
                if (implicit && fm.type !== 'user' && fm.type !== 'feedback') return false
                const version = digest(note.content)
                if (versions.has(row.file) && versions.get(row.file) !== version) return false
                versions.set(row.file, version)
                const valid = !isMemoryExpired(fm.expires, today) && parseMemoryAceMeta(fm).status !== 'superseded'
                if (valid && semantic.previous && semantic.previous === referenceKey(row.file, note.content))
                  corroborated = row.file
                else if (corroborated === row.file) corroborated = undefined
                return valid
              },
            } : undefined
          selected = await find(`${agentId}:${revision}`, query, weak, current, proof).catch(() => undefined)
          if (!mayProjectPersonalHints(agentId, sessionId, revision)) return null
        }
        const match = selected && weak.find(r => r.file === selected)
        const extra = match ? await render(match) : null
        const combined = [lexical, extra].filter(Boolean).join('\n')
        return combined || null
      },
    }),
  })
  if (context?.status !== 'ready' || !owner || !mayProjectPersonalHints(owner, sessionId, revision))
    return null
  if (semantic && selected) semantic.file = selected
  refs.publish()
  return context
}

export type MemoryContextRead =
  | {
      status: 'ready'
      sources: {
        kind: 'core-index' | 'project-memory'
        locator: string
        bytes: number
        sourceVersion: string
        expires: string[]
      }[]
    }
  | { status: 'unavailable'; reason: ContextRejection }

export interface MemoryContextView {
  facade: 'enabled' | 'disabled'
  /** CLI/engine callers have no authenticated lease in B1. */
  cli: 'cli_lease_blocked'
  mode: 'legacy' | 'formal'
  panel: MemoryContextRead
  turns: {
    startedAt: number
    projectBound: boolean
    memoryPolicy: MemoryTurnPolicyDecision
    context: MemoryContextRead
  }[]
}

function toRead(sources: ContextSources): MemoryContextRead {
  if (sources.status !== 'ready') return sources
  return {
    status: 'ready',
    sources: sources.sources.map((source) => ({
      kind: source.kind,
      locator: source.locator,
      bytes: Buffer.byteLength(source.content, 'utf8'),
      sourceVersion: source.sourceVersion.slice(0, 12),
      expires: [...source.expires],
    })),
  }
}

/** GET /api/agents/:id/memory/context: what the façade grants this agent right now. */
export async function buildMemoryContextView(
  agentId: string,
  deps: ContextFacadeDeps & { registry?: ContextAuthorityRegistry } = {},
): Promise<MemoryContextView> {
  const registry = deps.registry ?? contextAuthorities
  const enabled = deps.enabled ?? contextFacadeEnabled()
  const read = { ...deps, enabled }
  const panelAuthority = registry.mintPanel(agentId)
  const panel = toRead(await readGatewayContext(panelAuthority, read))
  const turns: MemoryContextView['turns'] = []
  for (const turn of registry.activeTurns(agentId)) {
    const context = await readTurnContext(turn.sessionId, { ...read, registry })
    // The turn ended while we were reading: it is no longer an active turn.
    if (!context) continue
    turns.push({
      startedAt: turn.startedAt,
      projectBound: turn.chatProjectId !== null,
      memoryPolicy: { ...turn.memoryPolicy },
      context: toRead(context),
    })
  }
  return { facade: enabled ? 'enabled' : 'disabled', cli: 'cli_lease_blocked', mode: panelAuthority.mode, panel, turns }
}
