import { ConnectorError } from '../types/connectorErrors.js'
import { isPluginAvailable } from '../configRegistry/pluginAvailability.js'

export {
  SELFHOST_PLUGIN_SLUGS,
  availablePluginSlugs,
  pluginAvailableForIdentity,
  configurePluginCatalog,
  isPluginAvailable,
} from '../configRegistry/pluginAvailability.js'

/** Includes kind so skills/agents with the same slug are unaffected. */
export function isMarketplaceArtifactAvailable(kind: string, slug: string): boolean {
  return kind !== 'connector' || isPluginAvailable(slug)
}

export function assertPluginAvailable(slug: string): void {
  if (!isPluginAvailable(slug)) throw new ConnectorError('PLUGIN_UNAVAILABLE', 'Plugin is unavailable in this product')
}
