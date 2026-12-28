/** Input validation and a fixed, non-sensitive view. This layer never
 * operates on a live host and never returns the raw database record. */
import { HttpError } from "../http/util.js";
import type { ComputeHostRow, ComputeHostStatus } from "../compute-pool/types.js";
import type { HostEnrollment } from "../compute-pool/hostOperations.js";

// ─── View model(admin UI 用,无密文 / nonce / cert PEM)──────────────

export interface ComputeHostView {
  id: string;
  name: string;
  host: string;
  ssh_port: number;
  ssh_user: string;
  agent_port: number;
  status: ComputeHostStatus;
  max_containers: number;
  active_containers: number;
  cert_not_before: string | null; // ISO8601
  cert_not_after: string | null;
  last_health_at: string | null;
  last_health_ok: boolean | null;
  last_health_err: string | null;
  consecutive_health_ok: number;
  consecutive_health_fail: number;
  last_bootstrap_at: string | null;
  last_bootstrap_err: string | null;
  /** 0041:VPS 租期到期 ISO8601(UTC,toISOString())。null = 永久/未填。 */
  expires_at: string | null;
  created_at: string;
  updated_at: string;
  /** 0042:host 实际加载的镜像 sha(由 selfprobe 上报)。 */
  loaded_image_id: string | null;
  /** 0042:全局 desired image sha(compute_pool_state.desired_image_id)。所有 row 同值。 */
  desired_image_id: string | null;
  /** 0042:host 三维 selfprobe 最新结果。null = 还没探过。 */
  last_health_endpoint_ok: boolean | null;
  last_uplink_ok: boolean | null;
  last_egress_probe_ok: boolean | null;
  last_health_poll_at: string | null;
  last_uplink_at: string | null;
  last_egress_probe_at: string | null;
  /**
   * 0042:placement gate 是否通过(仅 gate 判定,**不含 capacity**)。
   * 由 SQL 直接计算(PLACEMENT_GATE_PREDICATE),不在 JS 侧重算 fresh window。
   * status='ready' 但 placement_gate_open=false 表示真实不可调度。
   */
  placement_gate_open: boolean;
  /**
   * 0045:主机系统层 metrics(每 5min 采集)。NULL = 从未采集成功。
   * `req_5m` 不入库,由 admin API 在 response 时合 in-memory 计数器。
   * 语义见 hostReqCounter.ts:仅统计上行 /v1/messages 请求数。
   */
  disk_pct: number | null;
  mem_pct: number | null;
  load1: number | null;
  cpu_count: number | null;
  metrics_at: string | null;
  req_5m: number;
}

export function mapRowToView(
  row: ComputeHostRow,
  activeContainers: number,
  desiredImageId: string | null,
  placementGateOpen: boolean,
  req5m: number,
): ComputeHostView {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    ssh_port: row.ssh_port,
    ssh_user: row.ssh_user,
    agent_port: row.agent_port,
    status: row.status,
    max_containers: row.max_containers,
    active_containers: activeContainers,
    cert_not_before: row.agent_cert_not_before ? row.agent_cert_not_before.toISOString() : null,
    cert_not_after: row.agent_cert_not_after ? row.agent_cert_not_after.toISOString() : null,
    last_health_at: row.last_health_at ? row.last_health_at.toISOString() : null,
    last_health_ok: row.last_health_ok ?? null,
    last_health_err: row.last_health_err ?? null,
    consecutive_health_ok: row.consecutive_health_ok ?? 0,
    consecutive_health_fail: row.consecutive_health_fail ?? 0,
    last_bootstrap_at: row.last_bootstrap_at ? row.last_bootstrap_at.toISOString() : null,
    last_bootstrap_err: row.last_bootstrap_err ?? null,
    expires_at: row.expires_at ? row.expires_at.toISOString() : null,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    loaded_image_id: row.loaded_image_id ?? null,
    desired_image_id: desiredImageId,
    last_health_endpoint_ok: row.last_health_endpoint_ok ?? null,
    last_uplink_ok: row.last_uplink_ok ?? null,
    last_egress_probe_ok: row.last_egress_probe_ok ?? null,
    last_health_poll_at: row.last_health_poll_at ? row.last_health_poll_at.toISOString() : null,
    last_uplink_at: row.last_uplink_at ? row.last_uplink_at.toISOString() : null,
    last_egress_probe_at: row.last_egress_probe_at ? row.last_egress_probe_at.toISOString() : null,
    placement_gate_open: placementGateOpen,
    disk_pct: row.disk_pct,
    mem_pct: row.mem_pct,
    load1: row.load1 !== null ? Number(row.load1) : null,
    cpu_count: row.cpu_count,
    metrics_at: row.metrics_at ? row.metrics_at.toISOString() : null,
    req_5m: req5m,
  };
}

// ─── create ──────────────────────────────────────────────────────

