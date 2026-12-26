import { createHash } from 'node:crypto'
import { isCodexAccountProvider } from '../account-pool/groups.js'
import type { IncomingMessage } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { ContainerIdentity, makeContainerRequestVerifier } from '../auth/containerIdentity.js'
import { extractChatGptAccountId } from '../codex-auth/extractAccountId.js'
import { zeroBuffer } from '../crypto/keys.js'
import { buildUpstreamHeaders, CODEX_UPSTREAM_AUTH_HEADER } from './codexUpstreamHeaders.js'
import type { CodexRelayBindingRow, CodexRelayCtx, CodexRelayDeps, CodexRelayDispatcherInfo } from '../http/internalCodexRelay.js'

export const CODEX_REPLAYED_HEADER = 'x-openclaude-codex-replayed'

// The loopback relay needs this id to prevent a second, whole-turn retry
// and to suppress a mixed A/B quota report. Not an authorization signal.
export function hasCodexTurnId(req: IncomingMessage): boolean {
  const raw = req.headers['x-codex-turn-metadata']
  if (typeof raw !== 'string' || raw.length > 8192) return false
  try {
    const id = JSON.parse(raw)?.turn_id
    return typeof id === 'string' && id.length > 0 && id.length <= 128
  } catch { return false }
}

// An app-server may cache A in memory after the normal fanout committed B
// to the container and its auth file. Remember only a digest of the stale
// credential, never the replacement secret. A cache hit can only select the
// already bound account, not choose a new one or bypass container checks.
export class CodexHandoffs {
  private readonly recent = new Map<string, { to: bigint; until: number }>()

  key(req: IncomingMessage, identity: ContainerIdentity, group: bigint): string {
    const raw = req.headers[CODEX_UPSTREAM_AUTH_HEADER]
    const hash = createHash('sha256').update(typeof raw === 'string' ? raw : '').digest('hex')
    return [identity.containerId, identity.userId, group, hash].join(':')
  }

  matches(key: string, account: bigint): boolean {
    const row = this.recent.get(key)
    return row?.to === account && row.until > Date.now()
  }

  remember(key: string, to: bigint): void {
    this.recent.delete(key)
    if (this.recent.size >= 512) this.recent.delete(this.recent.keys().next().value!)
    this.recent.set(key, { to, until: Date.now() + 3600_000 })
  }
}

export function projectReplacement(headers: Headers, token: Buffer): boolean {
  const credential = token.toString('utf8')
  const workspace = extractChatGptAccountId(credential)
  if (!workspace || !/^[a-zA-Z0-9_-]{1,128}$/.test(workspace)) return false
  headers.set('authorization', 'Bearer ' + credential)
  headers.set('chatgpt-account-id', workspace)
  for (const name of ['openai-project','openai-organization','x-codex-turn-state','x-codex-routing-hint']) {
    headers.delete(name)
  }
  return true
}

type Replacement = { egress: CodexRelayDispatcherInfo; headers: Headers }
type HandoffArgs = {
  req: IncomingMessage; ctx: CodexRelayCtx; identity: ContainerIdentity
  group: bigint; from: bigint; signal: AbortSignal
  db: CodexRelayDeps['db']
  verifyRequest: ReturnType<typeof makeContainerRequestVerifier>
  resolveDispatcher: NonNullable<CodexRelayDeps['resolveDispatcher']>
  readBoundAccountAccessToken: NonNullable<CodexRelayDeps['readBoundAccountAccessToken']>
}

// Fanout is the sole writer (locked pick, auth file, PG commit). Never
// race it with a second picker; only consume a committed same-group move.
export async function waitForCodexReplacement(args: HandoffArgs): Promise<Replacement | null> {
  const { req, ctx, identity, from, group, db, verifyRequest } = args
  const signal = AbortSignal.any([args.signal, AbortSignal.timeout(2500)])
  const sameOwner = (row: CodexRelayBindingRow | null): row is CodexRelayBindingRow =>
    !!row && row.userId === BigInt(identity.userId) && row.state === 'active' &&
    isCodexAccountProvider(row.provider) && row.accountGroupId === group
  const lookup = async (): Promise<Replacement | null> => {
    for (const ms of [0, 40, 100, 200, 400, 700, 900]) {
      if (ms) await delay(ms, undefined, { signal })
      signal.throwIfAborted()
      const binding = await db.readContainerBinding(identity.containerId)
      if (!sameOwner(binding) || binding.codexAccountId === null) return null
      const next = binding.codexAccountId
      if (next === from) continue
      if (binding.accountStatus !== 'active') return null
      const egress = await args.resolveDispatcher(next)
      if (!egress.dispatcher || egress.accountId !== next || signal.aborted) return null
      const token = await args.readBoundAccountAccessToken(next)
      if (!token) return null
      const headers = buildUpstreamHeaders(req, { acceptLanguageOverride: egress.acceptLanguage })
      try {
        if (signal.aborted || !projectReplacement(headers, token)) return null
      } finally { zeroBuffer(token) }
      const owner = await verifyRequest(req, ctx)
      if (owner.userId !== identity.userId || owner.containerId !== identity.containerId) return null
      const last = await db.readContainerBinding(identity.containerId)
      if (sameOwner(last) && last.codexAccountId === next && last.accountStatus === 'active' && !signal.aborted) {
        return { egress, headers }
      }
      return null
    }
    return null
  }
  // A slow PG read must not extend the wait. Late results cannot dispatch.
  if (signal.aborted) return null
  return Promise.race([
    lookup().catch(() => null),
    new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), {once:true})),
  ])
}
