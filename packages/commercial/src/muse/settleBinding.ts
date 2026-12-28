import type { Pool } from 'pg'
import { createMuseJobLedger, type MuseBilling } from './billing.js'
import type { MuseKind } from './protocol.js'
import { readTotalSpendableBalance } from '../billing/preCheck.js'
import { spendTwoBucket } from '../billing/spend.js'
import { resolveOrgBillingContext } from '../org/orgBilling.js'

/** Only the application selects a wallet. All calls still use the ledger's
 * own transaction client and the existing organization resolution path. */
export function createMuseBilling(
  pool: Pool,
  prices: Readonly<Record<MuseKind, number>>,
  deps: { spendable?: (userId: string) => Promise<bigint> } = {},
): MuseBilling {
  return createMuseJobLedger(pool, prices, {
    spendable: deps.spendable ?? readTotalSpendableBalance,
    spendTwoBucket,
    resolveOrgBillingContext,
  })
}