const HOST_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const IPV4_OR_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9.\-]{0,253}$/;
const CIDR_RE = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
/**
 * 0041:严格的 timezone-aware ISO8601。
 * - 必须 `YYYY-MM-DDTHH:mm` 至少
 * - 可选秒/毫秒
 * - 强制 timezone offset:`Z` 或 `[+-]HH:MM`(冒号必填,拒 `+0800`)
 * 这样后端永远不会因"裸时间字符串"而把本地时间误当 UTC。
 */
const ISO_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * 解析 expires_at 入参。
 *   - undefined → 调用方根据语义决定(create 时 = 不填 = NULL)
 *   - null      → 显式清空
 *   - string    → 必须满足 ISO_TZ_RE 且 Date.parse 成功
 *   - 其他      → 400
 */
export function parseExpiresAtInput(raw: unknown, fieldName = "expires_at"): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw new HttpError(400, "VALIDATION", `${fieldName} must be string|null`);
  }
  if (raw === "") {
    // 把空串视为"不变"是危险约定;统一拒,要求显式 null
    throw new HttpError(400, "VALIDATION", `${fieldName} must be ISO8601 with timezone offset, or null`);
  }
  if (!ISO_TZ_RE.test(raw)) {
    throw new HttpError(
      400,
      "VALIDATION",
      `${fieldName} must be timezone-aware ISO8601 like '2026-05-27T19:45:00+08:00' or '2026-05-27T11:45:00Z'`,
    );
  }
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) {
    throw new HttpError(400, "VALIDATION", `${fieldName} parse failed: ${raw}`);
  }
  return new Date(ts);
}

export interface CreateComputeHostInput {
  name: string;
  host: string;
  ssh_port?: number;
  ssh_user: string;
  password: string;
  agent_port?: number;
  bridge_cidr: string;
  max_containers?: number;
  /** 0041:可选,timezone-aware ISO8601;省略 / null 都表示不填(NULL)。 */
  expires_at?: string | null;
}

export function validateCreateInput(input: unknown): HostEnrollment {
  if (!input || typeof input !== "object") {
    throw new HttpError(400, "VALIDATION", "body must be object");
  }
  const b = input as Record<string, unknown>;
  const name = String(b.name ?? "");
  if (!HOST_NAME_RE.test(name)) {
    throw new HttpError(400, "VALIDATION", "name must match [a-zA-Z0-9][a-zA-Z0-9_-]{0,63}");
  }
  if (name === "self") {
    throw new HttpError(400, "VALIDATION", "name 'self' is reserved");
  }
  const host = String(b.host ?? "").trim();
  if (!IPV4_OR_HOST_RE.test(host)) {
    throw new HttpError(400, "VALIDATION", "host invalid");
  }
  const sshPort = Number(b.ssh_port ?? 22);
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new HttpError(400, "VALIDATION", "ssh_port must be 1..65535");
  }
  const sshUser = String(b.ssh_user ?? "").trim();
  if (!sshUser || sshUser.length > 64) {
    throw new HttpError(400, "VALIDATION", "ssh_user required and <=64 chars");
  }
  const password = String(b.password ?? "");
  if (!password) {
    throw new HttpError(400, "VALIDATION", "password required");
  }
  // 字节长度上限 512B;中文/emoji 场景下字符数会比字节数少
  if (Buffer.byteLength(password, "utf8") > 512) {
    throw new HttpError(400, "VALIDATION", "password too long (>512 bytes)");
  }
  const agentPort = Number(b.agent_port ?? 9443);
  if (!Number.isInteger(agentPort) || agentPort < 1024 || agentPort > 65535) {
    throw new HttpError(400, "VALIDATION", "agent_port must be 1024..65535");
  }
  const bridgeCidr = String(b.bridge_cidr ?? "").trim();
  if (!CIDR_RE.test(bridgeCidr)) {
    throw new HttpError(400, "VALIDATION", "bridge_cidr must be CIDR like 172.30.1.0/24");
  }
  const maxContainers = Number(b.max_containers ?? 20);
  if (!Number.isInteger(maxContainers) || maxContainers < 1 || maxContainers > 200) {
    throw new HttpError(400, "VALIDATION", "max_containers must be 1..200");
  }
  // 0041:expires_at 可省;省略 → NULL。显式 null / 校验通过 → 直接用。
  const parsedExpiresAt = parseExpiresAtInput(b.expires_at);
  const expiresAt: Date | null = parsedExpiresAt === undefined ? null : parsedExpiresAt;
  return {
    name,
    host,
    ssh_port: sshPort,
    ssh_user: sshUser,
    password,
    agent_port: agentPort,
    bridge_cidr: bridgeCidr,
    max_containers: maxContainers,
    expires_at: expiresAt,
  };
}

export interface CreateComputeHostResult {
  hostId: string;
  status: ComputeHostStatus;
}
