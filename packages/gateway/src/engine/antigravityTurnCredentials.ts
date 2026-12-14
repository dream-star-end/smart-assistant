/**
 * Rolling credential & token renewal for unbounded Antigravity CLI turns (`gateway-engines` L2).
 *
 * Keeps turn-local ToolBroker tokens (`hook` + `mcp`), `<cliDir>/antigravity-oauth-token`
 * placeholder `expiry` (24h Go oauth2 check), and `<launchHome>/delegate-context` HMAC
 * token (12h05m delegation TTL) alive across >12h / >24h turns while `launchHome` remains
 * owned by the active launch lease. Pure L2 module: zero upward imports, `process.env`, `syncIo`, or `emptyCatch`.
 */
import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** Lifetime claimed in CLI token file (OCV5-556); slid forward while the turn stays active. */
export const ANTIGRAVITY_CLI_TOKEN_FILE_TTL_MS = 24 * 60 * 60 * 1000

/** max(real expiry, now + TTL); an unparseable real expiry counts as now. */
export function antigravityCliTokenFileExpiry(realExpiresAt: string, nowMs: number = Date.now()): string {
  const real = Date.parse(realExpiresAt)
  const floor = nowMs + ANTIGRAVITY_CLI_TOKEN_FILE_TTL_MS
  return new Date(Number.isFinite(real) && real > floor ? real : floor).toISOString()
}

export interface AntigravityTurnCredentialSnapshot {
  readonly accessToken: string
  readonly accessTokenExpiresAt: string
  readonly idToken?: string
}

export function formatAntigravityOauthTokenPayload(
  credential: AntigravityTurnCredentialSnapshot,
  expiry: string,
): string {
  return `${JSON.stringify({
    token: { access_token: credential.accessToken, token_type: 'Bearer', refresh_token: '', expiry },
    auth_method: 'consumer',
    ...(credential.idToken ? { id_token: credential.idToken } : {}),
  })}\n`
}

export interface AntigravityTurnCredentialRefresherOptions {
  readonly launchHome: string
  readonly cliDir: string
  readonly credential: AntigravityTurnCredentialSnapshot
  readonly delegateContextFile?: string | null
  readonly issueDelegateToken?: ((nowMs?: number) => string) | null
  readonly renewBrokerTokens?: (() => boolean) | null
  readonly isLeaseActive?: () => boolean
  readonly onTokenExpiryUpdated?: (expiry: string) => void
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch (err) {
    void err
    return false
  }
}

async function atomicWriteMode600InExistingDir(
  dirPath: string,
  targetPath: string,
  content: string,
  isAlive: () => boolean,
): Promise<boolean> {
  if (!isAlive()) return false
  const tmpPath = join(dirPath, `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  const flags =
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(tmpPath, flags, 0o600)
    await fh.writeFile(content, 'utf8')
    await fh.chmod(0o600)
    await fh.close()
    fh = null
    if (!isAlive()) {
      await rm(tmpPath, { force: true })
      return false
    }
    await rename(tmpPath, targetPath)
    return true
  } catch (err) {
    if (fh) await fh.close().catch((e) => { void e })
    await rm(tmpPath, { force: true }).catch((e) => { void e })
    void err
    return false
  }
}

export function createAntigravityTurnCredentialRefresher(
  opts: AntigravityTurnCredentialRefresherOptions,
): (nowMs?: number) => Promise<void> {
  const isAlive = (): boolean => (opts.isLeaseActive ? opts.isLeaseActive() : true)
  const oauthTokenPath = join(opts.cliDir, 'antigravity-oauth-token')
  let chain: Promise<void> = Promise.resolve()

  const runOnce = async (nowMs?: number): Promise<void> => {
    if (!isAlive()) return
    try { opts.renewBrokerTokens?.() } catch (err) { void err }
    if (!isAlive() || !(await isExistingDirectory(opts.launchHome))) return
    if (isAlive() && (await isExistingDirectory(opts.cliDir))) {
      const expiry = antigravityCliTokenFileExpiry(opts.credential.accessTokenExpiresAt, nowMs ?? Date.now())
      const payload = formatAntigravityOauthTokenPayload(opts.credential, expiry)
      if (await atomicWriteMode600InExistingDir(opts.cliDir, oauthTokenPath, payload, isAlive)) {
        opts.onTokenExpiryUpdated?.(expiry)
      }
    }
    if (opts.delegateContextFile && opts.issueDelegateToken && isAlive()) {
      const parentDir = dirname(opts.delegateContextFile)
      if (await isExistingDirectory(parentDir)) {
        const token = opts.issueDelegateToken(nowMs)
        await atomicWriteMode600InExistingDir(parentDir, opts.delegateContextFile, `${token}\n`, isAlive)
      }
    }
  }

  return (nowMs?: number): Promise<void> => {
    chain = chain.then(() => runOnce(nowMs), () => runOnce(nowMs))
    return chain
  }
}

/** Return the started refresh, not just the synchronous broker renewal. Skipped ticks do nothing. */
export function tickAntigravityTurnCredentialKeepalive(
  state: {
    interrupted: boolean
    procClosed: boolean
    credRenewAt: number
    projection: { refreshTurnCredentials?: (nowMs?: number) => Promise<void> | void } | null
  },
  intervalMs = 60_000,
  nowMs = Date.now(),
): Promise<void> | void {
  if (state.interrupted || state.procClosed || nowMs - state.credRenewAt < intervalMs) return
  state.credRenewAt = nowMs
  return state.projection?.refreshTurnCredentials?.(nowMs)
}
