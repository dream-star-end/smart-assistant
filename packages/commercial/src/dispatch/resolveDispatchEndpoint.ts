/**
 * Load the running container for a durable dispatch by bound agent_container_id.
 * desktop → registry; miss → null (unreachable). NULL id falls back to uid+docker.
 */

import { getPool } from "../db/index.js";
import { getRuntimeChannel } from "../configRegistry/runtimeChannel.js";
import { getDesktopTunnelRegistry } from "../ws/desktopTunnelRegistry.js";
import type { DispatchIdentity, RunningContainerEndpoint } from "./containerDispatchClient.js";
import { isContainerStopFenced } from "./containerStopFence.js";

interface DockerEndpointRow {
  id: string;
  bound_ip: string | null;
  port: number | null;
  host_name: string | null;
}

function toActiveDockerEndpoint(row: DockerEndpointRow): RunningContainerEndpoint | null {
  const containerId = Number(row.id);
  if (!row.bound_ip || row.port === null || isContainerStopFenced(containerId)) return null;
  const isRemoteHost = row.host_name !== null && row.host_name !== "self";
  return {
    host: row.bound_ip,
    port: Number(row.port),
    containerId,
    ...(isRemoteHost ? { tunnel: { kind: "remote-host" as const } } : {}),
  };
}

type BoundLookupResult =
  | { kind: "resolved"; endpoint: RunningContainerEndpoint | null }
  | { kind: "fallback_docker_uid" };

async function resolveBoundContainerEndpoint(
  agentContainerId: number,
  channel: string,
): Promise<BoundLookupResult> {
  const r = await getPool().query<
    DockerEndpointRow & { state?: string; runtime_kind: string; update_required?: boolean }
  >(
    `SELECT ac.id::text AS id, ac.state, host(ac.bound_ip) AS bound_ip, ac.port,
            ch.name AS host_name, ac.runtime_kind, ac.update_required
       FROM agent_containers ac
       LEFT JOIN compute_hosts ch ON ch.id = ac.host_uuid
      WHERE ac.id = $1 AND ac.runtime_channel = $2
      LIMIT 1`,
    [agentContainerId, channel],
  );
  const row = r.rows[0];
  if (!row) return { kind: "resolved", endpoint: null };
  const containerId = Number(row.id);
  if (row.runtime_kind === "desktop") {
    if (row.state !== "active" || !getDesktopTunnelRegistry().get(containerId)) {
      return { kind: "resolved", endpoint: null };
    }
    return {
      kind: "resolved",
      endpoint: {
        host: "desktop-reverse",
        port: 0,
        containerId,
        desktop: { containerId },
      },
    };
  }
  if (row.state === "active" && row.update_required !== true) {
    const ep = toActiveDockerEndpoint(row);
    if (ep !== null) return { kind: "resolved", endpoint: ep };
  }
  // ephemeral docker 容器已 vanished 或处于持久 retiring 代际/停止围栏中 → 回落按 uid 解析新一代非停止态 active 容器。
  return row.runtime_kind === "docker"
    ? { kind: "fallback_docker_uid" }
    : { kind: "resolved", endpoint: null };
}

export async function resolveDispatchEndpoint(id: DispatchIdentity): Promise<RunningContainerEndpoint | null> {
  const channel = getRuntimeChannel();
  let excludedContainerId: number | null = null;
  if (id.agentContainerId && Number.isInteger(id.agentContainerId) && id.agentContainerId > 0) {
    const bound = await resolveBoundContainerEndpoint(id.agentContainerId, channel);
    if (bound.kind === "resolved") return bound.endpoint;
    excludedContainerId = id.agentContainerId;
  }
  if (id.runtimeKind === "desktop") return null;
  const r = await getPool().query<DockerEndpointRow>(
    `SELECT ac.id::text AS id, host(ac.bound_ip) AS bound_ip, ac.port,
            ch.name AS host_name
       FROM agent_containers ac
       LEFT JOIN compute_hosts ch ON ch.id = ac.host_uuid
      WHERE ac.user_id = $1 AND ac.state = 'active' AND ac.runtime_channel = $2
        AND ac.runtime_kind = 'docker' AND ac.update_required = false
        AND ac.bound_ip IS NOT NULL AND ac.port IS NOT NULL
      ORDER BY ac.updated_at DESC LIMIT 5`,
    [id.uid.toString(), channel],
  );
  for (const row of r.rows) {
    if (excludedContainerId !== null && Number(row.id) === excludedContainerId) continue;
    const ep = toActiveDockerEndpoint(row);
    if (ep !== null) return ep;
  }
  return null;
}
