import { standbyToolHostSettings } from '../gatewayRuntimeSettings.js'
import { DEFAULT_TOOLHOST_SUPERVISOR_PATH } from './remoteToolHost.js'
import { getSharedStandbyToolHostPool, type StandbyPrewarmOptions } from './remoteToolHostPool.js'
import {
  REMOTE_V4_TOOL_INPUT_MAX_BYTES,
  REMOTE_V4_TOOL_RESULT_MAX_BYTES,
} from './remoteToolPrimitives.js'

export function isStandbyCc5ToolHostEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.OC_CC5_TOOLHOST_STANDBY?.trim().toLowerCase()
  return raw !== '0' && raw !== 'false' && raw !== 'off'
}

export function prewarmStandbyCc5ToolHost(
  executionRoot: string,
  env?: NodeJS.ProcessEnv,
  options?: StandbyPrewarmOptions,
): Promise<boolean> {
  if (!isStandbyCc5ToolHostEnabled(env ?? standbyToolHostSettings())) return Promise.resolve(false)
  return getSharedStandbyToolHostPool().prewarm(executionRoot, env, {
    maxInputBytes: options?.maxInputBytes ?? REMOTE_V4_TOOL_INPUT_MAX_BYTES,
    maxResultBytes: options?.maxResultBytes ?? REMOTE_V4_TOOL_RESULT_MAX_BYTES,
    supervisorPath: options?.supervisorPath ?? DEFAULT_TOOLHOST_SUPERVISOR_PATH,
  })
}
