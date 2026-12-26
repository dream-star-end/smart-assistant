/**
 * Launch descriptor resolver for the container-side Remote MCP stdio bridge
 * (`openclaude-remote-mcp`).
 *
 * Mirrors `engine/memoryMcpLaunch.ts`:
 * - Fast path: precompiled ESM entrypoint (`packages/gateway/dist/mcpRemoteBridgeServer.js`)
 *   launched directly by `/usr/local/bin/node` (zero tsx cold start).
 * - Dev fallback: `node <tsx-cli> <src>` or `npx tsx <src>` when `dist/` is absent.
 *
 * Security invariant ("credentials never enter containers" & "container bearer never in argv/config"):
 * - `buildRemoteMcpBridgeEnv()` NEVER copies raw `OPENCLAUDE_V3_CONTAINER_TOKEN` into MCP config
 *   files or Codex `-c` argv overrides. The bridge resolves container identity via
 *   `resolveConnectorEndpoint()` (preferring `OPENCLAUDE_V3_CONTAINER_TOKEN_FILE` / inherited env
 *   or `<OPENCLAUDE_HOME>/container-auth.json`).
 */
import { mcpBridgeLaunchSettings, mcpEndpointProbeSettings } from './gatewayRuntimeSettings.js'
import { constants, accessSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createLogger } from './logger.js'
import { hasContainerRemoteMcpEndpoint } from './transport/remoteMcpRpc.js'

export {
  OPENCLAUDE_REMOTE_MCP_SERVER_ID,
  OPENCLAUDE_REMOTE_MCP_CODEX_ID,
  OPENCLAUDE_REMOTE_MCP_TOOL_TIMEOUT_SEC,
} from './contracts/engineMcpNames.js'

const log = createLogger({ module: 'mcpRemoteBridgeEntry' })
const BUNDLE_NODE_BIN = '/usr/local/bin/node'

let warnedTsxFallback = false

export type McpRemoteBridgeLaunch = {
  command: string
  args: string[]
  entry: string
  precompiled: boolean
}

function readableFile(path: string): boolean {
  try {
    accessSync(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Returns true when this container has a Master internal proxy endpoint configured
 * (via env or `<OPENCLAUDE_HOME>/container-auth.json`) and the bridge is not explicitly disabled.
 */
export function hasRemoteMcpBridgeEndpoint(
  env: NodeJS.ProcessEnv = mcpEndpointProbeSettings(),
  readFile?: (path: string, encoding: BufferEncoding) => string,
): boolean {
  if (env.OPENCLAUDE_REMOTE_MCP_BRIDGE_DISABLED === '1') return false
  return hasContainerRemoteMcpEndpoint(env, readFile)
}

export function resolveMcpRemoteBridgeEntry(claudeCodePath?: string): string | null {
  const moduleDir = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:')
  const candidates: string[] = [
    resolve(moduleDir, 'mcpRemoteBridgeServer.ts'),
    resolve(moduleDir, '../src/mcpRemoteBridgeServer.ts'),
    resolve(process.cwd(), 'packages/gateway/src/mcpRemoteBridgeServer.ts'),
  ]
  if (claudeCodePath) {
    candidates.push(
      resolve(claudeCodePath, '..', 'openclaude/packages/gateway/src/mcpRemoteBridgeServer.ts'),
    )
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Resolve the launch command + args for `openclaude-remote-mcp`.
 * Prefers precompiled `packages/gateway/dist/mcpRemoteBridgeServer.js` under `/usr/local/bin/node`.
 */
export function resolveMcpRemoteBridgeLaunch(
  claudeCodePath: string | undefined,
  opts: { fallback: 'node-tsx' | 'npx-tsx'; nodeBin?: string },
): McpRemoteBridgeLaunch | null {
  const nodeBin = opts.nodeBin ?? BUNDLE_NODE_BIN
  const moduleDir = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:')
  const distCandidates: string[] = [
    resolve(moduleDir, 'mcpRemoteBridgeServer.js'),
    resolve(moduleDir, '../dist/mcpRemoteBridgeServer.js'),
    resolve(process.cwd(), 'packages/gateway/dist/mcpRemoteBridgeServer.js'),
  ]
  if (claudeCodePath) {
    distCandidates.push(
      resolve(claudeCodePath, '..', 'openclaude/packages/gateway/dist/mcpRemoteBridgeServer.js'),
    )
  }
  if (existsSync(nodeBin)) {
    for (const distEntry of distCandidates) {
      if (readableFile(distEntry)) {
        return { command: nodeBin, args: [distEntry], entry: distEntry, precompiled: true }
      }
    }
  }

  const srcEntry = resolveMcpRemoteBridgeEntry(claudeCodePath)
  if (!srcEntry) return null
  if (!warnedTsxFallback) {
    warnedTsxFallback = true
    log.warn('openclaude-remote-mcp precompiled entry missing — falling back to tsx', {
      fallback: opts.fallback,
      entry: srcEntry,
    })
  }
  if (opts.fallback === 'npx-tsx') {
    return { command: 'npx', args: ['tsx', srcEntry], entry: srcEntry, precompiled: false }
  }
  const tsxCli = resolve(dirname(srcEntry), '../../../node_modules/tsx/dist/cli.mjs')
  if (!existsSync(tsxCli)) return null
  return { command: nodeBin, args: [tsxCli, srcEntry], entry: srcEntry, precompiled: false }
}

/**
 * Build safe non-secret env vars for the Remote MCP bridge subprocess.
 * NEVER copies `OPENCLAUDE_V3_CONTAINER_TOKEN` literal into config files or CLI argv!
 */
export function buildRemoteMcpBridgeEnv(opts: {
  openclaudeHome?: string
  env?: NodeJS.ProcessEnv
} = {}): Record<string, string> {
  const sourceEnv = opts.env ?? mcpBridgeLaunchSettings()
  const out: Record<string, string> = {}
  const openclaudeHome = opts.openclaudeHome?.trim() || sourceEnv.OPENCLAUDE_HOME?.trim()
  if (openclaudeHome) out.OPENCLAUDE_HOME = openclaudeHome
  const masterBaseUrl = sourceEnv.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  if (masterBaseUrl) out.OPENCLAUDE_V3_MASTER_BASE_URL = masterBaseUrl
  const tokenFile = sourceEnv.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE?.trim()
  if (tokenFile) out.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE = tokenFile
  for (const tuningKey of [
    'OPENCLAUDE_REMOTE_MCP_LIST_TTL_MS',
    'OPENCLAUDE_REMOTE_MCP_LIST_TIMEOUT_MS',
    'OPENCLAUDE_REMOTE_MCP_CALL_TIMEOUT_MS',
  ] as const) {
    const val = sourceEnv[tuningKey]?.trim()
    if (val) out[tuningKey] = val
  }
  return out
}
