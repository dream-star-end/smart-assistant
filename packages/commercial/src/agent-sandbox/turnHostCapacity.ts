import { probeTurnHost } from "../transport/hostReadiness.js";
import type { V3ContainerStatus } from "./v3supervisor/types.js";

export function turnHostFull(status: V3ContainerStatus, base: string, release: string): Promise<boolean> {
  return probeTurnHost(status, base, lane => lane.state === "capacity" && lane.capacityTarget === release);
}

export function turnHostServing(status: V3ContainerStatus, base: string, release: string, turnOnly = false): Promise<boolean> {
  return probeTurnHost(status, base, lane =>
    lane.active === release && (lane.state === (base === release ? "boot" : "ready") ||
      (turnOnly && base !== release && lane.state === "bridged")));
}
