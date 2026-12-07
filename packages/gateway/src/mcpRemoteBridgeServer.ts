/**
 * Standalone stdio MCP server entrypoint for OpenClaude Remote MCP Bridge.
 *
 * IMPORTANT: `mcpStdioGuard.js` MUST be the very first import so `console.*`
 * output from any dependency is redirected to stderr and never corrupts the
 * stdout JSON-RPC stream.
 */
import './mcpStdioGuard.js'

import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRemoteMcpBridgeServer } from './mcpRemoteBridgeCore.js'

function isDirectExecution(): boolean {
  const argv1 = process.argv[1]
  if (!argv1) return false
  return resolve(argv1) === fileURLToPath(import.meta.url)
}

if (isDirectExecution()) {
  startRemoteMcpBridgeServer().catch((err) => {
    const name = basename(fileURLToPath(import.meta.url))
    process.stderr.write(`[${name}] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
}
