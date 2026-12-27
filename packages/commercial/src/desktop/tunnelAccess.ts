import type { DesktopTunnelRegistry } from "./tunnelDirectory.js";

/** Readers observe the *live* directory; never cache a socket, generation or
 * previous test registry. Egress has no owner and therefore no local tunnels. */
type AttachedTunnels = Pick<DesktopTunnelRegistry, "get" | "http">;
let installed: AttachedTunnels | undefined;

export function publishAttachedTunnels(directory: AttachedTunnels): void {
  installed = directory;
}

export function hasAttachedDesktop(containerId: number): boolean {
  return Boolean(installed?.get(containerId));
}

export const requestAttachedDesktop: AttachedTunnels["http"] = (containerId, ...args) => {
  if (!installed) throw new Error(`desktop tunnel not attached: ${containerId}`);
  return installed.http(containerId, ...args);
};
