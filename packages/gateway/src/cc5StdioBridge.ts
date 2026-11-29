/**
 * Retired legacy `cc5-interactive-v1` stdio bridge entrypoint (`OCV5-928`).
 * Retained as a minimal fail-closed stub so container precompiled artifact checks
 * (`build-container-gateway.mjs`, `v5-runtime-release-lib.sh`) remain green.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { AuthorityKeyring } from '@openclaude/protocol'
import type { Cc5BridgeBinding } from './cc5BridgePort.js'
import type { Cc5HostProfile } from './execEnv/remoteToolCatalog.js'

export interface Cc5LaneProfile {
  version: 1
  platformPrompt: string
  host: Cc5HostProfile
}

export function readCc5LaneProfile(path: string): Cc5LaneProfile {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let value: Cc5LaneProfile
    try {
      const meta = fstatSync(fd)
      if (!meta.isFile() || meta.uid !== process.getuid?.() || (meta.mode & 0o077) || meta.size > 1048576) {
        throw new Error('invalid')
      }
      value = JSON.parse(readFileSync(fd, 'utf8')) as Cc5LaneProfile
    } finally {
      closeSync(fd)
    }
    const host = value?.host
    if (
      value?.version !== 1 ||
      typeof value.platformPrompt !== 'string' ||
      !host ||
      typeof host !== 'object' ||
      Object.keys(value).sort().join(',') !== 'host,platformPrompt,version' ||
      Object.keys(host).sort().join(',') !== 'cwd,disallowedTools,mcpConfigPath,settingsPath' ||
      typeof host.cwd !== 'string' ||
      !isAbsolute(host.cwd) ||
      [host.mcpConfigPath, host.settingsPath].some(
        (item) => item !== null && (typeof item !== 'string' || !isAbsolute(item)),
      ) ||
      !Array.isArray(host.disallowedTools) ||
      host.disallowedTools.some((item) => typeof item !== 'string')
    ) {
      throw new Error('invalid')
    }
    return value
  } catch {
    throw new Error('CC5_LANE_PROFILE_INVALID')
  }
}

export async function runCc5StdioBridge(_input: {
  binding: Readonly<Cc5BridgeBinding>
  sessionKey: string
  stdin: Readable
  stdout: Writable
  socketPath?: string
  signal?: AbortSignal
  tools?: {
    keyring: AuthorityKeyring
    executionRoot?: string
    lane: Cc5LaneProfile
  }
}): Promise<void> {
  throw new Error('CC5_INTERACTIVE_BRIDGE_RETIRED')
}
