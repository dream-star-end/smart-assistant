import { constants, accessSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { createLogger } from '../logger.js'

const log = createLogger({ module: 'mcpMemoryEntry' })

/** One warning per process: the tsx fallback is expected only in dev trees
 * that never built dist/; on a release it means the build hook regressed. */
let warnedTsxFallback = false

/**
 * Resolve the bundled `openclaude-memory` MCP entry without importing a
 * runner. Keeping this helper runner-neutral prevents Cursor/Codex adapters
 * from creating a runtime dependency cycle through subprocessRunner.
 */
export function resolveMcpMemoryEntry(claudeCodePath?: string): string | null {
  const moduleDir = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:')
  const candidates: string[] = [
    resolve(moduleDir, '../../mcp-memory/src/index.ts'),
    resolve(process.cwd(), 'packages/mcp-memory/src/index.ts'),
  ]
  if (claudeCodePath) {
    candidates.push(resolve(claudeCodePath, '..', 'openclaude/packages/mcp-memory/src/index.ts'))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export type McpMemoryLaunch = {
  /** Absolute command to spawn (node for the bundle / tsx fallback) or `npx`. */
  command: string
  args: string[]
  /** The file actually executed (cjs bundle or ts entry) — for logging/tests. */
  entry: string
  /** True when launching the prebuilt CJS bundle (fast path, ~no cold start). */
  bundled: boolean
  /**
   * True when `entry` is the zero-dependency stdio proxy (`oc-memory-proxy.cjs`) that
   * attaches to the container-wide `oc-memory-daemon` instead of hosting a full
   * per-session MCP server (OCV5-1153 / P1-5b). Absent/false = legacy per-session server.
   */
  daemonProxy?: boolean
}

/**
 * Daemon kill switch (OCV5-1153): `OC_MCP_MEMORY_DAEMON=0|false|off|no` makes every
 * launch resolve to the legacy per-session `oc-memory-mcp.cjs` stdio server again —
 * no restart of anything but the next engine spawn is needed. Default: on.
 */
export function isMcpMemoryDaemonEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = (env.OC_MCP_MEMORY_DAEMON ?? '').trim().toLowerCase()
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no')
}

const BUNDLE_NODE_BIN = '/usr/local/bin/node'

function readableFile(path: string): boolean {
  try {
    accessSync(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the full launch descriptor for the openclaude-memory MCP server.
 *
 * Fast path: the release-built CJS bundle (`dist/oc-memory-mcp.cjs`) run by
 * `/usr/local/bin/node` — avoids the ~7s tsx cold start that grok/cursor pay
 * on every turn and CCB/codex pay on every engine spawn. Release builds
 * assert the bundle exists (fail-loud), so the tsx fallback below only runs
 * in trees that never built dist/.
 *
 * The bundle command is fixed to `/usr/local/bin/node` (runtime-image node,
 * same absolute path grok/cursor/zcode configs always used). When that binary
 * does not exist (host dev layouts), the bundle fast path is skipped so each
 * consumer keeps its exact historical fallback shape:
 *   - `fallback: 'node-tsx'` (grok/cursor/zcode): `node <tsx-cli> <entry>`,
 *     requires the co-located tsx CLI — else null (no MCP), as before.
 *   - `fallback: 'npx-tsx'` (CCB/codex): `npx tsx <entry>`, as before.
 */
export function resolveMcpMemoryLaunch(
  claudeCodePath: string | undefined,
  opts: {
    fallback: 'node-tsx' | 'npx-tsx'
    nodeBin?: string
    /** Supplied by the same launch environment used for the accompanying platform projection. */
    env: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
  },
): McpMemoryLaunch | null {
  const platform = opts.platform ?? process.platform
  const nodeBin = opts.nodeBin ?? (platform === 'win32' ? process.execPath : BUNDLE_NODE_BIN)
  const moduleDir = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:')
  const bundleCandidates: string[] = []
  if (claudeCodePath) {
    bundleCandidates.push(
      resolve(claudeCodePath, '..', 'openclaude/packages/mcp-memory/dist/oc-memory-mcp.cjs'),
    )
  }
  bundleCandidates.push(
    resolve(moduleDir, '../../mcp-memory/dist/oc-memory-mcp.cjs'),
    resolve(process.cwd(), 'packages/mcp-memory/dist/oc-memory-mcp.cjs'),
  )
  if (existsSync(nodeBin)) {
    for (const bundle of bundleCandidates) {
      if (readableFile(bundle)) {
        // The proxy lives next to the server bundle (same dist/) and re-launches it with
        // `--daemon` / as the legacy fallback, so both must come from one build.
        const proxy = resolve(dirname(bundle), 'oc-memory-proxy.cjs')
        if (isMcpMemoryDaemonEnabled(opts.env) && readableFile(proxy)) {
          return { command: nodeBin, args: [proxy], entry: proxy, bundled: true, daemonProxy: true }
        }
        return { command: nodeBin, args: [bundle], entry: bundle, bundled: true }
      }
    }
  }
  const entry = resolveMcpMemoryEntry(claudeCodePath)
  if (!entry) return null
  if (!warnedTsxFallback) {
    warnedTsxFallback = true
    log.warn('openclaude-memory MCP bundle missing — falling back to tsx (~7s cold start)', {
      fallback: opts.fallback,
      entry,
    })
  }
  if (opts.fallback === 'npx-tsx') {
    return {
      command: platform === 'win32' ? 'npx.cmd' : 'npx',
      args: ['tsx', entry],
      entry,
      bundled: false,
    }
  }
  const tsxCli = resolve(dirname(entry), '../../../node_modules/tsx/dist/cli.mjs')
  if (!existsSync(tsxCli)) return null
  return { command: nodeBin, args: [tsxCli, entry], entry, bundled: false }
}
