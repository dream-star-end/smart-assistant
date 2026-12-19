import { get } from "node:http";
import { isIPv4 } from "node:net";
import type { V3ContainerStatus } from "./v3supervisor/types.js";

// Only a hint to REQUEST a normal handoff after the immutable mount/image
// checks. Neither a timeout nor a missing/old health response proves capacity.
// Never send credentials, follow redirects or probe a remote host.
export function turnHostFull(status: V3ContainerStatus, base: string, release: string): Promise<boolean> {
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
            lane?.base === base && lane.state === "capacity" && lane.capacityTarget === release);
        } catch { resolve(false); }
      });
    });
    req.on("error", () => resolve(false));
  });
}
