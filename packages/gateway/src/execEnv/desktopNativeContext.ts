/** Desktop readiness is a local capability check, never a synthetic model turn. */
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { isRecord } from './desktopNodeToolHelpers.js'
import {
  DESKTOP_NODE_TOOL_NAMES,
  DesktopNodeToolHost,
  isDesktopExecEnvEnabled,
  resolveDesktopExecutionRoot,
} from './desktopNodeToolHost.js'
import type { Cc5HostProfile } from './remoteToolCatalog.js'

interface DesktopContextProbe {
  readonly env: NodeJS.ProcessEnv
  readonly workspaceDir: string
  readonly disallowedTools: readonly string[]
  readonly prepare: (sessionDir: string, cwd: string) => Promise<{
    mcpConfigPath: string
    settingsPath: string
  }>
}

function requireReady(condition: unknown): asserts condition {
  if (!condition) throw new Error('DESKTOP_TOOL_CONTEXT_UNAVAILABLE')
}

async function checkNativeHost(profile: Cc5HostProfile): Promise<void> {
  // No inherited cwd, additional roots, environment secrets, approval bridge or shell command.
  const host = new DesktopNodeToolHost(profile)
  try {
    const tools = await host.tools()
    requireReady(DESKTOP_NODE_TOOL_NAMES.every(name => tools.some(tool => tool.name === name)))
    const id = { nativeSessionId: 'desktop-preflight', turnKey: '0'.repeat(64) }
    const file = { file_path: 'probe.txt' }
    const write = await host.execute('Write', { ...file, content: 'ready' }, { ...id, toolUseId: 'write' })
    requireReady(!write.isError)
    const read = await host.execute('Read', file, { ...id, toolUseId: 'read' })
    requireReady(!read.isError && read.content[0]?.text === '1\tready')
  } finally {
    await host.close()
  }
}

async function checkDirectories({ env, workspaceDir }: DesktopContextProbe): Promise<void> {
  const home = env.OPENCLAUDE_HOME?.trim()
  requireReady(isDesktopExecEnvEnabled(env) && home && isAbsolute(home) && isAbsolute(workspaceDir))
  requireReady(workspaceDir === env.OPENCLAUDE_DEFAULT_WORKSPACE)
  requireReady((await lstat(home)).isDirectory() && (await lstat(workspaceDir)).isDirectory())
  const profile = await realpath(home)
  requireReady(dirname(await realpath(workspaceDir)) === profile)
  // The first real lane creates a fresh subdirectory here, not in the user's project.
  const root = resolveDesktopExecutionRoot(env)
  await mkdir(root, { recursive: true, mode: 0o700 })
  requireReady((await lstat(root)).isDirectory() && dirname(await realpath(root)) === profile)
  await rmdir(await mkdtemp(join(root, '.preflight-')))
}

/** Validate both per-session artifacts and the native host; never expose paths or OS errors. */
export async function probeDesktopNativeContext(input: DesktopContextProbe): Promise<void> {
  try {
    await checkDirectories(input)
    const sessionDir = await mkdtemp(resolve(tmpdir(), 'openclaude-desktop-preflight-'))
    try {
      const cwd = await mkdtemp(join(input.workspaceDir, '.preflight-'))
      try {
        const paths = await input.prepare(sessionDir, cwd)
        const manifest: unknown = JSON.parse(await readFile(paths.mcpConfigPath, 'utf8'))
        const settings: unknown = JSON.parse(await readFile(paths.settingsPath, 'utf8'))
        requireReady(isRecord(manifest) && isRecord(manifest.mcpServers) && !Object.keys(manifest.mcpServers).length)
        requireReady(isRecord(settings) && typeof settings.cleanupPeriodDays === 'number')
        await checkNativeHost({ ...paths, cwd, disallowedTools: [...input.disallowedTools] })
      } finally {
        await rm(cwd, { recursive: true, force: true })
      }
    } finally {
      await rm(sessionDir, { recursive: true, force: true })
    }
  } catch {
    throw new Error('DESKTOP_TOOL_CONTEXT_UNAVAILABLE')
  }
}
