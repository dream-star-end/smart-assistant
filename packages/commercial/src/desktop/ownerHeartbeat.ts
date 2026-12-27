// Read-side owner state shared by the UI and the tunnel transport.
export const DESKTOP_OWNER_STALE_MS = 90_000;

export interface DesktopTunnelOwnerRow {
  agentContainerId: number;
  instanceId: string;
  instanceAddr: string;
  attachedAt: Date;
  lastHeartbeatAt: Date;
  generation: number;
  ownerEpoch: number;
}

export function ownerHeartbeatIsFresh(
  row: DesktopTunnelOwnerRow,
  now = Date.now(),
  staleMs = DESKTOP_OWNER_STALE_MS,
): boolean {
  return now - row.lastHeartbeatAt.getTime() <= staleMs;
}
