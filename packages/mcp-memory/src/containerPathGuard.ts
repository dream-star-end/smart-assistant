/**
 * Container vs Host repository path guard for `oc_grep` / `oc_glob` (OCV5-911).
 *
 * Inside user/selfhost containers, the repository lives at `/opt/openclaude`, while
 * on the host it lives at `$HOST_REPO_ROOT` (default `/opt/openclaude/openclaude-v5-selfhost`). When an agent
 * passes the host path inside a container (where `/opt/openclaude` exists and
 * `/opt/openclaude/openclaude-v5-selfhost` does not), this guard:
 *   1. Rejects any `..` traversal segments or null bytes before mapping.
 *   2. Verifies mapped target containment (lexical + realpath when using real fs).
 *   3. Auto-normalizes to `/opt/openclaude[/<subpath>]` with an explicit hint when
 *      the container target exists, or returns a clear correction error otherwise.
 *   4. Leaves host execution and all non-matching paths untouched.
 */
import { access, realpath } from 'node:fs/promises'
import { posix } from 'node:path'

export const CONTAINER_REPO_ROOT = '/opt/openclaude'
export const HOST_SELFHOST_REPO_ROOT = '/opt/openclaude/openclaude-v5-selfhost'

/**
 * Host repo root: `HOST_REPO_ROOT` env override, then the registered `OC_V5_SELFHOST_REPO_ROOT`,
 * else the legacy selfhost tree (back-compat default). Only absolute paths are honoured.
 */
export function resolveHostRepoRoot(env: Record<string, string | undefined> = process.env): string {
  const raw = env.HOST_REPO_ROOT?.trim() || env.OC_V5_SELFHOST_REPO_ROOT?.trim()
  return raw?.startsWith('/') ? raw : HOST_SELFHOST_REPO_ROOT
}

export interface ContainerHostPathOptions {
  readonly containerRoot?: string
  readonly hostRoot?: string
  readonly pathExists?: (targetPath: string) => Promise<boolean>
  readonly resolveRealpath?: (targetPath: string) => Promise<string>
}

export type ContainerHostPathResolution =
  | { readonly kind: 'passthrough'; readonly path: string }
  | {
      readonly kind: 'remapped'
      readonly path: string
      readonly originalPath: string
      readonly hint: string
    }
  | { readonly kind: 'error'; readonly message: string }

async function defaultPathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch (err) {
    void err
    return false
  }
}

function stripTrailingSlashes(p: string): string {
  const trimmed = p.replace(/\/+$/, '')
  return trimmed || '/'
}

function matchesHostRepoPrefix(rawPath: string, hostRoot: string): boolean {
  if (rawPath === hostRoot) return true
  if (rawPath.startsWith(`${hostRoot}/`)) return true
  return false
}

async function verifyRealpathContainment(
  containerRoot: string,
  hostRoot: string,
  mapped: string,
  realpathFn: (targetPath: string) => Promise<string>,
): Promise<string | null> {
  try {
    const [realRoot, realTarget] = await Promise.all([realpathFn(containerRoot), realpathFn(mapped)])
    const cleanRealRoot = stripTrailingSlashes(realRoot)
    const cleanRealTarget = stripTrailingSlashes(realTarget)
    if (cleanRealTarget !== cleanRealRoot && !cleanRealTarget.startsWith(`${cleanRealRoot}/`)) {
      return `路径安全校验失败：符号链接超出容器仓库根目录 ${containerRoot}，已拒绝访问`
    }
    return null
  } catch (err) {
    void err
    return `容器内仓库路径为 ${containerRoot}（${hostRoot} 是宿主机路径），无法解析目标路径 ${mapped}，请改用 ${containerRoot}/...`
  }
}

function mapHostSubpathToContainer(
  trimmed: string,
  hostRoot: string,
  containerRoot: string,
): { readonly ok: true; readonly mapped: string } | { readonly ok: false; readonly message: string } {
  if (trimmed.includes('\0') || trimmed.includes('\\')) {
    return {
      ok: false,
      message: `非法路径字符：已拒绝将 "${trimmed}" 映射到容器仓库路径 ${containerRoot}`,
    }
  }
  const rawSegments = trimmed
    .slice(hostRoot.length)
    .split('/')
    .filter((seg) => seg.length > 0)
  if (rawSegments.some((seg) => seg === '..')) {
    return {
      ok: false,
      message: `非法路径穿越：禁止在宿主机路径 ${hostRoot} 中使用 ".."，请改用容器内路径 ${containerRoot}/...`,
    }
  }
  const cleanSegments = rawSegments.filter((seg) => seg !== '.')
  const mapped = cleanSegments.length === 0 ? containerRoot : posix.join(containerRoot, ...cleanSegments)
  if (mapped !== containerRoot && !mapped.startsWith(`${containerRoot}/`)) {
    return {
      ok: false,
      message: `路径安全校验失败：目标路径超出容器仓库根目录 ${containerRoot}`,
    }
  }
  return { ok: true, mapped }
}

export async function resolveContainerHostRepoPath(
  rawPath: string,
  opts?: ContainerHostPathOptions,
): Promise<ContainerHostPathResolution> {
  const trimmed = rawPath.trim()
  if (!trimmed) return { kind: 'passthrough', path: trimmed }

  const containerRoot = stripTrailingSlashes(opts?.containerRoot ?? CONTAINER_REPO_ROOT)
  const hostRoot = stripTrailingSlashes(opts?.hostRoot ?? resolveHostRepoRoot())
  if (!matchesHostRepoPrefix(trimmed, hostRoot)) return { kind: 'passthrough', path: trimmed }

  const exists = opts?.pathExists ?? defaultPathExists
  const [containerExists, hostExists] = await Promise.all([exists(containerRoot), exists(hostRoot)])
  if (!containerExists || hostExists) return { kind: 'passthrough', path: trimmed }

  const mappedRes = mapHostSubpathToContainer(trimmed, hostRoot, containerRoot)
  if (!mappedRes.ok) return { kind: 'error', message: mappedRes.message }
  const { mapped } = mappedRes

  if (!(await exists(mapped))) {
    return {
      kind: 'error',
      message: `容器内仓库路径为 ${containerRoot}（${hostRoot} 是宿主机路径），映射路径 ${mapped} 在容器内不存在，请改用 ${containerRoot}/...`,
    }
  }

  const realpathFn = opts?.resolveRealpath ?? (opts?.pathExists ? undefined : realpath)
  if (realpathFn) {
    const realErr = await verifyRealpathContainment(containerRoot, hostRoot, mapped, realpathFn)
    if (realErr) return { kind: 'error', message: realErr }
  }

  return {
    kind: 'remapped',
    path: mapped,
    originalPath: trimmed,
    hint: `[path-hint] 容器内仓库路径为 ${containerRoot}（${hostRoot} 是宿主机路径），已自动规范化为 ${mapped}`,
  }
}
