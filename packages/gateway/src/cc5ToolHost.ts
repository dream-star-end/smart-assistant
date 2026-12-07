/** Compatibility wrapper preserving ambient `process.env` default for legacy callers. */
import { fileURLToPath } from 'node:url'
import type { Cc5HostProfile } from './execEnv/remoteToolCatalog.js'
import {
  RemoteToolHost,
  type RemoteToolHostOptions,
  buildToolHostChildEnv,
} from './execEnv/remoteToolHost.js'
import {
  type StandbyPrewarmOptions,
  type StandbyRemoteToolHostPool,
  disposeSharedStandbyToolHostPool,
  getSharedStandbyToolHostPool,
} from './execEnv/remoteToolHostPool.js'
import {
  REMOTE_V4_TOOL_INPUT_MAX_BYTES,
  REMOTE_V4_TOOL_RESULT_MAX_BYTES,
} from './execEnv/remoteToolPrimitives.js'

const DEFAULT_SUPERVISOR_PATH = fileURLToPath(
  new URL('../../../scripts/agent-remote/cc5-toolhost-supervisor.py', import.meta.url),
)

export function cc5ToolHostChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildToolHostChildEnv(source)
}

export function isStandbyCc5ToolHostEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OC_CC5_TOOLHOST_STANDBY?.trim().toLowerCase()
  return raw !== '0' && raw !== 'false' && raw !== 'off'
}

export function getStandbyCc5ToolHostPool(): StandbyRemoteToolHostPool {
  return getSharedStandbyToolHostPool()
}

export function prewarmStandbyCc5ToolHost(
  executionRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: StandbyPrewarmOptions,
): Promise<boolean> {
  if (!isStandbyCc5ToolHostEnabled(env)) return Promise.resolve(false)
  return getSharedStandbyToolHostPool().prewarm(executionRoot, env, {
    maxInputBytes: options?.maxInputBytes ?? REMOTE_V4_TOOL_INPUT_MAX_BYTES,
    maxResultBytes: options?.maxResultBytes ?? REMOTE_V4_TOOL_RESULT_MAX_BYTES,
    supervisorPath: options?.supervisorPath ?? DEFAULT_SUPERVISOR_PATH,
  })
}

export function disposeStandbyCc5ToolHostPool(): Promise<void> {
  return disposeSharedStandbyToolHostPool()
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
