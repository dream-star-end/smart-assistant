import { turnPricing } from '../subprocessSpawnConfig.js'

export type { PlatformPricing } from '../engine/turnPricing.js'
export const { lookupPlatformPricing, _setPlatformPricingLookupForTests } = turnPricing
