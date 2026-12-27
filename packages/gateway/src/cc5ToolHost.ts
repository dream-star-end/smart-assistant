/** Compatibility wrapper preserving ambient `process.env` default for legacy callers. */
import { localToolHostInheritance } from './settings/toolProcesses.js'
import { standbyToolHostSettings } from './gatewayRuntimeSettings.js'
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
  isStandbyCc5ToolHostEnabled as standbyEnabled,
  prewarmStandbyCc5ToolHost as prewarmStandby,
} from './execEnv/standbyPrewarm.js'

const DEFAULT_SUPERVISOR_PATH = fileURLToPath(
  new URL('../../../scripts/agent-remote/cc5-toolhost-supervisor.py', import.meta.url),
)

export function cc5ToolHostChildEnv(source: NodeJS.ProcessEnv = localToolHostInheritance()): NodeJS.ProcessEnv {
  return buildToolHostChildEnv(source)
}

export function isStandbyCc5ToolHostEnabled(env: NodeJS.ProcessEnv = standbyToolHostSettings()): boolean {
  return standbyEnabled(env)
}

export function prewarmStandbyCc5ToolHost(
  executionRoot: string,
  env?: NodeJS.ProcessEnv,
  options?: StandbyPrewarmOptions,
): Promise<boolean> {
  return prewarmStandby(executionRoot, env, { supervisorPath: DEFAULT_SUPERVISOR_PATH, ...options })
}

export function getStandbyCc5ToolHostPool(): StandbyRemoteToolHostPool {
  return getSharedStandbyToolHostPool()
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
    super(root, lifecycleId, profile, onPermission, environment ?? localToolHostInheritance(), {
      ...options,
      supervisorPath: options?.supervisorPath ?? DEFAULT_SUPERVISOR_PATH,
    })
  }
}
