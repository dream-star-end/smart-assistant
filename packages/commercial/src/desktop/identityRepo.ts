/** Identity reads and device audit shared by HTTP enrollment and WS registration. */
import type { PoolClient } from "pg";
import type { DesktopIdentityRepo } from "../auth/desktopIdentity.js";
import { query } from "../db/queries.js";

export function buildPgDesktopIdentityRepo(
  recordAudit: (args: {
    event: string;
    userId: number;
    deviceId?: string | null;
    containerId?: number | null;
    extra?: Record<string, unknown>;
  }) => Promise<void>,
): DesktopIdentityRepo {
  return {
    async findActiveDesktopById(id, channel) {
      const r = await query<{
        id: string;
        user_id: string;
        secret_hash: Buffer | null;
        session_secret_expires_at: Date | null;
        session_secret_generation: number;
        issued_by_host_uuid: string | null;
        update_required: boolean;
        runtime_kind: string;
        state: string;
      }>(
        `SELECT id::text AS id, user_id::text AS user_id, secret_hash, session_secret_expires_at,
                COALESCE(session_secret_generation, 0)::int AS session_secret_generation,
                issued_by_host_uuid::text AS issued_by_host_uuid, update_required, runtime_kind, state
           FROM agent_containers
          WHERE id = $1 AND state = 'active' AND runtime_kind = 'desktop' AND runtime_channel = $2
          LIMIT 1`,
        [id, channel],
      );
      const row = r.rows[0];
      if (!row) return null;
      return {
        id: Number(row.id),
        user_id: Number(row.user_id),
        secret_hash: row.secret_hash,
        session_secret_expires_at: row.session_secret_expires_at,
        session_secret_generation: Number(row.session_secret_generation ?? 0),
        issued_by_host_uuid: row.issued_by_host_uuid,
        update_required: row.update_required,
        runtime_kind: row.runtime_kind,
        state: row.state,
      };
    },
    async findLiveDeviceByContainerId(containerId) {
      const r = await query<{
        id: string;
        user_id: string;
        container_id: string;
        tls_client_fp: Buffer;
        revoked_at: Date | null;
      }>(
        `SELECT id::text AS id, user_id::text AS user_id, container_id::text AS container_id,
                tls_client_fp, revoked_at
           FROM desktop_devices
          WHERE container_id = $1 AND revoked_at IS NULL
          LIMIT 1`,
        [containerId],
      );
      const row = r.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        user_id: Number(row.user_id),
        container_id: Number(row.container_id),
        tls_client_fp: row.tls_client_fp,
        revoked_at: row.revoked_at,
      };
    },
    async recordDeviceAudit(event, args) {
      await recordAudit({
        event,
        userId: args.userId,
        deviceId: args.deviceId,
        containerId: args.containerId,
        extra: args.extra,
      });
    },
  };
}

export async function auditDesktopDevice(
  client: PoolClient | typeof query,
  args: {
    event: string;
    userId: number;
    deviceId?: string | null;
    enrollmentId?: string | null;
    containerId?: number | null;
    ip?: string | null;
    userAgent?: string | null;
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  const sql = `INSERT INTO desktop_device_audit(device_id, enrollment_id, user_id, event, container_id, ip, user_agent, extra)
               VALUES ($1,$2,$3,$4,$5,$6::inet,$7,$8::jsonb)`;
  const params = [
    args.deviceId ?? null,
    args.enrollmentId ?? null,
    String(args.userId),
    args.event,
    args.containerId ?? null,
    args.ip ?? null,
    args.userAgent ?? null,
    JSON.stringify(args.extra ?? {}),
  ];
  if (typeof client === "function") {
    await query(sql, params);
  } else {
    await client.query(sql, params);
  }
}

export function createPgDesktopIdentityRepo(): DesktopIdentityRepo {
  return buildPgDesktopIdentityRepo((args) => auditDesktopDevice(query, args));
}
