import { startComputeHostDiskMonitor } from "../../compute-pool/computeHostsDiskMonitor.js";
import { query } from "../../db/queries.js";
import { BOX_HOLD_STUCK_SQL, boxHoldStuckRows, type BoxHoldStuckRow } from "../../http/proxy/boxHoldStuck.js";
import { runRulesOnce } from "../alertRules.js";
import { createAlertScheduler, type AlertSchedulerOptions, type AlertScheduler } from "../alerts.js";

// Use the same projection as the Box incident proof. Let the rule engine
// distinguish an unreadable snapshot from a successful query with no holds.
export async function readStalledHolds(): Promise<BoxHoldStuckRow[]> {
  return boxHoldStuckRows((await query<{ request_id: string; account_id: string | null;
    box_state: string; age_min: number; absent: boolean }>(BOX_HOLD_STUCK_SQL)).rows);
}

export function startAlertScheduler(opts: AlertSchedulerOptions = {}): AlertScheduler {
  return createAlertScheduler(opts, {
    runRulesOnce: () => runRulesOnce(readStalledHolds),
    startDiskMonitor: () => startComputeHostDiskMonitor({}),
  });
}
