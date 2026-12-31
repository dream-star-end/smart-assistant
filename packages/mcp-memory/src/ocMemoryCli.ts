/**
 * oc-memory — 容器内长期记忆 CLI(Core / Recall / Archival 三层记忆的一次性入口)。
 *
 * 取代常驻 `openclaude_memory` MCP 里的 memory / session_search / archival_add /
 * archival_search / archival_delete 五个工具。常驻 stdio 传输脆弱(被 console 污染 /
 * 崩溃即整条传输死掉、codex 死等 turn 被掐);一次性进程 —— stdout 是结果文本,无
 * 协议可污染,进程退出即结束。delegate / cron / skill 工具仍留在 MCP server。
 *
 * 用法(memory-management baseline skill 文档化):
 *   oc-memory session-search "<query>" [--limit N] [--agent-id ID] [--summarize]
 *   oc-memory archival-add "<text>" [--tags a,b,c]
 *   oc-memory archival-search "<query>" [--limit N]
 *   oc-memory archival-delete <id>
 *
 * memdir 重构:Core 记忆(旧 `oc-memory memory --action ...`)已退役——Core 记忆改为
 * 「引擎原生直接编辑文件」(agents/<id>/memory/<slug>.md + MEMORY.md 索引)。仍拦截
 * `oc-memory memory ...` 打印中文迁移提示并 exit 2,防旧技能/旧习惯静默失败。
 *
 * 参数字段严格对齐旧 MCP 工具 inputSchema(query / tags / id / limit / agentId /
 * summarize)。输出:handler 返回的 content[0].text 写 stdout;
 * handler 报错(isError)或参数错误 → stderr + exit 1。
 *
 * env:agent 身份 CCB 路径取 ambient OPENCLAUDE_AGENT_ID(与旧 MCP 同源);codex 路径
 * 该 env 被 buildCodexEnv scrub,改取非 scrub 的 OC_AGENT_ID(codexAppServerRunner spawn
 * 时按本 agent 显式注入)。两者皆缺才回落 'main'(与旧 MCP `?? 'main'` 一致)。记忆文件位置
 * 由 OPENCLAUDE_HOME 决定(容器内 = /home/agent/.openclaude;未设时 paths.ts 回落
 * homedir()/.openclaude,容器内两者同路径)。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { captureMemoryCliLaunch, telemetrySessionKey } from './memoryRuntimeSettings.js'
import {
  paths,
  recordMemoryUsageEvent,
  type MemoryUsageOperation,
  type MemoryUsageType,
} from '@openclaude/storage'
import {
  createMemoryToolsContext,
  drainPendingEmbeds,
  handleArchivalAdd,
  handleArchivalDelete,
  handleArchivalSearch,
  handleCoreSearch,
  handleProjectSearch,
  handleSessionSearch,
  toolError,
  type MemoryToolResult,
} from './memoryTools.js'
import {
  gatewayAuthHeaders,
  gatewayBaseUrl,
  gatewayDelegateHeaders,
  postJsonToGateway,
} from './gatewayClient.js'
import {
  resolveDelegateCliForegroundBudgetMs,
  resolveDelegateWaitPollMs,
  runDelegateWaitLoop,
} from './delegateWaitCli.js'
import {
  normalizeDelegateAgentId,
  normalizeDelegateMemberName,
  normalizeDelegateModel,
  normalizeDelegateWorkspace,
  parseDelegateAllowSelf,
  rejectSelfDelegate,
} from './delegateArgs.js'
import {
  readDelegateContextToken,
  requestReviewArgs,
  resolveDelegateCliArgs,
  runDelegateStartAndWait,
  type DelegateCliArgs,
} from './delegateStartCli.js'
import { CONSULT_INVOCATION_HEADER, DELEGATE_CONTEXT_HEADER } from './gatewayClient.js'
import { resolveConsultInvocationId } from './consultInvocation.js'
import { consultAdvisorUntilAdvice, formatConsultAdvisorToolPayload } from './consultAdvisorClient.js'
import { buildMcpSkillStore } from './skillStoreContext.js'
import {
  handleSkillListRead,
  handleSkillSearchRead,
  handleSkillViewRead,
} from './skillReadTools.js'
import { handleMediaIndex, handleMediaSearch } from './mediaTools.js'
import { runWorldFactCliCommand } from './worldFactTools.js'

const TOOL = 'oc-memory'

function fail(msg: string): never {
  process.stderr.write(`${TOOL}: ${msg}\n`)
  process.exit(1)
}

/** Minimal flag parser: `--key value` (value = next arg unless it starts with
 *  `--`, otherwise the flag is a bare boolean → "true"). Positionals collected
 *  in order. Mirrors gateway's ocResearchClient.parseFlags (can't be imported
 *  across the package boundary — mcp-memory does not depend on gateway). */
