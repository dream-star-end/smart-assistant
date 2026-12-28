import { shouldStartHostCounterGc } from "../configRegistry/computeSettings.js";
import { startHostCounterGc } from "../observability/hostRequests.js";

if (shouldStartHostCounterGc()) startHostCounterGc();

export {
  recordHostRequest, getHostReqCount5m, _resetForTests, _snapshotAll,
} from "../observability/hostRequests.js";
