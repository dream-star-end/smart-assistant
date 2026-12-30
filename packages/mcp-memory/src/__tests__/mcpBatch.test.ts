import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildMinimalMcpEnv,
  isReadOnlyTurnEnv,
  loadMcpBatchServers,
} from '../mcpBatchConfig.js'
import { truncateDescription, unwrapCallToolResult } from '../mcpBatchHelpers.js'
import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_STEP_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  HARD_MAX_CONCURRENCY,
  HARD_MAX_STEP_TIMEOUT_MS,
  HARD_MAX_TOTAL_TIMEOUT_MS,
  MAX_STEP_RESULT_BYTES,
  MAX_TOTAL_OUTPUT_BYTES,
  ReadOnlyTurnForbiddenError,
  runMcpBatch,
  runMcpBatchCli,
} from '../mcpBatchRunner.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const TSX = join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs')
const CLI_ENTRY = join(REPO_ROOT, 'packages/mcp-memory/src/ocMemoryCli.ts')
const CJS_BUNDLE = join(REPO_ROOT, 'packages/mcp-memory/dist/oc-memory.cjs')

/**
 * Minimal real stdio MCP server (JSON-RPC 2.0 over newline-delimited stdin/stdout)
 * used for true end-to-end tests: env echo, concurrency tracking, delays, large payloads,
 * PID reporting, and spawn-marker verification for lazy connections.
 */
const MOCK_STDIO_MCP_SERVER_JS = `
const fs = require('node:fs');
const readline = require('node:readline');

if (process.env.MOCK_SPAWN_MARKER_FILE) {
  fs.writeFileSync(process.env.MOCK_SPAWN_MARKER_FILE, String(process.pid), 'utf8');
}
if (process.env.MOCK_PID_FILE) {
  fs.writeFileSync(process.env.MOCK_PID_FILE, String(process.pid), 'utf8');
}

let inFlight = 0;
let peakInFlight = 0;
let totalCalls = 0;

const TOOLS = [
  {
    name: 'echo_env',
    description: 'Return process.env keys and values seen by this MCP subprocess',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_item',
    description: 'Fetch a mock item by id with a numeric score',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number' }, delayMs: { type: 'number' } },
      required: ['id'],
    },
  },
  {
    name: 'slow_op',
    description: 'Sleep for delayMs while tracking concurrent in-flight calls',
    inputSchema: {
      type: 'object',
      properties: { delayMs: { type: 'number' }, tag: { type: 'string' } },
    },
  },
  {
    name: 'get_stats',
    description: 'Return peakInFlight and totalCalls observed by this server',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'big_text',
    description: '文'.repeat(4094) + '🚀',
    inputSchema: {
      type: 'object',
      properties: { bytes: { type: 'number' } },
    },
  },
  {
    name: 'fail_tool',
    description: 'Return an MCP isError response',
    inputSchema: { type: 'object', properties: {} },
  },
];

for (let i = 0; i < Number(process.env.MOCK_EXTRA_TOOLS || 0); i++) {
  TOOLS.push({
    name: 'extra_' + i,
    description: '长'.repeat(4096),
    inputSchema: { type: 'object', properties: {} },
  });
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || id === undefined) {
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    totalCalls += 1;
    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    try {
      if (name === 'echo_env') {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(process.env) }] },
        });
        return;
      }
      if (name === 'get_item') {
        const delayMs = Number(args.delayMs || 0);
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        const itemId = Number(args.id || 0);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  id: itemId,
                  score: itemId * 10,
                  label: 'item-' + itemId,
                }),
              },
            ],
          },
        });
        return;
      }
      if (name === 'slow_op') {
        const delayMs = Number(args.delayMs || 100);
        await new Promise((r) => setTimeout(r, delayMs));
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  tag: args.tag || 'ok',
                  pid: process.pid,
                  peakInFlight,
                }),
              },
            ],
          },
        });
        return;
      }
      if (name === 'get_stats') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ peakInFlight, totalCalls, pid: process.pid }) }],
          },
        });
        return;
      }
      if (name === 'big_text') {
        const bytes = Number(args.bytes || 24000);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'X'.repeat(bytes) }],
          },
        });
        return;
      }
      if (name === 'fail_tool') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'intentional mock failure' }],
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Unknown tool: ' + name },
      });
    } finally {
      inFlight -= 1;
    }
    return;
  }
  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Method not found: ' + method },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleRequest(msg).catch((err) => {
    if (msg && msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err) } });
    }
  });
});
`

