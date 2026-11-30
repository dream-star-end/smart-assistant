import { constants as fsConstants } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { hashConsultTurnToken, issueParentCallerToken } from '../delegateContext.js'

/**
 * Atomically write (`0600` temp file + `rename`) the caller snapshot for this
 * Codex turn after verifying the parent directory exists. Preserves any prior
 * valid `delegate-context` file on write/rename errors and cleans up temp files.
 */
export async function writeCodexDelegateContext(input: {
  file?: string | null
  agentId: string
  sessionKey: string
  depth: number
  traceId?: string
  consultTurn?: { turnKey: string; turnIndex: number; configVersion: string; receipt?: string } | null
  onInitialConsultReceipt?: (receipt: string) => void
  isActive?: () => boolean
}): Promise<string | null> {
  if (!input.file || (input.isActive && !input.isActive())) return null
  const parentDir = dirname(input.file)
  let dirOk = false
  try {
    const st = await lstat(parentDir)
    dirOk = st.isDirectory() && !st.isSymbolicLink()
  } catch (err) {
    void err
    dirOk = false
  }
  if (!dirOk) {
    throw new Error(`delegate-context parent directory unavailable: ${parentDir}`)
  }

  const token = issueParentCallerToken(input)
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`
  const tmpPath = join(parentDir, `.${basename(input.file)}.${suffix}.tmp`)
  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(tmpPath, flags, 0o600)
    await fh.writeFile(`${token}\n`, 'utf8')
    await fh.chmod(0o600)
    await fh.close()
    fh = null
    if (input.isActive && !input.isActive()) {
      await rm(tmpPath, { force: true })
      return null
    }
    await rename(tmpPath, input.file)
    if (input.consultTurn && !input.consultTurn.receipt) {
      input.onInitialConsultReceipt?.(hashConsultTurnToken(token))
    }
    return token
  } catch (err) {
    if (fh) await fh.close().catch((e) => { void e })
    await rm(tmpPath, { force: true }).catch((e) => { void e })
    throw err
  }
}
