/** All container entrypoints share the same lazy catalog, including
 * stand-alone vision and subprocess tools. Pin the client for one operation
 * only; the next call must observe a replacement of the singleton. */
import {
  getModelCatalogClient,
  getLocalCatalogToken,
  type LocalCatalogView,
  triggerLocalCatalogRefreshOnConfigChanged,
} from './modelCatalogClient.js'

export function launchCatalog() {
  const client = getModelCatalogClient()
  return {
    configured: client.configured,
    // Return the original promise: no extra async gap between selecting
    // a model and requesting its local ticket at the launch boundary.
    getView: (): Promise<Pick<LocalCatalogView, 'resolve' | 'canonicalize'>> => client.getView(),
    getToken: () => client.getToken(),
  }
}

/** A running engine can look up prices, but cannot issue execution tickets,
 * invalidate the catalog or use a stale override from a routing snapshot. */
export function pricingCatalog() {
  const client = getModelCatalogClient()
  return {
    configured: client.configured,
    async getView() {
      const view = await client.getView()
      return {
        canonicalize: (model: string) => view.canonicalize(model),
        resolve(model: string) {
          const pricing = view.resolve(model)?.pricing
          return pricing ? { pricing } : null
        },
      }
    },
    lookupAgentCostMultiplier: (id: string) => client.lookupAgentCostMultiplier(id),
  }
}

export const visionCatalog = Object.freeze({
  getToken: getLocalCatalogToken,
  onConfigChanged: () => triggerLocalCatalogRefreshOnConfigChanged('minimax_vision_http_409'),
  async select(candidates: readonly string[]) {
    const client = getModelCatalogClient()
    if (!client.configured) return null
    const view = await client.getView()
    for (const candidate of candidates) {
      const id = view.canonicalize(candidate)
      if (!view.isRoutable(id)) continue
      const row = view.resolve(id)
      if (row?.supportsVision === true && row.available !== false) return id
    }
    return null
  },
})
