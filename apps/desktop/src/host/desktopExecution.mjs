// Shared by the host supervisor and the separately bundled gateway. This is a
// startup receipt, not a credential, a model call, or a promise of connectivity.
import { DESKTOP_ROUTE_CONTRACT_VERSION } from './desktopRouteContract.mjs'

const VERSION = 1
const BOOT_ID = /^[0-9a-f]{32}$/

export const StartupExit = Object.freeze({ WORKSPACE: 71, TOOLS: 72, AUTHORITY: 73 })

const error = (code, message) => ({ code, message })
export function desktopStartupFailure(exitCode) {
  switch (exitCode) {
    case StartupExit.WORKSPACE: return error('DESKTOP_WORKSPACE_UNAVAILABLE', '无法创建本机私有工作区，请检查磁盘空间和应用数据目录的写入权限。')
    case StartupExit.TOOLS: return error('DESKTOP_TOOLS_UNAVAILABLE', '本机文件工具自检失败，请检查临时目录权限并重启桌面端。')
    case StartupExit.AUTHORITY: return error('DESKTOP_AUTHORITY_UNAVAILABLE', '未取得本机执行所需的授权配置，请重新连接这台电脑。')
    default: return null
  }
}

// A desktop profile is specified by Host, never by a login shell, container
// or a previously launched CLI. Windows environment names are case-insensitive.
export function desktopBaseEnvironment(source) {
  return Object.fromEntries(Object.entries(source || {}).filter(([key]) =>
    !/^(?:OC_|OPENCLAUDE_|CLARVY_|ANTHROPIC_|COMMERCIAL_ENABLED$|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$)/i.test(key)))
}

// Call only after the private session directory, authority consumer and real
// native host have passed preflight. Never spread env/config into /healthz.
export function desktopExecutionReceipt(bootId) {
  if (typeof bootId !== 'string' || !BOOT_ID.test(bootId)) throw new Error('Invalid desktop boot ID')
  return Object.freeze({
    version: VERSION, routes: DESKTOP_ROUTE_CONTRACT_VERSION, bootId,
    workspace: true, nativeTools: true, authority: true,
  })
}

export function verifyGatewayHealth(raw, bootId) {
  let body
  try { body = JSON.parse(raw) } catch { /* malformed or unrelated listener */ }
  const fail = (reason) => ({ ok: false, ...reason })
  if (body?.ok !== true) return fail(error('DESKTOP_HEALTH_FAILED', '本机服务健康检查未通过，请重启后重试。'))
  const receipt = body.desktopExecution
  if (receipt?.version !== VERSION || receipt.routes !== DESKTOP_ROUTE_CONTRACT_VERSION) {
    return fail(error('DESKTOP_PROTOCOL_MISMATCH', '本机运行组件版本不匹配，请更新并重启桌面端。'))
  }
  if (typeof bootId !== 'string' || !BOOT_ID.test(bootId) || receipt.bootId !== bootId) {
    return fail(error('DESKTOP_BOOT_MISMATCH', '本机端口仍由其他进程占用，请退出其他桌面端实例后重试。'))
  }
  if (receipt.workspace !== true) return fail(desktopStartupFailure(StartupExit.WORKSPACE))
  if (receipt.nativeTools !== true) return fail(desktopStartupFailure(StartupExit.TOOLS))
  if (receipt.authority !== true) return fail(desktopStartupFailure(StartupExit.AUTHORITY))
  return { ok: true }
}
