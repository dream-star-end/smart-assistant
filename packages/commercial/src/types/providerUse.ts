import type { ModelExecutionDescriptor } from '../billing/modelCatalog.js'
import { requiredPort } from './requiredPort.js'

// Consumers cannot initialize or mutate the catalog, or select an arbitrary account ID.
export const officialReaderCatalog = requiredPort<{
  readFresh(model: string): Promise<ModelExecutionDescriptor | null>
}>('OFFICIAL_READER_CATALOG')

export const reviewVisionAccount = requiredPort<{
  withActiveToken<T>(use: (token: Buffer) => Promise<T>): Promise<T | null>
}>('REVIEW_VISION_ACCOUNT')
