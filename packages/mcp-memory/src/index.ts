#!/usr/bin/env node
/**
 * @openclaude/mcp-memory
 *
 * MCP server that exposes OpenClaude's learning loop to the spawned CCB
 * subprocess. This is how the agent gains the ability to:
 *
 *   • `skill_list`     — discover its own accumulated skills (tier-1 progressive disclosure)
 *   • `skill_search`   — find relevant skills by metadata before loading bodies
 *   • `skill_view`     — load a skill's full instructions (tier-2/3)
 *   • `skill_save`     — distill a successful task into a reusable skill
 *   • `skill_delete`
 *   • reminder / delegate / taskboard tools (see TOOLS below)
 *
 * NOTE: the recall/archival tools (`session_search`, `archival_add`,
 * `archival_search`, `archival_delete`) used to live here too. They were moved
 * OUT of this long-lived stdio server into the one-shot `oc-memory` CLI
 * (packages/mcp-memory/src/ocMemoryCli.ts, shared logic in memoryTools.ts) — a
 * persistent stdio transport is fragile (console pollution or a crash kills the
 * whole transport → codex hangs). The Core `memory` tool (add/replace/remove/read
 * over MEMORY.md/USER.md) has since been RETIRED entirely (memdir refactor):
 * Core memory is now direct file editing under agents/<id>/memory/ + a MEMORY.md
 * index (see @openclaude/storage MemoryDir). skill / reminder / delegate tools
 * remain here (lower frequency, delegate needs the long-lived gateway-callback socket).
 *
 * Configuration: the server is spawned per-session by the gateway with
 *   env OPENCLAUDE_AGENT_ID=<id>   (which agent this subprocess belongs to)
 *   env OPENCLAUDE_HOME=...        (optional override)
 *
 * Protocol: MCP stdio transport, official @modelcontextprotocol/sdk.
 *
 * OCV5-1153 (P1-5b): the server logic lives in ./memoryServer.ts as
 * `createMcpMemoryServer(sessionCtx)`; this file is only the process entry:
 *   • default                  — legacy one-process-per-session stdio server
 *                                (also the OC_MCP_MEMORY_DAEMON=0 rollback path);
 *   • `--daemon [--socket p]`  — container-wide single-instance Unix-socket daemon
 *                                (see ./daemon.ts; clients attach through the
 *                                zero-dependency ./stdioProxy.ts).
 */

// 必须第一个 import:stdout 只留给 JSON-RPC + 未捕获异常不退出(见 mcpStdioGuard 注释)。
import { registerMcpStdioShutdownHook, writeErr } from './mcpStdioGuard.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { runMemoryDaemonFromArgv } from './daemon.js'
import { createMcpMemoryServer, startMarketplaceHubSync } from './memoryServer.js'
import { createMcpSessionContext } from './sessionContext.js'

function runLegacyStdioServer(env: NodeJS.ProcessEnv): void {
  startMarketplaceHubSync()
  const ctx = createMcpSessionContext(env, process.cwd())
  const { server, dispose } = createMcpMemoryServer(ctx)
  const transport = new StdioServerTransport()
  registerMcpStdioShutdownHook(dispose)

  let orphanExitScheduled = false
  const onTransportDisconnect = () => {
    dispose()
    if (orphanExitScheduled) return
    orphanExitScheduled = true
    process.exitCode = 0
    // 自然排空事件循环时立即退出;若仍有残留 ref 句柄,250ms 后强制退出防孤儿驻留。
    const forceExit = setTimeout(() => process.exit(0), 250)
    forceExit.unref()
  }
  transport.onclose = onTransportDisconnect
  process.stdin.once('end', onTransportDisconnect)
  process.stdin.once('close', onTransportDisconnect)

  // No top-level await: the CJS bundle (dist/oc-memory-mcp.cjs) rejects it, and
  // the promise form behaves identically under tsx/ESM.
  server
    .connect(transport)
    .then(() => {
      writeErr(`[mcp-memory] started for agent=${ctx.agentId}`)
    })
    .catch((err: unknown) => {
      dispose()
      writeErr(`[mcp-memory] failed to start: ${String(err)}`)
      process.exit(1)
    })
}

function runMemoryMain(env: NodeJS.ProcessEnv): void {
  if (process.argv.includes('--daemon')) {
    runMemoryDaemonFromArgv(process.argv.slice(2), env)
  } else {
    runLegacyStdioServer(env)
  }
}

runMemoryMain(process.env)