function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const val = args[i + 1] && !args[i + 1].startsWith('--') ? args[(i += 1)] : 'true'
      flags[key] = val
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n) || n <= 0) fail(`--limit must be a positive integer (got "${raw}")`)
  return n
}

const USAGE = [
  'usage:',
  '  oc-memory core-search "<query>" [--limit N] [--offset N] [--deep]',
  '  oc-memory project-search "<query>" [--project UUID] [--limit N] [--offset N] [--deep]',
  '  oc-memory world-set <key> <value-or-json> [--project UUID] [--namespace NS] [--expected-version N] [--updated-by ACTOR]',
  '  oc-memory world-get <key> [--project UUID] [--namespace NS]',
  '  oc-memory world-list [--prefix PREFIX] [--project UUID] [--namespace NS] [--limit N]',
  '  oc-memory fact-assert --entity <key> --predicate <name> --value <json-or-text> [--project UUID] [--namespace NS] [--source-ref REF] [--valid-from MS|ISO] [--confidence 0..1] [--supersede true|false]',
  '  oc-memory fact-query [--entity KEY] [--predicate NAME] [--as-of MS|ISO] [--recorded-at MS|ISO] [--include-retracted] [--project UUID] [--namespace NS] [--limit N]',
  '  oc-memory fact-history --entity <key> [--predicate NAME] [--project UUID] [--namespace NS] [--limit N]',
  '  oc-memory media-index <path> [--mime TYPE]',
  '  oc-memory media-search "<query>" [--top-k N | --limit N] [--mime-prefix PREFIX]',
  '  oc-memory skill-list [--source platform|user]',
  '  oc-memory skill-search "<query>" [--limit N]',
  '  oc-memory skill-view <name> [--subfile <path>]',
  '  oc-memory session-search "<query>" [--limit N] [--agent-id ID] [--summarize]',
  '  oc-memory archival-add "<text>" [--tags a,b,c]',
  '  oc-memory archival-search "<query>" [--limit N]',
  '  oc-memory archival-delete <id>',
  '  oc-memory delegate-wait <jobId> [<jobId>...]',
  '  oc-memory delegate --goal "<text>" [--agent-id ID] [--model SLUG] [--member-name NAME] [--workspace inherit|share|branch] [--context "..."] [--effort low|medium|high|xhigh] [--toolsets a,b] [--resume-session-key KEY] [--allow-self]',
  '  oc-memory request-review --draft "<text>" [--mode execution|deliberation] [--revision-note "..."] [--resume-session-key KEY]',
  '  oc-memory consult-advisor --question "<text>" [--concern "..."]',
  '  oc-memory mcp-batch [--list-servers | --list-tools <id> | --script <code_or_@file>] [--mcp-config <path>] [--servers a,b]',
].join('\n')

/**
 * `oc-memory memory ...` 退役后的中文迁移提示(memdir)。Core 记忆改为直接编辑文件,
 * 这里给出本 agent 的记忆目录与索引绝对路径(容器内由 OPENCLAUDE_HOME 决定)。
 */
function coreMemoryMigrationNotice(agentId: string): string {
  const dir = paths.agentMemoryDir(agentId)
  const index = paths.agentMemoryMd(agentId)
  return [
    'Core 记忆已改为「直接编辑文件」范式,`oc-memory memory` 子命令已退役。',
    '请改用文件操作:',
    `  • 新增/更新一条记忆 → 直接写文件 ${dir}/<slug>.md`,
    '      (frontmatter 三字段:name / description / type,正文写事实)',
    `  • 查看已有记忆 → 先 Read 索引 ${index},再按需 Read 具体记忆文件`,
    '  • 删除错误记忆 → 删除对应文件即可(索引会自动对账)',
    '详见系统提示 # Memory 段。session-search / archival 子命令不受影响。',
    '',
  ].join('\n')
}

