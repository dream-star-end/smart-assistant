// Session wiring owns the durable home and gateway-managed MCP integrations.
// The engine owns the isolated Pi layout, token file and JSONL transport.
import { identityCompatEnvironment, paths } from '@openclaude/storage'
import { mcpEndpointProbeSettings, piProgramSettings } from '../gatewayRuntimeSettings.js'
import {
  OPENCLAUDE_REMOTE_MCP_TOOL_TIMEOUT_SEC,
  buildRemoteMcpBridgeEnv,
  hasRemoteMcpBridgeEndpoint,
  resolveMcpRemoteBridgeLaunch,
} from '../mcpRemoteBridgeEntry.js'
import {
  type PiPlatformInput, type PiPlatformProjection, ensurePiRoot, projectPiLaunch,
  hasPiGoogleUltraAuth as hasAuth, piAuthJsonPath as authPath, resolvePiCliBinForHome,
} from '../engine/piPlatform.js'

function resolveHome(openClaudeHome?: string, env: NodeJS.ProcessEnv = piProgramSettings()): string {
  return openClaudeHome?.trim() || env.OPENCLAUDE_HOME?.trim() || paths.home
}

export function resolvePiCliBin(env: NodeJS.ProcessEnv = piProgramSettings(), openClaudeHome?: string) {
  return resolvePiCliBinForHome(resolveHome(openClaudeHome, env), env)
}

export function piRoot(openClaudeHome?: string, env: NodeJS.ProcessEnv = piProgramSettings()) {
  return ensurePiRoot(resolveHome(openClaudeHome, env))
}

export function piAuthJsonPath(root = piRoot()) {
  return authPath(root)
}

export function hasPiGoogleUltraAuth(root = piRoot(), providerId?: string) {
  return hasAuth(root, providerId)
}

function remoteServer(claudeCodePath: string | undefined, openClaudeHome: string) {
  const probeEnv = { ...mcpEndpointProbeSettings(), OPENCLAUDE_HOME: openClaudeHome }
  if (!hasRemoteMcpBridgeEndpoint(probeEnv)) return
  const launch = resolveMcpRemoteBridgeLaunch(claudeCodePath, { fallback: 'node-tsx' })
  if (!launch) return
  return {
    command: launch.command,
    args: [...launch.args],
    timeout: OPENCLAUDE_REMOTE_MCP_TOOL_TIMEOUT_SEC,
    env: buildRemoteMcpBridgeEnv({ openclaudeHome: openClaudeHome }),
  }
}

export function projectPiPlatform(input: PiPlatformInput): PiPlatformProjection {
  return projectPiLaunch(input, resolveHome(input.openClaudeHome), {
    identityEnvironment: identityCompatEnvironment, remoteServer,
  })
}
