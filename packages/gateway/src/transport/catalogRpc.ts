/**
 * The catalog can read only the Master's projection and epoch. Keep the
 * paired container identity inside this transport; callers never get a URL,
 * a bearer, or an arbitrary request primitive back.
 */
import { MODEL_CATALOG_EPOCH_PATH, MODEL_CATALOG_PATH } from '@openclaude/protocol/portable'
import { request } from 'undici'
import { resolveConnectorEndpoint } from './connectorEndpoint.js'

export type CatalogRequest = typeof request
export type CatalogPath = typeof MODEL_CATALOG_PATH | typeof MODEL_CATALOG_EPOCH_PATH

interface CatalogConnection {
  readonly baseUrl: string | undefined
  readonly bearer: string | undefined
}

export interface CatalogRpc {
  readonly configured: boolean
  read(path: CatalogPath, signal: AbortSignal): Promise<{
    statusCode: number
    body: AsyncIterable<Uint8Array>
  }>
}

function resolvePair(env: NodeJS.ProcessEnv): CatalogConnection | null {
  try {
    const endpoint = resolveConnectorEndpoint(env)
    return { baseUrl: endpoint.masterBaseUrl, bearer: endpoint.containerToken }
  } catch {
    // Outside a managed container the endpoint may never become available.
    return null
  }
}

export function bindCatalogRpc(
  env: NodeJS.ProcessEnv,
  direct: () => CatalogConnection,
  send: CatalogRequest = request,
): CatalogRpc {
  // Pin successful env/file resolution. Only a miss retains the original
  // live direct pair; never mix a later env value with a token from disk.
  const pair = resolvePair(env)
  return {
    get configured() {
      const { baseUrl, bearer } = pair ?? direct()
      return Boolean(baseUrl && bearer)
    },
    read(path, signal) {
      if (path !== MODEL_CATALOG_PATH && path !== MODEL_CATALOG_EPOCH_PATH) {
        throw new TypeError('unsupported catalog operation')
      }
      const { baseUrl, bearer } = pair ?? direct()
      if (!baseUrl || !bearer) throw new Error('catalog endpoint unavailable')
      return send(baseUrl.replace(/\/+$/, '') + path, {
        method: 'GET',
        headers: { authorization: `Bearer ${bearer}` },
        signal,
      })
    },
  }
}
