import type { PoolClient } from 'pg'
import { resolveOrgBillingContext } from '../db/orgBillingReads.js'
import { miniMaxWallet } from '../minimax/mediaBilling.js'
import { lockSpendRows, spendTwoBucket } from './spend.js'

// Keep both wallet operations on the usage transaction. Lock before the INSERT takes its
// FK share-lock; bind the debit to the generated usage ID only after a non-replay insert.
async function prepare(client: PoolClient, userId: bigint, credits: bigint) {
  const orgCtx = await resolveOrgBillingContext(client, userId)
  if (credits <= 0n) return null
  // A suspended org may resume between lockSpendRows and spendTwoBucket. Always take
  // its lock before users, even when lockSpendRows itself would skip the suspended org.
  const orgId = orgCtx?.billingEnabled ? orgCtx.orgId : undefined
  if (orgId !== undefined) {
    await client.query('SELECT 1 FROM orgs WHERE id = $1::bigint FOR UPDATE', [orgId])
  }
  await lockSpendRows(client, { userId, orgId })
  return (usageId: bigint) => spendTwoBucket(client, {
    userId,
    amount: credits,
    reason: 'minimax_media',
    ref: { type: 'minimax_media_usage_record', id: usageId.toString() },
    memo: `cost=${credits}`,
    orgId,
    monthlyOrgBudget: orgCtx?.billingEnabled ? orgCtx.monthlyOrgBudget : undefined,
  })
}

const wallet = { prepare }
export function installMiniMaxWallet(): void {
  miniMaxWallet.install(wallet)
}
