/** Compatibility wrapper preserving ambient `process.env` default for legacy callers. */
import { fileURLToPath } from 'node:url'
import type { Cc5HostProfile } from './execEnv/remoteToolCatalog.js'
import {
  RemoteToolHost,
  type RemoteToolHostOptions,
  buildToolHostChildEnv,
} from './execEnv/remoteToolHost.js'

const DEFAULT_SUPERVISOR_PATH = fileURLToPath(
  new URL('../../../scripts/agent-remote/cc5-toolhost-supervisor.py', import.meta.url),
)

export function cc5ToolHostChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildToolHostChildEnv(source)
}

export class Cc5ToolHost extends RemoteToolHost {
  constructor(
    root: string,
    lifecycleId: string,
    profile: Cc5HostProfile,
    onPermission?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>,
    environment?: NodeJS.ProcessEnv,
    options?: RemoteToolHostOptions,
  ) {
    super(root, lifecycleId, profile, onPermission, environment ?? process.env, {
      ...options,
      supervisorPath: options?.supervisorPath ?? DEFAULT_SUPERVISOR_PATH,
    })
  }
}
