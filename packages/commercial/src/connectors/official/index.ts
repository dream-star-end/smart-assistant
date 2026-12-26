import type { ExecContractT } from '../spec/types.js'

export {
  type OfficialMarketConnector,
  OFFICIAL_MARKET_CONNECTORS,
  OFFICIAL_MARKET_CONNECTOR_SLUGS,
  isOfficialMarketConnectorSlug,
  isOfficialConnectorArtifact,
} from '../../plugins/contracts/official/index.js'

/** 契约用到了只有官方工件才能用的能力(authMode none 或任何 builtin)。 */
export function contractNeedsOfficialArtifact(contract: ExecContractT): boolean {
  return (
    contract.authMode === 'none' ||
    contract.actions.some(
      (a) => a.requestTransform !== undefined || a.resultTransform !== undefined,
    )
  )
}
