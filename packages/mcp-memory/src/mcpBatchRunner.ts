import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  buildMinimalMcpEnv,
  isReadOnlyTurnEnv,
  loadMcpBatchServers,
  type BatchMcpServerConfig,
} from './mcpBatchConfig.js'
import {
  AsyncSemaphore,
  BatchTimeoutError,
  ControlledOutputBuffer,
  MAX_STEP_RESULT_BYTES,
  MAX_TOTAL_OUTPUT_BYTES,
  MCP_BATCH_USAGE,
  MaxCallsExceededError,
  type ParsedMcpBatchCliArgs,
  ReadOnlyTurnForbiddenError,
  type SandboxBridge,
  clampPositiveInt,
  combineSignals,
  forceTerminatePidIfAlive,
  formatTotalOutput,
  hardenBridgeObject,
  parseMcpBatchCliArgs,
  raceWithSignal,
  toAbortError,
  truncateDescription,
  truncateUtf8Bytes,
  unwrapCallToolResult,
} from './mcpBatchHelpers.js'
import { MCP_BATCH_RUNNER_LIMIT_IDS as LIM, mcpBatchRunnerLimits } from './mcpBatchRunnerLimits.js'

export {
  BatchTimeoutError,
  MAX_STEP_RESULT_BYTES,
  MAX_TOTAL_OUTPUT_BYTES,
  MCP_BATCH_USAGE,
  MaxCallsExceededError,
  type ParsedMcpBatchCliArgs,
  ReadOnlyTurnForbiddenError,
  parseMcpBatchCliArgs,
  truncateUtf8Bytes,
}

export const DEFAULT_MAX_CALLS = mcpBatchRunnerLimits.resolve(LIM.defaultMaxCalls)
export const HARD_MAX_CALLS = mcpBatchRunnerLimits.resolve(LIM.hardMaxCalls)
export const DEFAULT_MAX_CONCURRENCY = mcpBatchRunnerLimits.resolve(LIM.defaultMaxConcurrency)
export const HARD_MAX_CONCURRENCY = mcpBatchRunnerLimits.resolve(LIM.hardMaxConcurrency)
export const DEFAULT_STEP_TIMEOUT_MS = mcpBatchRunnerLimits.resolve(LIM.defaultStepTimeoutMs)
export const HARD_MAX_STEP_TIMEOUT_MS = mcpBatchRunnerLimits.resolve(LIM.hardMaxStepTimeoutMs)
export const DEFAULT_TOTAL_TIMEOUT_MS = mcpBatchRunnerLimits.resolve(LIM.defaultTotalTimeoutMs)
export const HARD_MAX_TOTAL_TIMEOUT_MS = mcpBatchRunnerLimits.resolve(LIM.hardMaxTotalTimeoutMs)
const MAX_STDERR_TAIL_BYTES = mcpBatchRunnerLimits.resolve(LIM.maxStderrTailBytes)

export interface SlimToolInfo {
  name: string
  description: string
  inputSchema?: unknown
}

export interface RunMcpBatchOptions {
  /** JavaScript body executed inside controlled node:vm async IIFE. */
  script?: string
  /** Quick action: list external MCP server IDs without executing a script. */
  listServers?: boolean
  /** Quick action: list slim tool definitions for a single external MCP server. */
  listToolsServerId?: string
  /** Explicit `--mcp-config <path>` file. */
  mcpConfigPath?: string
  /** Optional `--servers a,b` allowlist. */
  servers?: string[]
  /** Override discovered servers directly (useful for programmatic callers / tests). */
  serverConfigs?: Map<string, BatchMcpServerConfig>
  /** Environment dictionary (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv
  /** Agent ID override. */
  agentId?: string
  /** Max `mcp.call` invocations (default 25, hard cap 50). */
  maxCalls?: number
  /** Max concurrent in-flight `mcp.call` invocations (default 4, hard cap 5). */
  maxConcurrency?: number
  /** Max duration per `mcp.call` / `mcp.tools` step (default 60000ms, hard cap 120000ms). */
  stepTimeoutMs?: number
  /** Max overall batch execution duration (default 180000ms, hard cap 300000ms). */
  timeoutMs?: number
}

export interface RunMcpBatchResult {
  output: string
  truncated: boolean
  totalBytes: number
  callCount: number
  servers: string[]
}

