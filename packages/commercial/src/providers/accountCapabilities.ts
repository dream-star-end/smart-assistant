/**
 * The provider column identifies a pool, not a CLI engine or an upstream model.
 * Keep the HTTP parser, account store, scheduler and per-provider refreshers on
 * one set of contracts. No secrets, settings lookups or per-account state here.
 */
export const OFFICIAL_ACCOUNT_PROVIDERS = Object.freeze(['claude', 'codex', 'grok', 'cursor'] as const)
type OfficialProvider = (typeof OFFICIAL_ACCOUNT_PROVIDERS)[number]

interface AccountCapabilities {
  readonly egress: 'exclusive' | 'required' | 'direct'
  readonly partition: 'shared' | 'instance' | 'codex-pool'
  readonly requiresRefresh: boolean
  readonly acceptsPrincipal: boolean
  readonly requiresAccountUuid: boolean
  readonly managesContainerBindings: boolean
  readonly usesSand: boolean
  readonly usage: 'session' | 'credits' | null
}

const providers = {
  claude: Object.freeze({
    egress: 'exclusive', partition: 'shared', requiresRefresh: false, acceptsPrincipal: false,
    requiresAccountUuid: true, managesContainerBindings: false, usesSand: false, usage: null,
  }),
  codex: Object.freeze({
    egress: 'required', partition: 'codex-pool', requiresRefresh: true, acceptsPrincipal: false,
    requiresAccountUuid: false, managesContainerBindings: true, usesSand: false, usage: null,
  }),
  grok: Object.freeze({
    egress: 'required', partition: 'instance', requiresRefresh: true, acceptsPrincipal: true,
    requiresAccountUuid: false, managesContainerBindings: false, usesSand: false, usage: 'credits',
  }),
  cursor: Object.freeze({
    egress: 'direct', partition: 'shared', requiresRefresh: false, acceptsPrincipal: false,
    requiresAccountUuid: false, managesContainerBindings: false, usesSand: true, usage: 'session',
  }),
} satisfies Record<OfficialProvider, AccountCapabilities>

export function isOfficialAccountProvider(value: unknown): value is OfficialProvider {
  return typeof value === 'string' && Object.hasOwn(providers, value)
}

// Legacy/untyped rows must not inherit another provider's features. Creation
// validates the provider separately; callers still own their exact error codes.
const unsupported: AccountCapabilities = Object.freeze({
  egress: 'required', partition: 'shared', requiresRefresh: false, acceptsPrincipal: false,
  requiresAccountUuid: false, managesContainerBindings: false, usesSand: false, usage: null,
})

export function accountCapabilities(provider: unknown): AccountCapabilities {
  return isOfficialAccountProvider(provider) ? providers[provider] : unsupported
}

// The API-relay and OAuth handoff checks must agree on the exact namespace,
// regardless of which other accounts eventually support a partition or usage.
export function isCodexAccountProvider(provider: unknown): provider is 'codex' {
  return provider === 'codex'
}

type AccountKind = { provider: string; cursor_credential_kind: string | null }

export function hasCursorSession(row: AccountKind): boolean {
  return accountCapabilities(row.provider).usesSand && row.cursor_credential_kind === 'session'
}

/** Box's public service label is not its storage provider. Session accounts
 * use a subscription; only explicit API keys get the API-key label. */
export function poolMemberIdentity(row: AccountKind) {
  const sand = accountCapabilities(row.provider).usesSand
  return {
    service: sand ? 'box' : row.provider,
    credentialType: sand && row.cursor_credential_kind === 'api_key' ? 'api_key' : 'subscription',
  } as const
}

/**
 * A token reader is bound to one exact storage namespace. Generic capabilities
 * (e.g. refresh or usage) are never sufficient to authorize a different reader.
 * Keep the rejection before any key lookup and preserve the reader diagnostics.
 */
export function assertSnapshotProvider(
  expected: Exclude<OfficialProvider, 'claude'>,
  provider: unknown,
  id: bigint | number | string,
): void {
  if (provider === expected) return
  const reader = { codex: 'getCodexTokenSnapshot', grok: 'getGrokTokenSnapshot', cursor: 'getCursorTokenSnapshot' }[expected]
  throw new TypeError(`${reader} called on non-${expected} account ${String(id)} (provider=${provider})`)
}
