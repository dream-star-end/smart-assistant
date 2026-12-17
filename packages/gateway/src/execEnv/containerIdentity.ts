// The supervisor sets CLAUDE_CONFIG_DIR even when no container token is ready.
export function hasContainerIdentity(env: NodeJS.ProcessEnv): boolean {
  return !!env.OC_CONTAINER_ID || env.CLAUDE_CONFIG_DIR === '/run/oc/claude-config'
}
