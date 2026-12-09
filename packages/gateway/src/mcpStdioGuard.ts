/**
 * MCP stdio 传输护栏 —— 2026-07-07「半天没响应」事故的根因防护。
 *
 * codex 的 rmcp 客户端对本 server 的 **stdout 只接受 JSON-RPC**:任何非 JSON-RPC 字节
 * (本进程或**任一依赖**的 `console.log`/启动打印)都会让它反序列化失败并
 * **fatal 丢弃整条传输**;进程一旦因未捕获异常/rejection 退出,stdout 关闭同样杀死传输。
 * 传输死后,codex 对本 server 的所有工具调用(memory/delegate/cron/skill…)会一直挂起,
 * 直到被 15min turn idle-timeout 掐死 → 用户观感「半天没响应」。
 *
 * 本模块必须是 server 入口的**第一个 import**(ESM 按序执行 import 副作用),在其它 import
 * 的加载期副作用之前就位:
 *   1. `console.*` 全部改写到 stderr —— stdout 永远只留给 StdioServerTransport 的 JSON-RPC,
 *      任何依赖偷偷 console.log 也污染不了协议流。
 *   2. `unhandledRejection` / `uncaughtException` 记 stderr 并**不退出** —— 工具处理里漏网的
 *      异步错误只失败当次调用,不再拖垮整条传输。对**请求/响应式**工具 server,存活远好于
 *      崩溃(后者会让 codex 死等);单次调用的坏状态由 MCP SDK 逐请求隔离。
 */
import { format } from 'node:util'

const isBrokenPipeError = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'EOF'
}

let _stderrBroken = false
const _shutdownHooks: Array<() => void> = []
let _shutdownHooksRan = false

export function registerMcpStdioShutdownHook(hook: () => void): void {
  _shutdownHooks.push(hook)
}

function runShutdownHooksOnce(): void {
  if (_shutdownHooksRan) return
  _shutdownHooksRan = true
  for (const hook of _shutdownHooks) {
    try {
      hook()
    } catch {
      /* best-effort during fatal stdio exit */
    }
  }
}

// 必须挂载 stderr error 监听:管道断开时 process.stderr.write() 触发异步 EPIPE,
// try/catch 接不住;不吞会升级成 uncaughtException -> writeErr -> EPIPE 循环或误触熔断。
process.stderr.on('error', () => {
  _stderrBroken = true
})

// stdout 断管说明父进程 JSON-RPC 读端已关闭,清理后干净退出,避免孤儿进程残留。
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (isBrokenPipeError(err)) {
    runShutdownHooksOnce()
    process.exit(0)
  }
  writeErr(`[mcp-guard] stdout error: ${format(err)}`)
})

export const writeErr = (line: string): void => {
  if (_stderrBroken || process.stderr.destroyed || !process.stderr.writable) return
  try {
    const payload = line.endsWith('\n') ? line : `${line}\n`
    process.stderr.write(payload, (err) => {
      if (err) _stderrBroken = true
    })
  } catch {
    _stderrBroken = true
    /* best-effort:stderr 不可写时静默,绝不回落 stdout */
  }
}

for (const level of ['log', 'info', 'debug', 'trace', 'dir', 'warn', 'error'] as const) {
  ;(console as unknown as Record<string, (...a: unknown[]) => void>)[level] = (...args) =>
    writeErr(format(...args))
}

process.on('unhandledRejection', (reason) => {
  writeErr(`[mcp-guard] unhandledRejection (kept alive): ${format(reason)}`)
})

// E11 — 连续 uncaughtException 熔断:单次异常保持「不退出」语义(存活优于崩溃,
// 见文件头),但**短窗口内连续**未捕获异常说明进程已带坏状态空转(事件循环反复
// 炸同一处),继续硬撑只会让 codex 死等。达到阈值主动 exit(1) 交给 supervisor
// 拉起干净进程。窗口外的偶发异常互不累计(计数重置),不改变既有单发行为。
const UNCAUGHT_EXIT_THRESHOLD = 5
const UNCAUGHT_WINDOW_MS = 60_000
let _uncaughtStreak = 0
let _lastUncaughtAt = 0
let _handlingUncaught = false

process.on('uncaughtException', (err) => {
  if (_handlingUncaught) {
    runShutdownHooksOnce()
    process.exit(1)
  }
  _handlingUncaught = true
  try {
    const now = Date.now()
    _uncaughtStreak = now - _lastUncaughtAt <= UNCAUGHT_WINDOW_MS ? _uncaughtStreak + 1 : 1
    _lastUncaughtAt = now
    writeErr(
      `[mcp-guard] uncaughtException (kept alive, streak ${_uncaughtStreak}/${UNCAUGHT_EXIT_THRESHOLD}): ${format(err)}`,
    )
    if (_uncaughtStreak >= UNCAUGHT_EXIT_THRESHOLD) {
      writeErr(
        `[mcp-guard] ${UNCAUGHT_EXIT_THRESHOLD} consecutive uncaughtExceptions within ${UNCAUGHT_WINDOW_MS}ms — exiting 1 for supervisor restart`,
      )
      runShutdownHooksOnce()
      process.exit(1)
    }
  } finally {
    _handlingUncaught = false
  }
})