function writeMockServerScript(dir: string): string {
  const file = join(dir, 'mock-mcp-server.cjs')
  writeFileSync(file, MOCK_STDIO_MCP_SERVER_JS, 'utf8')
  return file
}

function runSpawnedCli(
  entryArgs: string[],
  options: {
    env?: NodeJS.ProcessEnv
    stdinText?: string
  } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, entryArgs, {
      cwd: REPO_ROOT,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.once('error', reject)
    child.once('close', (code) => done({ code, stdout, stderr }))
    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText, 'utf8')
    }
    child.stdin.end()
  })
}

describe('OCV5-980 Step 2: oc-memory mcp-batch', () => {
  test('fail-closed on read-only turns (OC_READ_ONLY_TURN=1 & OPENCLAUDE_ADVISOR_READ_ONLY=1)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-batch-ro-'))
    try {
      const serverScript = writeMockServerScript(dir)
      const markerFile = join(dir, 'should-never-spawn.pid')
      const cfgFile = join(dir, 'mcp-config.json')
      writeFileSync(
        cfgFile,
        JSON.stringify({
          mcpServers: {
            mock: {
              command: process.execPath,
              args: [serverScript],
              env: { MOCK_SPAWN_MARKER_FILE: markerFile },
            },
          },
        }),
      )

      assert.equal(isReadOnlyTurnEnv({ OC_READ_ONLY_TURN: '1' }), true)
      assert.equal(isReadOnlyTurnEnv({ OPENCLAUDE_ADVISOR_READ_ONLY: '1' }), true)
      assert.equal(isReadOnlyTurnEnv({ OC_READ_ONLY_TURN: '0' }), false)

      for (const roEnv of [
        { PATH: process.env.PATH, OC_READ_ONLY_TURN: '1' },
        { PATH: process.env.PATH, OPENCLAUDE_ADVISOR_READ_ONLY: '1' },
      ]) {
        await assert.rejects(
          () =>
            runMcpBatch({
              mcpConfigPath: cfgFile,
              script: 'return await mcp.call("mock", "get_item", { id: 1 })',
              env: roEnv,
            }),
          (err: unknown) => {
            assert.ok(err instanceof ReadOnlyTurnForbiddenError)
            assert.match(err.message, /\[READ_ONLY_TURN_FORBIDDEN\]/)
            return true
          },
        )

        const cliRes = await runMcpBatchCli(
          ['--mcp-config', cfgFile, '--list-servers'],
          { env: roEnv },
        )
        assert.equal(cliRes.exitCode, 1)
        assert.match(cliRes.stderr, /\[READ_ONLY_TURN_FORBIDDEN\]/)
      }

      // Neither check may spawn the external MCP server
      assert.equal(existsSync(markerFile), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('minimal env isolation: blocks parent secrets and passes only allowlist + server.env', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-batch-env-'))
    try {
      const serverScript = writeMockServerScript(dir)
      const cfgFile = join(dir, 'mcp-config.json')
      writeFileSync(
        cfgFile,
        JSON.stringify({
          mcpServers: {
            envcheck: {
              command: process.execPath,
              args: [serverScript],
              env: {
                CUSTOM_MCP_KEY: 'allowed-server-secret',
                MOCK_LABEL: 'v1',
              },
            },
          },
        }),
      )

      const poisonedParentEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: dir,
        LANG: 'C.UTF-8',
        OPENCLAUDE_GATEWAY_TOKEN: 'secret-gw-token',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        OPENAI_API_KEY: 'sk-openai-secret',
        OPENCLAUDE_TOOL_BROKER_TOKEN: 'broker-secret',
        OPENCLAUDE_TOOL_BROKER_MCP_TOKEN: 'octm1.secret',
        DATABASE_URL: 'postgres://user:pass@localhost/db',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
      }

      const unitEnv = buildMinimalMcpEnv(poisonedParentEnv, { CUSTOM_MCP_KEY: 'ok' })
      assert.equal(unitEnv.CUSTOM_MCP_KEY, 'ok')
      assert.equal(unitEnv.PATH, process.env.PATH)
      assert.equal(unitEnv.OPENCLAUDE_GATEWAY_TOKEN, undefined)
      assert.equal(unitEnv.ANTHROPIC_API_KEY, undefined)
      assert.equal(unitEnv.OPENAI_API_KEY, undefined)
      assert.equal(unitEnv.OPENCLAUDE_TOOL_BROKER_TOKEN, undefined)
      assert.equal(unitEnv.DATABASE_URL, undefined)

      // Real subprocess proof via mock stdio MCP echo_env tool
      const res = await runMcpBatch({
        mcpConfigPath: cfgFile,
        env: poisonedParentEnv,
        script: 'return await mcp.call("envcheck", "echo_env")',
      })

      const childEnv = JSON.parse(res.output) as Record<string, string | undefined>
      assert.equal(childEnv.CUSTOM_MCP_KEY, 'allowed-server-secret')
      assert.equal(childEnv.MOCK_LABEL, 'v1')
      assert.equal(childEnv.HOME, dir)
      assert.equal(childEnv.OPENCLAUDE_GATEWAY_TOKEN, undefined)
      assert.equal(childEnv.ANTHROPIC_API_KEY, undefined)
      assert.equal(childEnv.OPENAI_API_KEY, undefined)
      assert.equal(childEnv.OPENCLAUDE_TOOL_BROKER_TOKEN, undefined)
      assert.equal(childEnv.OPENCLAUDE_TOOL_BROKER_MCP_TOKEN, undefined)
      assert.equal(childEnv.DATABASE_URL, undefined)
      assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('node:vm sandbox blocks process, require, Function/eval, prototype-chain escape, and dynamic import', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-batch-vm-'))
    try {
      const serverScript = writeMockServerScript(dir)
      const cfgFile = join(dir, 'mcp-config.json')
      writeFileSync(
        cfgFile,
        JSON.stringify({
          mcpServers: {
            mock: { command: process.execPath, args: [serverScript] },
          },
        }),
      )

      const res = await runMcpBatch({
        mcpConfigPath: cfgFile,
        script: `
          const checks = {};
          checks.noProcess = typeof process === 'undefined';
          checks.noRequire = typeof require === 'undefined';
          checks.noBuffer = typeof Buffer === 'undefined';
          checks.noFetch = typeof fetch === 'undefined';
          checks.noGlobalProcess = typeof globalThis.process === 'undefined';

          function expectBlocked(fn) {
            try {
              fn();
              return 'ESCAPED';
            } catch (err) {
              return err.name + ':' + err.message;
            }
          }

          checks.directFunction = expectBlocked(() => Function('return process')());
          checks.directEval = expectBlocked(() => eval('1 + 1'));
          checks.objProtoEscape = expectBlocked(() => ({}).constructor.constructor('return process')());
          checks.asyncProtoEscape = expectBlocked(() => (async () => {}).constructor('return process')());
          checks.mcpCallProtoEscape = expectBlocked(() => mcp.call.constructor('return process')());

          const item = await mcp.call('mock', 'get_item', { id: 7 });
          checks.returnedObjProtoEscape = expectBlocked(() => item.constructor.constructor('return process')());

          try {
            await import('node:fs');
            checks.dynamicImport = 'ESCAPED';
          } catch (err) {
            checks.dynamicImport = err.name + ':' + err.message;
          }

          return checks;
        `,
      })

      const checks = JSON.parse(res.output) as Record<string, unknown>
      assert.equal(checks.noProcess, true)
      assert.equal(checks.noRequire, true)
      assert.equal(checks.noBuffer, true)
      assert.equal(checks.noFetch, true)
      assert.equal(checks.noGlobalProcess, true)
      assert.match(String(checks.directFunction), /EvalError/)
      assert.match(String(checks.directEval), /EvalError/)
      assert.match(String(checks.objProtoEscape), /EvalError/)
      assert.match(String(checks.asyncProtoEscape), /EvalError/)
      assert.match(String(checks.mcpCallProtoEscape), /EvalError/)
      assert.match(String(checks.returnedObjProtoEscape), /EvalError/)
      assert.notEqual(checks.dynamicImport, 'ESCAPED')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('end-to-end stdio MCP batch: lazy connect, mcp.servers(), mcp.tools(), concurrent Promise.all aggregation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-batch-e2e-'))
    try {
      const serverScript = writeMockServerScript(dir)
      const unusedMarker = join(dir, 'unused-server-spawned.pid')
      const usedPidFile = join(dir, 'used-server.pid')
      const cfgFile = join(dir, 'mcp-config.json')
      writeFileSync(
        cfgFile,
        JSON.stringify({
          mcpServers: {
            'openclaude-memory': {
              command: process.execPath,
              args: [serverScript],
              env: { MOCK_SPAWN_MARKER_FILE: unusedMarker },
            },
            analytics: {
              command: process.execPath,
              args: [serverScript],
              env: { MOCK_PID_FILE: usedPidFile },
            },
            unused: {
              command: process.execPath,
              args: [serverScript],
              env: { MOCK_SPAWN_MARKER_FILE: unusedMarker },
            },
          },
        }),
      )

      const res = await runMcpBatch({
        mcpConfigPath: cfgFile,
        script: `
          const servers = mcp.servers();
          const tools = await mcp.tools('analytics');
          const ids = [1, 2, 3, 4, 5];
          const items = await Promise.all(ids.map((id) => mcp.call('analytics', 'get_item', { id })));
          const totalScore = items.reduce((sum, item) => sum + item.score, 0);
          return {
            servers,
            toolNames: tools.map((t) => t.name),
            count: items.length,
            totalScore,
          };
        `,
      })

      assert.equal(res.callCount, 5)
      assert.equal(res.truncated, false)
      const parsed = JSON.parse(res.output) as {
        servers: string[]
        toolNames: string[]
        count: number
        totalScore: number
      }
      assert.deepEqual(parsed.servers, ['analytics', 'unused'])
      assert.ok(parsed.toolNames.includes('get_item'))
      assert.equal(parsed.count, 5)
      assert.equal(parsed.totalScore, 150)

      // Lazy connect: unused server (and excluded openclaude-memory) never spawned!
      assert.equal(existsSync(unusedMarker), false)

      // Cleanup: used server child process must be gone after runMcpBatch returns
      assert.equal(existsSync(usedPidFile), true)
      const spawnedPid = Number.parseInt(
        (await import('node:fs')).readFileSync(usedPidFile, 'utf8').trim(),
        10,
      )
      assert.ok(spawnedPid > 0)
      let stillAlive = false
      try {
        process.kill(spawnedPid, 0)
        stillAlive = true
      } catch {
        stillAlive = false
      }
      assert.equal(stillAlive, false, `expected child MCP pid ${spawnedPid} to be terminated`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('localized descriptions and structured results survive up to their respective limits', () => {
    assert.equal(truncateDescription(`${'文'.repeat(4092)}🚀abc`), `${'文'.repeat(4092)}...`)
    const room = MAX_STEP_RESULT_BYTES - Buffer.byteLength(JSON.stringify({ text: '' }))
    const payload = { text: '界'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3) }
    const json = JSON.stringify(payload)
    assert.equal(Buffer.byteLength(json), 64 * 1024)
    assert.deepEqual(unwrapCallToolResult('mock', 'data', { structuredContent: payload }), payload)
    assert.deepEqual(unwrapCallToolResult('mock', 'data', { content: [{ type: 'text', text: json }] }), payload)
    const over = unwrapCallToolResult('mock', 'data', { structuredContent: { text: `${payload.text}x` } })
    assert.ok(typeof over === 'string' && Buffer.byteLength(over) <= MAX_STEP_RESULT_BYTES)
    assert.ok(over.endsWith(`[truncated: step result ${MAX_STEP_RESULT_BYTES + 1} bytes]`))
    assert.doesNotMatch(over, /\uFFFD/)
  })

  test('--list-tools keeps valid JSON and all names when full definitions exceed the output budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-batch-catalog-'))
    try {
      const script = writeMockServerScript(dir)
      const result = await runMcpBatch({
        listToolsServerId: 'mock',
        serverConfigs: new Map([['mock', {
          id: 'mock', enabled: true, transport: 'stdio' as const, command: process.execPath,
          args: [script], env: { MOCK_EXTRA_TOOLS: '32' },
        }]]),
      })
      assert.equal(result.truncated, true)
      assert.ok(result.totalBytes > MAX_TOTAL_OUTPUT_BYTES)
      assert.ok(Buffer.byteLength(result.output) <= MAX_TOTAL_OUTPUT_BYTES)
      const page = JSON.parse(result.output)
      assert.equal(page.truncated, true)
      assert.equal(page.totalBytes, result.totalBytes)
      assert.match(page.notice, /omitted/)
      assert.equal(page.tools.length, page.totalTools)
      assert.equal(page.tools[0].inputSchema.type, 'object')
      assert.equal(page.tools.at(-1).name, 'extra_31')
      assert.equal(page.tools.at(-1).inputSchema, undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('multi-step defaults leave room for slow reads without raising the hard ceilings', () => {
    assert.deepEqual([DEFAULT_MAX_CONCURRENCY, DEFAULT_STEP_TIMEOUT_MS, DEFAULT_TOTAL_TIMEOUT_MS], [4, 60_000, 180_000])
    assert.deepEqual([HARD_MAX_CONCURRENCY, HARD_MAX_STEP_TIMEOUT_MS, HARD_MAX_TOTAL_TIMEOUT_MS], [5, 120_000, 300_000])
  })

  test('hard limits: maxCalls, maxConcurrency, step/total timeouts, step & total output truncation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-batch-limits-'))
    try {
      const serverScript = writeMockServerScript(dir)
      const cfgFile = join(dir, 'mcp-config.json')
      writeFileSync(
        cfgFile,
        JSON.stringify({
          mcpServers: {
            mock: { command: process.execPath, args: [serverScript] },
          },
        }),
      )

      // 1) maxCalls exceeded
      await assert.rejects(
        () =>
          runMcpBatch({
            mcpConfigPath: cfgFile,
            maxCalls: 3,
            script: `
              for (let i = 1; i <= 4; i++) {
                await mcp.call('mock', 'get_item', { id: i });
              }
            `,
          }),
        /\[MAX_CALLS_EXCEEDED\]/,
      )

      // 2) maxConcurrency enforcement: 6 parallel calls with maxConcurrency=2 => peakInFlight <= 2
      const concRes = await runMcpBatch({
        mcpConfigPath: cfgFile,
        maxConcurrency: 2,
        script: `
          await Promise.all([1, 2, 3, 4, 5, 6].map((i) =>
            mcp.call('mock', 'slow_op', { delayMs: 90, tag: 't' + i })
          ));
          return await mcp.call('mock', 'get_stats');
        `,
      })
      const stats = JSON.parse(concRes.output) as { peakInFlight: number; totalCalls: number }
      assert.equal(stats.totalCalls, 7)
      assert.equal(stats.peakInFlight, 2, `expected peakInFlight=2, got ${stats.peakInFlight}`)

      // 3) stepTimeoutMs aborts slow step promptly
      const stepStart = Date.now()
      await assert.rejects(
        () =>
          runMcpBatch({
            mcpConfigPath: cfgFile,
            stepTimeoutMs: 250,
            timeoutMs: 5000,
            script: `return await mcp.call('mock', 'slow_op', { delayMs: 5000 });`,
          }),
        /\[BATCH_TIMEOUT\]/,
      )
      assert.ok(Date.now() - stepStart < 2500, 'step timeout should abort promptly')

      // 4) total timeoutMs aborts batch promptly (including sleep)
      const totalStart = Date.now()
      await assert.rejects(
        () =>
          runMcpBatch({
            mcpConfigPath: cfgFile,
            timeoutMs: 250,
            script: `await sleep(5000); return 'unreachable';`,
          }),
        /\[BATCH_TIMEOUT\]/,
      )
      assert.ok(Date.now() - totalStart < 2000, 'total timeout should abort promptly')

      // 5) One byte over the step budget must be explicitly marked.
      const stepBytes = MAX_STEP_RESULT_BYTES + 1
      const stepTruncRes = await runMcpBatch({
        mcpConfigPath: cfgFile,
        script: `
          const big = await mcp.call('mock', 'big_text', { bytes: ${stepBytes} });
          return { len: big.length, hasMarker: big.includes('[truncated: step result ${stepBytes} bytes]') };
        `,
      })
      const stepInfo = JSON.parse(stepTruncRes.output) as { len: number; hasMarker: boolean }
      assert.equal(stepInfo.hasMarker, true)
      assert.equal(stepInfo.len, MAX_STEP_RESULT_BYTES)

      // 6) Count UTF-8 bytes including print's newline, not UTF-16 code units.
      const charsPerLine = (MAX_TOTAL_OUTPUT_BYTES / 4 - 1) / Buffer.byteLength('界')
      const full = `for (let i = 0; i < 4; i++) print('界'.repeat(${charsPerLine}));`
      const exact = await runMcpBatch({ mcpConfigPath: cfgFile, script: full })
      assert.equal(exact.truncated, false)
      assert.equal(Buffer.byteLength(exact.output), 256 * 1024)
      const totalTruncRes = await runMcpBatch({
        mcpConfigPath: cfgFile,
        script: `${full} return '';`,
      })
      assert.equal(totalTruncRes.truncated, true)
      assert.equal(totalTruncRes.totalBytes, MAX_TOTAL_OUTPUT_BYTES + 1)
      assert.ok(Buffer.byteLength(totalTruncRes.output) <= MAX_TOTAL_OUTPUT_BYTES)
      assert.doesNotMatch(totalTruncRes.output, /\uFFFD/)
      assert.match(totalTruncRes.output, /\[truncated: total \d+ bytes\]/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('config discovery priority, openclaude-memory exclusion, array/object formats, http/sse parsing, openclaude.json + agents.yaml fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-batch-cfg-'))
    try {
      const ocHome = join(dir, 'oc-home')
      const fs = await import('node:fs')
      fs.mkdirSync(ocHome, { recursive: true })

      // Fallback openclaude.json + agents.yaml
      writeFileSync(
        join(ocHome, 'openclaude.json'),
        JSON.stringify({
          version: 1,
          provider: 'anthropic',
          mcpServers: [
            { id: 'openclaude-memory', command: 'node', args: ['mem.js'] },
            { id: 'global-universal', command: 'node', args: ['u.js'] },
            { id: 'disabled-srv', command: 'node', args: ['d.js'], enabled: false },
            { id: 'other-provider', command: 'node', args: ['o.js'], provider: 'minimax' },
            { id: 'matching-provider', command: 'node', args: ['m.js'], provider: 'anthropic' },
            {
              id: 'remote-http',
              type: 'http',
              url: 'https://mcp.example.com/v1',
              headers: { Authorization: 'Bearer tok' },
            },
            {
              id: 'remote-sse',
              type: 'sse',
              url: 'https://mcp.example.com/sse',
            },
          ],
        }),
      )
      writeFileSync(
        join(ocHome, 'agents.yaml'),
        [
          'default: main',
          'routes: []',
          'agents:',
          '  - id: researcher',
          '    mcpServers:',
          '      - id: openclaude-memory',
          '        command: node',
          '        args: ["self.js"]',
          '      - id: agent-only-srv',
          '        command: node',
          '        args: ["agent.js"]',
          '      - id: global-universal',
          '        command: node',
          '        args: ["override.js"]',
        ].join('\n'),
      )

      // Cursor config containing ONLY openclaude-memory should fall through to openclaude.json + agents.yaml
      const cursorOnlySelf = join(dir, 'cursor-mcp.json')
      writeFileSync(
        cursorOnlySelf,
        JSON.stringify({
          mcpServers: {
            'openclaude-memory': { command: 'node', args: ['mem.js'] },
          },
        }),
      )

      const fallbackLoaded = await loadMcpBatchServers({
        env: {
          OPENCLAUDE_HOME: ocHome,
          OPENCLAUDE_AGENT_ID: 'researcher',
          OPENCLAUDE_CURSOR_MCP_CONFIG: cursorOnlySelf,
        },
      })
      assert.equal(fallbackLoaded.source, 'openclaude-home')
      assert.equal(fallbackLoaded.servers.has('openclaude-memory'), false)
      assert.equal(fallbackLoaded.servers.has('disabled-srv'), false)
      assert.equal(fallbackLoaded.servers.has('other-provider'), false)
      assert.equal(fallbackLoaded.servers.has('matching-provider'), true)
      assert.equal(fallbackLoaded.servers.has('agent-only-srv'), true)
      assert.deepEqual(fallbackLoaded.servers.get('global-universal')?.args, ['override.js'])
      assert.equal(fallbackLoaded.servers.get('remote-http')?.transport, 'http')
      assert.equal(
        fallbackLoaded.servers.get('remote-http')?.headers?.Authorization,
        'Bearer tok',
      )
      assert.equal(fallbackLoaded.servers.get('remote-sse')?.transport, 'sse')

      // Priority 2: OPENCLAUDE_MCP_CONFIG overrides openclaude.json
      const envCfg = join(dir, 'env-mcp.json')
      writeFileSync(
        envCfg,
        JSON.stringify({
          mcpServers: {
            'openclaude-memory': { command: 'node', args: ['self.js'] },
            fromEnv: { command: 'node', args: ['env.js'] },
          },
        }),
      )
      const envLoaded = await loadMcpBatchServers({
        env: { OPENCLAUDE_HOME: ocHome, OPENCLAUDE_MCP_CONFIG: envCfg },
      })
      assert.equal(envLoaded.source, 'env:OPENCLAUDE_MCP_CONFIG')
      assert.deepEqual([...envLoaded.servers.keys()], ['fromEnv'])

      // Priority 1: explicit --mcp-config (array form) + --servers whitelist
      const cliCfg = join(dir, 'cli-mcp.json')
      writeFileSync(
        cliCfg,
        JSON.stringify({
          mcpServers: [
            { id: 'openclaude-memory', command: 'node', args: ['self.js'] },
            { id: 'alpha', command: 'node', args: ['a.js'] },
            { id: 'beta', command: 'node', args: ['b.js'] },
          ],
        }),
      )
      const cliLoaded = await loadMcpBatchServers({
        mcpConfigPath: cliCfg,
        serverFilter: ['alpha', 'openclaude-memory'],
        env: { OPENCLAUDE_HOME: ocHome, OPENCLAUDE_MCP_CONFIG: envCfg },
      })
      assert.equal(cliLoaded.source, 'cli-flag')
      assert.deepEqual([...cliLoaded.servers.keys()], ['alpha'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('CLI integration: ocMemoryCli.ts & CJS bundle support --help, --list-servers, --list-tools, @script, stdin, and read-only rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-batch-cli-'))
    try {
      const ocHome = join(dir, 'oc-home')
      const serverScript = writeMockServerScript(dir)
      const cfgFile = join(dir, 'mcp-config.json')
      const jsFile = join(dir, 'batch.js')
      writeFileSync(
        cfgFile,
        JSON.stringify({
          mcpServers: {
            'openclaude-memory': { command: process.execPath, args: [serverScript] },
            demo: { command: process.execPath, args: [serverScript] },
          },
        }),
      )
      writeFileSync(
        jsFile,
        'const item = await mcp.call("demo", "get_item", { id: 9 }); return { score: item.score };\n',
      )

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: dir,
        OPENCLAUDE_HOME: ocHome,
        OC_AGENT_ID: 'cli-batch-test',
      }

      // Run spawned CLI integration checks in parallel (tsx cold-start is ~8-10s per spawn)
      const [
        helpRes,
        listServersRes,
        listToolsRes,
        fileScriptRes,
        stdinRes,
        roRes,
        cjsRes,
      ] = await Promise.all([
        runSpawnedCli([TSX, CLI_ENTRY, 'mcp-batch', '--help'], { env: baseEnv }),
        runSpawnedCli(
          [TSX, CLI_ENTRY, 'mcp-batch', '--mcp-config', cfgFile, '--list-servers'],
          { env: baseEnv },
        ),
        runSpawnedCli(
          [TSX, CLI_ENTRY, 'mcp-batch', '--mcp-config', cfgFile, '--list-tools', 'demo'],
          { env: baseEnv },
        ),
        runSpawnedCli(
          [TSX, CLI_ENTRY, 'mcp-batch', '--mcp-config', cfgFile, '--script', `@${jsFile}`],
          { env: baseEnv },
        ),
        runSpawnedCli([TSX, CLI_ENTRY, 'mcp-batch', '--mcp-config', cfgFile], {
          env: baseEnv,
          stdinText:
            'const r = await mcp.call("demo", "get_item", { id: 4 }); print("ok:" + r.score);',
        }),
        runSpawnedCli(
          [TSX, CLI_ENTRY, 'mcp-batch', '--mcp-config', cfgFile, '--list-servers'],
          { env: { ...baseEnv, OC_READ_ONLY_TURN: '1' } },
        ),
        existsSync(CJS_BUNDLE)
          ? runSpawnedCli(
              [CJS_BUNDLE, 'mcp-batch', '--mcp-config', cfgFile, '--script', `@${jsFile}`],
              { env: baseEnv },
            )
          : Promise.resolve(null),
      ])

      assert.equal(helpRes.code, 0, helpRes.stderr)
      assert.match(helpRes.stdout, /oc-memory mcp-batch --list-servers/)
      assert.match(helpRes.stdout, /4096 chars\/description/)
      assert.match(helpRes.stdout, /64 KiB cap\/step/)
      assert.match(helpRes.stdout, /256 KiB cap total/)

      assert.equal(listServersRes.code, 0, listServersRes.stderr)
      assert.deepEqual(JSON.parse(listServersRes.stdout), { servers: ['demo'] })

      assert.equal(listToolsRes.code, 0, listToolsRes.stderr)
      const toolsPayload = JSON.parse(listToolsRes.stdout) as {
        server: string
        tools: Array<{ name: string; description: string }>
      }
      assert.equal(toolsPayload.server, 'demo')
      assert.ok(toolsPayload.tools.some((t) => t.name === 'get_item'))
      assert.equal(toolsPayload.tools.find(t => t.name === 'big_text')?.description, `${'文'.repeat(4094)}🚀`)

      assert.equal(fileScriptRes.code, 0, fileScriptRes.stderr)
      assert.deepEqual(JSON.parse(fileScriptRes.stdout), { score: 90 })

      assert.equal(stdinRes.code, 0, stdinRes.stderr)
      assert.equal(stdinRes.stdout.trim(), 'ok:40')

      assert.equal(roRes.code, 1)
      assert.match(roRes.stderr, /\[READ_ONLY_TURN_FORBIDDEN\]/)

      // Must never touch sessions.db
      assert.equal(existsSync(join(ocHome, 'sessions.db')), false)

      if (cjsRes) {
        assert.equal(cjsRes.code, 0, cjsRes.stderr)
        assert.deepEqual(JSON.parse(cjsRes.stdout), { score: 90 })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
