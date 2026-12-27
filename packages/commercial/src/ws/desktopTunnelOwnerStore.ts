/** WebSocket transport keeps the original public owner-directory API. */
export { createMemoryDesktopTunnelOwnerStore, createPgDesktopTunnelOwnerStore,
  type DesktopTunnelOwnerStore } from "../db/desktopTunnelOwners.js";
export {
  DESKTOP_OWNER_STALE_MS,
  type DesktopTunnelOwnerRow,
  ownerHeartbeatIsFresh,
} from "../desktop/ownerHeartbeat.js";