// --list-tools is machine-readable: do not cut through JSON when a catalog is
// oversized. Keep the tool names first, then restore complete definitions that fit.
function formatToolCatalog(server: string, tools: SlimToolInfo[]) {
  const full = { server, tools }
  let totalBytes = 0
  for (const indent of [2, 0]) {
    const output = `${JSON.stringify(full, null, indent)}\n`
    totalBytes = Buffer.byteLength(output)
    if (totalBytes <= MAX_TOTAL_OUTPUT_BYTES) return { output, totalBytes, truncated: false }
  }
  const kept: SlimToolInfo[] = []
  const page = {
    server, tools: kept, truncated: true, totalBytes, totalTools: tools.length,
    notice: 'Output limit reached; some details or tools omitted. Use mcp.tools(serverId) in a script to select entries.',
  }
  let room = MAX_TOTAL_OUTPUT_BYTES - Buffer.byteLength(JSON.stringify(page)) - 1
  if (room < 0) throw new Error('--list-tools server identifier exceeds the output budget')
  for (const { name } of tools) {
    const entry = { name, description: '' }
    const cost = Buffer.byteLength(JSON.stringify(entry)) + (kept.length ? 1 : 0)
    if (cost > room) break
    kept.push(entry)
    room -= cost
  }
  for (let i = 0; i < kept.length; i++) {
    const cost = Buffer.byteLength(JSON.stringify(tools[i])) - Buffer.byteLength(JSON.stringify(kept[i]))
    if (cost > room) continue
    kept[i] = tools[i]!
    room -= cost
  }
  return { output: `${JSON.stringify(page)}\n`, totalBytes, truncated: true }
}

interface ManagedMcpClient {
  client: Client
  transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport
  getPid: () => number | null
  stderrTail: () => string
}

class LazyMcpClientPool {
  private readonly pending = new Map<string, Promise<ManagedMcpClient>>()
  private readonly live = new Set<ManagedMcpClient>()
  private closed = false

  constructor(
    private readonly servers: Map<string, BatchMcpServerConfig>,
    private readonly baseEnv: NodeJS.ProcessEnv | undefined,
  ) {}

  getClient(serverId: string, signal: AbortSignal): Promise<ManagedMcpClient> {
    if (this.closed) {
      return Promise.reject(new Error('MCP client pool is already closed'))
    }
    const cfg = this.servers.get(serverId)
    if (!cfg) {
      const avail = [...this.servers.keys()].join(', ') || '(none)'
      return Promise.reject(new Error(`Unknown MCP server "${serverId}" (available: ${avail})`))
    }
    const existing = this.pending.get(serverId)
    if (existing) return existing

    const connecting = this.connectServer(cfg, signal).catch((err) => {
      this.pending.delete(serverId)
      throw err
    })
    this.pending.set(serverId, connecting)
    return connecting
  }

