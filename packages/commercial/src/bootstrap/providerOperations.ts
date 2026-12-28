import { installApiKeySelection } from '../account-pool/apiKeyPool.js'
import { withActiveGrokVisionToken } from '../account-pool/grokOAuth.js'
import { installMiniMaxWallet } from '../billing/miniMaxWallet.js'
import { getModelCatalogCache } from '../billing/modelCatalogRuntime.js'
import { officialReaderCatalog, reviewVisionAccount } from '../types/providerUse.js'

const catalog = {
  async readFresh(model: string) {
    return (await (await getModelCatalogCache()).assertFresh()).resolve(model)
  },
}
const vision = {
  withActiveToken<T>(use: (token: Buffer) => Promise<T>) {
    return withActiveGrokVisionToken(use)
  },
}

// Install references only. DB reads, catalog freshness and credential lookup stay request-scoped.
export function installMasterProviderOperations(): void {
  installApiKeySelection()
  installMiniMaxWallet()
  officialReaderCatalog.install(catalog)
  reviewVisionAccount.install(vision)
}
