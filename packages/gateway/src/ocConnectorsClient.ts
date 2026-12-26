/**
 * ocConnectorsClient — 容器内应用连接器 CLI(oc-connect)的 master 调用传输层。
 *
 * 照 ocResearchClient 范式:读容器身份 bearer(OPENCLAUDE_V3_CONTAINER_TOKEN[_FILE])
 * + master base(OPENCLAUDE_V3_MASTER_BASE_URL),POST master 的
 * `/v3/connectors/{catalog|list|call}`。**第三方凭据 / 平台 token 全留 master,容器只带自己的
 * 身份 bearer——客户端本来就拿不到任何第三方凭据。** 故本层永不打印上游 body/headers/URL
 * (防泄漏),只把传输/HTTP 故障映射成稳定错误码(ConnectorError.code)。
 *
 * 注意:RPC 契约里 `{kind:'error', code}` 是一次 **正常 200 响应**(业务错误),由上层 CLI
 * 解析 kind 处理;只有真正的传输层/HTTP 失败才在此抛 ConnectorError。
 */
import {
  CONNECTOR_BAD_RESPONSE,
  CONNECTOR_RPC_HTTP,
  CONNECTOR_RPC_NETWORK,
  CONNECTOR_RPC_TIMEOUT,
  ConnectorError,
  resolveConnectorEndpoint,
} from './transport/connectorEndpoint.js'

export {
  CONNECTOR_BAD_RESPONSE,
  CONNECTOR_RPC_HTTP,
  CONNECTOR_RPC_NETWORK,
  CONNECTOR_RPC_TIMEOUT,
  ConnectorError,
  resolveConnectorEndpoint,
  CONNECTOR_NO_CONTAINER_TOKEN,
  CONNECTOR_NO_MASTER_BASE,
  readContainerToken,
  resolveMasterBase,
} from './transport/connectorEndpoint.js'

export type ConnectorOp = 'list' | 'call' | 'catalog' | 'describe'
export type ConnectorRpcSurface = 'connectors' | 'plugins'

export interface ConnectorCallOptions {
  env?: NodeJS.ProcessEnv
  /** 注入 fetch(测试用);默认全局 fetch。 */
  fetchImpl?: typeof fetch
  /** 注入文件读取(测试用);默认 readFileSync。 */
  readFile?: (path: string, encoding: BufferEncoding) => string
  /** 请求总超时(含 body 读取)。Plugin 媒体写最长 12min；普通连接器仍为 75s。 */
  timeoutMs?: number
  /** Historical default is connectors; oc-plugin selects the canonical plugins alias. */
  surface?: ConnectorRpcSurface
}

/**
 * POST /v3/connectors/<op>,带容器 bearer,返回解析后的 JSON body。
 * 非 2xx / 网络失败 / 超时 / body 非 JSON → ConnectorError(稳定码,不透传上游内容)。
 */
export async function callConnectors(
  op: ConnectorOp,
  body: unknown,
  opts: ConnectorCallOptions = {},
): Promise<any> {
  const doFetch = opts.fetchImpl ?? fetch
  const endpoint = resolveConnectorEndpoint(opts.env, opts.readFile)
  const url = `${endpoint.masterBaseUrl}/v3/${opts.surface ?? 'connectors'}/${op}`
  const ctl = new AbortController()
  const defaultTimeoutMs = (opts.surface ?? 'connectors') === 'plugins' ? 720_000 : 75_000
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? defaultTimeoutMs)
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${endpoint.containerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body ?? {}),
      signal: ctl.signal,
    })
    if (!res.ok) {
      // 上游错误 body/headers/URL 全吞,只暴露非敏感 HTTP 状态数。
      throw new ConnectorError(CONNECTOR_RPC_HTTP, String(res.status))
    }
    const text = await res.text()
    try {
      return text ? JSON.parse(text) : {}
    } catch {
      throw new ConnectorError(CONNECTOR_BAD_RESPONSE)
    }
  } catch (err) {
    if (err instanceof ConnectorError) throw err
    if (ctl.signal.aborted) throw new ConnectorError(CONNECTOR_RPC_TIMEOUT)
    throw new ConnectorError(CONNECTOR_RPC_NETWORK)
  } finally {
    clearTimeout(timer)
  }
}