/** Write the entire payload (flushing >64 KiB OS pipes completely) before exiting. */
async function emit(res: MemoryToolResult): Promise<never> {
  const text = res.content?.[0]?.text ?? ''
  const payload = text.endsWith('\n') ? text : `${text}\n`
  const stream = res.isError ? process.stderr : process.stdout
  await new Promise<void>((resolveWrite, rejectWrite) => {
    stream.write(payload, 'utf8', (err) => (err ? rejectWrite(err) : resolveWrite()))
  })
  process.exit(res.isError ? 1 : 0)
}

async function observeMemoryResult(input: {
  agentId: string
  operation: MemoryUsageOperation
  memoryType: MemoryUsageType
  query?: string
  startedAt: number
  result: MemoryToolResult
  searchScope?: 'core' | 'project'
}): Promise<void> {
  const telemetry = input.result.telemetry ?? {
    outcome: input.result.isError ? ('error' as const) : ('success' as const),
  }
  try {
    await recordMemoryUsageEvent({
      agentId: input.agentId,
      sessionKey: telemetrySessionKey(),
      operation: input.operation,
      memoryType: input.memoryType,
      outcome: telemetry.outcome,
      policyReason: telemetry.policyReason,
      retrievalMode: telemetry.retrievalMode,
      resultCount: telemetry.resultCount,
      latencyMs: Date.now() - input.startedAt,
      query: input.query,
      topMatchKey: telemetry.topMatchKey,
      // Never persist caller input, paths/model directories or exception text.
      metadata: input.searchScope ? {
        searchScope: input.searchScope,
        snapshotMs: telemetry.snapshotMs,
        semanticBackend: telemetry.semanticBackend,
        fallbackReason: telemetry.fallbackReason,
        qmd: telemetry.qmd,
        coreOrigin: telemetry.coreOrigin,
        coreDecision: telemetry.coreDecision,
      } : undefined,
    })
  } catch {
    // Observability is fail-open: a locked/corrupt telemetry table must never
    // change the memory command's result or exit status.
  }
}

async function observeAndEmit(input: {
  agentId: string
  operation: MemoryUsageOperation
  memoryType: MemoryUsageType
  query?: string
  startedAt: number
  result: MemoryToolResult
  searchScope?: 'core' | 'project'
}): Promise<never> {
  await observeMemoryResult(input)
  return await emit(input.result)
}

async function maybeRunWorldFactCommand(
  cmd: string,
  positional: readonly string[],
  flags: Record<string, string>,
  agentId: string,
  cliEnv: NodeJS.ProcessEnv,
): Promise<MemoryToolResult | null> {
  switch (cmd) {
    case 'world-set':
    case 'world-get':
    case 'world-list':
    case 'fact-assert':
    case 'fact-query':
    case 'fact-history':
      return runWorldFactCliCommand(cmd, positional, flags, agentId, cliEnv)
    default:
      return null
  }
}

