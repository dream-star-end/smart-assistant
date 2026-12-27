/**
 * GET /ws/desktop-container-register — WSS on the 18445 device-mTLS listener.
 */

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { hashEmptyKeyring } from "../desktop/keyringFp.js";
import WebSocket, { WebSocketServer } from "ws";
import { getPool } from "../db/index.js";
import { query } from "../db/queries.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import {
  DesktopIdentityError,
  verifyDesktopIdentity,
  extractDeviceIdFromSpiffe,
  type DesktopIdentityRepo,
} from "../auth/desktopIdentity.js";
import { compareHash, hashSecret, parseContainerToken } from "../auth/containerIdentity.js";
import {
  getDesktopTunnelRegistry,
  type DesktopTunnelHandle,
  DesktopTunnelGenerationError,
} from "./desktopTunnelRegistry.js";
import { invalidateDesktopRowMiss } from "../desktop/desktopRowCache.js";
import { extractDesktopTlsContext, type PeerCertReader } from "../desktop/tlsContext.js";
import { getDesktopFlagSnapshot } from "../desktop/flags.js";
import { createPgDesktopIdentityRepo } from "../desktop/identityRepo.js";
import {
  DesktopMuxSession,
  FRAME_HEADER_SIZE,
  MAX_FRAME_PAYLOAD,
  MUX_VERSION,
  type MuxTransport,
} from "./desktopMux.js";

import { markV3ContainerActivity, type V3SupervisorDeps } from "../agent-sandbox/v3supervisor.js";
import { rootLogger } from "../logging/logger.js";

export const DESKTOP_REGISTER_PATH = "/ws/desktop-container-register";

export const DESKTOP_REGISTER_WS_MAX_PAYLOAD = MAX_FRAME_PAYLOAD + FRAME_HEADER_SIZE + 4096;

const wss = new WebSocketServer({ noServer: true, maxPayload: DESKTOP_REGISTER_WS_MAX_PAYLOAD });

export interface DesktopRegisterDeps {
  identityRepo?: DesktopIdentityRepo;
  peerCert?: PeerCertReader;
  v3Deps?: V3SupervisorDeps | null;
  expectedKeyringFp?: () => string | null;
}

function wsToMux(ws: WebSocket): MuxTransport {
  return {
    send(data) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: true });
    },
    close(code, reason) {
      try { ws.close(code, reason); } catch { /* */ }
    },
    terminate() {
      try { ws.terminate(); } catch { /* */ }
    },
    on(event, cb) {
      ws.on(event, cb as never);
    },
    off(event, cb) {
      ws.off(event, cb as never);
    },
  };
}