  private async connectServer(
    cfg: BatchMcpServerConfig,
    signal: AbortSignal,
  ): Promise<ManagedMcpClient> {
    let stderrBuf = ''
    let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport
    let getPid: () => number | null = () => null

    if (cfg.transport === 'stdio') {
      if (!cfg.command) {
        throw new Error(`MCP server "${cfg.id}" missing command for stdio transport`)
      }
      const stdioTransport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        env: buildMinimalMcpEnv(this.baseEnv, cfg.env),
        cwd: cfg.cwd,
        stderr: 'pipe',
      })
      // Always drain stderr so chatty MCP servers never block on a full pipe.
      const stderrStream = stdioTransport.stderr
      if (stderrStream) {
        stderrStream.on('data', (chunk: Buffer | string) => {
          stderrBuf += String(chunk)
          if (stderrBuf.length > MAX_STDERR_TAIL_BYTES) {
            stderrBuf = stderrBuf.slice(-MAX_STDERR_TAIL_BYTES)
          }
        })
      }
      transport = stdioTransport
      getPid = () => stdioTransport.pid
    } else if (cfg.transport === 'http') {
      if (!cfg.url) {
        throw new Error(`MCP server "${cfg.id}" missing url for http transport`)
      }
      transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
      })
    } else {
      if (!cfg.url) {
        throw new Error(`MCP server "${cfg.id}" missing url for sse transport`)
      }
      transport = new SSEClientTransport(new URL(cfg.url), {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
      })
    }

    const client = new Client(
      { name: 'openclaude-mcp-batch', version: '0.1.0' },
      { capabilities: {} },
    )
    const managed: ManagedMcpClient = {
      client,
      transport,
      getPid,
      stderrTail: () => stderrBuf.trim(),
    }
    this.live.add(managed)

    try {
      await raceWithSignal(
        client.connect(transport, { signal }),
        signal,
        `connect to MCP server "${cfg.id}" timed out`,
      )
      if (this.closed) {
        await this.closeOne(managed)
        throw new Error('MCP client pool closed during connect')
      }
      return managed
    } catch (err) {
      await this.closeOne(managed)
      const tail = managed.stderrTail()
      const baseMsg = err instanceof Error ? err.message : String(err)
      throw new Error(
        tail
          ? `Failed to connect to MCP server "${cfg.id}": ${baseMsg} (stderr: ${tail.slice(0, 300)})`
          : `Failed to connect to MCP server "${cfg.id}": ${baseMsg}`,
      )
    }
  }

  private async closeOne(managed: ManagedMcpClient): Promise<void> {
    this.live.delete(managed)
    const pid = managed.getPid()
    let closeTimeout: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        Promise.allSettled([managed.client.close(), managed.transport.close()]),
        new Promise<void>((r) => {
          closeTimeout = setTimeout(r, 1500)
        }),
      ])
    } finally {
      if (closeTimeout) clearTimeout(closeTimeout)
    }
    await forceTerminatePidIfAlive(pid)
  }

  async closeAll(): Promise<void> {
    this.closed = true
    const toClose = [...this.live]
    this.pending.clear()
    await Promise.allSettled(toClose.map((m) => this.closeOne(m)))
  }
}

/**
 * VM-realm bootstrap script: wraps the private host bridge so user code ONLY
 * ever touches VM-realm functions, Promises, Errors, and JSON-cloned values.
 * Combined with `codeGeneration: { strings: false, wasm: false }`, this blocks
 * both direct `Function`/`eval` AND prototype-chain host-Function escapes.
 */
