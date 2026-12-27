/** Shared liveness contract for both the mux and the attached-session directory. */
import { createLimitRegistry } from "@openclaude/kernel";

const limits = createLimitRegistry();
const id = "commercial.ws_desktop_mux.heartbeat_timeout_ms";
limits.register({
  id, domain: "commercial.ws_desktop_mux", tier: "L1_protocol", unit: "ms",
  rationale: "Desktop mux heartbeat silence threshold before closing tunnel",
  onHit: "fail_loud", owner: "commercial-ws", value: 45_000,
});
export const HEARTBEAT_TIMEOUT_MS = limits.resolve(id);
export const HEARTBEAT_MIN_INTERVAL_MS = 5_000;
