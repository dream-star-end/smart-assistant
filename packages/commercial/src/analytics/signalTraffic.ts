import type { QueryRunner } from '../db/queries.js'
import { query } from '../db/queries.js'
import type { SignalTrafficClass } from '../types/signalTraffic.js'

export {
  SIGNAL_TRAFFIC_CLASSES,
  type SignalTrafficClass,
  type SignalTrafficFilter,
  isSignalTrafficFilter,
  signalTrafficFilterValue,
} from '../types/signalTraffic.js'

export async function getUserSignalTrafficClass(
  userId: string | number | bigint,
  runner?: QueryRunner,
): Promise<SignalTrafficClass> {
  const result = await query<{ signal_traffic_class: SignalTrafficClass }>(
    `SELECT signal_traffic_class
       FROM users
      WHERE id=$1::bigint`,
    [String(userId)],
    runner,
  )
  return result.rows[0]?.signal_traffic_class ?? 'production_user'
}
