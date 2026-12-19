import { get } from "node:http";
import { isIPv4 } from "node:net";
import type { V3ContainerStatus } from "./v3supervisor/types.js";

// Read-only signal, not retirement authority. A timeout or unknown response
// proves neither an exhausted generation cache nor activation of a new one.
// Never send credentials, follow redirects or probe a remote host.
function probeTurnHost(status: V3ContainerStatus, base: string,
  matches: (lane: Record<string, unknown>) => boolean): Promise<boolean> {
  if (!status.boundIp || !isIPv4(status.boundIp) || !status.port) return Promise.resolve(false);
  return new Promise(resolve => {
    const req = get({ host: status.boundIp, port: status.port, path: "/healthz",
      signal: AbortSignal.timeout(1_000) }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("error", () => resolve(false));
      res.on("data", chunk => {
        data += chunk;
        if (data.length > 65536) { resolve(false); res.destroy(); }
      });
      res.on("end", () => {
        try {
          const body = JSON.parse(data);
          const lane = body?.turnRuntime;
          resolve(res.complete && res.statusCode === 200 && body?.ok === true &&
            String(body.containerId) === String(status.containerId) &&
            lane?.base === base && matches(lane));
        } catch { resolve(false); }
      });
    });
    req.on("error", () => resolve(false));
  });
}

export function turnHostFull(status: V3ContainerStatus, base: string, release: string): Promise<boolean> {
  return probeTurnHost(status, base, lane => lane.state === "capacity" && lane.capacityTarget === release);
}

export function turnHostServing(status: V3ContainerStatus, base: string, release: string): Promise<boolean> {
  return probeTurnHost(status, base, lane =>
    lane.active === release && lane.state === (base === release ? "boot" : "ready"));
}
