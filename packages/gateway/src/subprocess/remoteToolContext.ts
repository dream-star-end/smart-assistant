/**
 * Build a remote model's local tool context without spawning the model. The caller
 * holds the returned context until the tool host's process group is verified stopped.
 */
import { identityCompatEnvironment } from '@openclaude/storage'
import type { Cc5HostProfile } from '../execEnv/remoteToolCatalog.js'
import type { LearningContextPaths } from '../learningContextBuilder.js'
import { CCB_PLATFORM_DISALLOWED_TOOLS, type SubprocessRunnerOpts } from '../subprocessSpawnConfig.js'
import { systemHelpEnvironment } from '../contracts/engineSystemHelp.js'

/** Never handed to a remote lane's container tool host: it makes no model calls. */
const CC5_LANE_CREDENTIAL_ENV =
  /^(?:ANTHROPIC_|CLAUDE_CODE_OAUTH|OPENAI_|GEMINI_|GOOGLE_API|NODE_OPTIONS$)|(?:_API_KEY|_AUTH_TOKEN|_SECRET)$/

export function buildRemoteToolLaneEnv(input: {
  opts: SubprocessRunnerOpts
  workingDir: string
  mcpConfigFile: string
  settingsFile: string
  disallowedTools: readonly string[]
}): {
  env: Record<string, string>
  profile: {
    cwd: string
    mcpConfigPath: string
    settingsPath: string
    disallowedTools: string[]
  }
} {
  const laneEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !CC5_LANE_CREDENTIAL_ENV.test(key) &&
      !key.startsWith('OPENCLAUDE_TOOL_BROKER_') &&
      !key.startsWith('OC_TOOL_BROKER_')
    ) {
      laneEnv[key] = value
    }
  }
  Object.assign(laneEnv, {
    OC_SESSION_KEY: input.opts.sessionKey,
    OPENCLAUDE_SESSION_KEY: input.opts.sessionKey,
    OPENCLAUDE_AGENT_ID: input.opts.agentId,
    OC_AGENT_ID: input.opts.agentId,
    OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE: input.opts.systemHelpContextFile ?? '',
    ...systemHelpEnvironment(input.opts.systemHelpContextFile, input.opts.config.gateway?.port),
    ...identityCompatEnvironment(input.opts.identityCompat),
    IS_SANDBOX: '1',
    CLAUDE_CODE_DISABLE_CRON: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  })
  return {
    env: laneEnv,
    profile: {
      cwd: input.workingDir,
      mcpConfigPath: input.mcpConfigFile,
      settingsPath: input.settingsFile,
      disallowedTools: [...input.disallowedTools],
    },
  }
}

interface ToolContextLifecycle {
  refreshMcpCaller: (traceId?: string) => void
  refreshBrokerHook?: (opts?: { readonly force?: boolean; readonly readOnly?: boolean }) => Promise<void>
  revokeBrokerHook?: () => void
  cleanup: () => void
}

export interface RemoteToolContext extends ToolContextLifecycle {
  learning: LearningContextPaths
  profile: Cc5HostProfile
  env: Record<string, string>
}

/** Desktop and container lanes both require the complete artifact pair. Only the
 * prompt-only path can return without settings, and it never acquires a tool lease. */
export async function prepareLaneToolContext(input: Required<ToolContextLifecycle> & {
  opts: SubprocessRunnerOpts
  promptOnly: boolean
  build: () => Promise<LearningContextPaths>
}): Promise<RemoteToolContext> {
  const { opts, refreshMcpCaller, cleanup } = input
  try {
    const learning = await input.build()
    const cwd = learning.workingDir ?? opts.agentBaseDir
    if (input.promptOnly) {
      return {
        learning, env: {}, refreshMcpCaller, cleanup,
        profile: {
          cwd,
          mcpConfigPath: learning.mcpConfigFile ?? null,
          settingsPath: null,
          disallowedTools: [...CCB_PLATFORM_DISALLOWED_TOOLS],
        },
      }
    }
    if (!learning.mcpConfigFile || !learning.settingsFile) throw new Error('CC5_TOOL_CONTEXT_UNAVAILABLE')
    const { env, profile } = buildRemoteToolLaneEnv({
      opts, workingDir: cwd,
      mcpConfigFile: learning.mcpConfigFile, settingsFile: learning.settingsFile,
      disallowedTools: CCB_PLATFORM_DISALLOWED_TOOLS,
    })
    return {
      learning, env, profile, refreshMcpCaller, cleanup,
      refreshBrokerHook: input.refreshBrokerHook,
      revokeBrokerHook: input.revokeBrokerHook,
    }
  } catch (error) {
    cleanup()
    throw error
  }
}
