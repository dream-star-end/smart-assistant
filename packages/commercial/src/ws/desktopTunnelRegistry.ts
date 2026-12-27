/** WS frame handling consumes the same process-local directory as HTTP and supervision. */
import { getDesktopTunnelRegistry } from "../desktop/tunnelDirectory.js";
export {
  createMemoryDesktopTunnelRegistry, DesktopTunnelGenerationError, getDesktopTunnelRegistry,
  resetDesktopTunnelRegistryForTest, sweepDesktopOwnersBeforeListen,
  type DesktopTunnelHandle, type DesktopTunnelMeta, type DesktopTunnelRegistry,
  type DesktopTunnelRegistryOpts, type DesktopTunnelSlot,
} from "../desktop/tunnelDirectory.js";

export function markDesktopTunnelHeartbeat(containerId: number): void {
  getDesktopTunnelRegistry().markHeartbeat(containerId);
}