const SANDBOX_BOOTSTRAP_SOURCE = `
"use strict";
(function installSandbox(bridge) {
  const VmPromise = Promise;
  const VmError = Error;
  const vmJsonParse = JSON.parse;
  const vmJsonStringify = JSON.stringify;
  const vmObjectCreate = Object.create;
  const vmObjectFreeze = Object.freeze;
  const vmObjectDefineProperty = Object.defineProperty;
  const vmString = String;
  const vmNumber = Number;

  function formatArg(arg) {
    if (typeof arg === 'string') return arg;
    if (arg === undefined) return 'undefined';
    if (arg === null) return 'null';
    if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') {
      return vmString(arg);
    }
    if (arg instanceof VmError) {
      return arg.message ? (arg.name + ': ' + arg.message) : vmString(arg);
    }
    try {
      return vmJsonStringify(arg);
    } catch {
      return vmString(arg);
    }
  }

  function formatArgs(args) {
    const parts = [];
    for (let i = 0; i < args.length; i += 1) {
      parts.push(formatArg(args[i]));
    }
    return parts.join(' ');
  }

  const mcpApi = vmObjectCreate(null);
  mcpApi.servers = function servers() {
    return vmJsonParse(bridge.servers());
  };
  mcpApi.tools = function tools(serverId) {
    return new VmPromise(function (resolve, reject) {
      bridge.tools(
        vmString(serverId),
        function onOk(jsonText) {
          try {
            resolve(vmJsonParse(jsonText));
          } catch (e) {
            reject(new VmError(vmString(e && e.message ? e.message : e)));
          }
        },
        function onErr(errText) {
          reject(new VmError(vmString(errText)));
        },
      );
    });
  };
  mcpApi.call = function call(serverId, toolName, args) {
    let argsJson = '{}';
    if (args !== undefined) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return VmPromise.reject(new VmError('mcp.call args must be a plain object'));
      }
      try {
        argsJson = vmJsonStringify(args);
      } catch (e) {
        return VmPromise.reject(
          new VmError('Failed to serialize mcp.call args: ' + vmString(e && e.message ? e.message : e)),
        );
      }
    }
    return new VmPromise(function (resolve, reject) {
      bridge.call(
        vmString(serverId),
        vmString(toolName),
        argsJson,
        function onOk(jsonText) {
          try {
            resolve(jsonText === 'undefined' ? undefined : vmJsonParse(jsonText));
          } catch (e) {
            reject(new VmError(vmString(e && e.message ? e.message : e)));
          }
        },
        function onErr(errText) {
          reject(new VmError(vmString(errText)));
        },
      );
    });
  };
  vmObjectFreeze(mcpApi);

  const consoleApi = vmObjectCreate(null);
  consoleApi.log = function log() {
    bridge.log('log', formatArgs(arguments));
  };
  consoleApi.warn = function warn() {
    bridge.log('warn', formatArgs(arguments));
  };
  consoleApi.error = function error() {
    bridge.log('error', formatArgs(arguments));
  };
  vmObjectFreeze(consoleApi);

  function print() {
    bridge.log('log', formatArgs(arguments));
  }

  function sleep(ms) {
    return new VmPromise(function (resolve, reject) {
      bridge.sleep(
        vmNumber(ms),
        function onOk() {
          resolve(undefined);
        },
        function onErr(errText) {
          reject(new VmError(vmString(errText)));
        },
      );
    });
  }

  vmObjectDefineProperty(globalThis, 'mcp', {
    value: mcpApi,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  vmObjectDefineProperty(globalThis, 'console', {
    value: consoleApi,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  vmObjectDefineProperty(globalThis, 'print', {
    value: print,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  vmObjectDefineProperty(globalThis, 'sleep', {
    value: sleep,
    writable: false,
    enumerable: true,
    configurable: false,
  });

  return function serializeReturnValue(value) {
    if (value === undefined) return undefined;
    if (typeof value === 'string') return value;
    try {
      const json = vmJsonStringify(value, null, 2);
      return json === undefined ? vmString(value) : json;
    } catch {
      return vmString(value);
    }
  };
})
`