async function hydrateCliManagedGatewayEnv(env: Readonly<NodeJS.ProcessEnv>): Promise<Readonly<NodeJS.ProcessEnv>> {
  if (
    env.OC_SELFHOST_ENGINE_LOCAL_TURNS !== '1' ||
    env.EMBEDDING_PROVIDER !== 'gemini' ||
    env.EMBEDDING_API_KEY?.trim() ||
    env.OPENCLAUDE_GATEWAY_TOKEN?.trim() ||
    env.OPENCLAUDE_GATEWAY_TOKEN_FILE?.trim()
  ) {
    return env
  }
  try {
    const raw = await readFile(join(paths.home, 'openclaude.json'), 'utf8')
    const cfg = JSON.parse(raw) as { gateway?: { port?: unknown; accessToken?: unknown } }
    const token = typeof cfg?.gateway?.accessToken === 'string' ? cfg.gateway.accessToken.trim() : ''
    if (!token) return env
    const portNum =
      typeof cfg?.gateway?.port === 'number'
        ? cfg.gateway.port
        : typeof cfg?.gateway?.port === 'string'
          ? Number(cfg.gateway.port)
          : Number.NaN
    const next: NodeJS.ProcessEnv = { ...env, OPENCLAUDE_GATEWAY_TOKEN: token }
    if (!next.OPENCLAUDE_GATEWAY_PORT?.trim() && Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
      next.OPENCLAUDE_GATEWAY_PORT = String(portNum)
    }
    return Object.freeze(next)
  } catch {
    return env
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(`${USAGE}\n`)
    process.exit(cmd ? 0 : 1)
  }

  // CCB: OPENCLAUDE_AGENT_ID(ambient);codex: 该 env 被 scrub → OC_AGENT_ID(spawn 注入)。
  const launch = captureMemoryCliLaunch()
  const agentId = launch.agentId
  const cliEnv = await hydrateCliManagedGatewayEnv(launch.env)

  // memdir:Core 记忆改为引擎原生直接编辑文件,`memory` 子命令退役。在建 context(触发
  // sessions.db / embedding 初始化)之前就短路,迁移提示不依赖任何后端。exit 2(非 0),
  // 防旧技能/旧习惯静默失败——让调用方知道要改用文件编辑。
  if (cmd === 'memory') {
    process.stderr.write(coreMemoryMigrationNotice(agentId))
    process.exit(2)
  }

  if (cmd === 'mcp-batch') {
    const { runMcpBatchCli } = await import('./mcpBatchRunner.js')
    const result = await runMcpBatchCli(rest, { env: cliEnv, agentId })
    if (result.stderr) {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        process.stderr.write(result.stderr, 'utf8', (err) =>
          err ? rejectWrite(err) : resolveWrite(),
        )
      })
    }
    if (result.stdout) {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        process.stdout.write(result.stdout, 'utf8', (err) =>
          err ? rejectWrite(err) : resolveWrite(),
        )
      })
    }
    process.exit(result.exitCode)
  }

  const { positional, flags } = parseFlags(rest)

  if (cmd === 'consult-advisor') {
    const ctxTok = readDelegateContextToken()
    if (!ctxTok.ok) fail(ctxTok.error)
    const question = flags.question || positional[0]
    if (!question) fail('consult-advisor requires --question "<text>"')
    const concern = flags.concern || ''
    const invocation = resolveConsultInvocationId({ env: cliEnv })
    const headers = gatewayDelegateHeaders(cliEnv)
    headers[DELEGATE_CONTEXT_HEADER] = ctxTok.token
    if (invocation.ok) headers[CONSULT_INVOCATION_HEADER] = invocation.invocationId
    try {
      const result = await consultAdvisorUntilAdvice({
        post: () =>
          postJsonToGateway(`${gatewayBaseUrl(cliEnv)}/api/agents/advisor/consult`, {
            headers,
            body: JSON.stringify({ question, ...(concern ? { concern } : {}) }),
            timeoutMs: 10 * 60_000,
          }),
      })
      if (!result.ok) fail(result.text)
      const payload = formatConsultAdvisorToolPayload({
        ok: true,
        text: result.text,
        parsed: result.parsed,
      })
      process.stdout.write(payload.endsWith('\n') ? payload : `${payload}\n`)
      process.exit(0)
    } catch (err: unknown) {
      fail(`consult-advisor transport: ${String((err as Error)?.message ?? err)}`)
    }
  }

  if (cmd === 'delegate' || cmd === 'request-review') {
    const ctxTok = readDelegateContextToken()
    if (!ctxTok.ok) fail(ctxTok.error)
    const goal = flags.goal || (cmd === 'delegate' ? positional[0] : '')
    let args: DelegateCliArgs
    if (cmd === 'request-review') {
      const draft = flags.draft || positional[0]
      if (!draft) fail('request-review requires --draft "<完整答复草稿>"')
      args = requestReviewArgs(
        draft,
        flags['revision-note'],
        flags['resume-session-key'],
        flags.mode,
      )
    } else {
      const resolved = resolveDelegateCliArgs({
        flags,
        goal,
        callerAgentId: agentId,
      })
      if (!resolved.ok) fail(resolved.error)
      args = resolved.args
    }
    const base = gatewayBaseUrl()
    const headers = gatewayDelegateHeaders()
    headers[DELEGATE_CONTEXT_HEADER] = ctxTok.token
    const pollWaitMs = resolveDelegateWaitPollMs()
    const foregroundBudgetMs = resolveDelegateCliForegroundBudgetMs()
    const result = await runDelegateStartAndWait({
      args,
      contextToken: ctxTok.token,
      pollWaitMs,
      foregroundBudgetMs,
      start: (agentId, body) =>
        postJsonToGateway(`${base}/api/agents/${encodeURIComponent(agentId)}/delegate`, {
          headers,
          body,
          timeoutMs: 15_000,
        }),
      waitOnce: (jobId, waitMs) =>
        postJsonToGateway(`${base}/api/delegate/wait`, {
          headers,
          body: JSON.stringify({ jobId, waitMs }),
          timeoutMs: waitMs + 60_000,
        }),
    })
    if (result.stderr) process.stderr.write(result.stderr)
    if (result.stdout) process.stdout.write(result.stdout)
    process.exit(result.exitCode)
  }

  // Cursor MCP 60s 上限的委派长等待:走网关 /api/delegate/wait 长轮询,不碰记忆后端。
  if (cmd === 'delegate-wait') {
    if (positional.length === 0)
      fail('delegate-wait requires at least one <jobId> positional argument')
    const base = gatewayBaseUrl()
    const headers = gatewayDelegateHeaders()
    const result = await runDelegateWaitLoop({
      jobIds: positional,
      pollWaitMs: resolveDelegateWaitPollMs(),
      foregroundBudgetMs: resolveDelegateCliForegroundBudgetMs(),
      waitOnce: (jobId, waitMs) =>
        postJsonToGateway(`${base}/api/delegate/wait`, {
          headers,
          body: JSON.stringify({ jobId, waitMs }),
          timeoutMs: waitMs + 60_000,
        }),
    })
    if (result.stderr) process.stderr.write(result.stderr)
    if (result.stdout) process.stdout.write(result.stdout)
    process.exit(result.exitCode)
  }
  if (cmd === 'core-search' || cmd === 'project-search') {
    const startedAt = Date.now()
    const searchScope = cmd === 'core-search' ? 'core' : 'project'
    const query = positional[0] ?? ''
    // Keep invalid calls in the denominator; handlers return typed failures.
    const args = {
      query,
      interactive: true as const,
      deep: flags.deep === 'true',
      limit: flags.limit === undefined ? undefined : Number(flags.limit),
      offset: flags.offset === undefined ? undefined : Number(flags.offset),
    }
    let result: MemoryToolResult
    try {
      result = searchScope === 'core'
        ? await handleCoreSearch({ agentId, sessionEnv: cliEnv, ...args })
        : await handleProjectSearch({ projectId: flags.project, sessionEnv: cliEnv, ...args })
    } catch (err) {
      result = toolError(`${cmd} failed: ${err instanceof Error ? err.message : String(err)}`, {
        outcome: 'error',
        policyReason: `${searchScope}_search_failed`,
      })
    }
    await observeAndEmit({
      agentId,
      operation: 'core_search',
      memoryType: 'core',
      searchScope,
      query,
      startedAt,
      result,
    })
  }
  if (cmd === 'skill-list') {
    const skills = buildMcpSkillStore(cliEnv)
    const result = await handleSkillListRead(
      skills,
      { agentId, env: cliEnv, allowSideEffects: false },
      { source: flags.source },
    )
    await emit(result)
  }
  if (cmd === 'skill-search') {
    const query = flags.query || positional[0]
    if (!query) fail('skill-search requires a "<query>" positional argument')
    const skills = buildMcpSkillStore(cliEnv)
    const result = await handleSkillSearchRead(
      skills,
      { query, limit: parseLimit(flags.limit) },
      { agentId, env: cliEnv, allowSideEffects: false },
    )
    await emit(result)
  }
  if (cmd === 'skill-view') {
    const name = flags.name || positional[0]
    if (!name) fail('skill-view requires a <name> positional argument')
    const skills = buildMcpSkillStore(cliEnv)
    const result = await handleSkillViewRead(
      skills,
      { name, subfile: flags.subfile },
      { agentId, env: cliEnv, allowSideEffects: false },
    )
    await emit(result)
  }
  const worldFactRes = await maybeRunWorldFactCommand(cmd, positional, flags, agentId, cliEnv)
  if (worldFactRes) await emit(worldFactRes)
  if (cmd === 'media-index') {
    const targetPath = positional[0] || (flags.path && flags.path !== 'true' ? flags.path : '')
    if (!targetPath) fail('media-index requires a <path> positional argument')
    if (flags.mime === 'true') fail('--mime requires a MIME type value')
    const result = await handleMediaIndex(
      {
        path: targetPath,
        ...(flags.mime ? { mimeType: flags.mime } : {}),
      },
      { cwd: process.cwd(), env: cliEnv },
    )
    await emit(result)
  }
  if (cmd === 'media-search') {
    const query = positional[0] || (flags.query && flags.query !== 'true' ? flags.query : '')
    if (!query) fail('media-search requires a "<query>" positional argument')
    if (flags['mime-prefix'] === 'true') fail('--mime-prefix requires a MIME prefix value')
    const rawTopK = flags['top-k'] ?? flags.limit
    let topK: number | undefined
    if (rawTopK !== undefined) {
      const flagName = flags['top-k'] !== undefined ? '--top-k' : '--limit'
      const n = Number.parseInt(rawTopK, 10)
      if (!Number.isFinite(n) || n <= 0 || String(n) !== rawTopK.trim()) {
        fail(`${flagName} must be a positive integer (got "${rawTopK}")`)
      }
      topK = n
    }
    const result = await handleMediaSearch(
      {
        query,
        ...(topK !== undefined ? { topK } : {}),
        ...(flags['mime-prefix'] ? { mimePrefix: flags['mime-prefix'] } : {}),
      },
      { env: cliEnv },
    )
    await emit(result)
  }

  const ctx = await createMemoryToolsContext(agentId, cliEnv)

  switch (cmd) {
    case 'session-search': {
      const query = positional[0]
      if (!query) fail('session-search requires a "<query>" positional argument')
      const startedAt = Date.now()
      const summarize = flags.summarize !== undefined && flags.summarize !== 'false'
      const res = await handleSessionSearch(ctx, {
        query,
        limit: parseLimit(flags.limit),
        agentId: flags['agent-id'],
        summarize,
      })
      await observeAndEmit({
        agentId,
        operation: 'session_search',
        memoryType: 'recall',
        query,
        startedAt,
        result: res,
      })
      break
    }
    case 'archival-add': {
      const content = positional[0]
      if (!content) fail('archival-add requires a "<text>" positional argument')
      const startedAt = Date.now()
      const res = await handleArchivalAdd(ctx, { content, tags: flags.tags })
      await drainPendingEmbeds(ctx)
      await observeAndEmit({
        agentId,
        operation: 'archival_add',
        memoryType: 'archival',
        startedAt,
        result: res,
      })
      break
    }
    case 'archival-search': {
      const query = positional[0]
      if (!query) fail('archival-search requires a "<query>" positional argument')
      const startedAt = Date.now()
      const res = await handleArchivalSearch(ctx, { query, limit: parseLimit(flags.limit) })
      await observeAndEmit({
        agentId,
        operation: 'archival_search',
        memoryType: 'archival',
        query,
        startedAt,
        result: res,
      })
      break
    }
    case 'archival-delete': {
      const id = positional[0]
      if (!id) fail('archival-delete requires an <id> positional argument')
      const startedAt = Date.now()
      const res = await handleArchivalDelete(ctx, { id })
      await drainPendingEmbeds(ctx)
      await observeAndEmit({
        agentId,
        operation: 'archival_delete',
        memoryType: 'archival',
        startedAt,
        result: res,
      })
      break
    }
    default:
      fail(`unknown command "${cmd}"\n${USAGE}`)
  }
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)))
