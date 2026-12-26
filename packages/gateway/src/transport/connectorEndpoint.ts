/** Container identity for local Master RPCs. Always resolve the URL and
 * bearer from a single source; never splice a partial env with disk state. */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// 稳定错误码(绝不含上游明文/凭据;只暴露非敏感上下文如 HTTP 状态数)。
export const CONNECTOR_RPC_TIMEOUT = 'CONNECTOR_RPC_TIMEOUT'
export const CONNECTOR_RPC_NETWORK = 'CONNECTOR_RPC_NETWORK'
export const CONNECTOR_RPC_HTTP = 'CONNECTOR_RPC_HTTP'
export const CONNECTOR_BAD_RESPONSE = 'CONNECTOR_BAD_RESPONSE'
export const CONNECTOR_NO_MASTER_BASE = 'CONNECTOR_NO_MASTER_BASE'
export const CONNECTOR_NO_CONTAINER_TOKEN = 'CONNECTOR_NO_CONTAINER_TOKEN'

/** 传输层错误:message 只承载稳定码 + 可安全展示的非敏感细节(如 HTTP 状态数)。 */
export class ConnectorError extends Error {
  readonly code: string
  constructor(code: string, detail?: string) {
    super(detail ? `${code} ${detail}` : code)
    this.name = 'ConnectorError'
    this.code = code
  }
}

type FileReader = (path: string, encoding: BufferEncoding) => string

interface ConnectorEndpoint {
  masterBaseUrl: string
  containerToken: string
}

function readContainerTokenIfAvailable(
  env: NodeJS.ProcessEnv,
  readFile: FileReader,
): string | null {
  const tok = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  if (tok) return tok
  const file = env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE?.trim()
  if (!file) return null
  try {
    return readFile(file, 'utf8').trim() || null
  } catch {
    return null
  }
}

function readContainerAuthFile(
  env: NodeJS.ProcessEnv,
  readFile: FileReader,
): ConnectorEndpoint | null {
  const openclaudeHome =
    env.OPENCLAUDE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.openclaude')
  try {
    const parsed: unknown = JSON.parse(
      readFile(join(openclaudeHome, 'container-auth.json'), 'utf8'),
    )
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const masterBaseUrl = (parsed as Record<string, unknown>).masterBaseUrl
    const containerToken = (parsed as Record<string, unknown>).containerToken
    if (typeof masterBaseUrl !== 'string' || typeof containerToken !== 'string') return null
    const base = masterBaseUrl.trim()
    const token = containerToken.trim()
    if (!base || !token) return null
    return { masterBaseUrl: base.replace(/\/+$/, ''), containerToken: token }
  } catch {
    return null
  }
}

/** 读容器身份 bearer;缺失 → ConnectorError(CONNECTOR_NO_CONTAINER_TOKEN)。 */
export function readContainerToken(env: NodeJS.ProcessEnv = process.env): string {
  const token = readContainerTokenIfAvailable(env, readFileSync)
  if (token) return token
  throw new ConnectorError(CONNECTOR_NO_CONTAINER_TOKEN)
}

/** 解析 master base(去尾 /);缺失 → ConnectorError(CONNECTOR_NO_MASTER_BASE)。 */
export function resolveMasterBase(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  if (!base) throw new ConnectorError(CONNECTOR_NO_MASTER_BASE)
  return base.replace(/\/+$/, '')
}

/**
 * 解析连接器 RPC 的容器身份。CCB 直接使用 supervisor env；Codex 子进程按安全策略
 * 清空 OPENCLAUDE_* 后，整体回退 entrypoint 每次启动成对写入的 container-auth.json。
 * 两个字段必须来自同一通道，禁止把 env 与文件内容拼成一对。
 */
export function resolveConnectorEndpoint(
  env: NodeJS.ProcessEnv = process.env,
  readFile: FileReader = readFileSync,
): ConnectorEndpoint {
  const directBase = env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  const directToken = readContainerTokenIfAvailable(env, readFile)
  if (directBase && directToken) {
    return {
      masterBaseUrl: directBase.replace(/\/+$/, ''),
      containerToken: directToken,
    }
  }

  const fromFile = readContainerAuthFile(env, readFile)
  if (fromFile) return fromFile
  if (!directBase) throw new ConnectorError(CONNECTOR_NO_MASTER_BASE)
  throw new ConnectorError(CONNECTOR_NO_CONTAINER_TOKEN)
}