async function auditTunnel(event: string, userId: number, deviceId: string | null, containerId: number): Promise<void> {
  try {
    await query(
      `INSERT INTO desktop_device_audit(device_id, user_id, event, container_id, extra)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [deviceId, String(userId), event, containerId, JSON.stringify({})],
    );
  } catch { /* best-effort */ }
}

export function handleDesktopRegisterUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: DesktopRegisterDeps = {},
): void {
  void (async () => {
    const flags = await getDesktopFlagSnapshot();
    if (!flags.assembled) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (flags.killSwitch) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      getDesktopTunnelRegistry().dropAll("killswitch");
      return;
    }
    const tls = extractDesktopTlsContext(req, deps.peerCert ? { peerCert: deps.peerCert } : undefined);
    if (!tls) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const expectedKeyring = deps.expectedKeyringFp?.() ?? null;
    const emptyKeyring = hashEmptyKeyring();
    const keyringRequirementMet = (fp: string): boolean => {
      if (!expectedKeyring || expectedKeyring === emptyKeyring) {
        return !fp || fp === expectedKeyring;
      }
      return fp.length > 0 && fp === expectedKeyring;
    };
    const rawHeaderMux = req.headers["x-desktop-mux-version"];
    const headerMux = typeof rawHeaderMux === "string" ? Number(rawHeaderMux.trim()) : NaN;
    const rawHeaderKeyring = req.headers["x-desktop-keyring-fp"];
    const headerKeyring = typeof rawHeaderKeyring === "string" ? rawHeaderKeyring.trim() : "";
    const upgradeClaimsCompliant = headerMux === MUX_VERSION && keyringRequirementMet(headerKeyring);

    const repo = deps.identityRepo ?? createPgDesktopIdentityRepo();
    let ident;
    try {
      ident = await verifyDesktopIdentity(repo, tls, req.headers.authorization, {
        allowUpdateRequired: upgradeClaimsCompliant,
      });
    } catch (err) {
      if (err instanceof DesktopIdentityError && err.logCode === "UPDATE_REQUIRED") {
        socket.write("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const { secret: upgradeSecret } = parseContainerToken(req.headers.authorization);
    const genAtUpgrade = await query<{ session_secret_generation: number }>(
      `SELECT COALESCE(session_secret_generation, 0)::int AS session_secret_generation
         FROM agent_containers
        WHERE id = $1 AND runtime_kind = 'desktop' AND state = 'active'`,
      [ident.containerId],
    );
    const upgradeGeneration = Number(genAtUpgrade.rows[0]?.session_secret_generation ?? 0);
    wss.handleUpgrade(req, socket, head, (ws) => {
      const timer = setTimeout(() => {
        try { ws.close(1008, "register_timeout"); } catch { /* ignore: socket already closed on register timeout */ }
      }, 10_000);
      timer.unref?.();
      ws.once("message", (raw) => {
        clearTimeout(timer);
        void (async () => {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw)) as Record<string, unknown>;
          } catch {
            ws.close(1008, "bad_register");
            return;
          }
          if (msg.type !== "register" || msg.v !== 1) {
            ws.close(1008, "bad_register");
            return;
          }
          if (msg.muxVersion !== MUX_VERSION) {
            ws.close(1008, "mux_version");
            return;
          }
          if (Number(msg.containerId) !== ident.containerId) {
            ws.close(1008, "container_mismatch");
            return;
          }
          const localProofHash = msg.localProofHash;
          if (localProofHash !== undefined &&
              (typeof localProofHash !== "string" || !/^[a-f0-9]{64}$/.test(localProofHash))) {
            ws.close(1008, "invalid_local_scope");
            return;
          }
          const deviceId = extractDeviceIdFromSpiffe(tls.deviceSpiffe);
          if (!deviceId) {
            ws.close(1008, "device_mismatch");
            return;
          }
          const got = typeof msg.keyringFp === "string" ? msg.keyringFp.trim() : "";
          const expires = await query<{
            session_secret_expires_at: Date | null;
            session_secret_generation: number;
            secret_hash: Buffer | null;
            update_required: boolean;
          }>(
            `SELECT session_secret_expires_at,
                    COALESCE(session_secret_generation, 0)::int AS session_secret_generation,
                    secret_hash,
                    COALESCE(update_required, false) AS update_required
               FROM agent_containers
              WHERE id = $1 AND runtime_kind = 'desktop' AND state = 'active'`,
            [ident.containerId],
          );
          const live = expires.rows[0];
          if (!live || live.session_secret_generation !== upgradeGeneration) {
            ws.close(1008, "stale_generation");
            return;
          }
          if (!live.secret_hash || !compareHash(hashSecret(upgradeSecret), live.secret_hash)) {
            ws.close(1008, "stale_generation");
            return;
          }
          if (live.update_required) {
            if (!keyringRequirementMet(got)) {
              await auditTunnel("update_required", ident.userId, deviceId, ident.containerId);
              ws.close(1008, "update_required");
              return;
            }
            await query(
              `UPDATE agent_containers
                  SET update_required = false, updated_at = NOW()
                WHERE id = $1 AND runtime_kind = 'desktop' AND state = 'active' AND update_required = true`,
              [ident.containerId],
            );
            await auditTunnel("update_cleared", ident.userId, deviceId, ident.containerId);
          } else if (expectedKeyring && got && expectedKeyring !== got) {
            await query(
              `UPDATE agent_containers SET update_required = true, updated_at = NOW()
                WHERE id = $1 AND runtime_kind = 'desktop' AND state = 'active'`,
              [ident.containerId],
            );
            await auditTunnel("update_required", ident.userId, deviceId, ident.containerId);
            ws.close(1008, "update_required");
            return;
          }
          const exp = live.session_secret_expires_at ?? new Date(Date.now() + 3_600_000);
          let acceptedGeneration = upgradeGeneration;
          const handle: DesktopTunnelHandle = {
            close: (code, reason) => {
              try { ws.close(code ?? 4001, reason); } catch { /* ignore: transport already closed during teardown */ }
            },
            onSessionRefresh: (nextGeneration) => {
              if (nextGeneration > acceptedGeneration) acceptedGeneration = nextGeneration;
            },
          };
          const registry = getDesktopTunnelRegistry();
          if (registry.isFenced?.(ident.containerId, acceptedGeneration)) {
            ws.close(1008, "stale_generation");
            return;
          }
          // The master TLS listener can start independently of the Docker supervisor.
          // Use the same pool as identity validation even when v3Deps is absent.
          const activity = deps.v3Deps ?? { pool: getPool() };
          handle.mux = new DesktopMuxSession(wsToMux(ws), {
            onHeartbeat: async () => {
              const flagsNow = await getDesktopFlagSnapshot();
              if (flagsNow.killSwitch) return false;
              const row = await query<{ session_secret_expires_at: Date | null; revoked: string; session_secret_generation: number }>(
                `SELECT c.session_secret_expires_at,
                        COALESCE(c.session_secret_generation, 0)::int AS session_secret_generation,
                        CASE WHEN d.revoked_at IS NULL THEN '0' ELSE '1' END AS revoked
                   FROM agent_containers c
                   JOIN desktop_devices d ON d.container_id = c.id
                   JOIN users u ON u.id = c.user_id
                  WHERE c.id = $1 AND c.runtime_kind = 'desktop' AND c.state = 'active'
                    AND c.user_id = $2 AND d.user_id = c.user_id AND d.id = $3::uuid
                    AND d.cert_expires_at > NOW()
                    AND u.status = 'active'`,
                [ident.containerId, ident.userId, deviceId],
              );
              const r = row.rows[0];
              if (!r || r.revoked === "1") return false;
              if (r.session_secret_generation !== acceptedGeneration) return false;
              if (r.session_secret_expires_at && r.session_secret_expires_at.getTime() <= Date.now()) return false;
              registry.markHeartbeat(ident.containerId, handle);
              await markV3ContainerActivity(activity, ident.containerId);
              return true;
            },
            onClose: () => {
              registry.drop(ident.containerId, "ws_close", undefined, handle);
              void auditTunnel("tunnel_down", ident.userId, null, ident.containerId);
            },
          });
          await auditTunnel("tunnel_up", ident.userId, deviceId, ident.containerId);
          await query(
            "UPDATE desktop_devices SET last_seen_at = NOW() WHERE id = $1::uuid AND user_id = $2 AND container_id = $3 AND revoked_at IS NULL",
            [deviceId, ident.userId, ident.containerId],
          );
          await markV3ContainerActivity(activity, ident.containerId);
          if (ws.readyState !== WebSocket.OPEN) {
            handle.mux.close("ws_not_open");
            return;
          }
          if (registry.isFenced?.(ident.containerId, acceptedGeneration)) {
            handle.mux.close("stale_generation");
            ws.close(1008, "stale_generation");
            return;
          }
          const registerOkPayload = JSON.stringify({
            type: "register_ok",
            ...(localProofHash ? { localOnly: true } : {}),
            v: 1,
            containerId: ident.containerId,
            muxVersion: MUX_VERSION,
            keyringFp: expectedKeyring ?? hashEmptyKeyring(),
          });
          let registerOkSendFailed = false;
          try {
            ws.send(registerOkPayload, (sendErr) => {
              if (sendErr) {
                registerOkSendFailed = true;
                registry.drop(ident.containerId, "register_ok_send_failed", undefined, handle);
              }
            });
          } catch {
            /* ignore: do not expose tunnel when register_ok send throws */
            handle.mux.close("register_ok_send_failed");
            return;
          }
          if (registerOkSendFailed || ws.readyState !== WebSocket.OPEN) {
            handle.mux.close("register_ok_send_failed");
            return;
          }
          try {
            await registry.attach(ident.containerId, handle, {
              ...(localProofHash ? { localProofHash } : {}),
              deviceId,
              uid: ident.userId,
              expiresAt: exp,
              generation: acceptedGeneration,
            });
            invalidateDesktopRowMiss(ident.userId);
          } catch (err) {
            if (err instanceof DesktopTunnelGenerationError) {
              ws.close(1008, "stale_generation");
              return;
            }
            throw err;
          }
        })().catch((err) => {
          rootLogger.warn("desktop_register_failed", { err: (err as Error)?.message });
          try { ws.close(1011, "register_failed"); } catch { /* */ }
        });
      });
    });
  })().catch((err) => {
    rootLogger.warn("desktop_register_upgrade_failed", { err: (err as Error)?.message });
    try { socket.destroy(); } catch { /* */ }
  });
}