export async function runMcpBatch(options: RunMcpBatchOptions): Promise<RunMcpBatchResult> {
  const env = options.env

  // First security gate: fail-closed on read-only / advisor turns.
  if (isReadOnlyTurnEnv(env)) {
    throw new ReadOnlyTurnForbiddenError()
  }

  const maxCalls = clampPositiveInt(
    options.maxCalls,
    DEFAULT_MAX_CALLS,
    HARD_MAX_CALLS,
    '--max-calls',
  )
  const maxConcurrency = clampPositiveInt(
    options.maxConcurrency,
    DEFAULT_MAX_CONCURRENCY,
    HARD_MAX_CONCURRENCY,
    '--max-concurrency',
  )
  const stepTimeoutMs = clampPositiveInt(
    options.stepTimeoutMs,
    DEFAULT_STEP_TIMEOUT_MS,
    HARD_MAX_STEP_TIMEOUT_MS,
    '--step-timeout-ms',
  )
  const totalTimeoutMs = clampPositiveInt(
    options.timeoutMs,
    DEFAULT_TOTAL_TIMEOUT_MS,
    HARD_MAX_TOTAL_TIMEOUT_MS,
    '--timeout-ms',
  )

  const serversMap =
    options.serverConfigs ??
    (
      await loadMcpBatchServers({
        mcpConfigPath: options.mcpConfigPath,
        env,
        agentId: options.agentId,
        serverFilter: options.servers,
      })
    ).servers

  const serverIds = [...serversMap.keys()].sort()

  if (options.listServers) {
    const raw = `${JSON.stringify({ servers: serverIds }, null, 2)}\n`
    const formatted = formatTotalOutput(raw, Buffer.byteLength(raw, 'utf8'))
    return {
      output: formatted.output,
      truncated: formatted.truncated,
      totalBytes: formatted.totalBytes,
      callCount: 0,
      servers: serverIds,
    }
  }

  const totalController = new AbortController()
  const totalTimer = setTimeout(() => {
    totalController.abort(new BatchTimeoutError(`batch exceeded total timeout (${totalTimeoutMs}ms)`))
  }, totalTimeoutMs)

  const pool = new LazyMcpClientPool(serversMap, env)
  const semaphore = new AsyncSemaphore(maxConcurrency)
  const outputBuffer = new ControlledOutputBuffer()
  const activeSleeps = new Set<NodeJS.Timeout>()
  let callCount = 0

  const listToolsForServer = async (serverId: string): Promise<SlimToolInfo[]> => {
    const { signal, cleanup } = combineSignals(
      totalController.signal,
      Math.min(stepTimeoutMs, totalTimeoutMs),
      `mcp.tools("${serverId}") timed out after ${stepTimeoutMs}ms`,
    )
    try {
      const managed = await pool.getClient(serverId, signal)
      const listed = await raceWithSignal(
        managed.client.listTools(undefined, { signal, timeout: stepTimeoutMs }),
        signal,
        `mcp.tools("${serverId}") timed out after ${stepTimeoutMs}ms`,
      )
      return (listed.tools ?? []).map((t) => ({
        name: t.name,
        description: truncateDescription(t.description),
        inputSchema: t.inputSchema,
      }))
    } finally {
      cleanup()
    }
  }

  const callToolOnServer = async (
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    // Check and reserve step quota synchronously before awaiting semaphore.
    if (totalController.signal.aborted) {
      throw toAbortError(totalController.signal.reason, 'batch execution timed out')
    }
    if (callCount >= maxCalls) {
      throw new MaxCallsExceededError(maxCalls)
    }
    callCount += 1

    await semaphore.acquire(totalController.signal)
    const { signal, cleanup } = combineSignals(
      totalController.signal,
      Math.min(stepTimeoutMs, totalTimeoutMs),
      `mcp.call("${serverId}", "${toolName}") timed out after ${stepTimeoutMs}ms`,
    )
    try {
      const managed = await pool.getClient(serverId, signal)
      const rawRes = await raceWithSignal(
        managed.client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { signal, timeout: stepTimeoutMs },
        ),
        signal,
        `mcp.call("${serverId}", "${toolName}") timed out after ${stepTimeoutMs}ms`,
      )
      return unwrapCallToolResult(serverId, toolName, rawRes)
    } finally {
      cleanup()
      semaphore.release()
    }
  }

  try {
    if (options.listToolsServerId !== undefined) {
      const targetId = options.listToolsServerId.trim()
      if (!targetId) throw new Error('--list-tools requires a <serverId>')
      const tools = await listToolsForServer(targetId)
      const formatted = formatToolCatalog(targetId, tools)
      return {
        output: formatted.output,
        truncated: formatted.truncated,
        totalBytes: formatted.totalBytes,
        callCount: 0,
        servers: serverIds,
      }
    }

    const script = options.script
    if (!script || !script.trim()) {
      throw new Error('mcp-batch requires --script <code_or_@file> or JavaScript code on stdin')
    }

    const bridge = hardenBridgeObject({
      servers: () => JSON.stringify(serverIds),
      tools: (serverId, onOk, onErr) => {
        listToolsForServer(serverId).then(
          (tools) => onOk(JSON.stringify(tools)),
          (err) => onErr(err instanceof Error ? err.message : String(err)),
        )
      },
      call: (serverId, toolName, argsJson, onOk, onErr) => {
        let parsedArgs: Record<string, unknown> = {}
        try {
          const parsed = JSON.parse(argsJson) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedArgs = parsed as Record<string, unknown>
          }
        } catch (err) {
          onErr(err instanceof Error ? err.message : String(err))
          return
        }
        callToolOnServer(serverId, toolName, parsedArgs).then(
          (value) => onOk(value === undefined ? 'undefined' : JSON.stringify(value)),
          (err) => onErr(err instanceof Error ? err.message : String(err)),
        )
      },
      log: (level, text) => {
        const prefix = level === 'warn' ? '[warn] ' : level === 'error' ? '[error] ' : ''
        outputBuffer.appendLine(`${prefix}${text}`)
      },
      sleep: (ms, onOk, onErr) => {
        if (!Number.isFinite(ms) || ms < 0) {
          onErr(`sleep(ms) requires a non-negative finite number (got ${String(ms)})`)
          return
        }
        if (totalController.signal.aborted) {
          onErr(toAbortError(totalController.signal.reason, 'batch timed out').message)
          return
        }
        const delay = Math.min(Math.floor(ms), totalTimeoutMs)
        const onAbort = () => {
          clearTimeout(timer)
          activeSleeps.delete(timer)
          onErr(toAbortError(totalController.signal.reason, 'batch timed out').message)
        }
        const timer = setTimeout(() => {
          totalController.signal.removeEventListener('abort', onAbort)
          activeSleeps.delete(timer)
          onOk()
        }, delay)
        activeSleeps.add(timer)
        totalController.signal.addEventListener('abort', onAbort, { once: true })
      },
    })

    // Pure null-prototype context with dynamic code generation & wasm disabled.
    const ctx = vm.createContext(Object.create(null), {
      name: 'oc-memory-mcp-batch',
      codeGeneration: { strings: false, wasm: false },
    })
    const bootstrapScript = new vm.Script(SANDBOX_BOOTSTRAP_SOURCE, {
      filename: 'mcp-batch-bootstrap.js',
    })
    const installer = bootstrapScript.runInContext(ctx, { timeout: 2000 }) as (
      b: SandboxBridge,
    ) => (val: unknown) => string | undefined
    const serializeReturnValue = installer(bridge)

    const wrappedSource = `(async () => {\n"use strict";\n${script}\n})()`
    const userScript = new vm.Script(wrappedSource, {
      filename: 'mcp-batch-script.js',
    })

    const executionPromise = Promise.resolve(
      userScript.runInContext(ctx, { timeout: totalTimeoutMs }),
    )
    const rawReturn = await raceWithSignal(
      executionPromise,
      totalController.signal,
      `batch exceeded total timeout (${totalTimeoutMs}ms)`,
    )
    const serializedReturn = serializeReturnValue(rawReturn)
    const finalized = outputBuffer.finalize(serializedReturn)
    return {
      output: finalized.output,
      truncated: finalized.truncated,
      totalBytes: finalized.totalBytes,
      callCount,
      servers: serverIds,
    }
  } finally {
    clearTimeout(totalTimer)
    for (const timer of activeSleeps) {
      clearTimeout(timer)
    }
    activeSleeps.clear()
    await pool.closeAll()
  }
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function runMcpBatchCli(
  args: string[],
  deps: {
    env?: NodeJS.ProcessEnv
    agentId?: string
    readStdin?: () => Promise<string>
  } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let parsed: ParsedMcpBatchCliArgs
  try {
    parsed = parseMcpBatchCliArgs(args)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { exitCode: 1, stdout: '', stderr: `oc-memory mcp-batch: ${msg}\n` }
  }

  if (parsed.help) {
    return { exitCode: 0, stdout: `${MCP_BATCH_USAGE}\n`, stderr: '' }
  }

  const env = deps.env
  if (isReadOnlyTurnEnv(env)) {
    const err = new ReadOnlyTurnForbiddenError()
    return { exitCode: 1, stdout: '', stderr: `oc-memory mcp-batch: ${err.message}\n` }
  }

  try {
    let script: string | undefined
    if (!parsed.listServers && parsed.listToolsServerId === undefined) {
      if (parsed.scriptArg !== undefined) {
        if (parsed.scriptArg.startsWith('@')) {
          const scriptPath = parsed.scriptArg.slice(1).trim()
          if (!scriptPath) {
            throw new Error('--script @<file> requires a non-empty file path')
          }
          script = await readFile(scriptPath, 'utf8')
        } else {
          script = parsed.scriptArg
        }
      } else {
        const stdinReader = deps.readStdin ?? readStdinText
        script = await stdinReader()
      }
    }

    const res = await runMcpBatch({
      script,
      listServers: parsed.listServers,
      listToolsServerId: parsed.listToolsServerId,
      mcpConfigPath: parsed.mcpConfigPath,
      servers: parsed.servers,
      env,
      agentId: deps.agentId,
      maxCalls: parsed.maxCalls,
      maxConcurrency: parsed.maxConcurrency,
      stepTimeoutMs: parsed.stepTimeoutMs,
      timeoutMs: parsed.timeoutMs,
    })

    return { exitCode: 0, stdout: res.output, stderr: '' }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { exitCode: 1, stdout: '', stderr: `oc-memory mcp-batch: ${msg}\n` }
  }
}
