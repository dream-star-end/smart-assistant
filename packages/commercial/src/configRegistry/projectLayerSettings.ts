/** Host coordination paths and explicit apply switches; never returns API credentials. */
import { join } from 'node:path'

export function hostBin(): string {
  return process.env.OC_HOST_BIN || '/home/agent/.local/bin/host'
}

export function applyArmed(): boolean {
  return process.env.OPENCLAUDE_PROJECT_LAYER_APPLY === '1'
}

export function projectLayerApiBase(): string {
  const base = process.env.OC_PROJECT_LAYER_API_BASE || process.env.OC_GATEWAY_BASE_URL || ''
  if (!base) throw new Error('project_layer_api_base_missing')
  return base.replace(/\/+$/, '')
}

export function allowLiveReadOverride(): boolean {
  return process.env.OC_OCV5_LIVE_READ_ALLOW_OVERRIDE === '1'
}

export function liveReadScriptOverride(): string | undefined {
  return process.env.OC_OCV5_LIVE_READ_SCRIPT?.trim()
}

export function projectManifestRoot(home = process.env.OPENCLAUDE_HOME || ''): string {
  return process.env.OPENCLAUDE_GENERATED_DIR || join(home || '/home/agent/.openclaude', 'generated')
}

export function projectLayerApiToken(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_PROJECT_LAYER_API_TOKEN || env.OC_GATEWAY_TOKEN || ''
}
