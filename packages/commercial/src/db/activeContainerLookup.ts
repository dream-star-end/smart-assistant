/** Channel-scoped active Docker identity projection. No scheduling or host maintenance. */
import { getRuntimeChannel } from "../configRegistry/runtimeChannel.js";
import { getPool } from "./index.js";

/**
 * 容器身份反查(新路径):按 (host_uuid, bound_ip) 定位 active container row。
 *
 * 替换 containerIdentity 原先的 findActiveByBoundIp(ip) — 改造后 anthropicProxy
 * 会从 mTLS cert SAN URI 解出 host_uuid,从 X-V3-Container-IP 头取 bound_ip,
 * 然后来这里查。
 */
export interface ActiveContainerRow {
  id: number;
  user_id: number;
  bound_ip: string;
  secret_hash: Buffer | null;
  host_uuid: string;
}
export async function findActiveByHostAndBoundIp(
  hostUuid: string,
  boundIp: string,
): Promise<ActiveContainerRow | null> {
  const r = await getPool().query<{
    id: string;
    user_id: string;
    bound_ip: string;
    secret_hash: Buffer | null;
    host_uuid: string;
  }>(
    // P1a 隔离:容器身份反查按 channel —— v3 代理只认 v3 容器、v5 代理只认 v5 容器,
    // 防跨 channel 身份误认(请求路径出站鉴权)。
    `SELECT id, user_id, host(bound_ip) AS bound_ip, secret_hash, host_uuid
       FROM agent_containers
      WHERE state='active'
        AND host_uuid = $1
        AND bound_ip = $2
        AND runtime_channel = $3
        AND runtime_kind = 'docker'
      LIMIT 1`,
    [hostUuid, boundIp, getRuntimeChannel()],
  );
  if (r.rowCount === 0) return null;
  const row = r.rows[0]!;
  return {
    id: Number.parseInt(row.id, 10),
    user_id: Number.parseInt(row.user_id, 10),
    bound_ip: row.bound_ip,
    secret_hash: row.secret_hash,
    host_uuid: row.host_uuid,
  };
}
