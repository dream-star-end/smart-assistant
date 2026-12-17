import { getModelCatalogClient, type LocalCatalogPricing } from '../modelCatalogClient.js'

export interface PlatformPricing {
  inputPerMtok: string | number | bigint
  outputPerMtok: string | number | bigint
  cacheReadPerMtok: string | number | bigint
  cacheWritePerMtok: string | number | bigint
  multiplier: string
}

type PricingLookup = (modelId: string) => Promise<PlatformPricing | null>

let testLookup: PricingLookup | null = null

export function _setPlatformPricingLookupForTests(fn: PricingLookup | null): void {
  testLookup = fn
}

function catalogPricingToPlatform(p: LocalCatalogPricing): PlatformPricing {
  return {
    inputPerMtok: p.inputPerMtok,
    outputPerMtok: p.outputPerMtok,
    cacheReadPerMtok: p.cacheReadPerMtok,
    cacheWritePerMtok: p.cacheWritePerMtok,
    multiplier: p.multiplier,
  }
}

export async function lookupPlatformPricing(modelId: string): Promise<PlatformPricing | null> {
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
