/** Shared directory policy for private session artifacts. Both synchronous
 * session writes and asynchronous MCP extractions check every parent before
 * creating its child and publish by atomic rename only after validation. */
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { SESSION_ARTIFACTS_DIR_NAME, sessionArtifactScopeId } from './sessionArtifacts.js'

type Sink = { workspaceDir: string; sessionKey?: string }
type Payload = { content: string; category: string; sessionTag: string }

export function artifactDestination({ workspaceDir, sessionKey }: Sink, payload: Payload) {
  if (!workspaceDir || !/^[a-z0-9_-]+$/.test(payload.category + payload.sessionTag)) {
    throw new Error('ARTIFACT_DESTINATION_INVALID')
  }
  const root = join(workspaceDir, SESSION_ARTIFACTS_DIR_NAME)
  const target = sessionKey ? join(root, sessionArtifactScopeId(sessionKey)) : root
  const dirs = target === root ? [workspaceDir, root] : [workspaceDir, root, target]
  let owner: string | undefined
  return {
    dirs,
    verify(
      dir: string,
      stat: { isSymbolicLink(): boolean; isDirectory(): boolean },
      resolved: string,
    ) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('ARTIFACT_DIRECTORY_UNSAFE')
      if (owner && !resolved.startsWith(`${owner}${sep}`))
        throw new Error('ARTIFACT_DIRECTORY_ESCAPE')
      if (dir === workspaceDir || dir === root) owner = resolved
    },
    paths() {
      if (!owner) throw new Error('ARTIFACT_ROOT_UNVERIFIED')
      const rand = randomBytes(4).toString('hex')
      const file = join(
        target,
        `${payload.category}${payload.sessionTag}-${Date.now()}-${rand}.txt`,
      )
      return { file, tmp: `${file}.${process.pid}.tmp`, prefix: `${owner}${sep}` }
    },
  }
}

export async function spoolPayload(sink: Sink, payload: Payload): Promise<string> {
  const destination = artifactDestination(sink, payload)
  for (const dir of destination.dirs) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    destination.verify(dir, await lstat(dir), await realpath(dir))
  }
  const { file, tmp, prefix } = destination.paths()
  await writeFile(tmp, payload.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  if (!(await realpath(tmp)).startsWith(prefix)) {
    await rm(tmp, { force: true })
    throw new Error('ARTIFACT_TMP_ESCAPE')
  }
  await rename(tmp, file)
  return file
}
