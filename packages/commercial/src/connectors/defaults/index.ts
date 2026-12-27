import { isPluginAvailable } from '../../plugins/catalogPolicy.js'
import { DEFAULT_CONNECTORS, type DefaultConnector } from '../../plugins/contracts/defaults/index.js'

export {
  type DefaultConnector,
  DEFAULT_CONNECTORS,
  DEFAULT_CONNECTOR_SLUGS,
  DEFAULT_CONNECTOR_ARTIFACT_HASHES,
  DEFAULT_CONNECTOR_SLUG_SET,
  isDefaultConnectorSlug,
  isDefaultConnectorArtifact,
} from '../../plugins/contracts/defaults/index.js'

/** Effective defaults follow the deployment product catalog; historic artifact identities stay verifiable. */
export function availableDefaultConnectors(): readonly DefaultConnector[] {
  return DEFAULT_CONNECTORS.filter((item) => isPluginAvailable(item.spec.id))
}
