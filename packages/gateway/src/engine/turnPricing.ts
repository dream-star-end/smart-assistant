export interface PlatformPricing {
  inputPerMtok: string | number | bigint
  outputPerMtok: string | number | bigint
  cacheReadPerMtok: string | number | bigint
  cacheWritePerMtok: string | number | bigint
  multiplier: string
}

type PricingLookup = (modelId: string) => Promise<PlatformPricing | null>

function catalogPricingToPlatform(p: Readonly<PlatformPricing>): PlatformPricing {
  return {
    inputPerMtok: p.inputPerMtok,
    outputPerMtok: p.outputPerMtok,
    cacheReadPerMtok: p.cacheReadPerMtok,
    cacheWritePerMtok: p.cacheWritePerMtok,
    multiplier: p.multiplier,
  }
}

interface PriceSource {
  readonly configured: boolean
  getView(): Promise<{
    canonicalize(modelId: string): string
    resolve(modelId: string): { readonly pricing?: Readonly<PlatformPricing> } | null
  }>
  lookupAgentCostMultiplier(agentId: string): Promise<string | null>
}

export interface TurnPricing {
  readonly lookupPlatformPricing: PricingLookup
  readonly lookupAgentMultiplier: (agentId: string | undefined) => Promise<string | null>
  readonly _setPlatformPricingLookupForTests: (fn: PricingLookup | null) => void
}

/** Pricing is the only catalog surface exposed to a running adapter. It can
 * never mint a routing token, change the catalog, or admit a new turn. */
export function createTurnPricing(getModelCatalogClient: () => PriceSource): TurnPricing {
  let testLookup: PricingLookup | null = null

  function _setPlatformPricingLookupForTests(fn: PricingLookup | null): void {
    testLookup = fn
  }

  async function lookupPlatformPricing(modelId: string): Promise<PlatformPricing | null> {
    if (testLookup) return testLookup(modelId)
    if (!modelId) return null
    const client = getModelCatalogClient()
    if (!client.configured) return null
    try {
      const view = await client.getView()
      const canonical = view.canonicalize(modelId)
      const row = view.resolve(canonical)
      return row?.pricing ? catalogPricingToPlatform(row.pricing) : null
    } catch {
      return null
    }
  }

  async function lookupAgentMultiplier(agentId: string | undefined): Promise<string | null> {
    const id = agentId?.trim()
    if (!id) return null
    const client = getModelCatalogClient()
    if (!client.configured) return null
    try {
      // Override edits do not bump catalog epoch; getView() can reuse a stale
      // map. lookupAgentCostMultiplier() is the 60s-forced-refresh entry.
      return await client.lookupAgentCostMultiplier(id)
    } catch {
      return null
    }
  }

  return Object.freeze({ lookupPlatformPricing, lookupAgentMultiplier, _setPlatformPricingLookupForTests })
}
