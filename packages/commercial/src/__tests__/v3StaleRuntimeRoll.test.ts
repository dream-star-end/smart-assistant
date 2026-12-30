/**
 * OCV5-944 — 存量旧版本用户容器在无在飞回合时的空闲自动滚动升级(v3staleRuntimeRoll)确定性单测。
 *
 * 覆盖真实业务入口及 T2 / Arch-Steward 全部边界不变量:
 *   1. oc-v5-u4 完整复现闭环:WS 保活在线(last_ws_activity 仅 1min 前)下在飞/刚结束不打断,
 *      满 5min 经 Phase 1 prepare(supportsRetire:true) → 受保护事务持久化 update_required=true →
 *      Phase 2 retire(retired:true) → docker stop → force:false 删除收敛 vanished;
 *   2. 双语句快照与 desktop 隔离:FOR UPDATE 获锁后独立 turn_dispatches 查询消除旧快照盲区;
 *      admitDispatch 对 vanished docker 解绑旧 ID、对 desktop 保持绑定不跨 kind 回落;
 *   3. COMMIT 前超 8s 预算 ROLLBACK、Phase 2 明确 409/503 安全回退 update_required=false、
 *      Phase 2 未知网络超时保留 update_required=true 不盲发 stop + orphanReconcile 零误杀;
 *   4. 稳态纯 ccb-baseline/skills 漂移收敛(豁免 syntheticEval)、蓝绿 canary 暂停、CCB 基线损坏阻断、
 *      多宿主 host_uuid=null 跳过、stop 失败保持 active、仅 remove 失败收敛 vanished + 游标回绕;
 *   5. Steward 必补回归 #1(跨 TTL 容器内自主提交拦截):真实 SessionManager + DelegateJobStore +
 *      RuntimeRecycleDrainCoordinator 跑 prepare → retire → docker stop 卡住 15s;t=12s 容器内 Cron
 *      调 sessions.submit 抛 RuntimeRecycleDrainingError、delegateStore.isDispatchFrozen()===true、
 *      暖 WS 受理前 4509 拦截,t=15s 停稳后 force:false 删除收敛 swept=1;
 *   6. Steward 必补回归 #2(Master 重启期间迟到 stop 恢复):置 update_required=true + retired=true,
 *      首次 docker stop 超时仍 running;清空进程内 containerStopFence 模拟 Master 重启:
 *      断言 resolveDispatchEndpoint 与 resolveContainerLinkEndpoint 均返 null、hydrateDurableRetiringContainers
 *      恢复内存围栏、v3ensureRunning 在旧容器仍 running 时抛 starting(零 force:true、不提前标 vanished 抢挂卷),
 *      旧容器变为 stopped 后 v3ensureRunning 与 runStaleRuntimeRollPass 均以 force:false 收敛 vanished 并拉起新容器;
 *   7. Steward 必补回归 #3(旧版有限 TTL 容器跳过):真实本地 HTTP 网关仅返 { ok: true, drainTtlMs: 10000 }
 *      (无 supportsRetire:true),断言直接跳过(skippedGeneration=1)、update_required 保持 false、零 docker stop。
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import type { Pool, PoolClient } from "pg";

import {
  DEFAULT_STALE_RUNTIME_QUIET_MIN,
  DRAIN_COMMIT_BUDGET_MS,
  DRAIN_FENCE_TTL_MS,
  makeV3EnsureRunning,
  RUNTIME_BOOT_HASH_LABEL_KEY,
  RUNTIME_RELEASE_LABEL_KEY,
  runIdleSweepTick,
  runOrphanReconcileTick,
  runStaleRuntimeRollPass,
  type StaleRollCursorState,
  type V3RuntimeTuple,
  type V3SupervisorDeps,
} from "../agent-sandbox/index.js";
import { SYNTHETIC_EVAL_MANIFEST_LABEL } from "../agent-sandbox/syntheticEvalOverlay.js";
import { makeImageHandoff, matchesImageReceipt } from "../agent-sandbox/v3ImageHandoff.js";
import { buildDrainRequestHeaders, parseDrainResponseJson } from "../agent-sandbox/v3retireCleanup.js";
import { getV3ContainerStatus } from "../agent-sandbox/v3supervisor.js";
import { makeUidSingleflight } from "../agent-sandbox/ensureContainerSingleflight.js";
import {
  atImageBoundary, cancelImageReservation, imageBoundaryEdge, noteImageTurnEnd, registerImagePeer,
  reserveImageBoundary, signalImageBoundary, withdrawImageYield, writerWaitMs,
} from "../dispatch/imageHandoffGate.js";
import { hydrateDurableRetiringContainers } from "../bootstrap/runtimeSupervisorBootstrap.js";
import { RUNTIME_CHANNEL_LABEL_KEY } from "../compute-pool/containerService.js";
import { resetPool, setPoolOverride } from "../db/index.js";
import {
  _resetContainerStopFenceForTest,
  isContainerStopFenced,
  isContainerStopInFlight,
  isContainerCrashFenced,
  markContainerCrashFenced,
  isContainerStopTainted,
} from "../dispatch/containerStopFence.js";
import { resolveDispatchEndpoint } from "../dispatch/resolveDispatchEndpoint.js";
import { lockActiveContainerForDispatch } from "../dispatch/turnDispatchAdmitHelpers.js";
import { admitDispatch, type Queryable } from "../dispatch/turnDispatchStore.js";
import { WebSocket, WebSocketServer } from "ws";
import { signAccess } from "../auth/jwt.js";
import { resolveContainerLinkEndpoint } from "../ws/containerLinkEndpoint.js";
import { BRIDGE_WS_PATH, CLOSE_BRIDGE, createUserChatBridge } from "../ws/userChatBridge.js";
import { makeReleaseDelivery } from "../http/releaseNotices.js";
import { releaseFixture } from "./helpers/releaseFixture.js";

const TEST_IMAGE = "openclaude/openclaude-runtime:test";
const TEST_HOST_UUID = "11111111-1111-1111-1111-111111111111";
const DESIRED_IMAGE_ID = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const DESIRED_RELEASE_NAME = "rel-f4486478849b";
const DESIRED_RELEASE_PATH = `/var/lib/openclaude-v5/runtime-releases/${DESIRED_RELEASE_NAME}`;
const OLD_RELEASE_NAME = "rel-4bf605512ba5";
const DESIRED_BOOT_HASH = "e3b0c44298fc";

function minutesAgo(min: number): Date {
  return new Date(Date.now() - min * 60_000);
}

function makeDockerId(seed: number): string {
  return seed.toString(16).padStart(64, "0");
}

interface FakeContainerRow {
  id: number;
  user_id: number;
  bound_ip: string;
  state: "active" | "vanished";
  port: number;
  container_internal_id: string | null;
  host_uuid: string | null;
  update_required: boolean;
  created_at: Date;
  last_ws_activity: Date | null;
  updated_at: Date;
}

interface FakeTurnRow {
  agent_container_id: number;
  session_id?: string;
  dispatch_id?: string;
  status: "admitted" | "accepted" | "rejecting" | "terminal";
  at: Date;
}

let activeGlobalPool: StaleRollFakePool | null = null;

class StaleRollFakePool {
  rows: FakeContainerRow[] = [];
  turns: FakeTurnRow[] = [];
  nextInsertId = 9000;
  deployState: { phase: string; candidate_slot: string | null; lock_version: string } | null = {
    phase: "stable",
    candidate_slot: null,
    lock_version: "2876",
  };
  onAfterForUpdateAcquired?: (containerId: number) => void;
  onBeforeCommit?: () => void;
  onAfterCommit?: () => void;
  sawDeployStateForShare = false;
  boundaryReads = 0;
  afterBoundaryRead?: () => void;
  eventLog: string[] = [];
  inTx = false;

  constructor() {
    activeGlobalPool = this;
  }

  seedContainer(input: {
    id: number;
    userId: number;
    dockerId: string;
    hostUuid?: string | null;
    boundIp?: string;
    port?: number;
    updateRequired?: boolean;
    createdMinAgo?: number;
    lastWsMinAgo?: number;
  }): FakeContainerRow {
    const createdAt = minutesAgo(input.createdMinAgo ?? 120);
    const lastWs = minutesAgo(input.lastWsMinAgo ?? 1);
    const row: FakeContainerRow = {
      id: input.id,
      user_id: input.userId,
      bound_ip: input.boundIp ?? `172.31.10.${(input.id % 200) + 10}`,
      state: "active",
      port: input.port ?? 18789,
      container_internal_id: input.dockerId,
      host_uuid: input.hostUuid ?? null,
      update_required: input.updateRequired ?? false,
      created_at: createdAt,
      last_ws_activity: lastWs,
      updated_at: lastWs,
    };
    this.rows.push(row);
    return row;
  }

  seedTurn(turn: FakeTurnRow): void {
    this.turns.push(turn);
  }

  private hasInFlightTurn(containerId: number): boolean {
    return this.turns.some(
      (t) =>
        t.agent_container_id === containerId
        && (t.status === "admitted" || t.status === "accepted" || t.status === "rejecting"),
    );
  }

  private hasBlockingTurn(containerId: number, cutoffMin: number, retiring = false): boolean {
    if (retiring) return this.hasInFlightTurn(containerId);
    const cutoffMs = Date.now() - cutoffMin * 60_000;
    return this.turns.some(
      (t) =>
        t.agent_container_id === containerId
        && (
          t.status === "admitted"
          || t.status === "accepted"
          || t.status === "rejecting"
          || t.at.getTime() >= cutoffMs
        ),
    );
  }

  private isWsIdle(row: FakeContainerRow, cutoffMin: number): boolean {
    return (
      row.state === "active"
      && row.last_ws_activity !== null
      && row.last_ws_activity.getTime() < Date.now() - cutoffMin * 60_000
    );
  }

  private isCreatedOldEnough(row: FakeContainerRow, quietMin: number): boolean {
    return row.created_at.getTime() < Date.now() - quietMin * 60_000;
  }

  async query(sql: string, params?: unknown[]): Promise<unknown> {
    const trimmed = String(sql).trim();
    if (/^(SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT)/i.test(trimmed)) {
      return { rowCount: 0, rows: [] };
    }
    if (/^BEGIN/i.test(trimmed)) {
      this.inTx = true;
      this.eventLog.push("BEGIN");
      return { rowCount: 0, rows: [] };
    }
    if (/^COMMIT/i.test(trimmed)) {
      this.inTx = false;
      this.eventLog.push("COMMIT");
      // A lost COMMIT reply cannot undo an already committed mark.
      this.rollbackCallbacks = [];
      this.onAfterCommit?.();
      return { rowCount: 0, rows: [] };
    }
    if (/^ROLLBACK/i.test(trimmed)) {
      this.inTx = false;
      this.eventLog.push("ROLLBACK");
      return { rowCount: 0, rows: [] };
    }
    if (/pg_try_advisory_xact_lock/i.test(trimmed)) {
      return { rowCount: 1, rows: [{ locked: true }] };
    }
    if (/^SELECT pg_advisory_xact_lock/i.test(trimmed)) {
      return { rowCount: 0, rows: [] };
    }
    if (/FROM users/i.test(trimmed)) {
      if (/SELECT role FROM users/i.test(trimmed)) return { rowCount: 1, rows: [{ role: "user" }] };
      return { rowCount: 1, rows: [{ v5_migrated_at: null, v5_migration_status: null }] };
    }
    if (/FROM deploy_state/i.test(trimmed)) {
      if (trimmed.includes("active_release=")) {
        if (params?.[1] !== "/live" || this.deployState?.phase !== "stable") return { rowCount: 0, rows: [] };
        this.boundaryReads++;
        const id = Number(params?.[0]);
        const visible = this.turns.filter(turn => turn.agent_container_id === id &&
          ["admitted", "accepted", "rejecting"].includes(turn.status));
        const snapshot = { version: this.deployState.lock_version, busy: this.hasInFlightTurn(id),
          overlap: visible.length > 1, reader: visible[0]?.dispatch_id };
        this.afterBoundaryRead?.();
        return { rowCount: 1, rows: [snapshot] };
      }
      if (/FOR SHARE/i.test(trimmed)) {
        this.sawDeployStateForShare = true;
        this.onBeforeCommit?.();
      }
      if (!this.deployState) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ ...this.deployState, active_release: "/live" }] };
    }
    // hydrateDurableRetiringContainers
    if (
      /^SELECT id::text AS id\s+FROM agent_containers/i.test(trimmed)
      && /update_required = true/i.test(trimmed)
    ) {
      const matched = this.rows.filter((r) => r.state === "active" && r.update_required);
      return { rowCount: matched.length, rows: matched.map((r) => ({ id: String(r.id) })) };
    }
    // provisionV3Container Tx1 check & per-host cap
    if (
      /SELECT id::text AS id FROM agent_containers/i.test(trimmed)
      && /state = 'active' AND runtime_channel/i.test(trimmed)
    ) {
      const uid = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.user_id === uid && x.state === "active");
      return r ? { rowCount: 1, rows: [{ id: String(r.id) }] } : { rowCount: 0, rows: [] };
    }
    if (/SELECT COUNT\(\*\) FROM agent_containers/i.test(trimmed) && /max_containers FROM compute_hosts/i.test(trimmed)) {
      const hostUuid = String(params?.[0]);
      const active = this.rows.filter((x) => x.state === "active" && x.host_uuid === hostUuid).length;
      return { rowCount: 1, rows: [{ active: String(active), max_containers: 999 }] };
    }
    if (/^INSERT INTO agent_containers/i.test(trimmed)) {
      const uid = Number.parseInt(String(params?.[0]), 10);
      const hostUuid = params?.[1] == null ? null : String(params[1]);
      const boundIp = String(params?.[2]);
      const port = Number(params?.[4] ?? 18789);
      const id = this.nextInsertId++;
      const now = new Date();
      this.rows.push({
        id,
        user_id: uid,
        host_uuid: hostUuid,
        bound_ip: boundIp,
        state: "active",
        port,
        container_internal_id: null,
        update_required: false,
        created_at: now,
        last_ws_activity: now,
        updated_at: now,
      });
      return { rowCount: 1, rows: [{ id: String(id) }] };
    }
    if (/^UPDATE agent_containers/i.test(trimmed) && /SET container_internal_id/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const cid = String(params?.[1]);
      const r = this.rows.find((x) => x.id === id);
      if (r) {
        r.container_internal_id = cid;
        r.updated_at = new Date();
      }
      return { rowCount: r ? 1 : 0, rows: [] };
    }
    if (
      /^SELECT id, container_internal_id, host_uuid\s+FROM agent_containers/i.test(trimmed)
    ) {
      const limit = Number(params?.[0] ?? 200);
      const matched = this.rows
        .filter((r) => r.state === "active")
        .sort((a, b) => a.id - b.id)
        .slice(0, limit);
      return {
        rowCount: matched.length,
        rows: matched.map((r) => ({
          id: String(r.id),
          container_internal_id: r.container_internal_id,
          host_uuid: r.host_uuid,
        })),
      };
    }
    if (
      /^SELECT id, container_internal_id, user_id\s+FROM agent_containers/i.test(trimmed)
      && /last_ws_activity < NOW\(\)/i.test(trimmed)
    ) {
      const cutoffMin = Number(params?.[0]);
      const limit = Number(params?.[1]);
      const matched = this.rows
        .filter((r) => !r.update_required && this.isWsIdle(r, cutoffMin) && !this.hasBlockingTurn(r.id, cutoffMin))
        .sort((a, b) => (a.last_ws_activity?.getTime() ?? 0) - (b.last_ws_activity?.getTime() ?? 0))
        .slice(0, limit);
      return {
        rowCount: matched.length,
        rows: matched.map((r) => ({
          id: String(r.id),
          container_internal_id: r.container_internal_id,
          user_id: String(r.user_id),
        })),
      };
    }
    if (
      /^SELECT c\.id, c\.container_internal_id, c\.user_id,\s*c\.update_required\s+FROM agent_containers c/i.test(trimmed)
      && /c\.id > \$4::bigint/i.test(trimmed)
    ) {
      const quietMin = Number(params?.[0]);
      const limit = Number(params?.[1]);
      const afterId = Number(params?.[3]);
      const matched = this.rows
        .filter(
          (r) =>
            r.state === "active"
            && r.container_internal_id !== null
            && r.id > afterId
            && (r.update_required || this.isCreatedOldEnough(r, quietMin))
            && !this.hasBlockingTurn(r.id, quietMin, r.update_required),
        )
        .sort((a, b) => a.id - b.id)
        .slice(0, limit);
      return {
        rowCount: matched.length,
        rows: matched.map((r) => ({
          id: String(r.id),
          container_internal_id: r.container_internal_id,
          user_id: String(r.user_id),
          update_required: r.update_required,
        })),
      };
    }
    if (
      /^SELECT id\s+FROM agent_containers/i.test(trimmed)
      && /last_ws_activity < NOW\(\)/i.test(trimmed)
      && /FOR UPDATE/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const cutoffMin = Number(params?.[2]);
      const r = this.rows.find((x) => x.id === id);
      if (r && !r.update_required && this.isWsIdle(r, cutoffMin) && !this.hasBlockingTurn(id, cutoffMin)) {
        return { rowCount: 1, rows: [{ id: String(r.id) }] };
      }
      return { rowCount: 0, rows: [] };
    }
    // lockActiveContainerForDispatch FOR KEY SHARE
    if (
      /SELECT state,\s*runtime_kind,\s*update_required FROM agent_containers/i.test(trimmed)
      && /FOR KEY SHARE/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.id === id);
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{ state: r.state, runtime_kind: "docker", update_required: r.update_required }],
      };
    }
    if (/FROM turn_dispatches/i.test(trimmed) && /WHERE user_id = \$1 AND session_id = \$2/i.test(trimmed)) {
      return { rowCount: 0, rows: [] };
    }
    if (/^INSERT INTO turn_dispatches/i.test(trimmed)) {
      throw new Error("StaleRollFakePool: unexpected INSERT INTO turn_dispatches on retiring container");
    }
    // Fresh candidate FOR UPDATE (with update_required = false + created_at)
    if (
      /^SELECT id,\s*host_uuid\s+FROM agent_containers/i.test(trimmed)
      && /update_required = false/i.test(trimmed)
      && /FOR UPDATE/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const quietMin = Number(params?.[2]);
      const expectedCid = String(params?.[3]);
      const r = this.rows.find((x) => x.id === id);
      if (
        r
        && r.state === "active"
        && !r.update_required
        && r.container_internal_id === expectedCid
        && this.isCreatedOldEnough(r, quietMin)
      ) {
        this.onAfterForUpdateAcquired?.(id);
        return { rowCount: 1, rows: [{ id: String(r.id), host_uuid: r.host_uuid }] };
      }
      return { rowCount: 0, rows: [] };
    }
    // Residual retiring candidate FOR UPDATE
    if (
      /^SELECT id,\s*host_uuid\s+FROM agent_containers/i.test(trimmed)
      && /FOR UPDATE/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const expectedCid = String(params?.[2]);
      const r = this.rows.find((x) => x.id === id);
      if (r && r.state === "active" && r.container_internal_id === expectedCid) {
        return { rowCount: 1, rows: [{ id: String(r.id), host_uuid: r.host_uuid }] };
      }
      return { rowCount: 0, rows: [] };
    }
    if (/SELECT EXISTS/i.test(trimmed) && /FROM turn_dispatches td/i.test(trimmed) && /AS busy/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      if (params && params.length >= 2) {
        const quietMin = Number(params[1]);
        return { rowCount: 1, rows: [{ busy: this.hasBlockingTurn(id, quietMin, false) }] };
      }
      return { rowCount: 1, rows: [{ busy: this.hasInFlightTurn(id) }] };
    }
    if (/SELECT c\.state,\s*c\.last_ws_activity,\s*c\.container_internal_id/i.test(trimmed) && /AS open_migration/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.id === id);
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          state: r.state,
          last_ws_activity: r.last_ws_activity,
          container_internal_id: r.container_internal_id,
          update_required: r.update_required,
          open_migration: false,
        }],
      };
    }
    if (/SELECT id, user_id,\s*host\(bound_ip\)/i.test(trimmed) && /WHERE user_id/i.test(trimmed)) {
      const userId = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.user_id === userId && x.state === "active");
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          id: String(r.id),
          user_id: String(r.user_id),
          bound_ip: r.bound_ip,
          port: r.port,
          container_internal_id: r.container_internal_id,
          host_uuid: r.host_uuid,
          created_at: r.created_at,
          last_ws_activity: r.last_ws_activity,
          update_required: r.update_required,
        }],
      };
    }
    // resolveDispatchEndpoint: bound lookup by id
    if (/SELECT ac\.id::text AS id,\s*ac\.state,\s*host\(ac\.bound_ip\)/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.id === id);
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          id: String(r.id),
          state: r.state,
          bound_ip: r.bound_ip,
          port: r.port,
          host_name: null,
          runtime_kind: "docker",
          update_required: r.update_required,
        }],
      };
    }
    // resolveDispatchEndpoint: fallback lookup by user_id (requires update_required = false)
    if (
      /SELECT ac\.id::text AS id,\s*host\(ac\.bound_ip\)/i.test(trimmed)
      && /ac\.update_required = false/i.test(trimmed)
    ) {
      const uid = Number.parseInt(String(params?.[0]), 10);
      const matched = this.rows
        .filter((x) => x.user_id === uid && x.state === "active" && !x.update_required)
        .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime());
      const r = matched[0];
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          id: String(r.id),
          bound_ip: r.bound_ip,
          port: r.port,
          host_name: null,
        }],
      };
    }
    if (/^UPDATE agent_containers/i.test(trimmed) && /SET update_required = true/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const expectedCid = String(params?.[2]);
      const r = this.rows.find((x) => x.id === id && x.state === "active" && x.container_internal_id === expectedCid);
      if (!r) return { rowCount: 0, rows: [] };
      const prev = r.update_required;
      r.update_required = true;
      this.eventLog.push(`update-required:true:${id}`);
      this.rollbackCallbacks.push(() => { r.update_required = prev; });
      return { rowCount: 1, rows: [] };
    }
    if (/^UPDATE agent_containers/i.test(trimmed) && /SET update_required = false/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const expectedCid = String(params?.[2]);
      const r = this.rows.find((x) => x.id === id && x.state === "active" && x.container_internal_id === expectedCid);
      if (!r) return { rowCount: 0, rows: [] };
      const prev = r.update_required;
      r.update_required = false;
      this.eventLog.push(`update-required:false:${id}`);
      this.rollbackCallbacks.push(() => { r.update_required = prev; });
      return { rowCount: 1, rows: [] };
    }
    if (/^UPDATE agent_containers/i.test(trimmed) && /SET state='vanished'/i.test(trimmed)) {
      this.eventLog.push(this.inTx ? "vanished-in-tx" : "vanished-outside-tx");
      const id = Number.parseInt(String(params?.[0]), 10);
      const expectedCid = (params?.[2] as string | null) ?? null;
      const r = this.rows.find((x) => x.id === id);
      if (!r || r.container_internal_id !== expectedCid) {
        return { rowCount: 0, rows: [] };
      }
      const prevState = r.state;
      r.state = "vanished";
      this.rollbackCallbacks.push(() => { r.state = prevState; });
      return { rowCount: 1, rows: [{ host_uuid: r.host_uuid }] };
    }
    if (/^UPDATE agent_containers/i.test(trimmed) && /last_ws_activity\s*=\s*NOW\(\)/i.test(trimmed)) {
      return { rowCount: 1, rows: [] };
    }
    if (/\b(?:FROM|JOIN)\s+agent_migrations\b/i.test(trimmed)) {
      return { rowCount: 0, rows: [] };
    }
    if (/runtime_kind = 'desktop'/i.test(trimmed)) {
      return { rowCount: 0, rows: [] };
    }
    if (/SELECT host\(ac\.bound_ip\) AS bound_ip,ac\.port,ac\.runtime_kind/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const uid = Number.parseInt(String(params?.[1]), 10);
      const r = this.rows.find((x) => x.id === id && x.user_id === uid && x.state === "active");
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          bound_ip: r.bound_ip,
          port: r.port,
          runtime_kind: "docker",
          update_required: r.update_required,
          host_uuid: r.host_uuid,
          host_name: null,
          container_internal_id: r.container_internal_id,
        }],
      };
    }
    throw new Error(`StaleRollFakePool: unhandled SQL: ${trimmed.slice(0, 220)}`);
  }

  private rollbackCallbacks: Array<() => void> = [];

  async connect(): Promise<PoolClient> {
    return {
      query: async (sql: string, params?: unknown[]) => {
        const trimmed = String(sql).trim();
        if (/^BEGIN/i.test(trimmed)) this.rollbackCallbacks = [];
        const res = await this.query(sql, params);
        if (/^ROLLBACK/i.test(trimmed)) {
          for (const fn of this.rollbackCallbacks.reverse()) fn();
          this.rollbackCallbacks = [];
        }
        return res;
      },
      release: () => { this.eventLog.push("release"); },
    } as unknown as PoolClient;
  }
}

interface ContainerDockerSpec {
  imageId?: string;
  runtimeBind?: { source: string; rw: boolean };
  labels?: Record<string, string>;
  skillsMountSource?: string;
  stopThrows?: boolean;
  keepRunningAfterStop?: boolean;
  onStop?: (opts?: Docker.ContainerStopOptions) => Promise<void> | void;
  onRemove?: () => Promise<void> | void;
  removeThrows?: boolean;
  createdSecAgo?: number;
}

function makeMultiDocker(
  specs: Record<string, ContainerDockerSpec>,
  eventLog?: string[],
): {
  docker: Docker;
  stopped: string[];
  removed: string[];
  removeForceFlags: Array<{ id: string; force: boolean | undefined }>;
  provisionedIds: string[];
  setRunning: (id: string, running: boolean) => void;
} {
  const stopped: string[] = [];
  const removed: string[] = [];
  const removeForceFlags: Array<{ id: string; force: boolean | undefined }> = [];
  const provisionedIds: string[] = [];
  const runningState = new Map<string, boolean>();
  const removedSet = new Set<string>();
  for (const id of Object.keys(specs)) {
    runningState.set(id, true);
  }
  const docker = {
    createVolume: async () => ({}),
    getVolume: (name: string) => ({
      inspect: async () => ({
        Name: name,
        Driver: "local",
        Labels: {
          "com.openclaude.v3.managed": "1",
          "com.openclaude.v3.uid": name.replace(/^oc-v[35]-(data|proj|codex|userlocal|userconfig)-u/, ""),
        },
      }),
      remove: async () => {},
    }),
    getImage: (tag: string) => ({
      inspect: async () => ({
        Id: DESIRED_IMAGE_ID,
        RepoTags: [tag],
        Config: { Labels: { "oc.runtime.features": "file-proxy-v1 v3-sink" } },
      }),
    }),
    createContainer: async (options: { Image: string }) => {
      eventLog?.push("create:" + options.Image);
      const newId = makeDockerId(900 + provisionedIds.length + 1);
      provisionedIds.push(newId);
      specs[newId] = {
        imageId: DESIRED_IMAGE_ID,
        labels: {
          [RUNTIME_RELEASE_LABEL_KEY]: DESIRED_RELEASE_NAME,
          [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH,
        },
      };
      runningState.set(newId, true);
      return {
        id: newId,
        start: async () => {},
        remove: async () => { removedSet.add(newId); },
      };
    },
    listContainers: async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      return Object.entries(specs)
        .filter(([id]) => !removedSet.has(id))
        .map(([id, spec]) => ({
          Id: id,
          Created: nowSec - (spec.createdSecAgo ?? 7_200),
          ImageID: spec.imageId ?? DESIRED_IMAGE_ID,
          Labels: {
            "com.openclaude.v3.managed": "1",
            [RUNTIME_CHANNEL_LABEL_KEY]: "v5",
            ...(spec.labels ?? {}),
          },
        }));
    },
    getContainer: (id: string) => ({
      inspect: async () => {
        const spec = specs[id];
        if (!spec || removedSet.has(id)) {
          const e = new Error(`not found: ${id}`) as Error & { statusCode: number };
          e.statusCode = 404;
          throw e;
        }
        const isRunning = runningState.get(id) ?? true;
        const mounts = spec.skillsMountSource
          ? [{
              Type: "bind",
              Source: spec.skillsMountSource,
              Destination: "/run/oc/claude-config/skills",
              RW: false,
              Propagation: "rprivate",
            }]
          : [];
        if (spec.runtimeBind) mounts.push({
          Type: "bind", Destination: "/opt/openclaude", Source: spec.runtimeBind.source,
          RW: spec.runtimeBind.rw, Propagation: "rprivate",
        });
        return {
          Id: id,
          Image: spec.imageId ?? DESIRED_IMAGE_ID,
          State: { Running: isRunning, Status: isRunning ? "running" : "exited" },
          Config: {
            User: "1000:1000",
            Image: TEST_IMAGE,
            Labels: {
              "com.openclaude.v3.managed": "1",
              [RUNTIME_CHANNEL_LABEL_KEY]: "v5",
              ...(spec.labels ?? {}),
            },
          },
          HostConfig: { Tmpfs: {} },
          Mounts: mounts,
        };
      },
      logs: async () => Buffer.alloc(0),
      stop: async (opts?: Docker.ContainerStopOptions) => {
        eventLog?.push(`docker-stop:${id}`);
        await specs[id]?.onStop?.(opts);
        if (specs[id]?.stopThrows) {
          const e = new Error(`stop failed: ${id}`) as Error & { statusCode: number };
          e.statusCode = 500;
          throw e;
        }
        if (!specs[id]?.keepRunningAfterStop) {
          runningState.set(id, false);
        }
        stopped.push(id);
      },
      remove: async (opts?: { force?: boolean }) => {
        eventLog?.push(`docker-remove:${id}`);
        removeForceFlags.push({ id, force: opts?.force });
        await specs[id]?.onRemove?.();
        if ((runningState.get(id) ?? true) && opts?.force === false) {
          const e = new Error(`cannot remove running container: ${id}`) as Error & { statusCode: number };
          e.statusCode = 409;
          throw e;
        }
        if (specs[id]?.removeThrows) {
          const e = new Error(`remove failed: ${id}`) as Error & { statusCode: number };
          e.statusCode = 500;
          throw e;
        }
        removedSet.add(id);
        removed.push(id);
      },
    }),
  } as unknown as Docker;
  return {
    docker,
    stopped,
    removed,
    removeForceFlags,
    provisionedIds,
    setRunning: (id, running) => { runningState.set(id, running); },
  };
}

function desiredTuple(extra: Partial<V3RuntimeTuple> = {}): V3RuntimeTuple {
  return {
    imageId: DESIRED_IMAGE_ID,
    releasePath: DESIRED_RELEASE_PATH,
    releaseResolvedPath: DESIRED_RELEASE_PATH,
    bootHash: DESIRED_BOOT_HASH,
    ccbBaselineReady: true,
    ...extra,
  };
}

function makeAcceptTwoPhaseDrain(onCall?: () => void): NonNullable<V3SupervisorDeps["adminRuntimeRecycleDrain"]> {
  return async (_status, options) => {
    onCall?.();
    if (options?.mode === "retire") {
      options.onResponseMeta?.({ httpStatus: 200, retired: true });
      return "accepted";
    }
    options?.onResponseMeta?.({ httpStatus: 200, supportsRetire: true });
    return "accepted";
  };
}

interface RealContainerGatewayHarness {
  drainAdapter: NonNullable<V3SupervisorDeps["adminRuntimeRecycleDrain"]>;
  setActiveTurns: (count: number) => void;
  setRetireTransportDrop: (drop: boolean) => void;
  submitAutonomousCronTurn: (prompt: string) => Promise<void>;
  isDelegateDispatchFrozen: () => boolean;
  claimQueuedDelegateJob: () => { ok: true; claimToken: string; fencingEpoch: number } | { ok: false; reason?: "cutover_frozen" };
  RuntimeRecycleDrainingError: new () => Error;
  getClock: () => number;
  advanceClock: (ms: number) => void;
  sleep: (ms: number) => Promise<void>;
  getPrepareCount: () => number;
  getRetireCount: () => number;
  getCancelCount: () => number;
  attemptCoordinator: (options?: { ownerToken?: string; mode?: "prepare" | "retire" | "cancel" }) => Promise<
    | { ok: true; status: 200; drainTtlMs: number; supportsRetire?: true; retired?: true; supportsCancel?: true; cancelled?: true }
    | { ok: false; status: 409 | 503; reason: string }
  >;
}

async function createRealContainerGatewayHarness(
  initialClock = 1_000_000,
): Promise<RealContainerGatewayHarness> {
  const gatewayDrainUrl = new URL("../../../gateway/src/runtimeRecycleDrain.ts", import.meta.url).href;
  const sessionMgrUrl = new URL("../../../gateway/src/sessionManager.ts", import.meta.url).href;
  const delegateJobsUrl = new URL("../../../gateway/src/delegateJobs.ts", import.meta.url).href;

  const drainMod = (await import(gatewayDrainUrl)) as {
    RuntimeRecycleDrainCoordinator: new (deps: {
      ttlMs: number;
      now: () => number;
      armGatewayDrain: (until: number) => void;
      isGatewayDrainActive: (now: number) => boolean;
      releaseGatewayDrain: () => void;
      retireGatewayDrain?: () => void;
      armSessionDrain: (ttlMs: number) => { accepted: boolean; activeTurns: number };
      isSessionDrainActive: (now: number) => boolean;
      releaseSessionDrain: () => void;
      retireSessionDrain?: () => { accepted: boolean; activeTurns: number };
      activeIngress: () => number;
      countDurableRunning: () => Promise<number>;
      countRunningDelegateJobs?: () => number;
      peekRunningDelegateJobs?: () => number;
      freezeDelegateDispatch?: (holder: string, expiresAt?: number) => void;
      thawDelegateDispatch?: (holder: string) => void;
    }) => {
      attempt: (options?: { ownerToken?: string; mode?: "prepare" | "retire" | "cancel" }) => Promise<
        | { ok: true; status: 200; drainTtlMs: number; supportsRetire?: true; retired?: true; supportsCancel?: true; cancelled?: true }
        | { ok: false; status: 409 | 503; reason: string }
      >;
    };
  };
  const smMod = (await import(sessionMgrUrl)) as {
    SessionManager: new (cfg: unknown) => {
      armRuntimeRecycleDrain: (ttlMs: number) => { accepted: boolean; activeTurns: number };
      retireRuntimeRecycleDrain: () => { accepted: boolean; activeTurns: number };
      isRuntimeRecycleDraining: (now?: number) => boolean;
      isRuntimeRecycleRetired: () => boolean;
      releaseRuntimeRecycleDrain: () => void;
      submit: (session: unknown, text: string, onEvent: () => void) => Promise<void>;
    };
    RuntimeRecycleDrainingError: new () => Error;
  };
  const djMod = (await import(delegateJobsUrl)) as {
    DelegateJobStore: new (opts?: { sm?: boolean; now?: () => number }) => {
      create: (
        agentId: string,
        meta?: { queued?: boolean; parentSessionKey?: string },
      ) => { jobId: string } | { error: "capacity" };
      claimQueued: (
        jobId: string,
      ) => { ok: true; claimToken: string; fencingEpoch: number } | { ok: false; reason?: "cutover_frozen" };
      countRunning: () => number;
      freezeDispatch: (holder: string, expiresAt?: number) => void;
      thawDispatch: (holder: string) => boolean;
      isDispatchFrozen: () => boolean;
    };
  };

  let clock = initialClock;
  let gatewayUntil = 0;
  let prepareCount = 0;
  let retireCount = 0;
  let cancelCount = 0;
  let dropRetireTransport = false;

  const sm = new smMod.SessionManager({
    agents: { main: { name: "Main", model: "claude-sonnet-4-6", workspace: "/tmp" } },
    channels: {},
  });
  const cronSession = {
    sessionKey: "agent:main:cron:dm:hourly-audit",
    agentId: "main",
    channel: "cron",
    peerKind: "dm",
    peerId: "hourly-audit",
    providerTag: "ccb",
    ccbSessionId: null,
    turns: 0,
    _activeTurnCount: 0,
    lastUsedAt: clock,
    createdAt: clock,
    lock: Promise.resolve(),
    executionTarget: { kind: "local" },
    runner: {
      engineId: "ccb",
      isRunning: false,
      lastActivityAt: clock,
      nativeSessionId: null,
      submit: async () => {
        throw new Error("autonomous cron runner must never execute after retire");
      },
      interrupt: () => false,
      shutdown: async () => {},
      updateConfig: () => {},
      getBoundRepoBinding: () => null,
      setGoalState: async () => {},
      waitForOutputDrain: async () => {},
    },
  };
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(cronSession.sessionKey, cronSession);

  const delegateStore = new djMod.DelegateJobStore({ sm: true, now: () => clock });
  const createdDelegate = delegateStore.create("explorer", {
    queued: true,
    parentSessionKey: "agent:main:webchat:dm:u1",
  });
  if (!("jobId" in createdDelegate)) throw new Error("expected queued delegate job");
  const queuedDelegateJobId = createdDelegate.jobId;

  const coordinator = new drainMod.RuntimeRecycleDrainCoordinator({
    ttlMs: DRAIN_FENCE_TTL_MS,
    now: () => clock,
    armGatewayDrain: (until) => { gatewayUntil = until; },
    isGatewayDrainActive: (now) => gatewayUntil > now,
    releaseGatewayDrain: () => {
      if (!sm.isRuntimeRecycleRetired()) gatewayUntil = 0;
    },
    retireGatewayDrain: () => { gatewayUntil = Number.MAX_SAFE_INTEGER; },
    armSessionDrain: (ttlMs) => {
      const res = sm.armRuntimeRecycleDrain(ttlMs);
      if (res.accepted) {
        // Align SessionManager's wall-clock timer deadline with deterministic test `clock`
        (sm as unknown as { _runtimeRecycleDrainUntil: number })._runtimeRecycleDrainUntil = clock + ttlMs;
      }
      return res;
    },
    isSessionDrainActive: (now) => sm.isRuntimeRecycleDraining(now),
    releaseSessionDrain: () => sm.releaseRuntimeRecycleDrain(),
    retireSessionDrain: () => sm.retireRuntimeRecycleDrain(),
    activeIngress: () => 0,
    countDurableRunning: async () => cronSession._activeTurnCount,
    countRunningDelegateJobs: () => delegateStore.countRunning(),
    peekRunningDelegateJobs: () => delegateStore.countRunning(),
    freezeDelegateDispatch: (holder, expiresAt) => delegateStore.freezeDispatch(holder, expiresAt),
    thawDelegateDispatch: (holder) => { delegateStore.thawDispatch(holder); },
  });

  return {
    drainAdapter: async (_status, options) => {
      if (options?.mode === "retire") {
        retireCount++;
        if (dropRetireTransport) return "failed";
      } else if (options?.mode === "cancel") {
        cancelCount++;
      } else {
        prepareCount++;
      }
      const d = await coordinator.attempt({
        ownerToken: options?.ownerToken,
        mode: options?.mode,
      });
      if (d.ok) {
        options?.onResponseMeta?.({
          httpStatus: 200,
          ...(d.supportsRetire ? { supportsRetire: true } : {}),
          ...(d.retired ? { retired: true } : {}),
          ...(d.supportsCancel ? { supportsCancel: true } : {}),
          ...(d.cancelled ? { cancelled: true } : {}),
        });
        return "accepted";
      }
      options?.onResponseMeta?.({ httpStatus: d.status, reason: d.reason });
      if (d.status === 409) {
        options?.onConflictReason?.(d.reason);
        return "busy";
      }
      return "failed";
    },
    setActiveTurns: (n) => { cronSession._activeTurnCount = n; },
    setRetireTransportDrop: (drop) => { dropRetireTransport = drop; },
    submitAutonomousCronTurn: (prompt) => sm.submit(cronSession, prompt, () => {}),
    isDelegateDispatchFrozen: () => delegateStore.isDispatchFrozen(),
    claimQueuedDelegateJob: () => delegateStore.claimQueued(queuedDelegateJobId),
    RuntimeRecycleDrainingError: smMod.RuntimeRecycleDrainingError,
    getClock: () => clock,
    advanceClock: (ms) => { clock += ms; },
    sleep: async (ms) => {
      await new Promise<void>((r) => setImmediate(r));
      clock += ms;
    },
    getPrepareCount: () => prepareCount,
    getRetireCount: () => retireCount,
    getCancelCount: () => cancelCount,
    attemptCoordinator: (options) => coordinator.attempt(options),
  };
}

describe("OCV5-944 stale-runtime idle rolling upgrade", () => {
  let savedChannel: string | undefined;
  let savedBaselineOptional: string | undefined;

  before(async () => {
    savedChannel = process.env.OC_RUNTIME_CHANNEL;
    savedBaselineOptional = process.env.OC_V3_CCB_BASELINE_OPTIONAL;
    process.env.OC_RUNTIME_CHANNEL = "v5";
    process.env.OC_V3_CCB_BASELINE_OPTIONAL = "1";
    await resetPool();
    setPoolOverride({
      query: (sql: string, params?: unknown[]) => activeGlobalPool!.query(sql, params),
      connect: () => activeGlobalPool!.connect(),
      end: async () => {},
    } as unknown as Pool);
  });

  after(async () => {
    _resetContainerStopFenceForTest();
    activeGlobalPool = null;
    await resetPool();
    if (savedChannel === undefined) Reflect.deleteProperty(process.env, "OC_RUNTIME_CHANNEL");
    else process.env.OC_RUNTIME_CHANNEL = savedChannel;
    if (savedBaselineOptional === undefined) Reflect.deleteProperty(process.env, "OC_V3_CCB_BASELINE_OPTIONAL");
    else process.env.OC_V3_CCB_BASELINE_OPTIONAL = savedBaselineOptional;
  });

  test("常量契约:静默窗口 5min,drain 提交预算 8s(<10s 网关 TTL)", () => {
    assert.equal(DEFAULT_STALE_RUNTIME_QUIET_MIN, 5);
    assert.equal(DRAIN_COMMIT_BUDGET_MS, 8_000);
    assert.equal(DRAIN_FENCE_TTL_MS, 10_000);
  });

  test("image handoff: uncommitted, busy and racing requests keep old writer; next boundary rolls once under PG lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "image-switch-"));
    const rev = "fe0022334455";
    const bundle = join(root, "bundles", rev);
    mkdirSync(bundle, { recursive: true });
    symlinkSync("bundles/" + rev, join(root, "current"));
    const cid = makeDockerId(9_000_001_311);
    const observed: Docker.ContainerStopOptions[] = [];
    const pool = new StaleRollFakePool();
    const row = pool.seedContainer({ id: 9_000_001_311, userId: 91311, hostUuid: TEST_HOST_UUID,
      dockerId: cid, createdMinAgo: 1, lastWsMinAgo: 0 });
    const rig = makeMultiDocker({ [cid]: {
      imageId: "sha256:" + "2".repeat(64),
      labels: { "com.openclaude.v3.uid": "91311" },
      onStop: opts => { observed.push({ ...opts }); },
    } }, pool.eventLog);
    const gateway = await createRealContainerGatewayHarness();
    const deps: V3SupervisorDeps = {
      docker: rig.docker, pool: pool as unknown as Pool, image: TEST_IMAGE, selfHostId: TEST_HOST_UUID,
      runtimeTuple: desiredTuple({ bundlePath: bundle, bundleResolvedPath: bundle, bundleRev: rev,
        platformRoot: root, runtimeSymlinkMount: false }),
      adminRuntimeRecycleDrain: gateway.drainAdapter,
    };
    const receipt = { version: 1, imageReady: true, image: DESIRED_IMAGE_ID, release: DESIRED_RELEASE_NAME,
      boot: DESIRED_BOOT_HASH, bundle: rev, abi: "a".repeat(64), sha256: "b".repeat(64) };
    let pointer = "{}";
    const run = makeUidSingleflight(makeV3EnsureRunning(deps, {
      probeHealthz: async () => true, probeWsUpgrade: async () => true, runtimeChannelForTest: "v5",
    }));
    deps.imageHandoff = makeImageHandoff(deps, "/live", run, async () => pointer);
    const held: string[] = [];
    let joined: ReturnType<typeof run> | undefined;
    let canPark = true;
    const unregister = registerImagePeer(9_000_001_311, {
      idle: () => canPark, hold: () => held.push("hold"), release: () => held.push("release"),
      replace: () => { held.push("replace"); joined = run(91311n); },
    });
    try {
      assert.equal((await run(91311n)).containerId, 9_000_001_311);
      for (const change of [{ imageReady: false }, { disabled: true }, { image: "sha256:" + "3".repeat(64) },
        { release: OLD_RELEASE_NAME }, { boot: "ab" }, { bundle: "eeeadabbccdd" }, { version: 2 }]) {
        assert.equal(matchesImageReceipt(deps, JSON.stringify({ ...receipt, ...change })), false);
      }
      pointer = JSON.stringify(receipt);
      assert.ok(matchesImageReceipt(deps, pointer));
      pool.seedTurn({ agent_container_id: 9_000_001_311, status: "accepted", at: minutesAgo(1) });
      await deps.imageHandoff.discover(1);
      assert.equal((await run(91311n)).containerId, 9_000_001_311);
      assert.equal(held.length, 0);
      pool.turns[0]!.status = "terminal";
      pool.deployState!.phase = "canary";
      assert.equal((await run(91311n)).containerId, 9_000_001_311);
      pool.deployState!.phase = "stable";
      canPark = false;
      assert.equal((await run(91311n)).containerId, 9_000_001_311);
      canPark = true;
      // A fresh PG idle observation alone must never authorize retirement
      // when the five mounts of the active writer cannot be established.
      deps.protectLocalVolumes = true;
      assert.equal((await run(91311n)).containerId, row.id);
      assert.deepEqual(held, []);
      assert.equal(row.update_required, false);
      assert.equal(rig.stopped.length, 0);
      deps.protectLocalVolumes = false;
      gateway.setActiveTurns(1);
      assert.equal((await run(91311n)).containerId, 9_000_001_311);
      assert.deepEqual(held, ["hold", "release"]);
      assert.equal(rig.stopped.length, 0);
      gateway.setActiveTurns(0);
      pool.onBeforeCommit = () => { pointer = '{"disabled":true}'; };
      assert.equal((await run(91311n)).containerId, row.id);
      assert.equal(row.update_required, false);
      assert.equal(gateway.getRetireCount(), 0);
      assert.equal(rig.stopped.length, 0);
      assert.deepEqual(held, ["hold", "release", "hold", "release"]);
      assert.equal(gateway.getCancelCount(), 1);
      assert.equal(gateway.isDelegateDispatchFrozen(), false);
      // No clock advancement: the next generation can prepare immediately.
      pool.onBeforeCommit = undefined;
      pointer = JSON.stringify(receipt);
      await deps.imageHandoff.discover(1);
      assert.ok(joined);
      const fresh = await joined;
      assert.notEqual(fresh.containerId, 9_000_001_311);
      assert.equal(observed.length, 1);
      assert.equal(observed[0]?.t, -1, "a finite docker stop deadline escalates to SIGKILL");
      assert.equal(observed[0]?.signal, "SIGTERM");
      assert.ok(observed[0]?.abortSignal);
      assert.deepEqual(held, ["hold", "release", "hold", "release", "hold", "replace"]);
      assert.equal(pool.sawDeployStateForShare, true);
      assert.deepEqual(rig.removeForceFlags, [{ id: cid, force: false }]);
      assert.equal(rig.provisionedIds.length, 1);
      assert.equal(row.state, "vanished");
      const removedAt = pool.eventLog.indexOf("docker-remove:" + cid);
      const createdAt = pool.eventLog.indexOf("create:" + DESIRED_IMAGE_ID);
      assert.notEqual(removedAt, -1, "the previous container must be removed");
      assert.notEqual(createdAt, -1, "a replacement must be created");
      assert.ok(removedAt < createdAt);
      assert.equal(pool.rows.filter(r => r.state === "active").length, 1);
    } finally {
      unregister?.();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("image cancel requires explicit capability and a distinct complete ACK", () => {
    const prepare = { ok: true, supportsRetire: true, drainTtlMs: DRAIN_FENCE_TTL_MS };
    const ack = { ok: true, cancelled: true, drainTtlMs: 0 };
    const parse = (p: object) => parseDrainResponseJson(JSON.stringify(p), 200);
    assert.equal(parse(prepare)?.supportsCancel, undefined, "older gateway");
    assert.equal(parse({ ...prepare, supportsCancel: true })?.supportsCancel, true);
    assert.equal(parse({ ...prepare, supportsCancel: true, renewed: true })?.supportsCancel, undefined);
    assert.equal(parse(ack)?.cancelled, true);
    for (const invalid of [{ ok: false }, { retired: true }, { renewed: true }, { reason: "active_turn" },
      { supportsRetire: true }, { supportsCancel: true }, { drainTtlMs: DRAIN_FENCE_TTL_MS }]) {
      assert.equal(parse({ ...ack, ...invalid })?.cancelled, undefined);
    }
    assert.equal(parseDrainResponseJson('{"ok":true,"cancelled":true', 200), undefined);
    const headers = buildDrainRequestHeaders("test-bridge", 19, "image:19:a", "cancel");
    assert.equal(headers["x-openclaude-drain-mode"], "cancel");
    assert.equal(headers["x-openclaude-drain-owner"], "image:19:a");
  });

  test("image handoff: ambiguous COMMIT never cancels its prepare or releases input to old writer", async () => {
    const root = mkdtempSync(join(tmpdir(), "image-ambiguous-"));
    const rev = "fe0022334455";
    const bundle = join(root, "bundles", rev);
    mkdirSync(bundle, { recursive: true });
    symlinkSync("bundles/" + rev, join(root, "current"));
    const id = 9_000_001_315;
    const uid = 91315;
    const cid = makeDockerId(id);
    const pool = new StaleRollFakePool();
    const row = pool.seedContainer({ id, userId: uid, hostUuid: TEST_HOST_UUID,
      dockerId: cid, createdMinAgo: 1, lastWsMinAgo: 0 });
    const rig = makeMultiDocker({ [cid]: {
      imageId: "sha256:" + "2".repeat(64), labels: { "com.openclaude.v3.uid": String(uid) },
    } }, pool.eventLog);
    const gateway = await createRealContainerGatewayHarness();
    const deps: V3SupervisorDeps = {
      docker: rig.docker, pool: pool as unknown as Pool, image: TEST_IMAGE, selfHostId: TEST_HOST_UUID,
      runtimeTuple: desiredTuple({ bundlePath: bundle, bundleResolvedPath: bundle, bundleRev: rev,
        platformRoot: root, runtimeSymlinkMount: false }),
      adminRuntimeRecycleDrain: gateway.drainAdapter,
    };
    const pointer = JSON.stringify({ version: 1, imageReady: true, image: DESIRED_IMAGE_ID, release: DESIRED_RELEASE_NAME,
      boot: DESIRED_BOOT_HASH, bundle: rev, abi: "a".repeat(64), sha256: "b".repeat(64) });
    const handoff = makeImageHandoff(deps, "/live", async () => {}, async () => pointer);
    const held: string[] = [];
    const off = registerImagePeer(id, {
      idle: () => true, hold: () => held.push("hold"), release: () => held.push("release"),
      replace: () => held.push("replace"),
    });
    try {
      const current = await getV3ContainerStatus(deps, uid);
      assert.ok(current);
      pool.onAfterCommit = () => { throw new Error("COMMIT response lost"); };
      await assert.rejects(handoff.retire(current), /COMMIT response lost/);
      assert.equal(row.update_required, true);
      assert.deepEqual(held, ["hold", "replace"]);
      assert.equal(gateway.getCancelCount(), 0);
      assert.equal(gateway.getRetireCount(), 0);
      assert.equal(gateway.isDelegateDispatchFrozen(), true);
      assert.equal(rig.stopped.length, 0);
    } finally {
      off?.();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runtime follow-up waits for local retirement but can inject once the container is gone", async t => {
    const db = releaseFixture();
    t.after(() => db.close());
    db.exec("UPDATE outbox SET id='lease:r:runtime-verify'");
    const pool = new StaleRollFakePool();
    const cid = makeDockerId(900001333);
    const row = pool.seedContainer({ id: 900001333, userId: 3, dockerId: cid, hostUuid: TEST_HOST_UUID, updateRequired: true });
    const { beforeVerify } = makeImageHandoff({
      docker: makeMultiDocker({ [cid]: {} }).docker, pool: pool as unknown as Pool,
      image: TEST_IMAGE, selfHostId: TEST_HOST_UUID, runtimeTuple: desiredTuple(),
    }, "/live", async () => {});
    const input = { uid: 3n, sessionId: "original", agentId: "main", clientMessageId: "lsc-1", text: "verify" };
    let sent = 0;
    const delivery = makeReleaseDelivery(() => true, async () => { sent++; return { kind: "injected" }; },
      async () => sent > 0, async () => "p", async read => read(db), beforeVerify, async () => []);
    assert.equal(await beforeVerify!(input.uid), "pending");
    assert.deepEqual(await delivery.dispatch(input), { kind: "in_flight", reason: "runtime_handoff" });
    row.state = "vanished";
    assert.equal(await beforeVerify!(input.uid), "ready");
    assert.deepEqual(await delivery.dispatch(input), { kind: "injected" });
    assert.equal(sent, 1);
  });

  test("runtime handoff: inject into the original session while another session keeps the old writer busy", async t => {
    const id = 900001332, uid = 91332, cid = makeDockerId(id), rev = "fe0022334455";
    const db = releaseFixture(":memory:", String(uid));
    t.after(() => { atImageBoundary(id); db.close(); });
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id, userId: uid, hostUuid: TEST_HOST_UUID, dockerId: cid });
    pool.seedTurn({ agent_container_id: id, session_id: "other", status: "accepted", at: minutesAgo(120) });
    const rig = makeMultiDocker({ [cid]: {
      imageId: "sha256:" + "2".repeat(64), labels: { "com.openclaude.v3.uid": String(uid) },
    } });
    const pointer = JSON.stringify({ version: 1, imageReady: true, image: DESIRED_IMAGE_ID, release: DESIRED_RELEASE_NAME,
      boot: DESIRED_BOOT_HASH, bundle: rev, abi: "a".repeat(64), sha256: "b".repeat(64) });
    const handoff = makeImageHandoff({
      docker: rig.docker, pool: pool as unknown as Pool, image: TEST_IMAGE, selfHostId: TEST_HOST_UUID,
      runtimeTuple: desiredTuple({ bundleResolvedPath: "/bundles/" + rev, bundleRev: rev, platformRoot: "/platform" }),
    }, "/live", async () => {}, async () => pointer);
    const sent: string[] = [];
    const delivery = makeReleaseDelivery(() => true, async input => {
      sent.push(input.sessionId);
      return { kind: "injected" };
    }, async () => sent.length > 0, async () => "p", async read => read(db), handoff.beforeVerify, async () => []);
    const input = { uid: BigInt(uid), sessionId: "original", agentId: "main", clientMessageId: "lsc-1", text: "verify" };
    assert.deepEqual(await delivery.dispatch(input), { kind: "injected", runtimePending: true });
    assert.deepEqual(sent, ["original"]);
    assert.equal(pool.turns[0]!.status, "accepted");
    assert.ok(imageBoundaryEdge(id), "the handoff stays armed for the last turn");
    assert.equal(rig.stopped.length, 0);
  });

  for (const change of ["abi", "boot"] as const) {
    test("runtime handoff: same image / " + change + " uses one fenced writer, never the legacy drain", async () => {
      const root = mkdtempSync(join(tmpdir(), "runtime-switch-"));
      const rev = "fe0022334455";
      const bundle = join(root, "bundles", rev);
      mkdirSync(bundle, { recursive: true });
      symlinkSync("bundles/" + rev, join(root, "current"));
      const id = change === "abi" ? 900001330 : 900001331;
      const uid = 91330;
      const cid = makeDockerId(id);
      const pool = new StaleRollFakePool();
      const row = pool.seedContainer({ id, userId: uid, hostUuid: TEST_HOST_UUID,
        dockerId: cid, lastWsMinAgo: 1, createdMinAgo: 90 });
      const source = join(DESIRED_RELEASE_PATH, "..", OLD_RELEASE_NAME);
      const bind = { source, rw: false };
      const labels = {
        "com.openclaude.v3.uid": String(uid),
        [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH,
        [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME,
      };
      const rig = makeMultiDocker({ [cid]: { labels, runtimeBind: bind } }, pool.eventLog);
      const gateway = await createRealContainerGatewayHarness();
      const deps: V3SupervisorDeps = {
        docker: rig.docker, pool: pool as unknown as Pool, image: TEST_IMAGE, selfHostId: TEST_HOST_UUID,
        localTurnRollout: true,
        runtimeTuple: desiredTuple({ bundlePath: bundle, bundleResolvedPath: bundle, bundleRev: rev,
          platformRoot: root, runtimeSymlinkMount: false }),
        adminRuntimeRecycleDrain: gateway.drainAdapter,
      };
      const receipt = { version: 1, imageReady: true, image: DESIRED_IMAGE_ID, release: DESIRED_RELEASE_NAME,
        boot: DESIRED_BOOT_HASH, bundle: rev, abi: "a".repeat(64), sha256: "b".repeat(64) };
      let pointer = JSON.stringify(receipt);
      let abi = receipt.abi;
      let targetAbi = receipt.abi;
      let wakes = 0;
      let legacy = 0;
      const ensure = makeUidSingleflight(makeV3EnsureRunning(deps, {
        probeHealthz: async () => true, probeWsUpgrade: async () => true,
        requestRuntimeRecycleDrain: async () => { legacy++; return "busy"; },
      }));
      let serving = false;
      let rollBack = false;
      let probes = 0;
      deps.imageHandoff = makeImageHandoff(deps, "/live", async u => {
        wakes++;
        return ensure(u);
      }, async () => pointer, async path => path === source ? abi : path === DESIRED_RELEASE_PATH ? targetAbi : "",
        async (host, base, target) => {
          probes++;
          assert.equal(host.containerId, id);
          assert.equal(base, OLD_RELEASE_NAME);
          assert.equal(target, DESIRED_RELEASE_NAME);
          if (rollBack) pointer = '{"disabled":true}';
          return serving;
        });
      const events: string[] = [];
      let joined: ReturnType<typeof ensure> | undefined;
      const off = registerImagePeer(id, {
        idle: () => true, hold: () => events.push("hold"), release: () => events.push("release"),
        replace: () => { events.push("replace"); joined = ensure(BigInt(uid)); },
      });
      try {
        // OCV5-1393: only the runtime follow-up needs positive activation evidence.
        const verify = () => deps.imageHandoff!.beforeVerify!(BigInt(uid));
        for (pointer of ["", "{}", '{"disabled":true}', JSON.stringify({ ...receipt, release: OLD_RELEASE_NAME })]) {
          assert.equal(await verify(), "pending");
        }
        assert.equal(probes, 0);
        pointer = JSON.stringify(receipt);
        assert.equal(await verify(), "pending", "published but hot import still pending");
        serving = true;
        assert.equal(await verify(), "ready", "exact hot generation serves verification");
        const hotProbes = probes;
        assert.deepEqual(await Promise.all([verify(), verify()]), ["ready", "ready"]);
        assert.equal(probes, hotProbes + 2, "parallel allows must each prove their own readiness");
        rollBack = true;
        assert.equal(await verify(), "pending", "pointer changed while probing");
        rollBack = false;
        serving = false;
        pointer = JSON.stringify(receipt);
        assert.equal(wakes, 0);
        assert.equal(rig.stopped.length, 0);
        // Release skew alone does not mean an incompatible gateway. Do not
        // wake on every discovery tick or bypass the hot code path on focus.
        assert.equal((await ensure(BigInt(uid))).containerId, id);
        assert.equal(legacy, 0);
        await deps.imageHandoff.discover(1);
        assert.equal(wakes, 0);
        const roll = await runStaleRuntimeRollPass(deps, { quietMin: 5, remainingBudget: 1 });
        assert.equal(roll.skippedGeneration, 1);
        assert.equal(rig.stopped.length, 0);
        abi = "";
        await deps.imageHandoff.discover(1);
        assert.equal(wakes, 0);
        if (change === "abi") abi = "c".repeat(64);
        else {
          abi = receipt.abi;
          labels[RUNTIME_BOOT_HASH_LABEL_KEY] = "f".repeat(12);
        }
        pointer = "{}";
        assert.equal((await ensure(BigInt(uid))).containerId, id);
        pointer = JSON.stringify(receipt);
        bind.rw = true;
        await deps.imageHandoff.discover(1);
        bind.rw = false;
        bind.source = DESIRED_RELEASE_PATH;
        await deps.imageHandoff.discover(1);
        bind.source = source;
        targetAbi = "d".repeat(64);
        await deps.imageHandoff.discover(1);
        targetAbi = receipt.abi;
        assert.equal(wakes, 0);
        assert.equal(await verify(), "coldIdle", "only an idle writer with a proven cold change gets a head start");
        atImageBoundary(id);
        pool.seedTurn({ agent_container_id: id, status: "accepted", at: minutesAgo(1) });
        await deps.imageHandoff.discover(1);
        const coldReads = pool.boundaryReads;
        const burst = await Promise.all(Array.from({ length: 9 }, verify));
        assert.ok(burst.every(state => state === "pending"));
        assert.equal(await verify(), "pending");
        assert.equal(pool.boundaryReads, coldReads + 1, "nine concurrent and one adjacent callback share one busy denial");
        pointer = JSON.stringify({ ...receipt, sha256: "4".repeat(64) });
        assert.equal(await verify(), "pending");
        assert.equal(pool.boundaryReads, coldReads + 2, "a new sealed generation cannot reuse the previous denial");
        pool.seedTurn({ agent_container_id: id, status: "accepted", at: minutesAgo(2) });
        noteImageTurnEnd(id);
        assert.ok(writerWaitMs(id) > 0);
        assert.equal(await verify(), "pending");
        assert.equal(pool.boundaryReads, coldReads + 3, "terminal edge invalidates busy denial");
        assert.equal(writerWaitMs(id), 0, "an overlapping reader must not cost every tab eight seconds");
        pointer = "{}";
        assert.equal(await verify(), "pending", "a missing or rolled back receipt cannot prove activation");
        pointer = JSON.stringify(receipt);
        atImageBoundary(id);
        await deps.imageHandoff.discover(1);
        pool.afterBoundaryRead = () => {
          pool.afterBoundaryRead = undefined;
          noteImageTurnEnd(id);
        };
        await deps.imageHandoff.discover(1);
        assert.ok(writerWaitMs(id) > 0, "a delayed PG snapshot must not clear the newer boundary");
        atImageBoundary(id);
        await deps.imageHandoff.discover(1);
        pool.afterBoundaryRead = () => {
          pool.afterBoundaryRead = undefined;
          reserveImageBoundary(id, () => true);
        };
        await deps.imageHandoff.discover(1);
        assert.deepEqual(events.splice(0), ["hold"], "an older busy snapshot cannot release a newer reservation");
        cancelImageReservation(id);
        assert.deepEqual(events.splice(0), ["release"]);
        pool.turns.pop();
        atImageBoundary(id);
        await deps.imageHandoff.discover(1);
        noteImageTurnEnd(id);
        assert.equal(await verify(), "pending");
        assert.ok(writerWaitMs(id) > 0, "one row may be the uncommitted final CAS; retain its edge");
        const last = "01234567-0123-4123-8123-0123456789ab";
        const finished = "01234567-0123-4123-8123-0123456789ac";
        pool.turns[0]!.dispatch_id = last;
        noteImageTurnEnd(id, "turn", last);
        assert.equal(await verify(), "pending");
        assert.ok(writerWaitMs(id) > 0, "the still-visible ending dispatch keeps its bounded CAS window");
        noteImageTurnEnd(id, "turn", finished);
        assert.equal(await verify(), "pending");
        assert.equal(writerWaitMs(id), 0, "the sole remaining reader belongs to a different long task");
        reserveImageBoundary(id, () => true);
        assert.deepEqual(events, [], "known busy peer must not hold new user input");
        noteImageTurnEnd(id, "turn", last);
        reserveImageBoundary(id, () => true);
        assert.deepEqual(events.splice(0), ["hold"], "the final edge invalidates the old busy observation");
        cancelImageReservation(id);
        assert.deepEqual(events.splice(0), ["release"]);
        atImageBoundary(id);
        await deps.imageHandoff.discover(1);
        assert.equal(wakes, 0, "background discovery must not run readiness/self-heal on an accepted turn");
        assert.equal((await ensure(BigInt(uid))).containerId, id);
        assert.equal(row.update_required, false);
        assert.deepEqual(events, []);
        pool.turns[0]!.status = "terminal";
        gateway.setActiveTurns(1);
        assert.equal((await ensure(BigInt(uid))).containerId, id);
        assert.deepEqual(events, ["hold", "release"]);
        assert.equal(rig.stopped.length, 0);
        gateway.setActiveTurns(0);
        if (change === "abi") {
          // A new wave is already running; its last terminal lands before the
          // outer transaction is visible. There is no scheduler tick here.
          pool.turns[0]!.status = "accepted";
          noteImageTurnEnd(id);
          assert.ok(writerWaitMs(id) > 0);
          await new Promise(r => setTimeout(r, 200));
          assert.equal(wakes, 0);
          assert.equal(row.update_required, false);
          pool.turns[0]!.status = "terminal";
          for (let i = 0; i < 100 && !joined; i++) await new Promise(r => setTimeout(r, 25));
        } else {
          // Last turn commits during the first discovery read. There is no
          // other poll, callback, open browser or scheduler tick to rescue it.
          atImageBoundary(id);
          pool.turns[0]!.status = "accepted";
          pool.afterBoundaryRead = () => {
            pool.afterBoundaryRead = undefined;
            pool.turns[0]!.status = "terminal";
            noteImageTurnEnd(id, "turn", last);
          };
          await runIdleSweepTick(deps, { imageHandoffOnly: true, batchLimit: 1 });
          for (let i = 0; i < 100 && !joined; i++) await new Promise(r => setTimeout(r, 25));
        }
        assert.equal(wakes, 1);
        assert.ok(joined);
        assert.notEqual((await joined).containerId, id);
        assert.deepEqual(events, ["hold", "release", "hold", "replace"]);
        assert.equal(legacy, 0);
        assert.equal(gateway.getRetireCount(), 1);
        assert.equal(row.state, "vanished");
        assert.equal(pool.sawDeployStateForShare, true);
        assert.deepEqual(rig.removeForceFlags, [{ id: cid, force: false }]);
        assert.equal(rig.provisionedIds.length, 1);
        assert.equal(pool.rows.filter(r => r.state === "active").length, 1);
        const removedAt = pool.eventLog.indexOf("docker-remove:" + cid);
        const createdAt = pool.eventLog.indexOf("create:" + DESIRED_IMAGE_ID);
        assert.notEqual(removedAt, -1, "the previous container must be removed");
        assert.notEqual(createdAt, -1, "a replacement must be created");
        assert.ok(removedAt < createdAt);
      } finally {
        off?.();
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("u4 完整闭环:WS 保活在线时,在飞或刚结束 <5min 不动;满 5min 经 prepare -> update_required=true -> retire -> stop 安全回收", async () => {
    const cidU4 = makeDockerId(4);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 8482, userId: 4, dockerId: cidU4, createdMinAgo: 2880, lastWsMinAgo: 1 });
    pool.seedTurn({ agent_container_id: 8482, status: "accepted", at: minutesAgo(30) });

    let drainCalls = 0;
    const { docker, stopped, removed, removeForceFlags } = makeMultiDocker(
      {
        [cidU4]: {
          labels: {
            [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME,
            [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH,
          },
        },
      },
      pool.eventLog,
    );
    const cursor: StaleRollCursorState = { afterId: 0 };
    const deps: V3SupervisorDeps = {
      docker,
      pool: pool as unknown as Pool,
      image: TEST_IMAGE,
      runtimeTuple: desiredTuple(),
      adminRuntimeRecycleDrain: makeAcceptTwoPhaseDrain(() => {
        assert.equal(pool.inTx, false, "HTTP drain/retire must run outside PG transaction");
        drainCalls++;
      }),
    };

    assert.equal((await runIdleSweepTick(deps, { staleRollCursor: cursor })).swept, 0);

    pool.turns[0] = { agent_container_id: 8482, status: "terminal", at: minutesAgo(2) };
    assert.equal((await runIdleSweepTick(deps, { staleRollCursor: cursor })).swept, 0);

    pool.turns[0] = { agent_container_id: 8482, status: "terminal", at: minutesAgo(6) };
    const r3 = await runIdleSweepTick(deps, { staleRollCursor: cursor });
    assert.equal(r3.swept, 1);
    assert.equal(r3.staleRuntimeSwept, 1);
    assert.equal(drainCalls, 2, "Phase 1 prepare + Phase 2 retire 两次无锁握手");
    assert.equal(pool.sawDeployStateForShare, true);
    assert.equal(pool.rows[0]!.state, "vanished");
    assert.deepEqual(stopped, [cidU4]);
    assert.deepEqual(removed, [cidU4]);
    assert.deepEqual(removeForceFlags, [{ id: cidU4, force: false }]);
    const markIdx = pool.eventLog.indexOf("update-required:true:8482");
    const stopIdx = pool.eventLog.indexOf(`docker-stop:${cidU4}`);
    const vanishIdx = pool.eventLog.indexOf("vanished-outside-tx");
    assert.ok(markIdx >= 0 && stopIdx > markIdx && vanishIdx > stopIdx);
  });

  test("双语句快照与 desktop 隔离:FOR UPDATE 获锁后新快照检出刚提交 dispatch;desktop 失效绑定绝不清空回落 Docker", async () => {
    const cidRace = makeDockerId(21);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 21, userId: 210, dockerId: cidRace, createdMinAgo: 300, lastWsMinAgo: 1 });
    const { docker, stopped } = makeMultiDocker({
      [cidRace]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });

    pool.onAfterForUpdateAcquired = (cid) => {
      pool.seedTurn({ agent_container_id: cid, status: "admitted", at: new Date() });
    };

    const r = await runIdleSweepTick(
      {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: makeAcceptTwoPhaseDrain(),
      },
      { staleRollCursor: { afterId: 0 } },
    );
    assert.equal(r.swept, 0);
    assert.equal(r.racedWithActivity, 1);
    assert.equal(stopped.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
    assert.equal(pool.rows[0]!.update_required, false);

    const insertedContainerIds: Array<unknown> = [];
    const makeAdmitClient = (rowState: string, rowKind: string): Queryable =>
      ({
        async query(sql: string, params: unknown[] = []) {
          const s = sql.replace(/\s+/g, " ");
          if (s.includes("FROM agent_containers") && s.includes("FOR KEY SHARE")) {
            return { rowCount: 1, rows: [{ state: rowState, runtime_kind: rowKind, update_required: false }] };
          }
          if (s.includes("FROM turn_dispatches") && s.includes("FOR UPDATE")) {
            return { rowCount: 0, rows: [] };
          }
          if (s.startsWith("INSERT INTO turn_dispatches")) {
            insertedContainerIds.push(params[12]);
            return {
              rowCount: 1,
              rows: [{
                trace_id: null,
                dispatch_id: String(params[0]),
                user_id: "4",
                session_id: "s-1",
                client_message_id: String(params[3]),
                agent_id: "main",
                model: null,
                request_hash: "h1",
                billing_request_id: "b1",
                attempt_no: 1,
                status: "admitted",
                outcome: null,
                failure_code: null,
                conflict_reason: null,
                resolution: null,
                resolved_at: null,
                client_notified: false,
                owner_id: "owner-1",
                lease_epoch: "1",
                lease_until: new Date(Date.now() + 60_000),
                anchor_seq: "1",
                admitted_at: new Date(),
                accepted_at: null,
                terminal_at: null,
                last_attempt_at: new Date(),
                agent_container_id: params[12],
                runtime_kind: params[13],
              }],
            };
          }
          return { rowCount: 0, rows: [] };
        },
      }) as unknown as Queryable;

    await admitDispatch(makeAdmitClient("vanished", "docker"), {
      dispatchId: "d-docker",
      userId: 4n,
      sessionId: "s-1",
      clientMessageId: "cm-docker",
      agentId: "main",
      model: null,
      requestHash: "h1",
      billingRequestId: "b1",
      ownerId: "owner-1",
      anchorSeq: 1n,
      agentContainerId: 8482,
      runtimeKind: "docker",
    });
    await admitDispatch(makeAdmitClient("vanished", "desktop"), {
      dispatchId: "d-desktop",
      userId: 4n,
      sessionId: "s-1",
      clientMessageId: "cm-desktop",
      agentId: "main",
      model: null,
      requestHash: "h1",
      billingRequestId: "b1",
      ownerId: "owner-1",
      anchorSeq: 2n,
      agentContainerId: 9001,
      runtimeKind: "desktop",
    });
    assert.deepEqual(insertedContainerIds, [null, 9001]);
  });

  test("Phase 1/2 预算与失败分类:COMMIT 前超 8s ROLLBACK;Phase 2 明确 409/503 安全回退 update_required=false;网络超时保留 update_required=true 不盲发 stop", async () => {
    // 1) COMMIT 前超 8s → ROLLBACK,update_required 仍为 false
    const cidPreCommitSlow = makeDockerId(31);
    const pool1 = new StaleRollFakePool();
    pool1.seedContainer({ id: 31, userId: 310, dockerId: cidPreCommitSlow, createdMinAgo: 300, lastWsMinAgo: 1 });
    const docker1 = makeMultiDocker({
      [cidPreCommitSlow]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });
    const h1 = await createRealContainerGatewayHarness(1_000_000);
    pool1.onBeforeCommit = () => { h1.advanceClock(DRAIN_COMMIT_BUDGET_MS + 200); };
    const r1 = await runIdleSweepTick(
      {
        docker: docker1.docker,
        pool: pool1 as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: h1.drainAdapter,
      },
      { now: h1.getClock, sleep: h1.sleep, staleRollCursor: { afterId: 0 } },
    );
    assert.equal(r1.swept, 0);
    assert.equal(pool1.rows[0]!.update_required, false);
    assert.equal(docker1.stopped.length, 0);

    // 2) COMMIT 后(t=9s < 10s)容器保持空闲 → Phase 2 retire 直接在首轮窗口内永久闩死并收敛 swept=1
    const cidNineSecIdle = makeDockerId(32);
    const pool2 = new StaleRollFakePool();
    pool2.seedContainer({ id: 32, userId: 320, dockerId: cidNineSecIdle, createdMinAgo: 300, lastWsMinAgo: 1 });
    const docker2 = makeMultiDocker({
      [cidNineSecIdle]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });
    const h2 = await createRealContainerGatewayHarness(2_000_000);
    pool2.onAfterCommit = () => { h2.advanceClock(9_000); };
    const r2 = await runIdleSweepTick(
      {
        docker: docker2.docker,
        pool: pool2 as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: h2.drainAdapter,
      },
      { now: h2.getClock, sleep: h2.sleep, staleRollCursor: { afterId: 0 } },
    );
    assert.equal(r2.swept, 1);
    assert.equal(pool2.rows[0]!.state, "vanished");

    // 3) Phase 2 retire 收到明确 409(active_turn) 或 503(drain_fence_expired) → 尚未发 stop,严格单调保留 update_required=true 与 taint,后续残留恢复收敛
    for (const [commitDelayMs, activeCount, expectedKey] of [
      [9_000, 1, "skippedBusy"],
      [12_500, 0, "skippedDrainFailed"],
    ] as const) {
      const cidUnretired = makeDockerId(commitDelayMs === 9_000 ? 33 : 34);
      const poolU = new StaleRollFakePool();
      poolU.seedContainer({ id: 33, userId: 330, dockerId: cidUnretired, createdMinAgo: 300, lastWsMinAgo: 1 });
      const dockerU = makeMultiDocker({
        [cidUnretired]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
      });
      const hU = await createRealContainerGatewayHarness(5_000_000);
      poolU.onAfterCommit = () => {
        hU.advanceClock(commitDelayMs);
        hU.setActiveTurns(activeCount);
        poolU.onAfterCommit = undefined;
      };
      const depsU: V3SupervisorDeps = {
        docker: dockerU.docker,
        pool: poolU as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: hU.drainAdapter,
      };
      const rU = await runIdleSweepTick(depsU, {
        now: hU.getClock,
        sleep: hU.sleep,
        staleRollCursor: { afterId: 0 },
      });
      assert.equal(rU.swept, 0);
      assert.equal(rU[expectedKey], 1);
      assert.equal(dockerU.stopped.length, 0, "未确认 retired 前严禁发出 docker stop");
      assert.equal(poolU.rows[0]!.state, "active");
      assert.equal(poolU.rows[0]!.update_required, true, "提交后的退役标记严格单调不可逆,绝不回退为 false");
      assert.equal(isContainerStopTainted(33), true);

      const orphanRes = await runOrphanReconcileTick(depsU, { safetyRaceWindowSec: 60 });
      assert.equal(orphanRes.dockerOrphansRemoved, 0);

      hU.setActiveTurns(0);
      hU.advanceClock(15_000);
      const rURecover = await runIdleSweepTick(depsU, {
        now: hU.getClock,
        sleep: hU.sleep,
        staleRollCursor: { afterId: 0 },
      });
      assert.equal(rURecover.swept, 1);
      assert.equal(poolU.rows[0]!.state, "vanished");
      assert.equal(isContainerStopFenced(33), false);
    }

    // 4) Phase 2 retire 遇到未知网络超时(httpStatus===undefined) → 保留 update_required=true 与 taint,本次绝不盲发 docker stop,下一轮恢复收敛
    const cidNetDrop = makeDockerId(35);
    const poolDrop = new StaleRollFakePool();
    poolDrop.seedContainer({ id: 35, userId: 350, dockerId: cidNetDrop, createdMinAgo: 300, lastWsMinAgo: 1 });
    const dockerDrop = makeMultiDocker({
      [cidNetDrop]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });
    const hDrop = await createRealContainerGatewayHarness(8_000_000);
    hDrop.setRetireTransportDrop(true);
    const depsDrop: V3SupervisorDeps = {
      docker: dockerDrop.docker,
      pool: poolDrop as unknown as Pool,
      image: TEST_IMAGE,
      runtimeTuple: desiredTuple(),
      adminRuntimeRecycleDrain: hDrop.drainAdapter,
    };
    const rDrop1 = await runIdleSweepTick(depsDrop, {
      now: hDrop.getClock,
      sleep: hDrop.sleep,
      staleRollCursor: { afterId: 0 },
    });
    assert.equal(rDrop1.swept, 0);
    assert.equal(rDrop1.skippedDrainFailed, 1);
    assert.equal(dockerDrop.stopped.length, 0, "未知网络超时不确定是否已 retired,严禁盲发 docker stop");
    assert.equal(poolDrop.rows[0]!.update_required, true, "保留持久 retiring 标记防漏网");
    assert.equal(isContainerStopTainted(35), true);

    // 连续第二轮仍超时(uncertain_failed,且原 10s prepare 已过期):rollResidualRetiringCandidate 严禁盲发 docker stop!
    hDrop.advanceClock(15_000);
    const rDrop1b = await runIdleSweepTick(depsDrop, {
      now: hDrop.getClock,
      sleep: hDrop.sleep,
      staleRollCursor: { afterId: 0 },
    });
    assert.equal(rDrop1b.swept, 0);
    assert.equal(rDrop1b.skippedDrainFailed, 1);
    assert.equal(dockerDrop.stopped.length, 0, "残留 update_required=true 行在连续超时未获 retired:true 确认时严禁发 docker stop");

    // 网络恢复后,下一轮扫到 update_required=true 行补跑 prepare->retire->stop 收敛
    hDrop.setRetireTransportDrop(false);
    const rDrop2 = await runIdleSweepTick(depsDrop, {
      now: hDrop.getClock,
      sleep: hDrop.sleep,
      staleRollCursor: { afterId: 0 },
    });
    assert.equal(rDrop2.swept, 1);
    assert.equal(poolDrop.rows[0]!.state, "vanished");
    assert.equal(isContainerStopFenced(35), false);
  });

  test("稳态下纯 ccb-baseline/skills 漂移自动收敛(豁免 syntheticEval),蓝绿 canary 暂停,CCB 基线损坏阻断,stop/remove 失败与多宿主护栏", async () => {
    const cidOldSkills = makeDockerId(51);
    const cidSynth = makeDockerId(52);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 51, userId: 510, dockerId: cidOldSkills, createdMinAgo: 300, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 52, userId: 247, dockerId: cidSynth, createdMinAgo: 280, lastWsMinAgo: 1 });

    const newSkills = "/opt/openclaude/openclaude-v5-releases/rel-new/packages/commercial/agent-sandbox/ccb-baseline/skills";
    const oldSkills = "/opt/openclaude/openclaude-v5-releases/rel-old/packages/commercial/agent-sandbox/ccb-baseline/skills";
    const { docker, stopped } = makeMultiDocker({
      [cidOldSkills]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: DESIRED_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        skillsMountSource: oldSkills,
      },
      [cidSynth]: {
        labels: {
          [RUNTIME_RELEASE_LABEL_KEY]: DESIRED_RELEASE_NAME,
          [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH,
          [SYNTHETIC_EVAL_MANIFEST_LABEL]: "f".repeat(64),
        },
        skillsMountSource: "/var/lib/openclaude-v5/synthetic-eval-overlay/custom/skills",
      },
    });

    assert.equal(
      (await runIdleSweepTick(
        {
          docker,
          pool: pool as unknown as Pool,
          image: TEST_IMAGE,
          runtimeTuple: desiredTuple({ ccbBaselineReady: false, skillsDirResolvedPath: newSkills }),
          adminRuntimeRecycleDrain: makeAcceptTwoPhaseDrain(),
        },
        { staleRollCursor: { afterId: 0 } },
      )).swept,
      0,
    );

    pool.deployState = { phase: "canary", candidate_slot: "A", lock_version: "2877" };
    assert.equal(
      (await runIdleSweepTick(
        {
          docker,
          pool: pool as unknown as Pool,
          image: TEST_IMAGE,
          runtimeTuple: desiredTuple({ skillsDirResolvedPath: newSkills }),
          adminRuntimeRecycleDrain: makeAcceptTwoPhaseDrain(),
        },
        { staleRollCursor: { afterId: 0 } },
      )).swept,
      0,
    );

    pool.deployState = { phase: "stable", candidate_slot: null, lock_version: "2878" };
    const rStable = await runIdleSweepTick(
      {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple({ skillsDirResolvedPath: newSkills }),
        adminRuntimeRecycleDrain: makeAcceptTwoPhaseDrain(),
      },
      { staleRollCursor: { afterId: 0 } },
    );
    assert.equal(rStable.staleRuntimeSwept, 1);
    assert.deepEqual(stopped, [cidOldSkills]);
    assert.equal(pool.rows.find((x) => x.id === 51)!.state, "vanished");
    assert.equal(pool.rows.find((x) => x.id === 52)!.state, "active");

    // stop 失败保持 active + update_required=true;仅 remove 失败收敛 vanished;多宿主 host_uuid=null 跳过不改 update_required
    const cidStopFail = makeDockerId(63);
    const cidRmFail = makeDockerId(64);
    const cidNullHost = makeDockerId(71);
    const pool2 = new StaleRollFakePool();
    pool2.seedContainer({ id: 63, userId: 630, dockerId: cidStopFail, createdMinAgo: 400, lastWsMinAgo: 1 });
    pool2.seedContainer({ id: 64, userId: 640, dockerId: cidRmFail, createdMinAgo: 380, lastWsMinAgo: 1 });
    const docker2 = makeMultiDocker({
      [cidStopFail]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: true,
        removeThrows: true,
      },
      [cidRmFail]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: false,
        removeThrows: true,
      },
    });
    const tempPlatform = mkdtempSync(join(tmpdir(), "ocv5-944-plat-"));
    try {
      const bundleA = join(tempPlatform, "bundles", "aaaaaaaaaaaa");
      const bundleB = join(tempPlatform, "bundles", "bbbbbbbbbbbb");
      mkdirSync(bundleA, { recursive: true });
      mkdirSync(bundleB, { recursive: true });
      const curLink = join(tempPlatform, "current");
      symlinkSync("bundles/aaaaaaaaaaaa", curLink);

      const cursor: StaleRollCursorState = { afterId: 0 };
      const deps2: V3SupervisorDeps = {
        docker: docker2.docker,
        pool: pool2 as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple({ platformRoot: tempPlatform, bundlePath: bundleA, bundleResolvedPath: bundleA }),
        adminRuntimeRecycleDrain: makeAcceptTwoPhaseDrain(),
      };
      const tStopFail = await runIdleSweepTick(deps2, { batchLimit: 1, staleScanPageSize: 1, staleRollCursor: cursor });
      assert.equal(tStopFail.swept, 0);
      assert.equal(tStopFail.errors.length, 1);
      assert.equal(pool2.rows.find((x) => x.id === 63)!.state, "active");
      assert.equal(pool2.rows.find((x) => x.id === 63)!.update_required, true);

      const tRmFail = await runIdleSweepTick(deps2, { batchLimit: 1, staleScanPageSize: 1, staleRollCursor: cursor });
      assert.equal(tRmFail.swept, 0);
      assert.equal(tRmFail.errors.length, 1);
      assert.equal(pool2.rows.find((x) => x.id === 64)!.state, "vanished");

      unlinkSync(curLink);
      symlinkSync("bundles/bbbbbbbbbbbb", curLink);
      assert.equal((await runIdleSweepTick(deps2, { batchLimit: 1, staleRollCursor: { afterId: 0 } })).swept, 0);
    } finally {
      rmSync(tempPlatform, { recursive: true, force: true });
    }

    const poolMulti = new StaleRollFakePool();
    poolMulti.seedContainer({ id: 71, userId: 710, dockerId: cidNullHost, hostUuid: null, createdMinAgo: 300, lastWsMinAgo: 1 });
    const dockerMulti = makeMultiDocker({
      [cidNullHost]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });
    const rNullHost = await runIdleSweepTick(
      {
        docker: dockerMulti.docker,
        pool: poolMulti as unknown as Pool,
        image: TEST_IMAGE,
        selfHostId: TEST_HOST_UUID,
        containerService: {
          inspect: async () => { throw new Error("unexpected"); },
          stop: async () => { throw new Error("unexpected"); },
          remove: async () => { throw new Error("unexpected"); },
        } as unknown as V3SupervisorDeps["containerService"],
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: makeAcceptTwoPhaseDrain(),
      },
      { staleRollCursor: { afterId: 0 } },
    );
    assert.equal(rNullHost.skippedGeneration, 1);
    assert.equal(poolMulti.rows[0]!.update_required, false);
    assert.equal(dockerMulti.stopped.length, 0);
  });

  test("Steward 回归 #1:跨 TTL 容器内自主提交(Cron sessions.submit + DelegateJobStore)与暖 WS 在 15s 慢 docker stop 期间永久拦截", async () => {
    const cidLongStop = makeDockerId(91);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 91, userId: 910, dockerId: cidLongStop, createdMinAgo: 300, lastWsMinAgo: 1 });
    const h = await createRealContainerGatewayHarness(10_000_000);

    let cronRejectedWithDrainingErrorAt12s = false;
    let delegateFrozenAt12s = false;
    let masterFencedMidStop = false;
    let linkEndpointMidStop: unknown = null;
    let narrowRaceAdmittedCid: number | null = null;
    let admitUserTurnCalls = 0;
    let userSentFrames = 0;
    let turnSendCalls = 0;
    let userClosedCode = 0;

    const jwtSecret = "y".repeat(32);
    const containerWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => containerWss.once("listening", () => resolve()));
    const containerWsPort = (containerWss.address() as { port: number }).port;
    let containerAcceptedSocket = false;
    containerWss.on("connection", (ws) => {
      containerAcceptedSocket = true;
      ws.on("message", () => {
        turnSendCalls++;
      });
    });

    const bridge = createUserChatBridge({
      jwtSecret,
      resolveContainerEndpoint: async () => ({
        host: "127.0.0.1",
        port: containerWsPort,
        containerId: 91,
      }),
      persistMasterUserMessage: async () => {
        admitUserTurnCalls++;
        throw new Error("persistMasterUserMessage must not run on retiring warm WS");
      },
      containerConnectTimeoutMs: 1_500,
      heartbeatIntervalMs: 0,
      activityKeepaliveIntervalMs: 0,
    });
    const gateway = createHttpServer((_, res) => res.end());
    gateway.on("upgrade", (req, socket, head) => {
      if (!bridge.handleUpgrade(req, socket, head)) {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", () => resolve()));
    const gatewayPort = (gateway.address() as { port: number }).port;

    const { token } = await signAccess({ sub: "910", role: "user" }, jwtSecret);
    const warmClient = new WebSocket(`ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`, ["bearer", token]);
    warmClient.on("message", (raw) => {
      try {
        const parsed = JSON.parse(String(raw)) as { type?: unknown };
        if (parsed.type === "sys.relay_ready") return;
      } catch {
        // count non-JSON frames
      }
      userSentFrames++;
    });
    const warmClosedPromise = new Promise<number>((resolve) => {
      warmClient.once("close", (code) => resolve(code));
    });
    await new Promise<void>((resolve, reject) => {
      warmClient.once("open", () => resolve());
      warmClient.once("error", reject);
    });
    while (!containerAcceptedSocket) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }

    const dockerRig = makeMultiDocker({
      [cidLongStop]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        onStop: async () => {
          assert.equal(pool.rows[0]!.update_required, true, "发 docker stop 前 DB 必须已持久化 update_required=true");
          // 推进到 t = 12s(远超原 10s TTL),模拟 docker stop 卡住 15s 期间容器内自主 Cron 与委派调度:
          await h.sleep(12_000);
          assert.equal(h.getClock(), 10_012_000);
          await assert.rejects(
            h.submitAutonomousCronTurn("cron.ts -> sessions.submit at t=12s"),
            h.RuntimeRecycleDrainingError,
          );
          cronRejectedWithDrainingErrorAt12s = true;
          delegateFrozenAt12s = h.isDelegateDispatchFrozen();
          assert.deepEqual(h.claimQueuedDelegateJob(), { ok: false, reason: "cutover_frozen" });
          masterFencedMidStop = isContainerStopFenced(91) && isContainerStopInFlight(91);
          linkEndpointMidStop = await resolveContainerLinkEndpoint(pool as unknown as Queryable, "v5", 910n, 91);

          // 真实暖 WebSocket 在 t=12s 收到浏览器消息:受理前即回 4509,零写库、零业务回包、零转发容器
          userSentFrames = 0;
          warmClient.send(
            JSON.stringify({
              type: "inbound.message",
              clientMessageId: "cm-91",
              peer: { id: "s-91", kind: "dm" },
              content: { text: "hello" },
            }),
          );
          userClosedCode = await warmClosedPromise;

          const retiringLockCheck = await lockActiveContainerForDispatch(
            {
              query: async () => ({
                rowCount: 1,
                rows: [{ state: "active", runtime_kind: "docker", update_required: true }],
              }),
            } as unknown as Queryable,
            91,
            "docker",
          );
          assert.deepEqual(retiringLockCheck, { kind: "retiring", containerId: 91 });

          const preRetireCheck = await lockActiveContainerForDispatch(
            {
              query: async () => ({
                rowCount: 1,
                rows: [{ state: "active", runtime_kind: "docker", update_required: false }],
              }),
            } as unknown as Queryable,
            191,
            "docker",
          );
          narrowRaceAdmittedCid = preRetireCheck.kind === "ready" ? preRetireCheck.id : null;

          // 推进到 t = 15s 完成停止
          await h.sleep(3_000);
        },
      },
    });

    try {
      const r = await runIdleSweepTick(
        {
          docker: dockerRig.docker,
          pool: pool as unknown as Pool,
          image: TEST_IMAGE,
          runtimeTuple: desiredTuple(),
          adminRuntimeRecycleDrain: h.drainAdapter,
        },
        { now: h.getClock, sleep: h.sleep, staleRollCursor: { afterId: 0 } },
      );

      assert.equal(h.getPrepareCount(), 1);
      assert.equal(h.getRetireCount(), 1);
      assert.equal(cronRejectedWithDrainingErrorAt12s, true, "t=12s 自主 Cron 提交必须抛 RuntimeRecycleDrainingError");
      assert.equal(delegateFrozenAt12s, true, "t=12s DelegateJobStore 调度必须持续冻结");
      assert.equal(masterFencedMidStop, true);
      assert.equal(linkEndpointMidStop, "pending");
      assert.equal(admitUserTurnCalls, 0);
      assert.equal(userSentFrames, 0);
      assert.equal(turnSendCalls, 0);
      assert.equal(userClosedCode, CLOSE_BRIDGE.SERVER_RESTART);
      assert.equal(narrowRaceAdmittedCid, 191);
      assert.equal(r.swept, 1);
      assert.deepEqual(dockerRig.removeForceFlags, [{ id: cidLongStop, force: false }]);
      assert.equal(pool.rows[0]!.state, "vanished");
      assert.equal(isContainerStopFenced(91), false);
    } finally {
      try {
        warmClient.terminate();
      } catch {
        // ignore
      }
      await bridge.shutdown();
      await new Promise<void>((resolve) => containerWss.close(() => resolve()));
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  test("Steward 回归 #2:Master 重启期间迟到 stop 恢复(update_required=true 跨重启阻断路由,旧容器 running 抛 starting 禁 force:true,停稳后 force:false 收敛并拉起新容器)", async () => {
    const cidRestart = makeDockerId(92);
    const cidRestartSweep = makeDockerId(93);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 92, userId: 920, dockerId: cidRestart, hostUuid: TEST_HOST_UUID, createdMinAgo: 300, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 93, userId: 930, dockerId: cidRestartSweep, hostUuid: TEST_HOST_UUID, createdMinAgo: 300, lastWsMinAgo: 1 });

    const h92 = await createRealContainerGatewayHarness(20_000_000);
    const h93 = await createRealContainerGatewayHarness(20_000_000);
    const specs: Record<string, ContainerDockerSpec> = {
      [cidRestart]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: true,
        keepRunningAfterStop: true,
      },
      [cidRestartSweep]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: true,
        keepRunningAfterStop: true,
      },
    };
    const dockerRig = makeMultiDocker(specs);
    const deps: V3SupervisorDeps = {
      docker: dockerRig.docker,
      pool: pool as unknown as Pool,
      image: TEST_IMAGE,
      selfHostId: TEST_HOST_UUID,
      runtimeTuple: desiredTuple(),
      adminRuntimeRecycleDrain: (status, opts) =>
        (status.containerId === 92 ? h92 : h93).drainAdapter(status, opts),
    };

    // 首次 sweep:置 update_required=true + 容器已 retired=true,但 docker stop 超时报错且容器仍 running
    const rFirst = await runIdleSweepTick(deps, {
      batchLimit: 2,
      now: h92.getClock,
      sleep: h92.sleep,
      staleRollCursor: { afterId: 0 },
    });
    assert.equal(rFirst.swept, 0);
    assert.equal(rFirst.errors.length, 2);
    assert.equal(pool.rows[0]!.update_required, true);
    assert.equal(pool.rows[1]!.update_required, true);
    assert.equal(dockerRig.removed.length, 0);

    // 模拟 Master 重启:清空全部进程内 containerStopFence Map/Set,且将 92 设为 >30min WS 空闲验证普通 idleSweep 不抢跑 force:true!
    pool.rows[0]!.last_ws_activity = minutesAgo(45);
    _resetContainerStopFenceForTest();
    assert.equal(isContainerStopFenced(92), false);

    const makeDispatchId = (agentContainerId: number | null) => ({
      uid: 920n,
      dispatchId: "disp-920",
      attemptNo: 1,
      sessionId: "s-920",
      clientMessageId: "cm-920",
      agentContainerId,
      runtimeKind: "docker",
    });

    // Recovery may be running on another master after the original container
    // was marked. The new process cannot infer a safe SIGKILL from elapsed time.
    deps.imageHandoff = makeImageHandoff(deps, "/live", async () => {});
    const observed: number[] = [];
    for (const spec of Object.values(specs)) {
      spec.onStop = opts => { observed.push(opts?.t ?? 0); };
    }

    // 即使在启动 hydration 完成前,SQL 直读防线也必须阻断 resolveDispatchEndpoint 与 resolveContainerLinkEndpoint!
    assert.equal(
      await resolveDispatchEndpoint(makeDispatchId(92)),
      null,
      "Master 重启后绑定了 update_required=true 的 dispatch 必须返 null",
    );
    assert.equal(
      await resolveDispatchEndpoint(makeDispatchId(null)),
      null,
      "Master 重启后按 uid 回落也绝不得选中 update_required=true 容器",
    );
    assert.equal(
      await resolveContainerLinkEndpoint(pool as unknown as Queryable, "v5", 920n, 92),
      null,
    );

    // 启动 hydration 恢复内存 tainted 围栏
    const hydrated = await hydrateDurableRetiringContainers(pool as unknown as Pool);
    assert.equal(hydrated, 2);
    assert.equal(isContainerStopTainted(92), true);
    assert.equal(isContainerStopTainted(93), true);

    // 再次重置内存围栏,验证 v3ensureRunning 单靠 DB status.retiring===true 也能严守防线:
    // 旧容器仍 running 时抛 starting(2s),绝不调 force:true remove,绝不提前标 vanished 抢挂同一用户卷!
    _resetContainerStopFenceForTest();
    const ensureRunning = makeV3EnsureRunning(deps, {
      probeHealthz: async () => true,
      probeWsUpgrade: async () => true,
      sleep: async () => {},
      now: h92.getClock,
      runtimeChannelForTest: "v5",
      requestRuntimeRecycleDrain: async () => "accepted",
    });
    await assert.rejects(ensureRunning(920n), (err: unknown) => {
      assert.equal((err as { reason?: string }).reason, "starting");
      assert.equal((err as { retryAfterSec?: number }).retryAfterSec, 2);
      return true;
    });
    assert.equal(dockerRig.removed.length, 0, "旧容器仍 running 时严禁任何 remove(含 force:true)");
    assert.equal(dockerRig.provisionedIds.length, 0, "旧容器停稳前严禁提前拉起新容器抢挂用户卷");
    assert.equal(pool.rows[0]!.state, "active");
    assert.equal(pool.rows[0]!.update_required, true);

    assert.deepEqual(observed, [-1]);
    // A late carrier fault must not bypass the durable retiring fence.
    markContainerCrashFenced(92);
    await assert.rejects(ensureRunning(920n), (e: unknown) => (e as { reason?: string }).reason === "starting");
    assert.equal(dockerRig.removed.length, 0);
    assert.equal(dockerRig.provisionedIds.length, 0);
    assert.deepEqual(observed, [-1, -1]);
    const retry = await runStaleRuntimeRollPass(deps, {
      quietMin: 5, remainingBudget: 5, cursor: { afterId: 0 }, now: h92.getClock,
    });
    assert.equal(retry.swept, 0);
    assert.ok(observed.length > 2);
    assert.ok(observed.every(t => t === -1), "sweep recovery must not reintroduce a finite daemon timeout");
    assert.equal(dockerRig.removeForceFlags.length, 0);

    // 迟到的 docker stop 终于完成(容器变为 stopped):
    specs[cidRestart]!.stopThrows = false;
    specs[cidRestart]!.keepRunningAfterStop = false;
    dockerRig.setRunning(cidRestart, false);
    specs[cidRestartSweep]!.stopThrows = false;
    specs[cidRestartSweep]!.keepRunningAfterStop = false;
    dockerRig.setRunning(cidRestartSweep, false);

    // 1) v3ensureRunning 以 force:false 删除旧容器 92,标 vanished,清 taint,并成功拉起新容器!
    const epNew = await ensureRunning(920n);
    assert.equal(epNew.coldStart, true);
    assert.notEqual(epNew.containerId, 92);
    assert.equal(pool.rows.find((x) => x.id === 92)!.state, "vanished");
    assert.equal(isContainerStopFenced(92), false);
    assert.equal(isContainerCrashFenced(92), false);
    assert.equal(
      dockerRig.removeForceFlags.find((x) => x.id === cidRestart)?.force,
      false,
      "v3ensureRunning 清理已停稳 retiring 容器必须使用 force:false",
    );
    const resolvedAfterProvision = await resolveDispatchEndpoint(makeDispatchId(92));
    assert.equal(resolvedAfterProvision?.containerId, epNew.containerId, "旧绑定自动回落路由到新拉起的健康容器");

    // 2) runStaleRuntimeRollPass 扫到另一台残留 update_required=true 容器 93,同样以 force:false 收敛 vanished!
    const rollSummary = await runStaleRuntimeRollPass(deps, {
      quietMin: 5,
      remainingBudget: 5,
      cursor: { afterId: 0 },
      now: h92.getClock,
    });
    assert.equal(rollSummary.swept, 1);
    assert.equal(pool.rows.find((x) => x.id === 93)!.state, "vanished");
    assert.equal(isContainerStopFenced(93), false);
    assert.equal(
      dockerRig.removeForceFlags.find((x) => x.id === cidRestartSweep)?.force,
      false,
      "runStaleRuntimeRollPass 清理 retiring 容器必须使用 force:false",
    );
  });

  test("Steward 回归 #3:旧版有限 TTL 容器网关仅返 { ok: true, drainTtlMs: 10000 }(无 supportsRetire:true)时真实 HTTP 链路直接跳过", async () => {
    let legacyHttpHits = 0;
    const legacyServer = createHttpServer((req, res) => {
      legacyHttpHits++;
      assert.equal(req.method, "POST");
      assert.ok(req.headers["x-openclaude-drain-owner"], "Phase 1 必须携带 x-openclaude-drain-owner");
      assert.equal(req.headers["x-openclaude-drain-mode"], undefined);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, drainTtlMs: 10_000 }));
    });
    await new Promise<void>((resolve) => legacyServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (legacyServer.address() as { port: number }).port;

    try {
      const cidLegacy = makeDockerId(95);
      const pool = new StaleRollFakePool();
      pool.seedContainer({
        id: 95,
        userId: 950,
        dockerId: cidLegacy,
        boundIp: "127.0.0.1",
        port,
        createdMinAgo: 300,
        lastWsMinAgo: 1,
      });
      const dockerRig = makeMultiDocker({
        [cidLegacy]: {
          labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        },
      });
      const deps: V3SupervisorDeps = {
        docker: dockerRig.docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        bridgeSecret: "test-bridge-secret-for-legacy-container-skip",
        runtimeTuple: desiredTuple(),
      };

      const summary = await runStaleRuntimeRollPass(deps, {
        quietMin: 5,
        remainingBudget: 5,
        cursor: { afterId: 0 },
      });
      assert.equal(legacyHttpHits, 1);
      assert.equal(summary.swept, 0, "仅支持有限 TTL drain 的旧容器严禁被自动滚动回收");
      assert.equal(summary.skippedGeneration, 1);
      assert.equal(pool.rows[0]!.update_required, false, "update_required 必须保持 false");
      assert.equal(pool.rows[0]!.state, "active");
      assert.equal(dockerRig.stopped.length, 0, "严禁对旧版有限 TTL 容器调用 docker stop");
      assert.equal(dockerRig.removed.length, 0);
      assert.equal(isContainerStopFenced(95), false);
    } finally {
      await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
    }
  });

  test("Steward 回归 #4:cc5.release 先拒绝 + 延迟 docker remove 零 unhandledRejection 且异步收尾不阻断 sweep;容器已 retire 但 200 响应体截断/缺 retired:true 保留 update_required=true 并经残留恢复收敛", async () => {
    // 1) cc5.release 立即拒绝、docker remove 延迟 35ms:不得触发 unhandledRejection,
    //    OCV5-1050:Docker 已成功删完后 cc5 释放转后台重试,不再抛 PartialV3Cleanup 阻断替换
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const cidCc5 = makeDockerId(96);
      const poolCc5 = new StaleRollFakePool();
      poolCc5.seedContainer({ id: 96, userId: 960, dockerId: cidCc5, createdMinAgo: 300, lastWsMinAgo: 1 });
      const dockerCc5 = makeMultiDocker({
        [cidCc5]: {
          labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
          onRemove: async () => {
            await new Promise<void>((r) => setTimeout(r, 35));
          },
        },
      });
      const summaryCc5 = await runStaleRuntimeRollPass(
        {
          docker: dockerCc5.docker,
          pool: poolCc5 as unknown as Pool,
          image: TEST_IMAGE,
          runtimeTuple: desiredTuple(),
          adminRuntimeRecycleDrain: makeAcceptTwoPhaseDrain(),
          cc5: {
            prepare: async () => ({ env: [], cleanup: async () => {} }),
            release: () => Promise.reject(new Error("cc5 release rejected immediately")),
          } as unknown as V3SupervisorDeps["cc5"],
        },
        { quietMin: 5, remainingBudget: 5, cursor: { afterId: 0 } },
      );
      await new Promise<void>((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0, "cc5.release 立即拒绝不得产生 unhandledRejection");
      assert.equal(summaryCc5.swept, 1);
      assert.equal(summaryCc5.errors.length, 0);
      assert.equal(poolCc5.rows[0]!.state, "vanished");
      assert.equal(isContainerStopFenced(96), false);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }

    // 2) 容器已真实永久 retire,但首次 HTTP 200 响应体半途截断(或返缺 retired:true 的 200):
    //    必须判为 uncertain_failed 保留 update_required=true 与 taint,并在下一轮残留恢复路径完成 stop + vanish!
    const hTrunc = await createRealContainerGatewayHarness(30_000_000);
    let retireAttemptIdx = 0;
    const truncServer = createHttpServer((req, res) => {
      const ownerToken = typeof req.headers["x-openclaude-drain-owner"] === "string"
        ? req.headers["x-openclaude-drain-owner"]
        : undefined;
      const mode = req.headers["x-openclaude-drain-mode"] === "retire" ? "retire" : "prepare";
      void hTrunc.attemptCoordinator({ ownerToken, mode }).then((decision) => {
        if (mode === "retire") {
          retireAttemptIdx++;
          if (retireAttemptIdx === 1) {
            // 协调器已真实置为 retired=true,但 HTTP 200 响应体截断后断连!
            res.socket?.write(
              'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 48\r\n\r\n{"ok":tr',
            );
            res.socket?.destroy();
            return;
          }
          if (retireAttemptIdx === 2) {
            // 模拟中间代理返回完整 200 JSON 但缺失 retired:true:同样必须判 uncertain_failed 保留围栏!
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, drainTtlMs: 10_000 }));
            return;
          }
        }
        res.writeHead(decision.status, { "content-type": "application/json" });
        res.end(JSON.stringify(decision));
      });
    });
    await new Promise<void>((resolve) => truncServer.listen(0, "127.0.0.1", () => resolve()));
    const truncPort = (truncServer.address() as { port: number }).port;

    try {
      const cidTrunc = makeDockerId(97);
      const poolTrunc = new StaleRollFakePool();
      poolTrunc.seedContainer({
        id: 97,
        userId: 970,
        dockerId: cidTrunc,
        boundIp: "127.0.0.1",
        port: truncPort,
        createdMinAgo: 300,
        lastWsMinAgo: 1,
      });
      const dockerTrunc = makeMultiDocker({
        [cidTrunc]: {
          labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        },
      });
      const depsTrunc: V3SupervisorDeps = {
        docker: dockerTrunc.docker,
        pool: poolTrunc as unknown as Pool,
        image: TEST_IMAGE,
        bridgeSecret: "test-bridge-secret-truncated-retire-200",
        runtimeTuple: desiredTuple(),
      };

      // 第 1 轮:容器已 retired,但 200 响应体截断 → 严禁清除 update_required 或 taint!
      const pass1 = await runStaleRuntimeRollPass(depsTrunc, {
        quietMin: 5,
        remainingBudget: 5,
        cursor: { afterId: 0 },
        now: hTrunc.getClock,
      });
      assert.equal(pass1.swept, 0);
      assert.equal(pass1.skippedDrainFailed, 1);
      assert.equal(poolTrunc.rows[0]!.update_required, true, "200 响应体截断必须保留 update_required=true");
      assert.equal(isContainerStopTainted(97), true, "200 响应体截断必须保留内存 taint");
      assert.equal(dockerTrunc.stopped.length, 0);

      // 双 Master 并发回归:模拟另一台持有暖连接的 Master B(清空进程内围栏,内存无 97 的 taint):
      // Master B 经 admitDispatch(FOR KEY SHARE 读 DB update_required=true)必须拒绝新建或接管绑定 97 的 dispatch!
      _resetContainerStopFenceForTest();
      assert.equal(isContainerStopFenced(97), false, "Master B 初始内存无 97 围栏");
      const masterBNewAdmit = await admitDispatch(poolTrunc as unknown as Queryable, {
        dispatchId: "d-master-b-new",
        userId: 970n,
        sessionId: "s-master-b",
        clientMessageId: "cm-master-b-1",
        agentId: "main",
        model: null,
        requestHash: "hash-mb-1",
        billingRequestId: "bill-mb-1",
        ownerId: "bridge-master-b",
        anchorSeq: 1n,
        agentContainerId: 97,
        runtimeKind: "docker",
      });
      assert.deepEqual(
        masterBNewAdmit,
        { kind: "retiring_container", containerId: 97 },
        "Master B 不得向已持久化 update_required=true 的退休容器插入新 admitted dispatch",
      );
      assert.equal(isContainerStopTainted(97), true, "Master B 读取 DB update_required=true 后同步建立本地 taint");

      _resetContainerStopFenceForTest();
      const masterBTakeover = await admitDispatch(
        {
          async query(sql: string) {
            const s = sql.replace(/\s+/g, " ");
            if (s.includes("FROM agent_containers") && s.includes("FOR KEY SHARE")) {
              return { rowCount: 1, rows: [{ state: "active", runtime_kind: "docker", update_required: true }] };
            }
            if (s.includes("FROM turn_dispatches") && s.includes("FOR UPDATE")) {
              return {
                rowCount: 1,
                rows: [{
                  trace_id: null,
                  dispatch_id: "d-expired-97",
                  user_id: "970",
                  session_id: "s-master-b",
                  client_message_id: "cm-expired-97",
                  agent_id: "main",
                  model: null,
                  request_hash: "hash-exp",
                  billing_request_id: "bill-exp",
                  attempt_no: 1,
                  status: "admitted",
                  outcome: null,
                  failure_code: null,
                  conflict_reason: null,
                  resolution: null,
                  resolved_at: null,
                  client_notified: false,
                  owner_id: "old-owner",
                  lease_epoch: "1",
                  lease_until: new Date(Date.now() - 10_000),
                  anchor_seq: "1",
                  admitted_at: new Date(Date.now() - 70_000),
                  accepted_at: null,
                  terminal_at: null,
                  last_attempt_at: new Date(Date.now() - 70_000),
                  visible_head: null,
                  visible_at: null,
                  producer_fenced_at: null,
                  shutdown_ctx: null,
                  agent_container_id: "97",
                  runtime_kind: "docker",
                }],
              };
            }
            throw new Error(`unexpected takeover SQL: ${s}`);
          },
        } as unknown as Queryable,
        {
          dispatchId: "d-takeover-attempt",
          userId: 970n,
          sessionId: "s-master-b",
          clientMessageId: "cm-expired-97",
          agentId: "main",
          model: null,
          requestHash: "hash-exp",
          billingRequestId: "bill-exp",
          ownerId: "bridge-master-b",
          anchorSeq: 1n,
          agentContainerId: 97,
          runtimeKind: "docker",
        },
      );
      assert.deepEqual(
        masterBTakeover,
        { kind: "retiring_container", containerId: 97 },
        "Master B 不得在退休容器代际上接管过期 admitted dispatch",
      );

      // 第 2 轮:200 完整 JSON 但缺 retired:true → 仍判 uncertain_failed,继续保留 update_required=true!
      const pass2 = await runStaleRuntimeRollPass(depsTrunc, {
        quietMin: 5,
        remainingBudget: 5,
        cursor: { afterId: 0 },
        now: hTrunc.getClock,
      });
      assert.equal(pass2.swept, 0);
      assert.equal(pass2.skippedDrainFailed, 1);
      assert.equal(poolTrunc.rows[0]!.update_required, true, "缺 retired:true 的 200 严禁误清 update_required");
      assert.equal(dockerTrunc.stopped.length, 0);

      // 第 3 轮:网络恢复正常,残留恢复路径命中幂等 retired=true → stop + force:false 删除并收敛 vanished!
      const pass3 = await runStaleRuntimeRollPass(depsTrunc, {
        quietMin: 5,
        remainingBudget: 5,
        cursor: { afterId: 0 },
        now: hTrunc.getClock,
      });
      assert.equal(pass3.swept, 1);
      assert.equal(poolTrunc.rows[0]!.state, "vanished");
      assert.equal(isContainerStopFenced(97), false);
      assert.deepEqual(dockerTrunc.removeForceFlags, [{ id: cidTrunc, force: false }]);
    } finally {
      await new Promise<void>((resolve) => truncServer.close(() => resolve()));
    }
  });

  test("Steward 回归 #5:Actor A 迟到 retire 503 与 Actor B 恢复接管交错时 update_required=true 严格单调,绝不解封已 retired 容器", async () => {
    const cidInterleave = makeDockerId(98);
    const pool98 = new StaleRollFakePool();
    pool98.seedContainer({
      id: 98,
      userId: 980,
      dockerId: cidInterleave,
      hostUuid: TEST_HOST_UUID,
      createdMinAgo: 300,
      lastWsMinAgo: 1,
    });
    const specs98: Record<string, ContainerDockerSpec> = {
      [cidInterleave]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: true,
        keepRunningAfterStop: true,
      },
    };
    const docker98 = makeMultiDocker(specs98);
    const h98 = await createRealContainerGatewayHarness(40_000_000);
    pool98.onAfterCommit = () => {
      h98.advanceClock(12_500);
      pool98.onAfterCommit = undefined;
    };

    let notifyActorAPaused!: () => void;
    const actorAPausedOn503 = new Promise<void>((r) => { notifyActorAPaused = r; });
    let releaseActorA!: () => void;
    const actorAResumeGate = new Promise<void>((r) => { releaseActorA = r; });
    let interceptedActorARetire503 = false;

    const deps98: V3SupervisorDeps = {
      docker: docker98.docker,
      pool: pool98 as unknown as Pool,
      image: TEST_IMAGE,
      selfHostId: TEST_HOST_UUID,
      runtimeTuple: desiredTuple(),
      adminRuntimeRecycleDrain: async (status, opts) => {
        const res = await h98.drainAdapter(status, opts);
        if (!interceptedActorARetire503 && opts?.mode === "retire" && res === "failed") {
          interceptedActorARetire503 = true;
          notifyActorAPaused();
          await actorAResumeGate;
        }
        return res;
      },
    };

    // Actor A: prepare(200) -> 持久化 update_required=true -> retire 收到 503 drain_fence_expired 后挂起
    const actorAPromise = runIdleSweepTick(deps98, {
      now: h98.getClock,
      sleep: h98.sleep,
      staleRollCursor: { afterId: 0 },
    });
    await actorAPausedOn503;

    // Actor B: 经残留恢复路径 prepare->retire 成功闩死网关(gatewayRetired=true),随后 docker stop 失败且容器仍 running
    const passB = await runStaleRuntimeRollPass(deps98, {
      quietMin: 5,
      remainingBudget: 5,
      cursor: { afterId: 0 },
      now: h98.getClock,
    });
    assert.equal(passB.swept, 0);
    assert.equal(passB.errors.length, 1);

    // 放行迟到的 Actor A 收尾:严禁回退 update_required=false 或清除 taint!
    releaseActorA();
    const rA = await actorAPromise;
    assert.equal(rA.swept, 0);
    assert.equal(rA.skippedDrainFailed, 1);

    const probeAfterInterleave = await h98.attemptCoordinator({ ownerToken: "probe-normal" });
    assert.equal(probeAfterInterleave.ok, false);
    if (!probeAfterInterleave.ok) assert.equal(probeAfterInterleave.reason, "drain_in_progress");
    assert.equal(pool98.rows[0]!.update_required, true, "迟到 Actor A 绝不得清除 Actor B 已接管的 update_required=true");
    assert.equal(isContainerStopTainted(98), true, "迟到 Actor A 绝不得清除内存停止围栏");

    // ensureRunning 绝不复用已永久 retired 的 running 容器 98(stop 仍失败时抛 starting 短重试)
    const ensureRunning98 = makeV3EnsureRunning(deps98, {
      probeHealthz: async () => true,
      probeWsUpgrade: async () => true,
      sleep: async () => {},
      now: h98.getClock,
      runtimeChannelForTest: "v5",
      requestRuntimeRecycleDrain: async (_d, st) =>
        h98.drainAdapter(st, { mode: "retire", ownerToken: "ensure-retire" }),
    });
    await assert.rejects(ensureRunning98(980n), (err: unknown) => {
      assert.equal((err as { reason?: string }).reason, "starting");
      return true;
    });

    // stop 恢复正常后,ensureRunning 幂等核验 retired:true -> stop -> force:false 删除 -> vanished -> 重建新容器!
    specs98[cidInterleave]!.stopThrows = false;
    specs98[cidInterleave]!.keepRunningAfterStop = false;
    const epFresh = await ensureRunning98(980n);
    assert.equal(epFresh.coldStart, true);
    assert.notEqual(epFresh.containerId, 98);
    assert.equal(pool98.rows.find((x) => x.id === 98)!.state, "vanished");
    assert.equal(isContainerStopFenced(98), false);
  });

  test("Steward 回归 #6:远端/本机退休容器 stop 失败且 inspect 呈 paused/restarting/removing/未知态时严禁 vanished、清围栏或创建替代容器", async () => {
    const REMOTE_HOST_UUID = "22222222-2222-4222-8222-222222222222";
    const nonTerminatedStates = ["paused", "restarting", "removing", "unexpected_state"] as const;

    for (let idx = 0; idx < nonTerminatedStates.length; idx++) {
      _resetContainerStopFenceForTest();
      const postStopRemoteState = nonTerminatedStates[idx]!;
      const cidRemote = makeDockerId(190 + idx);
      const containerId = 190 + idx;
      const userId = 1900 + idx;

      const poolRemote = new StaleRollFakePool();
      poolRemote.seedContainer({
        id: containerId,
        userId,
        dockerId: cidRemote,
        hostUuid: REMOTE_HOST_UUID,
        createdMinAgo: 300,
        lastWsMinAgo: 1,
      });

      let currentRemoteState = "running";
      let stopThrowsRemote = true;
      const removeCalls: Array<{ id: string; force?: boolean }> = [];
      const createdReplacements: string[] = [];
      const dockerFallback = makeMultiDocker({});
      const hRemote = await createRealContainerGatewayHarness(50_000_000 + idx * 100_000);

      const depsRemote: V3SupervisorDeps = {
        docker: dockerFallback.docker,
        pool: poolRemote as unknown as Pool,
        image: TEST_IMAGE,
        selfHostId: TEST_HOST_UUID,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: hRemote.drainAdapter,
        containerService: {
          inspect: async (_hostId: string, cid: string) => ({
            id: cid,
            state: currentRemoteState as "running",
            startedAt: "2026-11-30T00:00:00Z",
            finishedAt: null,
            exitCode: null,
            oomKilled: false,
            boundIp: "172.30.0.99",
            image: TEST_IMAGE,
            imageId: DESIRED_IMAGE_ID,
            labels: {
              [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME,
              [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH,
            },
          }),
          stop: async () => {
            if (stopThrowsRemote) {
              currentRemoteState = postStopRemoteState;
              const err = new Error(`remote stop failed into ${postStopRemoteState}`) as Error & { statusCode: number };
              err.statusCode = 500;
              throw err;
            }
            currentRemoteState = "exited";
          },
          remove: async (_hostId: string, cid: string, opts?: { force?: boolean }) => {
            removeCalls.push({ id: cid, force: opts?.force });
            currentRemoteState = "gone_404";
          },
          createAndStart: async () => {
            const freshId = makeDockerId(290 + idx);
            createdReplacements.push(freshId);
            return { containerInternalId: freshId };
          },
          ensureVolume: async () => {},
          inspectVolume: async () => ({ exists: true }),
          removeVolume: async () => {},
        } as unknown as V3SupervisorDeps["containerService"],
      };

      // 1) 初次滚动:prepare+update_required=true+retire 成功,stop 抛错且远端进入 paused/restarting/removing/未知态
      const tick1 = await runIdleSweepTick(depsRemote, {
        now: hRemote.getClock,
        sleep: hRemote.sleep,
        staleRollCursor: { afterId: 0 },
      });
      assert.equal(tick1.swept, 0, `${postStopRemoteState}: 未证实终止严禁计为 swept`);
      assert.equal(tick1.errors.length, 1, `${postStopRemoteState}: 必须记录清理错误`);
      assert.equal(removeCalls.length, 0, `${postStopRemoteState}: 未停稳严禁调用 remove`);
      assert.equal(poolRemote.rows[0]!.state, "active", `${postStopRemoteState}: DB 行必须保持 active`);
      assert.equal(poolRemote.rows[0]!.update_required, true, `${postStopRemoteState}: update_required 必须保持 true`);
      assert.equal(isContainerStopTainted(containerId), true, `${postStopRemoteState}: 停止围栏必须保持置位`);

      // 2) 残留恢复轮次(此时 getV3ContainerStatus 观察到非 running 字符串):依然严禁跳过停稳证明标 vanished!
      const passResidual = await runStaleRuntimeRollPass(depsRemote, {
        quietMin: 5,
        remainingBudget: 5,
        cursor: { afterId: 0 },
        now: hRemote.getClock,
      });
      assert.equal(passResidual.swept, 0, `${postStopRemoteState}: 残留恢复轮严禁将非终止态收敛 vanished`);
      assert.equal(removeCalls.length, 0);
      assert.equal(poolRemote.rows[0]!.state, "active");
      assert.equal(poolRemote.rows[0]!.update_required, true);
      assert.equal(isContainerStopTainted(containerId), true);

      // 3) 用户连接触发 ensureRunning:必须抛 starting 短重试,严禁创建替代容器并发挂载用户卷!
      const ensureRemote = makeV3EnsureRunning(depsRemote, {
        probeHealthz: async () => true,
        probeWsUpgrade: async () => true,
        sleep: async () => {},
        now: hRemote.getClock,
        runtimeChannelForTest: "v5",
        requestRuntimeRecycleDrain: async (_d, st) =>
          hRemote.drainAdapter(st, { mode: "retire", ownerToken: "ensure-retire" }),
      });
      await assert.rejects(ensureRemote(BigInt(userId)), (err: unknown) => {
        assert.equal((err as { reason?: string }).reason, "starting");
        return true;
      });
      assert.equal(createdReplacements.length, 0, `${postStopRemoteState}: 严禁在旧容器停稳前创建替代容器`);
      assert.equal(dockerFallback.provisionedIds.length, 0);
      assert.equal(poolRemote.rows[0]!.state, "active");
      assert.equal(isContainerStopTainted(containerId), true);

      // 4) 一旦容器确证进入 exited 终止态:残留恢复执行 force:false remove + 收敛 vanished + 释放围栏
      stopThrowsRemote = false;
      currentRemoteState = "exited";
      const passConverged = await runStaleRuntimeRollPass(depsRemote, {
        quietMin: 5,
        remainingBudget: 5,
        cursor: { afterId: 0 },
        now: hRemote.getClock,
      });
      assert.equal(passConverged.swept, 1, `${postStopRemoteState}->exited: 确证终止后正常收敛`);
      assert.deepEqual(removeCalls, [{ id: cidRemote, force: false }]);
      assert.equal(poolRemote.rows[0]!.state, "vanished");
      assert.equal(isContainerStopFenced(containerId), false);
    }
  });
});

test("OCV5-1541: stale overlap evidence cannot release a newer reservation or suppress the final CAS retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = 9154101;
  let checks = 0;
  const waits: number[] = [];
  const events: string[] = [];
  const off = registerImagePeer(id, {
    idle: () => true, yieldTurns: wait => waits.push(wait),
    hold: () => events.push("hold"), release: () => events.push("release"), replace: () => events.push("replace"),
  });
  try {
    atImageBoundary(id, () => { checks++; });
    noteImageTurnEnd(id);
    const stale = imageBoundaryEdge(id);
    noteImageTurnEnd(id);
    withdrawImageYield(id, stale);
    assert.ok(writerWaitMs(id) > 0);
    withdrawImageYield(id, imageBoundaryEdge(id));
    assert.deepEqual(waits, [8000, 0]);
    t.mock.timers.tick(100);
    await Promise.resolve();
    t.mock.timers.tick(400);
    await Promise.resolve();
    assert.equal(checks, 2, "trailing check must survive advisory release");
    const prior = imageBoundaryEdge(id);
    reserveImageBoundary(id, () => true);
    assert.notEqual(imageBoundaryEdge(id), prior);
    withdrawImageYield(id, prior);
    assert.deepEqual(events, ["hold"]);
    cancelImageReservation(id);
    assert.deepEqual(events, ["hold", "release"]);
  } finally {
    atImageBoundary(id);
    off?.();
  }
});

test("coalesced terminal edges wake immediately during an in-progress check and cannot revive a canceled handoff", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const id = 9139303;
  let release!: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  let n = 0;
  try {
    atImageBoundary(id, async () => {
      if (++n === 1) await busy;
      else atImageBoundary(id);
    });
    noteImageTurnEnd(id);
    t.mock.timers.tick(1);
    assert.equal(n, 1);
    for (let i = 0; i < 100; i++) signalImageBoundary(id);
    noteImageTurnEnd(id, "headless");
    signalImageBoundary(id);
    assert.equal(n, 1);
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(1);
    assert.equal(n, 2);
    assert.equal(writerWaitMs(id), 0);
    atImageBoundary(id, () => { n++; });
    signalImageBoundary(id);
    atImageBoundary(id);
    t.mock.timers.tick(1_000);
    assert.equal(n, 2);
  } finally {
    release();
    atImageBoundary(id);
  }
});

test("OCV5-1393: ESM capacity requires an exact response for this boot, target and container", async t => {
  const { turnHostFull, turnHostServing } = await import("../agent-sandbox/turnHostCapacity.js");
  const lane = { base: OLD_RELEASE_NAME, capacityTarget: DESIRED_RELEASE_NAME, state: "capacity" };
  let reply: { ok: boolean; containerId: string; turnRuntime: Record<string, string> } = { ok: true, containerId: "23", turnRuntime: lane };
  const srv = createHttpServer((req, res) => {
    assert.equal(req.url, "/healthz");
    assert.equal(req.headers.authorization, undefined);
    res.end(JSON.stringify(reply));
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.close(); });
  const addr = srv.address();
  assert.ok(addr && typeof addr !== "string");
  const status = { boundIp: "127.0.0.1", port: addr.port, containerId: 23, userId: 3,
    dockerContainerId: "t", hostId: null, state: "running" as const, lastWsActivity: null };
  const probe = () => turnHostFull(status, OLD_RELEASE_NAME, DESIRED_RELEASE_NAME);
  assert.equal(await probe(), true);
  for (const delta of [{ base: "other" }, { state: "rejected" }, { capacityTarget: "old" }]) {
    reply.turnRuntime = { ...lane, ...delta };
    assert.equal(await probe(), false);
  }
  reply = { ok: true, containerId: "24", turnRuntime: lane };
  assert.equal(await probe(), false);
  const serves = (base = OLD_RELEASE_NAME) => turnHostServing(status, base, DESIRED_RELEASE_NAME);
  reply.turnRuntime = { base: OLD_RELEASE_NAME, active: DESIRED_RELEASE_NAME, state: "ready" };
  assert.equal(await serves(), false, "wrong container");
  reply.containerId = "23";
  assert.equal(await serves(), true);
  // A follow-up always requires the full writer, even for a turn-only change.
  for (const state of ["incompatible", "program", "bridged", "portable"]) {
    reply.turnRuntime = { base: OLD_RELEASE_NAME, active: DESIRED_RELEASE_NAME, state, portableDigest: "a".repeat(64) };
    assert.equal(await serves(), false, state);
  }
  reply.turnRuntime.state = "ready";
  reply.turnRuntime.active = OLD_RELEASE_NAME;
  assert.equal(await serves(), false);
  reply.turnRuntime = { base: DESIRED_RELEASE_NAME, active: DESIRED_RELEASE_NAME, state: "boot" };
  assert.equal(await serves(), false);
  assert.equal(await serves(DESIRED_RELEASE_NAME), true);
});
