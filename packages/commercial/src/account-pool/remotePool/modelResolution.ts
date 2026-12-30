/**
 * Remote driver v4 upstream model alias & node default driverContext resolution (`OCV5-749`, R12).
 */
import { readBoxBridgeMod, type BoxBridgeMod } from '@openclaude/gateway/box-bridge'
import type { RemoteProbeSnapshot } from '@openclaude/protocol'
import {
  isValidRemoteCliPath,
  normalizeRemoteNodeOs,
  type RemoteNodeOs,
  resolveRemoteHomeDir,
} from '../remoteBrainPoolModels.js'

export interface DefaultDriverContextForNodeInput {
  readonly driverId: string
  readonly sshUser: string
  readonly profileName: string
  readonly controllerSha256: string
  readonly cliVersion?: string | null
  readonly includeBridgeFiles?: boolean
  readonly nodeOs?: RemoteNodeOs
  readonly homeDir?: string | null
  readonly cliPath?: string | null
}

export function resolveProbedUpstreamModel(
  driverId: string,
  rawUpstreamModelId: string,
  snapshot: RemoteProbeSnapshot,
): string | null {
  if (snapshot.models.some((m) => m.upstreamModelId === rawUpstreamModelId)) {
    return rawUpstreamModelId
  }
  if (driverId === 'cc') {
    if (
      /^claude-sonnet-/.test(rawUpstreamModelId) &&
      snapshot.models.some((m) => m.upstreamModelId === 'sonnet')
    ) {
      return 'sonnet'
    }
    if (
      /^claude-haiku-/.test(rawUpstreamModelId) &&
      snapshot.models.some((m) => m.upstreamModelId === 'haiku')
    ) {
      return 'haiku'
    }
    if (
      /^claude-opus-/.test(rawUpstreamModelId) &&
      snapshot.models.some((m) => m.upstreamModelId === 'opus')
    ) {
      return 'opus'
    }
  }
  if (driverId === 'antigravity') {
    const slug = rawUpstreamModelId.trim().toLowerCase().replace(/-remote$/, '')
    const candidates: string[] = []
    if (slug === 'antigravity-orchestrator-carbon' || slug === 'gemini-pro-orchestrator') {
      candidates.push('gemini-pro-orchestrator')
    } else if (slug === 'antigravity-orchestrator-neon' || slug === 'gemini-pro-orchestrator-neon') {
      candidates.push('gemini-pro-orchestrator-neon')
    } else {
      const bare = slug.replace(/^antigravity-/, '').replace(/5\.5$/, '5-5')
      const base = bare.replace(/-(?:low|medium|high|xhigh|max)$/, '')
      candidates.push(bare, `${bare}-medium`, `${bare}-high`, base, `${base}-medium`, `${base}-high`)
    }
    for (const cand of candidates) {
      if (snapshot.models.some((m) => m.upstreamModelId === cand)) {
        return cand
      }
    }
  }
  return null
}

export async function buildBridgeFilesForDriver(driverId: string): Promise<Record<string, string> | undefined> {
  if (driverId !== 'cc') return undefined
  return bridgeFilesForBundle(await readBoxBridgeMod())
}

function bridgeFilesForBundle(mod: BoxBridgeMod): Record<string, string> {
  const bridgeFiles: Record<string, string> = {
    'host.py': Buffer.from(mod.hostPy, 'utf8').toString('base64'),
  }
  for (const [rel, b64] of Object.entries(mod.files)) {
    bridgeFiles[`mod/oc-bridge/${rel}`] = b64
  }
  return bridgeFiles
}

export async function buildDefaultDriverContextForNode(
  input: DefaultDriverContextForNodeInput,
): Promise<Record<string, unknown>> {
  const build = await prepareNodeContext(input)
  return build(input.cliVersion)
}

/**
 * A probe, its policy sample and its recorded driver context must describe
 * the same bridge, even if the assets change during the external call.
 * Bind one immutable-by-ownership bundle to this probe (not a global cache).
 */
export async function prepareNodeContext(input: DefaultDriverContextForNodeInput) {
  const bundle = input.driverId === 'cc' ? await readBoxBridgeMod() : undefined
  return (cliVersion?: string | null) => renderNodeContext({ ...input, cliVersion }, bundle)
}

function renderNodeContext(
  input: DefaultDriverContextForNodeInput,
  bundle: BoxBridgeMod | undefined,
): Record<string, unknown> {
  const nodeOs = normalizeRemoteNodeOs(input.nodeOs)
  const home = resolveRemoteHomeDir(input.sshUser, nodeOs, input.homeDir)
  const mcpClientPath = `/opt/openclaude/remote-driver/${input.controllerSha256}/core/mcp_client.py`
  const explicitCliPath =
    typeof input.cliPath === 'string' && input.cliPath.trim().length > 0
      ? input.cliPath.trim()
      : undefined
  if (explicitCliPath && !isValidRemoteCliPath(explicitCliPath, nodeOs, home)) {
    throw new Error('REMOTE_NODE_CLI_PATH_INVALID')
  }
  if (input.driverId === 'cc') {
    if (!bundle) throw new Error('BOX_INTERACTIVE_MOD_MISSING')
    const bridgeFiles = input.includeBridgeFiles ? bridgeFilesForBundle(bundle) : undefined
    if (nodeOs === 'darwin') {
      return {
        mcpClientPath,
        cliPath: explicitCliPath ?? `${home}/.local/bin/claude`,
        accountHome: home,
        profileName: input.profileName,
        bridgeSha256: bundle.sha256,
        ...(bridgeFiles ? { bridgeFiles } : {}),
      }
    }
    const cliVer =
      typeof input.cliVersion === 'string' && input.cliVersion.trim().length > 0
        ? input.cliVersion.trim()
        : '2.1.316'
    return {
      mcpClientPath,
      cliPath: explicitCliPath ?? `${home}/.oc-remote-cc/claude-${cliVer}`,
      accountHome: home,
      profileName: input.profileName,
      bridgeSha256: bundle.sha256,
      ...(bridgeFiles ? { bridgeFiles } : {}),
    }
  }
  if (input.driverId === 'codex') {
    if (nodeOs === 'darwin') {
      return {
        mcpClientPath,
        cliPath: explicitCliPath ?? '/opt/homebrew/bin/codex',
        codexHome: `${home}/.oc-remote-codex/profiles/${input.profileName}/codex-home`,
      }
    }
    return {
      mcpClientPath,
      cliPath: explicitCliPath ?? '/usr/bin/codex',
      nativePath:
        '/usr/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex',
      codexHome: `${home}/.oc-remote-codex/profiles/${input.profileName}/codex-home`,
    }
  }
  if (input.driverId === 'antigravity') {
    if (nodeOs === 'darwin') {
      return {
        mcpClientPath,
        cliPath: explicitCliPath ?? `${home}/.local/bin/agy`,
        accountHome: home,
        profileName: input.profileName,
      }
    }
    return {
      mcpClientPath,
      cliPath: explicitCliPath ?? `${home}/.local/bin/agy`,
      qemuPath: `${home}/.local/lib/antigravity-compat/usr/bin/qemu-x86_64-static`,
      accountHome: home,
      profileName: input.profileName,
    }
  }
  return { mcpClientPath }
}
