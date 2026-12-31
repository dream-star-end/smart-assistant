import { type ContextFeature, resolveContextFeature } from '@openclaude/protocol/portable'

export function contextFeature(name: ContextFeature, env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveContextFeature(name, env.OC_CONTEXT_GOVERNANCE)
}
