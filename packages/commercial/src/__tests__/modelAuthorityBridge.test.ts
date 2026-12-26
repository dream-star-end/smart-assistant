import { SYSTEM_HELP_CAPABILITY, SYSTEM_HELP_CAPABILITY_V2, SYSTEM_HELP_BOOTSTRAP_FIELD } from '@openclaude/protocol'
/**
 * bridge 侧模型执行权威 —— 签发注入 + per-connection attestation 门
 * (docs/V5_MODEL_AUTHORITY_PLAN.md §2 / §7 步 4 / §8)。
 *
 * 跑法:npx tsx --test src/__tests__/modelAuthorityBridge.test.ts
 *
 * 真起 bridge WS + mock 容器 WS(容器由测试决定 attest 与否),断言的是**转发到容器的
 * 真实字节**——签名能不能被容器验通过、model 有没有归一、客户端伪造字段有没有被剥掉。
 *
 * 覆盖:flag 关 = 零变化 / 签发注入 + 容器验签 / alias 归一 / 客户端伪造字段 strip /
 * attestation 缓冲与重放 / 不 attest 超时 → 拒 + recycle / codex 分类改用 catalog engine /
 * 模型不可路由 fail-closed。
 */

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { readUserChatBridgeSource } from "./helpers/userChatBridgeSource.js";

import {
  DURABLE_TURN_DISPATCH_CAPABILITY,
  MODEL_AUTHORITY_CAPABILITY,
  MODEL_AUTHORITY_FIELD,
  DISPATCH_AUTHORITY_FIELD,
  computeDispatchRequestHash,
  verifyDispatchAuthority,
  verifyAuthority,
  verifyTurnLease,
  assertLeaseMatchesAuthority,
  turnRecoveryAttemptIdentity,
  turnRecoveryIdentity,
  projectContextWindowForCursorTier,
  type ModelAuthorityEngine,
} from "@openclaude/protocol";

import {
  CONTAINER_ATTEST_FRAME_TYPE as GATEWAY_ATTEST_FRAME_TYPE,
  DEFAULT_CCB_SUBAGENT_MODEL,
  DEFAULT_SECONDARY_UTILITY_MODEL,
  GATEWAY_CAPABILITY_SCHEMA_VERSION,
  ModelAuthorityConsumer,
  buildContainerAttestFrame,
} from "@openclaude/gateway";

import { signAccess } from "../auth/jwt.js";
import { CAPABILITY_SCHEMA_VERSION } from "../billing/modelCatalog.js";
import {
  createUserChatBridge,
  CLOSE_BRIDGE,
  BRIDGE_WS_PATH,
  CONTAINER_ATTEST_FRAME_TYPE,
  _isAuthorizedRecoveryNativeReset,
  _readDispatchDrainMs,
  engineUsesAnthropicAuxModels,
  type BridgeModelAuthorityDeps,
  type UserChatBridgeDeps,
  type UserChatBridgeHandler,
} from "../ws/userChatBridge.js";
import { buildAgentModelSnapshot, type AgentModelResolver } from "../ws/agentModelAuthority.js";
import { AuthoritySigner } from "../ws/authoritySigner.js";
import { AuthorityKeyCensus } from "../ws/authorityKeyCensus.js";
import { detectScanSciPaperIntent } from "../ws/paperIntentHint.js";
import type { AdmitUserTurnInput, AdmitUserTurnResult } from "../db/pgSessionsBackend.js";
import type { TurnDispatchRow } from "../dispatch/turnDispatchStore.js";
import {
  ModelCatalogSnapshot,
  type ModelCatalogCache,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
} from "../billing/modelCatalog.js";

const JWT_SECRET = "x".repeat(32);
const UID = 9001;
const CONTAINER_ID = 7;

// ─────────────────────────────────────────────────────────────────────────────
// catalog 夹具(真 ModelCatalogSnapshot —— alias 归一 / resolve / isCodexModel 走真实实现)
// ─────────────────────────────────────────────────────────────────────────────

function entry(over: Partial<ModelCatalogEntry> & { entryId: number; modelId: string }): ModelCatalogEntry {
  return {
    engine: "ccb",
    providerId: "zhipu",
    upstreamModelId: null,
    contextWindow: 200_000,
    capabilityProfile: {
      supportsVision: false,
      reasoning: { supported: ["low", "medium", "high"], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: true },
    },
    capabilitySchemaVersion: 1,
    state: "active",
    lockVersion: 1,
    ...over,
  } as ModelCatalogEntry;
}

function price(modelId: string): ModelCatalogPricing {
  return {
    modelId,
    displayName: modelId,
    inputPerMtok: 1n,
    outputPerMtok: 2n,
    cacheReadPerMtok: 1n,
    cacheWritePerMtok: 1n,
    multiplier: "1.0",
    visibility: "public",
    sortOrder: 1,
    defaultEffort: null,
  };
}

/**
 * @param auxState 平台次级模型(= 容器 ANTHROPIC_SMALL_FAST_MODEL 的实际取值)在 catalog 里的状态。
 *   'active'   生产形态;'disabled'/'absent' 用来验签发期 fail-closed。
 */
function makeSnapshot(auxState: "active" | "disabled" | "absent" = "active"): ModelCatalogSnapshot {
  const entries: ModelCatalogEntry[] = [
    entry({ entryId: 1, modelId: "glm-5.2" }),
    entry({
      entryId: 2,
      modelId: "gpt-5.6-sol",
      engine: "codex",
      providerId: "codex",
      contextWindow: 400_000,
      capabilityProfile: {
        supportsVision: true,
        reasoning: { supported: ["medium", "xhigh"], codexModelDefault: "xhigh" },
        ccb: { capabilityZero: false, supportsThinking: false },
      },
    }),
  ];
  // kimi-k3:角色分档窗口投影(modelRolePolicy)的靶模型 —— 机制窗口 1M,
  // 签发时 admin 原样 / user 收窄 500k(见「角色分档窗口投影」describe)。
  entries.push(
    entry({
      entryId: 9,
      modelId: "kimi-k3",
      providerId: "moonshot",
      contextWindow: 1_048_576,
      capabilityProfile: {
        supportsVision: true,
        reasoning: { supported: [], codexModelDefault: null },
        ccb: { capabilityZero: true, supportsThinking: true },
      },
    }),
  );
  entries.push(entry({ entryId: 60, modelId: "k3.1-pro", providerId: "moonshot",
    upstreamModelId: "k3.1-pro", contextWindow: 1_048_576,
    capabilityProfile: { supportsVision: true,
      reasoning: { supported: ["low", "high", "max"], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: true } } }));
  entries.push(entry({ entryId: 61, modelId: 'box-claude-sonnet-5', providerId: 'box',
    capabilityProfile: { supportsVision: true,
      reasoning: { supported: [], codexModelDefault: null },
      ccb: { capabilityZero: false, supportsThinking: true, contextOwner: 'box-native-v1' } } }));
  entries.push(entry({ entryId: 62, modelId: 'claude-opus-5-5-remote', providerId: 'remote_pool',
    upstreamModelId: 'claude-opus-5-5', placement: 'remote_pool',
    capabilityProfile: { supportsVision: false,
      reasoning: { supported: [], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: false, contextOwner: 'box-native-v1' } } }));
  entries.push(entry({entryId:63,modelId:'gpt-6-luna-remote',engine:'codex',providerId:'codex',upstreamModelId:'gpt-6-luna',placement:'remote_pool',
    capabilityProfile:{supportsVision:false,reasoning:{supported:['low'],codexModelDefault:'low'},ccb:{capabilityZero:false,supportsThinking:false}}}));
  entries.push(entry({entryId:64,modelId:'antigravity-gemini-4-carbon-remote',engine:'antigravity',providerId:'antigravity',upstreamModelId:'gemini-4-carbon-medium',placement:'remote_pool',
    capabilityProfile:{supportsVision:false,reasoning:{supported:['low','medium','high'],codexModelDefault:'medium'},ccb:{capabilityZero:false,supportsThinking:true}}}));
  const pricing = new Map([
    ['gpt-6-luna-remote',price('gpt-6-luna-remote')],
    ['antigravity-gemini-4-carbon-remote',price('antigravity-gemini-4-carbon-remote')],
    ['box-claude-sonnet-5', price('box-claude-sonnet-5')],
    ['claude-opus-5-5-remote', price('claude-opus-5-5-remote')],
    ["glm-5.2", price("glm-5.2")],
    ["gpt-5.6-sol", price("gpt-5.6-sol")],
    ["kimi-k3", price("kimi-k3")],
    ["k3.1-pro", { ...price("k3.1-pro"), defaultEffort: "max" }],
  ]);
  // CCB 子 agent 默认钉是平台 aux 集第二成员;platformAuxModels 对所有声明成员 fail-closed。它与
  // 次级模型不同时夹具常驻它,auxState 只演练首位成员(deepseek)的缺失/禁用。2026-10-20 起二者同为
  // deepseek-v4-flash,不能另插一行,否则 disabled/absent 场景仍有可签发的行。
  if (DEFAULT_CCB_SUBAGENT_MODEL !== DEFAULT_SECONDARY_UTILITY_MODEL) {
    entries.push(
      entry({
        entryId: 4,
        modelId: DEFAULT_CCB_SUBAGENT_MODEL,
        providerId: "scnet",
        contextWindow: 200_000,
      }),
    );
    pricing.set(DEFAULT_CCB_SUBAGENT_MODEL, price(DEFAULT_CCB_SUBAGENT_MODEL));
  }
  if (auxState !== "absent") {
    entries.push(
      entry({
        entryId: 3,
        modelId: DEFAULT_SECONDARY_UTILITY_MODEL,
        providerId: "deepseek",
        contextWindow: 1_000_000,
        ...(auxState === "disabled" ? { state: "disabled" as const } : {}),
      }),
    );
    pricing.set(DEFAULT_SECONDARY_UTILITY_MODEL, price(DEFAULT_SECONDARY_UTILITY_MODEL));
  }
  return new ModelCatalogSnapshot({
    entries,
    // alias:'gpt-latest' → entryId 2(gpt-5.6-sol)。签发必须归一到 canonical。
    aliases: new Map([["gpt-latest", 2]]),
    pricing,
    securityEpoch: 12n,
  });
}

/** 只实现 bridge 用到的三个方法(peek / current / assertFresh)。 */
function fakeCatalog(snapshot: ModelCatalogSnapshot, opts: { fenceFails?: boolean } = {}) {
  return {
    peek: () => snapshot,
    current: () => snapshot,
    assertFresh: async () => {
      if (opts.fenceFails) throw new Error("epoch fence failed (db down)");
      return snapshot;
    },
  } as unknown as ModelCatalogCache;
}

// ─────────────────────────────────────────────────────────────────────────────
// rig
// ─────────────────────────────────────────────────────────────────────────────

interface Rig {
  gateway: http.Server;
  clientCloses: () => number;
  bridge: UserChatBridgeHandler;
  port: number;
  containerWss: WebSocketServer;
  containerSeen: string[];
  recycled: Array<{ containerId: number; reason: string }>;
  signer: AuthoritySigner;
  census: AuthorityKeyCensus;
  /** 签发边界 epoch 直读的返回值(测试可中途改,模拟 admin 安全写)。 */
  epochAtSign: { value: bigint; fail?: boolean };
  receiptCasCalls: Array<{ dispatchId: string; leaseEpoch: number }>;
  traceWrites: Array<{ sql: string; params: unknown[] }>;
  deferredPoolErrors: Error[];
  dispatchValidationErrors: Error[];
  /** 真容器 gateway 侧的 consumer/connection(attest 用的同一个 challenge)。 */
  containerConsumer?: ModelAuthorityConsumer;
  containerConn?: ReturnType<ModelAuthorityConsumer["newConnection"]>;
}

async function startRig(opts: {
  /** 容器是否 attest(false = 旧 release / 旧 env,不广播 capability)。 */
  attest: "yes" | "no-capability" | "silent";
  authorityOn?: boolean;
  cc5BackendSelector?: UserChatBridgeDeps["cc5BackendSelector"];
  createCodexRoute?: UserChatBridgeDeps["createCodexRoute"];
  loadAgentModelResolver?: UserChatBridgeDeps["loadAgentModelResolver"];
  attestTimeoutMs?: number;
  fenceFails?: boolean;
  /** 由用例控制何时发送 attest，不依赖两个计时器的先后。 */
  holdAttest?: (send: () => void) => void;
  /** 平台次级模型在 catalog 里的状态(默认 active = 生产形态)。 */
  auxState?: "active" | "disabled" | "absent";
  /**
   * 容器上报的 keyIds 形态:
   *   'real'     = 用**真的 gateway 代码**(ModelAuthorityConsumer + buildContainerAttestFrame)
   *                从注入的 keyring 里算 —— 生产形态,顺带锁死 attest 帧的跨包 parity;
   *   'legacy'   = 旧 release(帧里没有 keyIds 字段)→ census 记 keyIdsUnknown,不判死;
   *   'stale'    = ring 里没有 master 当前 activeKeyId(轮换步骤③ 早于 ①)→ 必须当场拒 + recycle。
   */
  keyIds?: "real" | "legacy" | "stale";
  /** B10:容器 attest 携带 durable-turn-dispatch-v1 → 走 dispatch 受理路径。 */
  durableDispatch?: boolean;
  containerLinkEnabled?: boolean;
  /** OCV5-821: wire resolveContainerLinkEndpoint so rebuildContainerLinks() can dial the test container. */
  containerLinkRecoveryEnabled?: boolean;
  /** OCV5-821: optional bundleRev returned by resolveContainerLinkEndpoint / resolveContainerEndpoint. */
  endpointBundleRev?: string;
  loadAllowedModelChecker?: UserChatBridgeDeps["loadAllowedModelChecker"];
  persistOutboundFrame?: UserChatBridgeDeps["persistOutboundFrame"];
  systemHelp?: boolean | "v2";
  issueSystemHelpBootstrap?: UserChatBridgeDeps['issueSystemHelpBootstrap'];
  /** M7 专用:容器不回 dispatch receipt，让 admitted lease 保持在 bridge drain map。 */
  holdDispatchReceipt?: boolean;
  /** Direct real-executor tests bypass admitUserTurn but still need a receipt identity. */
  receiptIdentity?: {
    sessionId: string;
    clientMessageId: string;
    dispatchId: string;
    attemptNo: number;
  };
  receiptState?: "queued" | "rejected";
  /** OCV5-187: verify the actual signed WS body before issuing a receipt. */
  verifyDispatchReceipt?: boolean;
  admitUserTurn?: (input: AdmitUserTurnInput) => Promise<AdmitUserTurnResult>;
  loadMasterSessionMessages?: UserChatBridgeDeps["loadMasterSessionMessages"];
  hasCompletedClientTurn?: UserChatBridgeDeps["hasCompletedClientTurn"];
  getFrontendBuildId?: UserChatBridgeDeps["getFrontendBuildId"];
  loadGoalState?: (uid: bigint, sessionId: string) => Promise<unknown>;
  promptQueuePreparationTimeoutMs?: number;
  dispatchLeaseHeartbeatMs?: number;
  deferContainerSendCompletionForTest?: (complete: () => void) => void;
  /** B3(R3):注入 mock pgPool 观察受理后 pre-forward 失败出口的 casToTerminal(需三件套齐)。 */
  pgPool?: unknown;
  /** OCV5-821: extend defaultDurablePgPool for containerLink recovery / session lookup queries. */
  extraPgQuery?: (sql: string, params: unknown[]) => { rows: unknown[]; rowCount?: number } | null;
  /** OCV5-746:注入可观察的 preCheckRedis(默认空桩,断言不到 releaseReservation)。 */
  preCheckRedis?: unknown;
}): Promise<Rig> {
  const containerSeen: string[] = [];
  const recycled: Array<{ containerId: number; reason: string }> = [];
  const signer = AuthoritySigner.createEphemeral();
  const census = new AuthorityKeyCensus();
  const epochAtSign: { value: bigint; fail?: boolean } = { value: 12n };
  const keyIdsMode = opts.keyIds ?? "real";
  const receiptCasCalls: Array<{ dispatchId: string; leaseEpoch: number }> = [];
  const traceWrites: Array<{ sql: string; params: unknown[] }> = [];
  const deferredPoolErrors: Error[] = [];
  const dispatchValidationErrors: Error[] = [];
  let admittedForAuthorityBinding: TurnDispatchRow | null = null;
  let authorityBinding: {
    authority_turn_id: string;
    user_id: string;
    dispatch_model: string | null;
    canonical_model: string;
    session_id: string;
    dispatch_id: string;
    attempt_no: number;
  } | null = null;

  const admitUserTurn = opts.admitUserTurn
    ? async (input: AdmitUserTurnInput): Promise<AdmitUserTurnResult> => {
        const result = await opts.admitUserTurn!(input);
        if ("dispatch" in result) admittedForAuthorityBinding = result.dispatch;
        return result;
      }
    : undefined;

  // durable 正常路径必须像生产一样具备 authority turn -> dispatch 的事务绑定。
  // 故障用例显式传入的 pgPool 保持原样；此默认桩对未知 SQL 直接失败，避免宽松 mock
  // 把新增身份约束或查询悄悄吞掉。
  const defaultDurablePgPool = opts.durableDispatch && opts.pgPool === undefined
    ? {
        query: async (sql: string, params: unknown[] = []) => {
          if (opts.verifyDispatchReceipt && /SELECT model_id FROM client_sessions/.test(sql)) {
            return { rows: [{ model_id: "glm-5.2" }], rowCount: 1 };
          }
          if (/SELECT status FROM users WHERE id/.test(sql)) return { rows: [] };
          if (/FROM github_session_workspaces/.test(sql)) return { rows: [] };
          if (/(INSERT INTO|UPDATE) turn_traces/.test(sql) || /UPDATE turn_dispatches SET trace_id/.test(sql)) {
            traceWrites.push({ sql, params });
            return { rows: [], rowCount: 1 };
          }
          if (/UPDATE turn_dispatches/.test(sql) && /SET status = 'accepted'/.test(sql)) {
            try {
              const d = admittedForAuthorityBinding;
              assert.ok(d, "dispatch receipt CAS must follow an admitted dispatch");
              assert.equal(params[0], d.dispatchId);
              assert.equal(params[1], d.leaseEpoch);
              receiptCasCalls.push({ dispatchId: d.dispatchId, leaseEpoch: d.leaseEpoch });
              if (opts.verifyDispatchReceipt) {
                assert.equal(d.status, "admitted");
                d.status = "accepted";
                d.acceptedAt = params[2] as Date;
                // Mirror the SQL RETURNING row rather than acknowledging a
                // no-op CAS (cron success requires durable accepted evidence).
                const row = Object.fromEntries(Object.entries(d).map(([key, value]) => [
                  key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
                  typeof value === "bigint" ? value.toString() : value,
                ]));
                return { rows: [row], rowCount: 1 };
              }
              return { rows: [], rowCount: 0 };
            } catch (err) {
              deferredPoolErrors.push(err as Error);
              throw err;
            }
          }
          if (/FROM turn_control_requests/.test(sql) && /FOR UPDATE SKIP LOCKED/.test(sql))
            return { rows: [], rowCount: 0 };
          // This rig has no durable controls. Link delivery now reads the
          // candidate carrier before claiming, including browser-free users.
          if (/SELECT c.control_id,ac.id::int AS container_id/.test(sql) && /FROM turn_control_requests c/.test(sql))
            return { rows: [], rowCount: 0 };
          if (/SELECT DISTINCT user_id FROM turn_control_requests/.test(sql))
            return { rows: [], rowCount: 0 };
          if (/FROM turn_recovery_jobs/.test(sql) && /FOR UPDATE SKIP LOCKED/.test(sql))
            return { rows: [], rowCount: 0 };
          const extraResult = opts.extraPgQuery?.(sql, params) ?? null;
          if (extraResult !== null) return extraResult;
          const err = new Error(`unexpected durable rig pool query: ${sql}`);
          deferredPoolErrors.push(err);
          throw err;
        },
        connect: async () => ({
          query: async (sql: string, params: unknown[] = []) => {
            if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
            if (/FROM turn_dispatches/.test(sql) && /FOR UPDATE/.test(sql)) {
              const d = admittedForAuthorityBinding;
              assert.ok(d, "authority binding must follow an admitted dispatch");
              assert.equal(params[0], d.dispatchId);
              return {
                rows: [{
                  user_id: d.userId.toString(),
                  session_id: d.sessionId,
                  model: d.model,
                  attempt_no: d.attemptNo,
                  status: d.status,
                  owner_id: d.ownerId,
                  lease_epoch: String(d.leaseEpoch),
                  lease_until: d.leaseUntil,
                }],
              };
            }
            if (/INSERT INTO authority_turn_dispatches/.test(sql)) {
              const d = admittedForAuthorityBinding;
              assert.ok(d, "authority binding insert must follow an admitted dispatch");
              assert.equal(params[3], d.model);
              assert.deepEqual(params.slice(1), [
                d.userId.toString(),
                d.model,
                d.model,
                d.sessionId,
                d.dispatchId,
                d.attemptNo,
              ]);
              authorityBinding = {
                authority_turn_id: String(params[0]),
                user_id: d.userId.toString(),
                dispatch_model: d.model,
                canonical_model: String(params[3]),
                session_id: d.sessionId,
                dispatch_id: d.dispatchId,
                attempt_no: d.attemptNo,
              };
              return { rows: [] };
            }
            if (/FROM authority_turn_dispatches/.test(sql)) {
              assert.ok(authorityBinding, "authority binding select must follow insert");
              assert.deepEqual(params, [
                authorityBinding.authority_turn_id,
                authorityBinding.dispatch_id,
                authorityBinding.attempt_no,
              ]);
              return { rows: [authorityBinding] };
            }
            // OCP-02 live process journal hook mirrors turn_dispatches transitions on pool calls.
            // This WS authority rig mocks only turn_dispatches + authority_turn_dispatches, so
            // return empty rows for process lookups (allowing the hook to no-op cleanly).
            if (/FROM ocp_agent_processes\b/.test(sql)) return { rows: [], rowCount: 0 };
            const extraClientResult = opts.extraPgQuery?.(sql, params) ?? null;
            if (extraClientResult !== null) return extraClientResult;
            const err = new Error(`unexpected authority binding client query: ${sql}`);
            deferredPoolErrors.push(err);
            throw err;
          },
          release: () => {},
        }),
      }
    : undefined;
  const pgPool = opts.pgPool ?? defaultDurablePgPool;

  // 测试用**生产 gateway 代码**真消费 bridge 转发给容器的帧(OCV5-746)。
  let containerConsumer: ModelAuthorityConsumer | undefined;
  let containerConn: ReturnType<ModelAuthorityConsumer["newConnection"]> | undefined;

  const containerWss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => containerWss.once("listening", () => r()));
  const containerPort = (containerWss.address() as { port: number }).port;
  containerWss.on("connection", (ws) => {
    // 容器 gateway 的行为:连接建立即发 attest 帧(见 gateway handleWsConnection)。
    const sendAttest = () => {
      if (opts.attest === "silent") return;
      if (opts.durableDispatch && opts.attest === "yes") {
        // B10:attest 帧同时携带 durable-turn-dispatch-v1 + model-authority 双 capability。
        // OCV5-746:改用**真 gateway 构造**(真 challenge/keyIds),测试才能用同一
        // consumer/conn 真消费 bridge 转发的帧,而不是只验签 authority 字段。
        const consumer = new ModelAuthorityConsumer({
          keyring: signer.publicKeyring(),
          containerId: CONTAINER_ID,
          uid: UID,
          required: true,
        });
        const conn = consumer.newConnection();
        containerConsumer = consumer;
        containerConn = conn;
        const attest = buildContainerAttestFrame(consumer, conn, CONTAINER_ID);
        ws.send(
          JSON.stringify({
            ...attest,
            capabilities: [
              ...attest.capabilities,
              DURABLE_TURN_DISPATCH_CAPABILITY,
              ...(opts.systemHelp ? [SYSTEM_HELP_CAPABILITY] : []),
              ...(opts.systemHelp === "v2" ? [SYSTEM_HELP_CAPABILITY_V2] : []),
            ],
          }),
        );
        return;
      }
      if (keyIdsMode === "real" && opts.attest === "yes") {
        // **真容器代码**:keyring 来自 master 注入的 env ring(这里直接用 signer 的公钥环),
        // keyIds/指纹由 gateway 侧算 —— census 与 attest 帧形状的跨包 parity 一并被锁死。
        const consumer = new ModelAuthorityConsumer({
          keyring: signer.publicKeyring(),
          containerId: CONTAINER_ID,
          uid: UID,
          required: true,
        });
        const conn = consumer.newConnection();
        containerConsumer = consumer;
        containerConn = conn;
        ws.send(JSON.stringify(buildContainerAttestFrame(consumer, conn, CONTAINER_ID)));
        return;
      }
      ws.send(
        JSON.stringify({
          type: CONTAINER_ATTEST_FRAME_TYPE,
          capabilities: opts.attest === "yes" ? [MODEL_AUTHORITY_CAPABILITY] : [],
          connectionChallenge: "chal-" + Math.random().toString(16).slice(2),
          containerId: CONTAINER_ID,
          authorityTtlMs: 120_000,
          // legacy = 旧 release:整个字段缺席;stale = 有 ring 但不含 master 的 activeKeyId
          ...(keyIdsMode === "stale"
            ? { keyIds: ["mak1_0000000000000000"], keyringFingerprint: "deadbeefdeadbeef" }
            : {}),
        }),
      );
    };
    if (opts.holdAttest) opts.holdAttest(sendAttest);
    else sendAttest();
    ws.on("message", (data) => {
      const raw = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : "";
      containerSeen.push(raw);
      if (opts.durableDispatch && !opts.holdDispatchReceipt) {
        let parsed: { type?: unknown } | null = null;
        try { parsed = JSON.parse(raw) as { type?: unknown }; } catch { /* non-JSON frame */ }
        if (parsed?.type === "inbound.message") {
          const d = admittedForAuthorityBinding ?? opts.receiptIdentity ?? null;
          assert.ok(d, "dispatch receipt must follow an admitted dispatch");
          if (opts.verifyDispatchReceipt) {
            try {
              const frame = JSON.parse(raw);
              const signed = verifyDispatchAuthority(
                frame[DISPATCH_AUTHORITY_FIELD], signer.publicKeyring(), Date.now(),
              );
              assert.ok(admittedForAuthorityBinding);
              assert.equal(signed.dispatchId, d.dispatchId);
              assert.equal(signed.sessionId, frame.peer.id);
              assert.equal(signed.clientMessageId, frame.clientMessageId);
              assert.equal(signed.payloadHash, admittedForAuthorityBinding.requestHash);
              assert.equal(
                signed.payloadHash, computeDispatchRequestHash(frame.content),
                "OCV5-187 signed dispatch hash must match the actual WS content",
              );
            } catch (err) {
              dispatchValidationErrors.push(err as Error);
              return; // A rejected body must never receive a success receipt.
            }
          }
          ws.send(JSON.stringify({
            type: "outbound.control.turn_dispatch_receipt",
            sessionId: d.sessionId,
            clientMessageId: d.clientMessageId,
            dispatchId: d.dispatchId,
            attemptNo: d.attemptNo,
            state: opts.receiptState ?? "queued",
            outcome: opts.receiptState === "rejected" ? "not_accepted" : null,
            ts: Date.now(),
          }));
        }
      }
    });
  });

  const modelAuthority: BridgeModelAuthorityDeps | undefined =
    opts.authorityOn === false
      ? undefined
      : {
          signer,
          catalog: fakeCatalog(makeSnapshot(opts.auxState ?? "active"), {
            fenceFails: opts.fenceFails,
          }),
          recycleContainer: (containerId, reason) => recycled.push({ containerId, reason }),
          attestTimeoutMs: opts.attestTimeoutMs ?? 10_000,
          // 签发边界的 epoch 直读(MAJOR-2)。默认与快照 epoch 同值 = 无安全写发生;
          // 用例可在 turn 途中改 epochAtSign.value 模拟 admin 的 disable/撤销/改价。
          readSecurityEpoch: async () => {
            if (epochAtSign.fail === true) throw new Error("db down");
            return epochAtSign.value;
          },
          census,
        };

  const bridge = createUserChatBridge({
    cc5BackendSelector: opts.cc5BackendSelector,
    createCodexRoute: opts.createCodexRoute,
    containerLinkEnabled: opts.containerLinkEnabled,
    jwtSecret: JWT_SECRET,
    issueSystemHelpBootstrap: opts.issueSystemHelpBootstrap,
    ...(opts.loadAgentModelResolver ? { loadAgentModelResolver: opts.loadAgentModelResolver } : {}),
    ...(opts.loadAllowedModelChecker ? { loadAllowedModelChecker: opts.loadAllowedModelChecker } : {}),
    ...(opts.persistOutboundFrame ? { persistOutboundFrame: opts.persistOutboundFrame } : {}),
    resolveContainerEndpoint: async () => ({
      host: "127.0.0.1",
      port: containerPort,
      containerId: CONTAINER_ID,
      ...(opts.endpointBundleRev ? { bundleRev: opts.endpointBundleRev } : {}),
    }),
    ...(opts.containerLinkRecoveryEnabled
      ? {
          resolveContainerLinkEndpoint: async (_uid, cid) => ({
            host: "127.0.0.1",
            port: containerPort,
            containerId: cid,
            ...(opts.endpointBundleRev ? { bundleRev: opts.endpointBundleRev } : {}),
          }),
          containerLinkRecovery: { channel: "v5", spacingMs: 1, retryMs: 5 },
        }
      : {}),
    containerConnectTimeoutMs: 1500,
    ...(modelAuthority ? { modelAuthority } : {}),
    ...(admitUserTurn ? { admitUserTurn } : {}),
    ...(opts.loadMasterSessionMessages
      ? { loadMasterSessionMessages: opts.loadMasterSessionMessages }
      : {}),
    ...(opts.hasCompletedClientTurn
      ? { hasCompletedClientTurn: opts.hasCompletedClientTurn }
      : {}),
    ...(opts.getFrontendBuildId
      ? { getFrontendBuildId: opts.getFrontendBuildId }
      : {}),
    ...(opts.loadGoalState
      ? { loadGoalState: opts.loadGoalState as UserChatBridgeDeps["loadGoalState"] }
      : {}),
    ...(opts.promptQueuePreparationTimeoutMs
      ? { promptQueuePreparationTimeoutMs: opts.promptQueuePreparationTimeoutMs }
      : {}),
    ...(opts.dispatchLeaseHeartbeatMs
      ? { dispatchLeaseHeartbeatMs: opts.dispatchLeaseHeartbeatMs }
      : {}),
    ...(opts.deferContainerSendCompletionForTest
      ? { deferContainerSendCompletionForTest: opts.deferContainerSendCompletionForTest }
      : {}),
    // B3(R3):注入 pgPool 时必须补齐 codex 计费三件套(bridge fail-closed 校验);glm-5.2(CCB)
    // 在 goal 失败(转发前)短路,故 preCheckRedis/pricing 永不被调用,空桩即可满足类型。
    ...(pgPool
      ? {
          pgPool: pgPool as UserChatBridgeDeps["pgPool"],
          preCheckRedis: (opts.preCheckRedis ?? {
            atomicReserve: async () => ({ ok: true }),
            release: async () => {},
          }) as UserChatBridgeDeps["preCheckRedis"],
          pricing: { get: () => undefined } as unknown as UserChatBridgeDeps["pricing"],
        }
      : {}),
  });

  const gateway = http.createServer((_, res) => res.end());
  let closed = 0;
  gateway.on("upgrade", (req, socket, head) => {
    socket.once("close", () => { closed++; });
    if (!bridge.handleUpgrade(req, socket, head)) socket.destroy();
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
  const port = (gateway.address() as { port: number }).port;

  return {
    gateway,
    clientCloses: () => closed,
    bridge,
    port,
    containerWss,
    containerSeen,
    recycled,
    signer,
    census,
    epochAtSign,
    receiptCasCalls,
    traceWrites,
    deferredPoolErrors,
    dispatchValidationErrors,
    // attest 在 bridge 连上容器后才发生 —— 用 getter 读取,不能在 return 时快照。
    get containerConsumer() { return containerConsumer; },
    get containerConn() { return containerConn; },
  };
}

async function stopRig(rig: Rig): Promise<void> {
  await rig.bridge.shutdown();
  await new Promise<void>((r) => rig.containerWss.close(() => r()));
  await new Promise<void>((r) => rig.gateway.close(() => r()));
  assert.deepEqual(rig.deferredPoolErrors, [], "durable rig must not swallow deferred pgPool failures");
}

async function openClient(port: number, role: "user" | "admin" = "user"): Promise<WebSocket> {
  const { token } = await signAccess({ sub: String(UID), role }, JWT_SECRET);
  const ws = new WebSocket(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`, ["bearer", token]);
  await new Promise<void>((r, j) => {
    ws.once("open", () => r());
    ws.once("error", j);
  });
  return ws;
}

/** 持久收帧器(避免背靠背双帧丢帧竞态;见 userChatBridge.test.ts 同款注释)。 */
function frameCollector(
  ws: WebSocket,
  includeSystem = false,
): { next: () => Promise<Record<string, unknown>> } {
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(f: Record<string, unknown>) => void> = [];
  ws.on("message", (data) => {
    const s = typeof data === "string" ? data : (data as Buffer).toString("utf8");
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(s) as Record<string, unknown>; } catch { return; }
    // sys.* 是 bridge 的带外信号(cold_start / relay_ready / frontend_build),不是业务帧。
    if (!includeSystem && typeof obj.type === "string" && obj.type.startsWith("sys.")) return;
    const w = waiters.shift();
    if (w) w(obj);
    else queue.push(obj);
  });
  return {
    next: () =>
      new Promise((resolve) => {
        const q = queue.shift();
        if (q) resolve(q);
        else waiters.push(resolve);
      }),
  };
}

function inboundFrame(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "inbound.message",
    channel: "webchat",
    peer: { id: "p1", kind: "dm" },
    content: { text: "hi" },
    ts: Date.now(),
    model: "glm-5.2",
    ...over,
  });
}

async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("waitFor timed out");
}

// A local close alone need not imply that the bridge already cleaned up.
// Wait for both ends of this single browser connection before lifting a gate.
async function detachClient(rig: Rig, ws: WebSocket): Promise<void> {
  const before = rig.clientCloses();
  ws.close();
  await waitFor(() => ws.readyState === WebSocket.CLOSED && rig.clientCloses() === before + 1);
}

/** 取容器收到的第一条 inbound.message(过滤 hello 等)。 */
function firstInbound(seen: string[]): Record<string, unknown> {
  for (const s of seen) {
    try {
      const f = JSON.parse(s) as Record<string, unknown>;
      if (f.type === "inbound.message") return f;
    } catch { /* skip */ }
  }
  throw new Error(`no inbound.message forwarded; seen=${JSON.stringify(seen)}`);
}

// ─────────────────────────────────────────────────────────────────────────────

describe("bridge ↔ gateway 跨包契约 parity(两包不互相 import 生产代码)", () => {
  test("attest 帧 type 双侧同值(改一侧 = bridge 永远等不到 attest → 全站拒连接)", () => {
    assert.equal(CONTAINER_ATTEST_FRAME_TYPE, GATEWAY_ATTEST_FRAME_TYPE);
  });

  test("capability schema version 双侧同值(master 签的 profile 容器必须认得)", () => {
    // 不等 = master 会签出容器 fail-closed 拒收的 descriptor(或反之默默漏校验)。
    // 新增 capability_profile 字段时**两处同 bump**,这条断言就是那个提醒。
    assert.equal(CAPABILITY_SCHEMA_VERSION, GATEWAY_CAPABILITY_SCHEMA_VERSION);
  });
});

describe("bridge 模型执行权威 — flag 关 = 零行为变化", () => {
  let rig: Rig;
  before(async () => { rig = await startRig({ attest: "silent", authorityOn: false }); });
  after(async () => { await stopRig(rig); });

  test("不注入 modelAuthority → 不签发、不注入、不要求 attestation", async () => {
    const ws = await openClient(rig.port);
    ws.send(inboundFrame());
    await waitFor(() => rig.containerSeen.some((s) => s.includes("inbound.message")));
    const f = firstInbound(rig.containerSeen);
    assert.equal(MODEL_AUTHORITY_FIELD in f, false, "flag 关不得注入 envelope");
    assert.equal(f.model, "glm-5.2");
    assert.ok(typeof f.traceId === "string", "既有 traceId 契约不受影响");
    assert.equal(ws.readyState, WebSocket.OPEN, "容器没 attest 也不该被拒");
    ws.close();
  });
});

describe("bridge 模型执行权威 — 签发注入(容器已 attest)", () => {
  let rig: Rig;
  before(async () => { rig = await startRig({ attest: "yes" }); });
  after(async () => { await stopRig(rig); });

  test("注入的 envelope 能被容器 keyring 验通过,且绑定本连接 challenge", async () => {
    const ws = await openClient(rig.port);
    ws.send(inboundFrame());
    await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
    const f = firstInbound(rig.containerSeen);

    const bundle = f[MODEL_AUTHORITY_FIELD] as { authority: string; lease: string };
    assert.ok(bundle?.authority && bundle?.lease, "authority + lease 两张票据都要有");

    const keyring = rig.signer.publicKeyring();
    const payload = verifyAuthority(bundle.authority, keyring, Date.now());
    const lease = verifyTurnLease(bundle.lease, keyring, Date.now());
    assertLeaseMatchesAuthority(lease, payload); // 不抛 = 绑定字段全一致

    assert.equal(payload.uid, UID);
    assert.equal(payload.containerId, CONTAINER_ID);
    assert.equal(payload.canonicalModel, "glm-5.2");
    assert.equal(payload.engine, "ccb");
    assert.equal(payload.securityEpoch, 12);
    assert.equal(payload.executionDescriptor.contextWindow, 200_000);
    assert.equal(payload.executionDescriptor.supportsVision, false);
    assert.deepEqual([...payload.executionDescriptor.supportedEfforts], ["low", "medium", "high"]);
    // challenge 必须来自容器 attest 帧(**真 gateway 代码**现铸的 128bit CSPRNG),
    // 而不是 bridge 自己编的 —— 否则「绑连接」这条防重放的腿是假的。
    assert.match(payload.connectionChallenge, /^[0-9a-f]{32}$/);
    // frame.model 必须已归一 —— 容器会断言 canonicalModel === frame.model。
    assert.equal(f.model, payload.canonicalModel);
    ws.close();
  });

  test("角色分档窗口投影:kimi-k3 user 签 512000,admin 签 1048576;glm-5.2 不受影响", async () => {
    // 结构 guard(勿删):这是**执行轴**(JWT 角色 → bridge 签发 descriptor.contextWindow)
    // 唯一的端到端证据。执行轴不进 projectionRevision 409 对账(那只覆盖 listForUser 的 DB
    // 角色列表轴),所以删掉本用例 = 拆掉执行轴唯一防线的另一半,漂移将无任何自动化拦截。
    // modelRolePolicy 的签发边界落点:descriptor.contextWindow 按连接角色收窄,
    // 驱动 CCB auto-compact —— 这是"admin 1M / 其他 500k"的实际执行面。
    const grab = async (role: "user" | "admin", model: string): Promise<number | null> => {
      rig.containerSeen.length = 0;
      const ws = await openClient(rig.port, role);
      ws.send(inboundFrame({ model }));
      await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
      const f = firstInbound(rig.containerSeen);
      const bundle = f[MODEL_AUTHORITY_FIELD] as { authority: string };
      const payload = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
      ws.close();
      return payload.executionDescriptor.contextWindow;
    };
    assert.equal(await grab("user", "kimi-k3"), 512_000);
    assert.equal(await grab("admin", "kimi-k3"), 1_048_576);
    assert.equal(await grab("user", "k3.1-pro"), 512_000);
    assert.equal(await grab("admin", "k3.1-pro"), 1_048_576);
    // 未登记模型不受策略影响(哪个角色都拿机制窗口)
    assert.equal(await grab("user", "glm-5.2"), 200_000);
  });

  test("cursor turn:contextTier 落点 — 签发前按 turn 档位收窄 descriptor.contextWindow(300k 默认 / 1m)", async () => {
    // 结构 guard(与角色投影同款):cursor 转发分支要 pgPool / 凭据成员 / self-host 行三件套,
    // rig 不建;这里钉 (a) 纯函数契约(engineModels.test.ts)之外的**落点**——签发函数
    // resolveAuthorityExecOrReject 必须在 role 投影之后再套 projectContextWindowForCursorTier,
    // 且 cursor 分支把 frame.contextTier 传进去;(b) ensureHistory 的历史窗口用同一投影,
    // 否则历史预算与执行窗口不一致。删掉任一处 = 1M/300k 档位静默失效。
    const source = readUserChatBridgeSource();
    const resolveMatch = /(?:const\s+resolveAuthorityExecOrReject\s*=\s*async\s*\(|(?:export\s+)?async\s+function\s+resolveAuthorityExecOrReject\s*\()/.exec(source);
    assert.ok(resolveMatch, "resolveAuthorityExecOrReject must exist");
    const resolveStart = resolveMatch.index;
    const returnMatch = /\n\s*return exec;/.exec(source.slice(resolveStart));
    assert.ok(returnMatch, "resolveAuthorityExecOrReject return exec must exist");
    const resolveBody = source.slice(resolveStart, resolveStart + returnMatch.index + returnMatch[0].length);
    assert.match(resolveBody, /contextTier\?: CursorContextTier \| null/);
    assert.match(resolveBody, /const roleProjectedWindow = projectContextWindowForRole\(/);
    assert.match(
      resolveBody,
      /projectContextWindowForCursorTier\(\s*exec\.canonicalModel,\s*roleProjectedWindow,\s*args\.contextTier \?\? null,?\s*\)/,
    );
    // cursor 分支实际把 frame 的 contextTier 交给签发函数(其它引擎分支不传 = 透传语义)。
    assert.match(
      source,
      /turn: cursorTurnIdentity,\s*contextTier: isCursorContextTier\(enriched\.contextTier\) \? enriched\.contextTier : null,/,
    );
    // ensureHistory:历史加载窗口 = 同一 tier 投影(套在 role 投影之外)。
    assert.match(
      source,
      /contextWindow = projectContextWindowForCursorTier\(\s*execution\.canonicalModel,\s*projectContextWindowForRole\([\s\S]*?\),\s*isCursorContextTier\(frameObj\.contextTier\) \? frameObj\.contextTier : null,\s*\)/,
    );
    // 纯函数本身在 protocol 层:默认 300k、显式 1m 保留目录上限、非 tier 模型透传。
    assert.equal(projectContextWindowForCursorTier("cursor-fable-5.1-high", 1_000_000, null), 300_000);
    assert.equal(projectContextWindowForCursorTier("cursor-fable-5.1-high", 1_000_000, "1m"), 1_000_000);
    assert.equal(projectContextWindowForCursorTier("kimi-k3", 1_048_576, "300k"), 1_048_576);
  });

  test("ccb turn:auxModels = 平台次级模型集合(WebFetch/WebSearch 的隐藏调用能过 egress)", async () => {
    rig.containerSeen.length = 0;
    const ws = await openClient(rig.port);
    ws.send(inboundFrame()); // glm-5.2 = ccb
    await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
    const f = firstInbound(rig.containerSeen);
    const bundle = f[MODEL_AUTHORITY_FIELD] as { authority: string; lease: string };

    const keyring = rig.signer.publicKeyring();
    const payload = verifyAuthority(bundle.authority, keyring, Date.now());
    const lease = verifyTurnLease(bundle.lease, keyring, Date.now());
    // 权威源 = gateway DEFAULT_SECONDARY_UTILITY_MODEL(容器 ANTHROPIC_SMALL_FAST_MODEL 的实际取值)
    // + DEFAULT_CCB_SUBAGENT_MODEL(容器 CLAUDE_CODE_SUBAGENT_MODEL 的默认钉);platformAuxModels 排序输出。
    const expectedAux = [...new Set([DEFAULT_SECONDARY_UTILITY_MODEL, DEFAULT_CCB_SUBAGENT_MODEL])].sort();
    assert.deepEqual([...(payload.auxModels ?? [])], expectedAux);
    // lease 必须同值:WebFetch 常发生在 turn 中段,那时只有 lease 在飞
    assert.deepEqual([...(lease.auxModels ?? [])], expectedAux);
    assert.doesNotThrow(() => assertLeaseMatchesAuthority(lease, payload));
    ws.close();
  });

  test("cursor turn:auxModels 与 ccb 同款(Sand relay passthrough 的子 agent 要过 egress)", async () => {
    // 回归:曾只对 engine=ccb 签 aux。cursor-fable 父 turn 下 Agent 工具钉 deepseek-v4-flash,
    // 经 relay passthroughMessages 打 anthropic proxy,egress modelAuthorityGate 以
    // "authority model mismatch" 403 拒 → 子 agent 全灭。cursor 转发分支要 pgPool /
    // 凭据成员 / self-host 行三件套,rig 不建;这里钉判定谓词 + resolveTurnExecution 用它。
    const engines: ModelAuthorityEngine[] = ["ccb", "codex", "grok", "cursor", "zcode", "antigravity", "pi"];
    assert.deepEqual(
      engines.filter((e) => engineUsesAnthropicAuxModels(e)),
      ["ccb", "cursor"],
    );
    const source = readUserChatBridgeSource();
    const fn = source.slice(source.indexOf("async function resolveTurnExecution("));
    const body = fn.slice(0, fn.indexOf("\n}\n"));
    assert.match(body, /auxModels: engineUsesAnthropicAuxModels\(descriptor\.engine\) \? platformAuxModels\(snapshot\) : \[\]/);
    assert.doesNotMatch(body, /descriptor\.engine === "ccb" \?/);
  });

  test("codex turn:auxModels 为空(codex 不经 anthropic proxy → 最小权限)", async () => {
    rig.containerSeen.length = 0;
    const ws = await openClient(rig.port);
    ws.send(inboundFrame({ model: "gpt-latest" })); // → canonical gpt-5.6-sol(codex)
    await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
    const f = firstInbound(rig.containerSeen);
    const bundle = f[MODEL_AUTHORITY_FIELD] as { authority: string };
    const payload = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
    assert.equal(payload.engine, "codex");
    assert.deepEqual([...(payload.auxModels ?? [])], []);
    ws.close();
  });

  test("alias 归一:frame.model=gpt-latest → 签发 + 改写为 canonical gpt-5.6-sol,engine=codex", async () => {
    rig.containerSeen.length = 0;
    const ws = await openClient(rig.port);
    // codex 系模型但本 rig 没注 codexBinding/createCodexRoute → 走非 codex 转发路径,
    // 签发链路仍必须按 catalog 判 engine='codex'(判定源 = catalog,不是 baked 前缀表)。
    ws.send(inboundFrame({ model: "gpt-latest" }));
    await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
    const f = firstInbound(rig.containerSeen);
    const bundle = f[MODEL_AUTHORITY_FIELD] as { authority: string };
    const payload = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
    assert.equal(payload.canonicalModel, "gpt-5.6-sol");
    assert.equal(payload.engine, "codex");
    assert.equal(payload.executionDescriptor.codexDefaultEffort, "xhigh");
    assert.equal(f.model, "gpt-5.6-sol", "转发帧的 model 必须是 canonical");
    ws.close();
  });

  test("客户端伪造的 __oc_model_authority 被无条件 strip,替换为 master 签发", async () => {
    rig.containerSeen.length = 0;
    const ws = await openClient(rig.port);
    ws.send(
      inboundFrame({
        [MODEL_AUTHORITY_FIELD]: { authority: "FORGED", lease: "FORGED" },
      }),
    );
    await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
    const f = firstInbound(rig.containerSeen);
    const bundle = f[MODEL_AUTHORITY_FIELD] as { authority: string };
    assert.notEqual(bundle.authority, "FORGED");
    // 能验通过 = 这就是 master 的票,不是客户端塞的。
    const payload = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
    assert.equal(payload.uid, UID);
    ws.close();
  });

  test("每条 inbound 现铸一枚 authorityTurnId(容器按单次消费拒重放)", async () => {
    rig.containerSeen.length = 0;
    const ws = await openClient(rig.port);
    ws.send(inboundFrame());
    await waitFor(() => rig.containerSeen.filter((s) => s.includes(MODEL_AUTHORITY_FIELD)).length >= 1);
    ws.send(inboundFrame());
    await waitFor(() => rig.containerSeen.filter((s) => s.includes(MODEL_AUTHORITY_FIELD)).length >= 2);

    const keyring = rig.signer.publicKeyring();
    const turnIds = rig.containerSeen
      .filter((s) => s.includes(MODEL_AUTHORITY_FIELD))
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .map((f) => (f[MODEL_AUTHORITY_FIELD] as { authority: string }).authority)
      .map((a) => verifyAuthority(a, keyring, Date.now()).authorityTurnId);
    assert.equal(new Set(turnIds).size, turnIds.length, "authorityTurnId 不得复用");
    ws.close();
  });
});

describe("bridge 模型执行权威 — attestation 门(方案 §7 步 4 三类竞态)", () => {
  test("attest 晚到:期间的用户帧被缓冲,attest 到达后原样重放(不丢、不早发)", async () => {
    let sendAttest: (() => void) | undefined;
    const rig = await startRig({ attest: "yes", holdAttest: (send) => { sendAttest = send; } });
    try {
      const ws = await openClient(rig.port);
      await waitFor(() => sendAttest !== undefined);
      ws.send(inboundFrame({ clientMessageId: "cm-before-attest" }));
      // 负观测期间不允许自动发送 attest，进程被抢占也不会提前解锁。
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        rig.containerSeen.some((s) => s.includes("inbound.message")),
        false,
        "未 attest 前不得放行用户帧(否则容器按 baked 判定跑 = 双信任源)",
      );
      // attest 到达 → 缓冲帧重放并带上签名。
      sendAttest!();
      await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)), 3000);
      const f = firstInbound(rig.containerSeen);
      assert.equal(f.clientMessageId, "cm-before-attest");
      const bundle = f[MODEL_AUTHORITY_FIELD] as { authority: string };
      verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("容器不广播 capability(旧 release / 旧 env)→ 拒连接 + 触发 stale recycle", async () => {
    const rig = await startRig({ attest: "no-capability" });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
      ws.send(inboundFrame());

      const err = await frames.next();
      assert.equal(err.type, "error");
      assert.equal(err.code, "CONTAINER_OUTDATED");
      assert.equal(await closed, CLOSE_BRIDGE.ENV_RECYCLED);
      assert.deepEqual(rig.recycled, [
        { containerId: CONTAINER_ID, reason: "model_authority_capability_missing" },
      ]);
      assert.equal(
        rig.containerSeen.some((s) => s.includes("inbound.message")),
        false,
        "拒连接的容器不得收到任何用户帧",
      );
    } finally {
      await stopRig(rig);
    }
  });

  test("容器沉默不 attest → 超时后拒连接 + recycle(缓冲不是无限等待)", async () => {
    const rig = await startRig({ attest: "silent", attestTimeoutMs: 200 });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
      ws.send(inboundFrame());

      const err = await frames.next();
      assert.equal(err.code, "CONTAINER_OUTDATED");
      assert.equal(await closed, CLOSE_BRIDGE.ENV_RECYCLED);
      assert.deepEqual(rig.recycled, [
        { containerId: CONTAINER_ID, reason: "attestation_timeout" },
      ]);
    } finally {
      await stopRig(rig);
    }
  });
});

describe("bridge 模型执行权威 — fail-closed(绝不降级为无 envelope 转发)", () => {
  test("模型不在 catalog(不可路由)→ MODEL_NOT_AVAILABLE,帧不转发", async () => {
    const rig = await startRig({ attest: "yes" });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      ws.send(inboundFrame({ model: "retired-model", clientMessageId: "cm-retired" }));
      const err = await frames.next();
      assert.equal(err.type, "error");
      assert.equal(err.code, "MODEL_NOT_AVAILABLE");
      assert.deepEqual(err.peer, { id: "p1", kind: "dm" });
      assert.equal(err.clientMessageId, "cm-retired");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(
        rig.containerSeen.some((s) => s.includes("inbound.message")),
        false,
        "不可路由的模型不得被转发(降级转发 = 容器回落 baked 判定)",
      );
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("平台次级模型不在 catalog active(disabled / 缺行)→ 签发期 fail-closed,帧不转发", async () => {
    // 签一张"aux 说了也用不了"的票 = 把故障推迟到 egress 的 403(现场丢失)。
    // 签发期直接拒:master 日志响亮 + 用户拿到明确错误码。
    for (const auxState of ["disabled", "absent"] as const) {
      const rig = await startRig({ attest: "yes", auxState });
      try {
        const ws = await openClient(rig.port);
        const frames = frameCollector(ws);
        ws.send(inboundFrame()); // glm-5.2(ccb)→ 需要 aux 集合
        const err = await frames.next();
        assert.equal(err.type, "error");
        assert.equal(err.code, "MODEL_AUTHORITY_UNAVAILABLE", `auxState=${auxState}`);
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(
          rig.containerSeen.some((s) => s.includes("inbound.message")),
          false,
          `auxState=${auxState}:aux 不可用时不得降级为无 envelope / 空 aux 转发`,
        );
        ws.close();
      } finally {
        await stopRig(rig);
      }
    }
  });

  test("epoch fence 失败(DB 不可达)→ MODEL_AUTHORITY_UNAVAILABLE,帧不转发", async () => {
    const rig = await startRig({ attest: "yes", fenceFails: true });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      ws.send(inboundFrame());
      const err = await frames.next();
      assert.equal(err.code, "MODEL_AUTHORITY_UNAVAILABLE");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(
        rig.containerSeen.some((s) => s.includes("inbound.message")),
        false,
        "fence 不过一律拒帧(零 stale window)",
      );
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 代码审 R1 MAJOR-2:签发边界的 epoch 重读
// ─────────────────────────────────────────────────────────────────────────────

describe("bridge 模型执行权威 — 签发边界 epoch 重读(MAJOR-2)", () => {
  test("fence 通过后 epoch 变了(admin 禁用/撤销/改价)→ 签发前拒帧,不签、不转发", async () => {
    const rig = await startRig({ attest: "yes" });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      // 起手 fence 用的是快照 epoch=12;这里把 DB epoch 抬到 13 = turn 途中发生了安全写。
      // 只 fence 一次的旧实现会拿**过时快照**签出一张 lease TTL 50min 的票。
      rig.epochAtSign.value = 13n;
      ws.send(inboundFrame());
      const err = await frames.next();
      assert.equal(err.type, "error");
      assert.equal(err.code, "MODEL_CONFIG_CHANGED_RETRY_TURN");
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)),
        false,
        "epoch 变了就不许签票",
      );
      assert.equal(
        rig.containerSeen.some((s) => s.includes("inbound.message")),
        false,
        "更不许降级为无 envelope 转发",
      );
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("签发边界 epoch 读不到(DB 挂)→ fail-closed 拒帧(不当作『没变』)", async () => {
    const rig = await startRig({ attest: "yes" });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      rig.epochAtSign.fail = true;
      ws.send(inboundFrame());
      const err = await frames.next();
      assert.equal(err.code, "MODEL_AUTHORITY_UNAVAILABLE");
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(rig.containerSeen.some((s) => s.includes("inbound.message")), false);
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("epoch 没变 → 正常签发(重读只拦真正的变更,不误伤)", async () => {
    const rig = await startRig({ attest: "yes" });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame());
      await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
      const f = firstInbound(rig.containerSeen);
      const bundle = f[MODEL_AUTHORITY_FIELD] as { authority: string; lease: string };
      const payload = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
      assert.equal(payload.securityEpoch, 12);
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 代码审 R1 MAJOR-3 ④:attestation 上报 keyIds + master 侧 census(轮换步骤② 的 gate)
// ─────────────────────────────────────────────────────────────────────────────

describe("bridge 模型执行权威 — keyring census(轮换步骤② gate)", () => {
  test("容器 attest 上报 keyIds/指纹 → census 覆盖 = 全覆盖;连接关闭 → 出册", async () => {
    const rig = await startRig({ attest: "yes" });
    try {
      const ws = await openClient(rig.port);
      // attest 成功后才会登记(登记发生在 attest 帧到达时,不必等业务帧)
      await waitFor(() => rig.census.size === 1);
      const snap = rig.census.snapshot();
      assert.equal(snap.connections, 1);
      assert.equal(snap.unknown, 0, "真容器必须自报 keyIds");
      assert.equal(snap.byKeyId[rig.signer.activeKeyId], 1);
      assert.deepEqual(Object.keys(snap.byFingerprint), [rig.signer.fingerprint()]);

      const cov = rig.census.coverage(rig.signer.activeKeyId);
      assert.equal(cov.fullyCovered, true, "全部在跑连接都认得 active key → 可以切私钥");
      assert.deepEqual(cov.missing, []);

      // 轮换步骤①:master 加了新公钥但容器还没换 env → 步骤② 的 gate 必须为 false,
      // 否则运维会在容器认不得新钥的情况下切私钥 = 全站 UnknownKey。
      const newKeyId = rig.signer.addKey();
      assert.equal(rig.census.isFullyCovered(newKeyId), false);

      ws.close();
      await waitFor(() => rig.census.size === 0, 3000);
    } finally {
      await stopRig(rig);
    }
  });

  test("旧 release 容器(attest 无 keyIds 字段)→ 不判死,但 census 记 unknown = 永不算覆盖", async () => {
    const rig = await startRig({ attest: "yes", keyIds: "legacy" });
    try {
      const ws = await openClient(rig.port);
      await waitFor(() => rig.census.size === 1);
      assert.equal(rig.census.snapshot().unknown, 1);
      const cov = rig.census.coverage(rig.signer.activeKeyId);
      assert.equal(cov.fullyCovered, false, "不知道 ≠ 认得:轮换 gate 必须 fail-closed");
      assert.equal(cov.missing[0]?.keyIdsUnknown, true);
      // 但它仍然是可服务的(capability 有 + challenge 有)→ 帧照常签发转发
      ws.send(inboundFrame());
      await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("容器 ring 里没有 master 的 activeKeyId → 当场拒连接 + recycle(不让用户撞一轮 403)", async () => {
    const rig = await startRig({ attest: "yes", keyIds: "stale" });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      const err = await frames.next();
      assert.equal(err.code, "CONTAINER_OUTDATED");
      await waitFor(() => rig.recycled.length === 1);
      assert.equal(rig.recycled[0].reason, "model_authority_active_key_missing");
      assert.equal(rig.census.size, 0, "判死的连接不进 census");
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B10 — dispatch 路径 legacy-completed dedup 在受理之前(不留孤儿 admitted dispatch)
// ─────────────────────────────────────────────────────────────────────────────

function fakeAdmittedDispatch(input: AdmitUserTurnInput): AdmitUserTurnResult {
  const now = new Date();
  return {
    kind: "admitted",
    workspaceMode: "legacy",
    takeover: false,
    dispatch: {
      traceId: input.traceId ?? null,
      dispatchId: input.dispatchId,
      userId: input.uid,
      sessionId: input.sessionId,
      clientMessageId: input.clientMessageId,
      agentId: input.agentId,
      model: input.model,
      requestHash: input.requestHash,
      billingRequestId: input.billingRequestId,
      attemptNo: 1,
      status: "admitted",
      outcome: null,
      failureCode: null,
      conflictReason: null,
      resolution: null,
      resolvedAt: null,
      clientNotified: false,
      ownerId: input.ownerId,
      leaseEpoch: 1,
      leaseUntil: new Date(now.getTime() + 90_000),
      anchorSeq: 5n,
      admittedAt: now,
      acceptedAt: null,
      terminalAt: null,
      lastAttemptAt: now,
    },
  };
}

describe("OCV5-613 canonical identity follows the admitted dispatch", () => {
  const cases: Array<{ name: string; frame: Record<string, unknown>; inputAgent: string; admittedAgent: string }> = [
    { name: "omitted", frame: {}, inputAgent: "main", admittedAgent: "main" },
    { name: "null", frame: { agentId: null }, inputAgent: "main", admittedAgent: "main" },
    { name: "empty", frame: { agentId: "" }, inputAgent: "main", admittedAgent: "main" },
    { name: "explicit butler", frame: { agentId: "butler" }, inputAgent: "butler", admittedAgent: "butler" },
    { name: "takeover preserves stored worker", frame: {}, inputAgent: "main", admittedAgent: "worker" },
  ];
  for (const [index, sample] of cases.entries()) {
    test(`OCV5-613 browser ${sample.name}`, { timeout: 15_000 }, async () => {
      const admissions: AdmitUserTurnInput[] = [];
      const rig = await startRig({
        attest: "yes", durableDispatch: true, verifyDispatchReceipt: true,
        admitUserTurn: async (input) => {
          admissions.push(input);
          const admitted = fakeAdmittedDispatch(input);
          assert.equal(admitted.kind, "admitted");
          if (admitted.kind !== "admitted") throw new Error("fixture did not admit");
          admitted.dispatch.agentId = sample.admittedAgent;
          admitted.takeover = sample.admittedAgent !== input.agentId;
          return admitted;
        },
      });
      let client: WebSocket | undefined;
      try {
        client = await openClient(rig.port);
        const cmid = `cm-613-${index}`;
        const peer = `sess-613-${index}:/peer`;
        client.send(inboundFrame({ ...sample.frame, clientMessageId: cmid, peer: { id: peer, kind: "dm" } }));
        await waitFor(() => rig.receiptCasCalls.length === 1);
        assert.equal(admissions.length, 1);
        const admission = admissions[0]!;
        assert.equal(admission.agentId, sample.inputAgent);
        const inserts = rig.traceWrites.filter((write) => /INSERT INTO turn_traces/.test(write.sql));
        assert.equal(inserts.length, 1, "keep the early trace even before admission");
        const updates = rig.traceWrites.filter((write) => /SET dispatch_id = COALESCE/.test(write.sql));
        assert.equal(updates.length, 1);
        assert.deepEqual(updates[0]!.params, [
          inserts[0]!.params[0], admission.dispatchId, admission.billingRequestId,
          sample.admittedAgent, `agent:${sample.admittedAgent}:webchat:dm:sess-613-${index}__peer`,
        ]);
        assert.equal(inserts[0]!.params[0], admission.traceId);
        if (sample.name === "omitted") assert.equal(inserts[0]!.params[3], null, "generic early registration stays unchanged");
        const forwarded = rig.containerSeen.map((raw) => JSON.parse(raw))
          .filter((frame) => frame.type === "inbound.message" && frame.clientMessageId === cmid);
        assert.equal(forwarded.length, 1);
        assert.equal(forwarded[0].traceId, admission.traceId);
        assert.equal(forwarded[0].agentId, sample.frame.agentId, "projection must not rewrite execution routing");
        assert.equal(admission.requestHash, computeDispatchRequestHash({ text: "hi" }));
        assert.equal(rig.receiptCasCalls[0]!.dispatchId, admission.dispatchId);
        assert.deepEqual(rig.dispatchValidationErrors, [], "billing/lease envelope remains valid");
        assert.deepEqual(rig.deferredPoolErrors, []);
      } finally {
        client?.terminate();
        await stopRig(rig);
      }
    });
  }

  test("OCV5-613 cron-origin uses stored admitted identity without rewriting its frame", { timeout: 15_000 }, async () => {
    const admissions: AdmitUserTurnInput[] = [];
    const rig = await startRig({
      attest: "yes", durableDispatch: true, verifyDispatchReceipt: true,
      admitUserTurn: async (input) => {
        admissions.push(input);
        const admitted = fakeAdmittedDispatch(input);
        if (admitted.kind !== "admitted") throw new Error("fixture did not admit");
        admitted.dispatch.agentId = "worker";
        admitted.takeover = true;
        return admitted;
      },
    });
    let client: WebSocket | undefined;
    let injection: ReturnType<UserChatBridgeHandler["injectCronOriginTurn"]> | undefined;
    try {
      client = await openClient(rig.port);
      await waitFor(() => rig.bridge._testGetCronOriginExecutor(String(UID)) !== null);
      injection = rig.bridge.injectCronOriginTurn({
        uid: BigInt(UID), sessionId: "sess-613-cron:/peer", clientMessageId: "dlgcb-613-cron",
        agentId: "main", text: "613 canonical projection proof",
      });
      assert.equal((await injection).kind, "injected");
      assert.equal(admissions.length, 1);
      assert.equal(admissions[0]!.agentId, "main");
      const insert = rig.traceWrites.find((write) => /INSERT INTO turn_traces/.test(write.sql));
      assert.ok(insert);
      const updates = rig.traceWrites.filter((write) => /SET dispatch_id = COALESCE/.test(write.sql));
      assert.equal(updates.length, 1);
      assert.deepEqual(updates[0]!.params, [
        insert.params[0], admissions[0]!.dispatchId, admissions[0]!.billingRequestId,
        "worker", "agent:worker:webchat:dm:sess-613-cron__peer",
      ]);
      const frame = rig.containerSeen.map((raw) => JSON.parse(raw))
        .find((value) => value.type === "inbound.message" && value.clientMessageId === "dlgcb-613-cron");
      assert.ok(frame);
      assert.equal(frame.agentId, "main");
      assert.deepEqual(frame.content, { text: "613 canonical projection proof" });
      assert.deepEqual(rig.dispatchValidationErrors, []);
      assert.deepEqual(rig.deferredPoolErrors, []);
    } finally {
      client?.terminate();
      await stopRig(rig);
      await injection;
    }
  });

  test("OCV5-613 cron preflight rejection retains stored admitted identity without forwarding", { timeout: 15_000 }, async () => {
    const admissions: AdmitUserTurnInput[] = [];
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (/SELECT model_id FROM client_sessions/.test(sql)) return { rows: [{ model_id: "glm-5.2" }], rowCount: 1 };
        if (/(INSERT INTO|UPDATE) turn_traces|UPDATE turn_dispatches|SELECT status FROM users|FROM github_session_workspaces|FROM turn_control_requests|FROM turn_recovery_jobs/.test(sql)) return { rows: [], rowCount: 1 };
        throw new Error(`unexpected 613 rejected-preflight query: ${sql}`);
      },
    };
    const rig = await startRig({
      attest: "yes", durableDispatch: true, fenceFails: true, pgPool,
      admitUserTurn: async (input) => {
        admissions.push(input);
        const admitted = fakeAdmittedDispatch(input);
        if (admitted.kind !== "admitted") throw new Error("fixture did not admit");
        admitted.dispatch.agentId = "worker";
        admitted.takeover = true;
        return admitted;
      },
    });
    let client: WebSocket | undefined;
    let injection: ReturnType<UserChatBridgeHandler["injectCronOriginTurn"]> | undefined;
    try {
      client = await openClient(rig.port);
      const frames = frameCollector(client);
      await waitFor(() => rig.bridge._testGetCronOriginExecutor(String(UID)) !== null);
      injection = rig.bridge.injectCronOriginTurn({
        uid: BigInt(UID), sessionId: "sess-613-cron-fenced", clientMessageId: "dlgcb-613-fenced",
        agentId: "main", text: "613 rejected preflight projection proof",
      });
      assert.equal((await frames.next()).code, "MODEL_AUTHORITY_UNAVAILABLE");
      assert.equal(admissions.length, 1);
      assert.equal(admissions[0]!.agentId, "main");
      const insert = queries.find((write) => /INSERT INTO turn_traces/.test(write.sql));
      assert.ok(insert);
      const links = queries.filter((write) => /SET dispatch_id = COALESCE/.test(write.sql));
      assert.equal(links.length, 1, "healthy PG must project a pre-admitted turn before preflight rejection");
      assert.deepEqual(links[0]!.params, [
        insert.params[0], admissions[0]!.dispatchId, admissions[0]!.billingRequestId,
        "worker", "agent:worker:webchat:dm:sess-613-cron-fenced",
      ]);
      assert.equal(rig.containerSeen.some((raw) => {
        const frame = JSON.parse(raw);
        return frame.type === "inbound.message" && frame.clientMessageId === "dlgcb-613-fenced";
      }), false);
      assert.deepEqual(rig.deferredPoolErrors, []);
    } finally {
      client?.terminate();
      await stopRig(rig);
      await injection;
    }
  });

  test("OCV5-613 late admitted closure retains stored identity without forwarding", { timeout: 15_000 }, async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    };
    const admissions: AdmitUserTurnInput[] = [];
    let releaseAdmit: () => void = () => {};
    const admitGate = new Promise<void>((resolve) => { releaseAdmit = resolve; });
    const rig = await startRig({
      attest: "yes", durableDispatch: true, pgPool,
      admitUserTurn: async (input) => {
        admissions.push(input);
        await admitGate;
        const admitted = fakeAdmittedDispatch(input);
        if (admitted.kind !== "admitted") throw new Error("fixture did not admit");
        admitted.dispatch.agentId = "worker";
        admitted.takeover = true;
        return admitted;
      },
    });
    let client: WebSocket | undefined;
    try {
      client = await openClient(rig.port);
      client.send(inboundFrame({ clientMessageId: "cm-613-closed", peer: { id: "sess-613-closed", kind: "dm" } }));
      await waitFor(() => admissions.length === 1);
      for (const container of rig.containerWss.clients) container.close(1011, "613 isolated close");
      await waitFor(() => client!.readyState === WebSocket.CLOSED);
      releaseAdmit();
      await waitFor(() => queries.some((q) => q.params[1] === "bridge-admission-handoff"));
      assert.equal(admissions.length, 1);
      const admission = admissions[0]!;
      assert.equal(admission.agentId, "main");
      // Commercial e37d6ce8 keeps a closed admission rejecting until exact
      // inbox proof resolves ownership; a late close must not invent a terminal.
      const rejecting = queries.filter((q) => /status = 'rejecting'/.test(q.sql));
      assert.equal(rejecting.length, 1);
      assert.equal(rejecting[0]!.params[0], admission.dispatchId);
      assert.equal(rejecting[0]!.params[1], "bridge-admission-handoff");
      assert.equal(rejecting[0]!.params[3], "1", "handoff remains fenced by the admitted epoch");
      assert.match(rejecting[0]!.sql, /status = 'admitted' AND lease_epoch = \$4/);
      assert.equal(queries.filter((q) => /status = 'terminal'/.test(q.sql)).length, 0);
      const insert = queries.find((q) => /INSERT INTO turn_traces/.test(q.sql));
      assert.ok(insert);
      const links = queries.filter((q) => /SET dispatch_id = COALESCE/.test(q.sql));
      assert.equal(links.length, 1, "healthy PG must project an admitted failure even when cleanup won the race");
      assert.deepEqual(links[0]!.params, [
        insert.params[0], admission.dispatchId, admission.billingRequestId,
        "worker", "agent:worker:webchat:dm:sess-613-closed",
      ]);
      assert.equal(rig.containerSeen.some((raw) => {
        const frame = JSON.parse(raw);
        return frame.type === "inbound.message" && frame.clientMessageId === "cm-613-closed";
      }), false, "closed bridge still never forwards the admitted turn");
    } finally {
      releaseAdmit();
      client?.terminate();
      await stopRig(rig);
    }
  });

  test("OCV5-613 rejected admission keeps its early trace and never invents admitted identity", { timeout: 15_000 }, async () => {
    let admissions = 0;
    const rig = await startRig({
      attest: "yes", durableDispatch: true,
      admitUserTurn: async () => { admissions++; throw new Error("613 admission unavailable"); },
    });
    let client: WebSocket | undefined;
    try {
      client = await openClient(rig.port);
      client.send(inboundFrame({ clientMessageId: "cm-613-rejected", peer: { id: "sess-613-rejected", kind: "dm" } }));
      await waitFor(() => admissions === 1);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(rig.traceWrites.filter((write) => /INSERT INTO turn_traces/.test(write.sql)).length, 1);
      assert.equal(rig.traceWrites.filter((write) => /SET dispatch_id = COALESCE/.test(write.sql)).length, 0);
    } finally {
      client?.terminate();
      await stopRig(rig);
    }
  });
});

describe("OCV5-187 admitted callback content is immutable across the real WS bridge", () => {
  // OCV5-492: per-case hang guard. The deploy proof's run() timeout covers the whole file
  // (cold module load included), so each case carries its own tighter limit.
  const OCV5_187_CASE_TIMEOUT_MS = 30_000;
  const cases = [
    { name: "paper intent", text: "请下载论文 https://doi.org/10.1038/s41586-024-00001-0", paper: true },
    { name: "technical callback false positive", text: "Find comparison risk review results. The delegated task is complete.", paper: true },
    { name: "ordinary callback", text: "子任务已完成，请继续整理结果。", paper: false },
  ];

  for (const [index, sample] of cases.entries()) {
    test(`OCV5-187 cron-origin ${sample.name}: original text, signed hash and accepted receipt agree`, { timeout: OCV5_187_CASE_TIMEOUT_MS }, async () => {
      assert.equal(detectScanSciPaperIntent(sample.text) !== null, sample.paper);
      const admissions: AdmitUserTurnInput[] = [];
      const rig = await startRig({
        attest: "yes", durableDispatch: true, verifyDispatchReceipt: true,
        admitUserTurn: async (input) => {
          admissions.push(input);
          return fakeAdmittedDispatch(input);
        },
      });
      let client: WebSocket | undefined;
      let injection: ReturnType<UserChatBridgeHandler["injectCronOriginTurn"]> | undefined;
      try {
        client = await openClient(rig.port);
        await waitFor(() => rig.bridge._testGetCronOriginExecutor(String(UID)) !== null);
        const clientMessageId = `dlgcb-ocv5-187-${index}`;
        injection = rig.bridge.injectCronOriginTurn({
          uid: BigInt(UID), sessionId: `sess-callback-${index}`,
          clientMessageId, agentId: "main", text: sample.text,
        });
        await waitFor(() => rig.containerSeen.some((raw) => raw.includes(clientMessageId)));
        assert.deepEqual(rig.dispatchValidationErrors, [], "signed WS body must validate before receipt");
        const result = await injection;
        assert.equal(result.kind, "injected", "success requires the accepted CAS RETURNING row");
        assert.equal(admissions.length, 1);
        assert.equal(admissions[0]!.model, "glm-5.2", "preserve the origin session model");
        const frames = rig.containerSeen.map((raw) => JSON.parse(raw))
          .filter((frame) => frame.type === "inbound.message" && frame.clientMessageId === clientMessageId);
        assert.equal(frames.length, 1, "a callback is forwarded exactly once");
        assert.deepEqual(frames[0].content, { text: sample.text });
        assert.equal(frames[0].model, "glm-5.2");
        assert.equal(admissions[0]!.requestHash, computeDispatchRequestHash({ text: sample.text }));
        assert.equal(rig.receiptCasCalls.length, 1);
        // OCV5-403: the cron-origin turn's trace row is linked to its dispatch.
        const traceInsert = rig.traceWrites.find((w) => /INSERT INTO turn_traces/.test(w.sql));
        assert.ok(traceInsert, "the cron-origin turn records a trace row");
        await waitFor(() => rig.traceWrites.some((w) =>
          /UPDATE turn_traces/.test(w.sql) && /SET dispatch_id = COALESCE/.test(w.sql)));
        const backfill = rig.traceWrites.filter((w) =>
          /UPDATE turn_traces/.test(w.sql) && /SET dispatch_id = COALESCE/.test(w.sql));
        assert.equal(backfill.length, 1, "exactly one dispatch backfill");
        assert.deepEqual(backfill[0]!.params, [
          traceInsert.params[0], admissions[0]!.dispatchId, admissions[0]!.billingRequestId,
          "main", `agent:main:webchat:dm:sess-callback-${index}`,
        ]);
        // OCV5-599: admitted before its trace existed, so turn_dispatches.trace_id is backfilled.
        assert.equal(admissions[0]!.traceId, undefined);
        await waitFor(() => rig.traceWrites.some((w) => /UPDATE turn_dispatches SET trace_id/.test(w.sql)));
        const dispatchTrace = rig.traceWrites.filter((w) => /UPDATE turn_dispatches SET trace_id/.test(w.sql));
        assert.equal(dispatchTrace.length, 1, "exactly one dispatch trace backfill");
        assert.deepEqual(dispatchTrace[0]!.params, [admissions[0]!.dispatchId, traceInsert.params[0]]);
        assert.deepEqual(rig.deferredPoolErrors, []);
      } finally {
        client?.terminate();
        await stopRig(rig);
        await injection;
      }
    });
  }

  test("OCV5-187 browser paper hint stays before admission even with forged cron-origin fields", { timeout: OCV5_187_CASE_TIMEOUT_MS }, async () => {
    const text = cases[0]!.text;
    const admissions: AdmitUserTurnInput[] = [];
    const rig = await startRig({
      attest: "yes", durableDispatch: true, verifyDispatchReceipt: true,
      admitUserTurn: async (input) => {
        admissions.push(input);
        return fakeAdmittedDispatch(input);
      },
    });
    let client: WebSocket | undefined;
    try {
      client = await openClient(rig.port);
      client.send(inboundFrame({
        clientMessageId: "browser-ocv5-187", content: { text },
        ingress: "cron_origin", isCronOriginDispatch: true,
        idempotencyKey: "cron-origin:browser-ocv5-187",
      }));
      await waitFor(() => rig.containerSeen.some((raw) => raw.includes("browser-ocv5-187")));
      assert.deepEqual(rig.dispatchValidationErrors, []);
      const frame = firstInbound(rig.containerSeen);
      const content = frame.content as { text: string; displayText: string };
      assert.notEqual(content.text, text, "browser paper hint remains active");
      assert.ok(content.text.startsWith(text));
      assert.equal(content.displayText, text);
      assert.equal(admissions.length, 1);
      assert.equal(admissions[0]!.message.text, text, "persist the user's unmodified display text");
      assert.equal(admissions[0]!.requestHash, computeDispatchRequestHash(content));
      await waitFor(() => rig.receiptCasCalls.length === 1);
      assert.deepEqual(rig.deferredPoolErrors, []);
    } finally {
      client?.terminate();
      await stopRig(rig);
    }
  });
});

describe("bridge SESSION_DELETED admit wire (OCV5-180 C)", () => {
  test("session_deleted admit is SESSION_DELETED, not retryable, and never starts container work", async () => {
    let admitCalls = 0;
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      admitUserTurn: async () => {
        admitCalls += 1;
        return { kind: "session_deleted" };
      },
      hasCompletedClientTurn: async () => false,
    });
    try {
      const ws = await openClient(rig.port);
      const fc = frameCollector(ws);
      ws.send(
        inboundFrame({
          clientMessageId: "cm-deleted-admit",
          idempotencyKey: "web:cm-deleted-admit:0",
          peer: { id: "sess-deleted-admit", kind: "dm" },
        }),
      );
      const error = await fc.next();
      assert.equal(error.type, "error");
      assert.equal(error.code, "SESSION_DELETED");
      assert.equal(error.retryable, false);
      assert.equal(error.action, "new_session");
      assert.match(String(error.message), /deleted/i);
      assert.equal(admitCalls, 1);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        rig.containerSeen.some((raw) => {
          try { return (JSON.parse(raw) as { type?: string }).type === "inbound.message"; }
          catch { return false; }
        }),
        false,
      );
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });
});

describe("bridge B10 — dispatch 路径 legacy-completed dedup 先于受理", () => {
  test("已有 completed assistant 行 → dedup ack 且 admitUserTurn 从未被调用(无孤儿 dispatch)", async () => {
    let admitCalls = 0;
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      admitUserTurn: async (input) => {
        admitCalls++;
        return fakeAdmittedDispatch(input);
      },
      loadMasterSessionMessages: async () => [
        { id: "cm-b10", role: "user", text: "do once", ts: 1 },
        {
          id: "srv-b10",
          role: "assistant",
          text: "already done",
          status: "completed",
          _clientMessageId: "cm-b10",
          ts: 2,
        },
      ],
      hasCompletedClientTurn: async (_uid, _sessionId, clientMessageId) =>
        clientMessageId === "cm-b10",
    });
    try {
      const ws = await openClient(rig.port);
      const fc = frameCollector(ws);
      ws.send(
        inboundFrame({
          clientMessageId: "cm-b10",
          idempotencyKey: "web:cm-b10:0",
          peer: { id: "sess-b10", kind: "dm" },
        }),
      );
      const ack = await fc.next();
      assert.equal(ack.type, "outbound.ack");
      assert.equal(ack.deduplicated, true);
      assert.equal(ack.clientMessageId, "cm-b10");
      // B10 核心:dedup 在受理之前 → admitUserTurn 从未被调用 → 无永续租的孤儿 dispatch。
      assert.equal(admitCalls, 0);
      // 未转发任何 inbound.message。
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        rig.containerSeen.some((s) => {
          try { return (JSON.parse(s) as { type?: string }).type === "inbound.message"; }
          catch { return false; }
        }),
        false,
      );
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("无 completed 行 → 正常受理(admitUserTurn 被调用一次,不被 dedup 误伤)", async () => {
    let admitCalls = 0;
    let dispatchId: string | null = null;
    let admitTraceId: string | null | undefined;
    let historyContext: Parameters<NonNullable<UserChatBridgeDeps["loadMasterSessionMessages"]>>[2] | null = null;
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      admitUserTurn: async (input) => {
        admitCalls++;
        dispatchId = input.dispatchId;
        admitTraceId = input.traceId;
        return fakeAdmittedDispatch(input);
      },
      loadMasterSessionMessages: async (_uid, _sessionId, context) => {
        historyContext = context;
        return [
          { id: "u-old", role: "user", text: "older", ts: 1 },
          { id: "a-old", role: "assistant", text: "older answer", status: "completed", _clientMessageId: "u-old", ts: 2 },
        ];
      },
      hasCompletedClientTurn: async () => false,
    });
    try {
      const ws = await openClient(rig.port);
      const fc = frameCollector(ws);
      ws.send(
        inboundFrame({
          clientMessageId: "cm-fresh",
          idempotencyKey: "web:cm-fresh:0",
          peer: { id: "sess-b10", kind: "dm" },
        }),
      );
      // dedup 只在同 clientMessageId 已 completed 时短路;此轮是新 id → 受理照常进行。
      await waitFor(() => admitCalls === 1);
      assert.equal(admitCalls, 1);
      const ack = await fc.next();
      assert.equal(ack.type, "outbound.ack");
      assert.equal(ack.admitted, true);
      assert.equal(ack.clientMessageId, "cm-fresh");
      assert.equal(ack.idempotencyKey, "web:cm-fresh:0");
      await waitFor(() => historyContext !== null);
      assert.deepEqual(historyContext, {
        contextWindow: 200_000,
        engine: "ccb",
        currentUserText: "hi",
        excludeClientMessageId: "cm-fresh",
      });
      await waitFor(() => rig.containerSeen.some((raw) => {
        try { return (JSON.parse(raw) as { type?: string }).type === "inbound.message"; }
        catch { return false; }
      }));
      await waitFor(() => rig.receiptCasCalls.length === 1);
      assert.equal(rig.receiptCasCalls[0]?.dispatchId, dispatchId);
      // OCV5-403: a browser turn is linked once, by the post-admission backfill, to its own dispatch.
      const backfills = rig.traceWrites.filter((w) => /SET dispatch_id = COALESCE/.test(w.sql));
      assert.equal(backfills.length, 1);
      assert.equal(backfills[0]!.params[1], dispatchId);
      // OCV5-599: the browser lane writes turn_dispatches.trace_id at admission (no backfill).
      assert.equal(admitTraceId, backfills[0]!.params[0]);
      assert.match(String(admitTraceId), /^[0-9a-f]{32}$/);
      assert.equal(rig.traceWrites.filter((w) => /UPDATE turn_dispatches SET trace_id/.test(w.sql)).length, 0);
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("same logical turn already admitted/in-flight → admitted ACK, never TURN_BUSY or duplicate forward", async () => {
    for (const kind of ["already_owned", "in_flight"] as const) {
      const rig = await startRig({
        attest: "yes",
        durableDispatch: true,
        admitUserTurn: async (input) => {
          const admitted = fakeAdmittedDispatch(input);
          assert.equal(admitted.kind, "admitted");
          return { kind, dispatch: admitted.dispatch, workspaceMode: "legacy" };
        },
        hasCompletedClientTurn: async () => false,
      });
      try {
        const ws = await openClient(rig.port);
        const fc = frameCollector(ws);
        ws.send(inboundFrame({
          clientMessageId: `cm-${kind}`,
          idempotencyKey: `web:cm-${kind}:0`,
          peer: { id: "sess-b10", kind: "dm" },
        }));
        const ack = await fc.next();
        assert.equal(ack.type, "outbound.ack");
        assert.equal(ack.admitted, true);
        assert.equal(ack.clientMessageId, `cm-${kind}`);
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(rig.containerSeen.some((raw) => {
          try { return (JSON.parse(raw) as { type?: string }).type === "inbound.message"; }
          catch { return false; }
        }), false);
        ws.close();
      } finally {
        await stopRig(rig);
      }
    }
  });
});

describe("bridge automatic recovery lineage", () => {
  test("native reset is accepted only on a Master-scheduled recovery job", () => {
    assert.equal(_isAuthorizedRecoveryNativeReset({
      automatic: true,
      legacyAutomatic: false,
      resetNativeSession: true,
      hasRecoveryJob: true,
    }), true);
    assert.equal(_isAuthorizedRecoveryNativeReset({
      automatic: true,
      legacyAutomatic: false,
      resetNativeSession: true,
      hasRecoveryJob: false,
    }), false);
  });

  test("valid deterministic lineage reaches atomic admission and preserves control metadata", async () => {
    const sessionId = "sess-recovery-valid";
    const sourceClientMessageId = "cm-source-valid";
    const identity = turnRecoveryAttemptIdentity(sessionId, sourceClientMessageId, 4);
    let admittedInput: AdmitUserTurnInput | null = null;
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      hasCompletedClientTurn: async () => false,
      admitUserTurn: async (input) => {
        admittedInput = input;
        return fakeAdmittedDispatch(input);
      },
    });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      ws.send(inboundFrame({
        clientMessageId: identity.clientMessageId,
        idempotencyKey: identity.idempotencyKey,
        peer: { id: sessionId, kind: "dm" },
        content: {
          text: "continue",
          recovery: {
            sourceClientMessageId,
            mode: "checkpoint",
            automatic: true,
            rootClientMessageId: sourceClientMessageId,
            attempt: 4,
            max: 10,
          },
        },
      }));
      const ack = await frames.next();
      assert.equal(ack.admitted, true);
      await waitFor(() => admittedInput !== null);
      assert.deepEqual(admittedInput!.recovery, {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 4,
        max: 10,
      });
      await waitFor(() => rig.containerSeen.some((raw) => {
        try {
          const frame = JSON.parse(raw) as { type?: string; content?: { recovery?: unknown } };
          return frame.type === "inbound.message" && frame.content?.recovery !== undefined;
        } catch {
          return false;
        }
      }));
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("atomic conflict returns scoped recoverySkipped ACK and never forwards", async () => {
    const sessionId = "sess-recovery-conflict";
    const sourceClientMessageId = "cm-source-conflict";
    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    let admitCalls = 0;
    let buildProbeCalls = 0;
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      // First call is the accept-time handshake; returning null there lets
      // this assertion isolate the post-rejection re-announcement.
      getFrontendBuildId: () =>
        ++buildProbeCalls === 1 ? null : "a1b2c3d4e5f60718",
      hasCompletedClientTurn: async () => false,
      admitUserTurn: async () => {
        admitCalls++;
        return { kind: "recovery_conflict", reason: "source_not_latest" };
      },
    });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws, true);
      ws.send(inboundFrame({
        clientMessageId: identity.clientMessageId,
        idempotencyKey: identity.idempotencyKey,
        peer: { id: sessionId, kind: "dm" },
        content: {
          text: "continue",
          recovery: {
            sourceClientMessageId,
            mode: "checkpoint",
            automatic: true,
          },
        },
      }));
      let ack = await frames.next();
      while (ack.type !== "outbound.ack") ack = await frames.next();
      assert.equal(admitCalls, 1);
      assert.equal(ack.type, "outbound.ack");
      assert.equal(ack.recoverySkipped, true);
      assert.equal(ack.recoverySkippedReason, "source_not_latest");
      assert.equal(ack.sourceClientMessageId, sourceClientMessageId);
      assert.equal(ack.clientMessageId, identity.clientMessageId);
      let build = await frames.next();
      while (build.type !== "sys.frontend_build") build = await frames.next();
      assert.equal(build.type, "sys.frontend_build");
      assert.equal(build.build, "a1b2c3d4e5f60718");
      ws.send(inboundFrame({
        clientMessageId: identity.clientMessageId,
        idempotencyKey: identity.idempotencyKey,
        peer: { id: sessionId, kind: "dm" },
        content: {
          text: "continue",
          recovery: {
            sourceClientMessageId,
            mode: "checkpoint",
            automatic: true,
          },
        },
      }));
      let terminal = await frames.next();
      while (terminal.type !== "outbound.ack") terminal = await frames.next();
      assert.equal(admitCalls, 2);
      assert.equal(terminal.recoverySkipped, true);
      assert.equal(terminal.recoverySkippedReason, "source_not_latest");
      assert.equal(terminal.sourceClientMessageId, sourceClientMessageId);
      assert.equal(terminal.clientMessageId, identity.clientMessageId);
      assert.deepEqual(terminal.peer, { id: sessionId, kind: "dm" });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(rig.containerSeen.some((raw) => {
        try { return (JSON.parse(raw) as { type?: string }).type === "inbound.message"; }
        catch { return false; }
      }), false);
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("forged recovery identity is rejected before admission", async () => {
    let admitCalls = 0;
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      hasCompletedClientTurn: async () => false,
      admitUserTurn: async (input) => {
        admitCalls++;
        return fakeAdmittedDispatch(input);
      },
    });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      ws.send(inboundFrame({
        clientMessageId: "m-recover-forged",
        idempotencyKey: "recover-turn-forged",
        peer: { id: "sess-recovery-forged", kind: "dm" },
        content: {
          text: "continue",
          recovery: {
            sourceClientMessageId: "cm-source-forged",
            mode: "checkpoint",
            automatic: true,
          },
        },
      }));
      const ack = await frames.next();
      assert.equal(ack.recoverySkipped, true);
      assert.equal(admitCalls, 0);
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B3(R3)— 受理成功后 pre-forward 失败出口必须终态化 dispatch(否则 admitted 永续租孤儿)
// ─────────────────────────────────────────────────────────────────────────────
describe("bridge B3 — 受理后 GoalState 失败 → dispatch CAS terminal(executed_error)+ 不转发", () => {
  test("goal 读失败(非 NOT_FOUND)→ 受理后终态化:casToTerminal(executed_error) + drop + 无转发", async () => {
    let dispatchId: string | null = null;
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    // mock pgPool:捕获所有 query,统一回空;user 状态查空 → 不拦(fail-open)。
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    };
    let admitCalls = 0;
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      pgPool,
      admitUserTurn: async (input) => {
        admitCalls++;
        dispatchId = input.dispatchId;
        return fakeAdmittedDispatch(input);
      },
      // goal 读抛非 NOT_FOUND 错 → resolveTurnGoalState 判 unavailable → 受理后拒轮。
      loadGoalState: async () => {
        throw new Error("goal db down");
      },
    });
    try {
      const ws = await openClient(rig.port);
      const fc = frameCollector(ws);
      ws.send(
        inboundFrame({
          clientMessageId: "cm-goal-fail",
          idempotencyKey: "web:cm-goal-fail:0",
          peer: { id: "sess-b3", kind: "dm" },
        }),
      );
      // 1) 受理发生(admitUserTurn 被调用)。
      await waitFor(() => admitCalls === 1);
      // 2) 用户收到 GOAL_STATE_UNAVAILABLE 错误帧。
      let errFrame: Record<string, unknown> | null = null;
      for (let i = 0; i < 30 && errFrame === null; i++) {
        const f = await Promise.race([
          fc.next(),
          new Promise<Record<string, unknown>>((r) => setTimeout(() => r({ type: "__timeout" }), 200)),
        ]);
        if ((f.code === "GOAL_STATE_UNAVAILABLE") || (f.type === "error" && (f as { code?: string }).code === "GOAL_STATE_UNAVAILABLE")) {
          errFrame = f;
        } else if (f.type === "__timeout") {
          break;
        }
      }
      assert.ok(errFrame, "用户收到 GOAL_STATE_UNAVAILABLE 错误帧");
      // 3) B3 核心:受理后失败出口 → casToTerminal(executed_error) 落到 pgPool。
      await waitFor(() =>
        queries.some(
          (q) =>
            /UPDATE turn_dispatches/.test(q.sql) &&
            /status = 'terminal'/.test(q.sql) &&
            q.params[0] === dispatchId &&
            q.params[1] === "executed_error",
        ),
      );
      const casQ = queries.find(
        (q) => /status = 'terminal'/.test(q.sql) && q.params[0] === dispatchId && q.params[1] === "executed_error",
      )!;
      // failureCode 明确(goal 出口),clientNotified=false(durable「已通知」只由 reconciler 置真)。
      assert.equal(casQ.params[2], "goal_state_unavailable", "failure_code = goal_state_unavailable");
      assert.equal(casQ.params[3], false, "client_notified=false(不用瞬态 socket 态推断)");
      // 4) 绝不转发 inbound.message(拒轮先于转发)。
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        rig.containerSeen.some((s) => {
          try { return (JSON.parse(s) as { type?: string }).type === "inbound.message"; }
          catch { return false; }
        }),
        false,
        "goal 失败拒轮 → 无 inbound.message 转发",
      );
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("R4-B1 受理 await 期间 client detach → drain 保活并在 admission 后只转发一次", async () => {
    let dispatchId: string | null = null;
    let admitCalls = 0;
    let releaseAdmit: (() => void) | null = null;
    const admitGate = new Promise<void>((r) => { releaseAdmit = r; });
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      admitUserTurn: async (input) => {
        admitCalls++;
        dispatchId = input.dispatchId;
        // 受控暂停:让 cleanup 发生在 admit await 期间(R4-B1 的精确竞态窗)。
        await admitGate;
        return fakeAdmittedDispatch(input);
      },
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(
        inboundFrame({
          clientMessageId: "cm-race-b1",
          idempotencyKey: "web:cm-race-b1:0",
          peer: { id: "sess-race", kind: "dm" },
        }),
      );
      await waitFor(() => admitCalls === 1);
      // admission 挂起中,客户端断连。preparation 计数必须让 bridge 进入 drain。
      await detachClient(rig, ws);
      releaseAdmit!();
      await waitFor(() =>
        rig.containerSeen.filter((s2) => {
          try { return (JSON.parse(s2) as { type?: string }).type === "inbound.message"; }
          catch { return false; }
        }).length === 1,
      );
      await waitFor(() => rig.receiptCasCalls.some((call) => call.dispatchId === dispatchId));
    } finally {
      await stopRig(rig);
    }
  });

  test("R4-B2 history enrichment 中 client_close → drain 等合法 history，完成后只转发一次", async () => {
    let historyStarted = false;
    let releaseHistory: ((rows: unknown[]) => void) | null = null;
    const historyGate = new Promise<unknown[]>((resolve) => { releaseHistory = resolve; });
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
      loadMasterSessionMessages: async () => {
        historyStarted = true;
        return await historyGate;
      },
      promptQueuePreparationTimeoutMs: 2_000,
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({
        clientMessageId: "cm-history-close",
        idempotencyKey: "web:cm-history-close:0",
        peer: { id: "sess-history-close", kind: "dm" },
      }));
      await waitFor(() => historyStarted);
      await detachClient(rig, ws);
      assert.equal(rig.containerSeen.some((row) => row.includes('"type":"inbound.message"')), false);
      releaseHistory!([{ id: "old", role: "assistant", text: "late" }]);
      await waitFor(() => rig.containerSeen.filter((row) => row.includes('"type":"inbound.message"')).length === 1);
      // receipt CAS 是 mock 容器收到 inbound.message 后回 receipt → bridge 再落库的异步回程,
      // 与 R4-B1 同样要等到位再断言"只有一次"(直接断言会在负载下偶发读到 0)。
      await waitFor(() => rig.receiptCasCalls.length >= 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(rig.receiptCasCalls.length, 1);
    } finally {
      await stopRig(rig);
    }
  });

  test("R4-B3 enrichment deadline → terminal；history 晚成功仍不执行", async () => {
    // Deadline is enforced by the timer even when libuv wakes it before the
    // wall-clock deadline (busy loop): the early wake must re-arm, never give up.
    const queries: { sql: string; params: unknown[] }[] = [];
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    };
    let releaseHistory: ((rows: unknown[]) => void) | null = null;
    const historyGate = new Promise<unknown[]>((resolve) => { releaseHistory = resolve; });
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      pgPool,
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
      loadMasterSessionMessages: async () => await historyGate,
      promptQueuePreparationTimeoutMs: 40,
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({
        clientMessageId: "cm-history-timeout",
        idempotencyKey: "web:cm-history-timeout:0",
        peer: { id: "sess-history-timeout", kind: "dm" },
      }));
      await waitFor(() => queries.some((q) => q.params[2] === "dispatch_enrichment_timeout"), 5_000);
      const casQ = queries.find((q) => q.params[2] === "dispatch_enrichment_timeout")!;
      assert.deepEqual(casQ.params[5], ["admitted"]);
      releaseHistory!([]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(rig.containerSeen.some((row) => row.includes('"type":"inbound.message"')), false);
      ws.terminate();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      await stopRig(rig);
    }
  });

  test("enrichment soft deadline extends while preparation is active, then transfers once", async () => {
    let releaseHistory: ((rows: unknown[]) => void) | null = null;
    let historyStarted = false;
    const historyGate = new Promise<unknown[]>((resolve) => { releaseHistory = resolve; });
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
      // Deliberately finish after the 100ms soft budget but before its bounded
      // grace cap. A valid turn must transfer, not show a timeout card.
      loadMasterSessionMessages: async () => { historyStarted = true; return await historyGate; },
      promptQueuePreparationTimeoutMs: 100,
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({
        clientMessageId: "cm-history-soft-deadline",
        idempotencyKey: "web:cm-history-soft-deadline:0",
        peer: { id: "sess-history-soft-deadline", kind: "dm" },
      }));
      await waitFor(() => historyStarted, 2_000);
      await new Promise((resolve) => setTimeout(resolve, 120));
      releaseHistory!([]);
      await waitFor(() => rig.containerSeen.some((row) => row.includes('"type":"inbound.message"')), 2_000);
      ws.terminate();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      await stopRig(rig);
    }
  });


  test("R4-B4 event loop 阻塞越过 deadline → transfer 同步拒绝，不依赖 timer callback", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    };
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      pgPool,
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
      loadMasterSessionMessages: async () => {
        const until = Date.now() + 80;
        while (Date.now() < until) { /* block timers intentionally */ }
        return [];
      },
      promptQueuePreparationTimeoutMs: 20,
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({
        clientMessageId: "cm-history-blocked-loop",
        idempotencyKey: "web:cm-history-blocked-loop:0",
        peer: { id: "sess-history-blocked-loop", kind: "dm" },
      }));
      await waitFor(() => queries.some((q) => q.params[2] === "dispatch_enrichment_timeout"), 500);
      assert.equal(rig.containerSeen.some((row) => row.includes('"type":"inbound.message"')), false);
      ws.terminate();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      await stopRig(rig);
    }
  });


  test("R4-B5 cron 预置 dispatch 在 client detach 后继续 enrichment 并只转发一次", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    let authorityBinding: Record<string, unknown> | null = null;
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
          if (/FROM turn_dispatches/.test(sql) && /FOR UPDATE/.test(sql)) {
            return { rows: [{
              user_id: UID.toString(),
              session_id: "sess-cron-enrichment",
              model: "glm-5.2",
              attempt_no: 1,
              status: "admitted",
              owner_id: "cron-origin:cron-origin-enrichment-race",
              lease_epoch: "1",
              lease_until: new Date(Date.now() + 60_000),
            }] };
          }
          if (/INSERT INTO authority_turn_dispatches/.test(sql)) {
            authorityBinding = {
              authority_turn_id: String(params[0]),
              user_id: UID.toString(),
              dispatch_model: "glm-5.2",
              canonical_model: "glm-5.2",
              session_id: "sess-cron-enrichment",
              dispatch_id: "11111111-2222-4333-8444-555555555555",
              attempt_no: 1,
            };
            return { rows: [] };
          }
          if (/FROM authority_turn_dispatches/.test(sql)) return { rows: [authorityBinding] };
          throw new Error(`unexpected authority query: ${sql}`);
        },
        release: () => {},
      }),
    };
    let historyStarted = false;
    let releaseHistory: ((rows: unknown[]) => void) | null = null;
    const historyGate = new Promise<unknown[]>((resolve) => { releaseHistory = resolve; });
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      pgPool,
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
      loadMasterSessionMessages: async () => {
        historyStarted = true;
        return await historyGate;
      },
      promptQueuePreparationTimeoutMs: 2_000,
      dispatchLeaseHeartbeatMs: 30,
      receiptIdentity: {
        sessionId: "sess-cron-enrichment",
        clientMessageId: "cron-origin-enrichment-race",
        dispatchId: "11111111-2222-4333-8444-555555555555",
        attemptNo: 1,
      },
    });
    try {
      const ws = await openClient(rig.port);
      let executor = rig.bridge._testGetCronOriginExecutor(String(UID));
      await waitFor(() => {
        executor = rig.bridge._testGetCronOriginExecutor(String(UID));
        return executor !== null;
      });
      const claim = executor!({
        encoded: Buffer.from(inboundFrame({
          clientMessageId: "cron-origin-enrichment-race",
          peer: { id: "sess-cron-enrichment", kind: "dm" },
          model: "glm-5.2",
        }), "utf8"),
        admitted: {
          clientMessageId: "cron-origin-enrichment-race",
          sessionId: "sess-cron-enrichment",
          agentId: "main",
          dispatchId: "11111111-2222-4333-8444-555555555555",
          billingRequestId: "0123456789abcdef0123456789abcdef",
          attemptNo: 1,
          leaseEpoch: 1,
          leaseOwnerId: "cron-origin:cron-origin-enrichment-race",
          anchorSeq: 1n,
          requestHash: "a".repeat(64),
        },
      });
      await waitFor(() => historyStarted);
      const traceLink = queries.find((q) => /SET dispatch_id = COALESCE/.test(q.sql));
      assert.ok(traceLink);
      assert.deepEqual(traceLink.params.slice(3), ["main", "agent:main:webchat:dm:sess-cron-enrichment"]);
      await waitFor(() => queries.some((q) =>
        /SET lease_until/.test(q.sql) && q.params[1] === "cron-origin:cron-origin-enrichment-race"
      ), 500);
      await detachClient(rig, ws);
      assert.equal(queries.some((q) => q.params[2] === "client_disconnected_before_enrichment_transfer"), false);
      releaseHistory!([]);
      await waitFor(() => rig.containerSeen.filter((row) => row.includes('"type":"inbound.message"')).length === 1);
      assert.equal((await claim).kind, "delivery_unknown", "fake PG did not persist accepted receipt");
      ws.terminate();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      await stopRig(rig);
    }
  });

  test("R4-B6 container close during enrichment immediately hands ownership to durable proof", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    };
    let historyStarted = false;
    let releaseHistory: ((rows: unknown[]) => void) | null = null;
    const historyGate = new Promise<unknown[]>((resolve) => { releaseHistory = resolve; });
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      pgPool,
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
      loadMasterSessionMessages: async () => {
        historyStarted = true;
        return await historyGate;
      },
      promptQueuePreparationTimeoutMs: 2_000,
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({
        clientMessageId: "cm-container-close",
        idempotencyKey: "web:cm-container-close:0",
        peer: { id: "sess-container-close", kind: "dm" },
      }));
      await waitFor(() => historyStarted);
      for (const container of rig.containerWss.clients) container.close(1011, "test close");
      await waitFor(
        () => queries.some((q) => q.params[1] === "bridge-admission-handoff"),
        1_500,
      );
      releaseHistory!([]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(rig.containerSeen.some((row) => row.includes('"clientMessageId":"cm-container-close"')), false);
      ws.terminate();
    } finally {
      await stopRig(rig);
    }
  });

  test("R4-B7 container close after lookup but during authority bind keeps pre-forward ownership", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    let bindingStarted = false;
    let releaseBinding: () => void = () => {};
    const bindingGate = new Promise<void>((resolve) => { releaseBinding = resolve; });
    let authorityBinding: Record<string, unknown> | null = null;
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
          // OCV5-746:pre-forward 失败出口现在走事务 client,终态 CAS 在这里被观察到。
          if (/UPDATE turn_dispatches/.test(sql) && /status = 'terminal'/.test(sql)) {
            queries.push({ sql, params });
            return { rows: [], rowCount: 1 };
          }
          if (/FROM turn_dispatches/.test(sql) && /FOR UPDATE/.test(sql)) {
            return { rows: [{
              user_id: UID.toString(),
              session_id: "sess-post-lookup-close",
              model: "glm-5.2",
              attempt_no: 1,
              status: "admitted",
              owner_id: "test-owner",
              lease_epoch: "1",
              lease_until: new Date(Date.now() + 60_000),
            }] };
          }
          if (/INSERT INTO authority_turn_dispatches/.test(sql)) {
            bindingStarted = true;
            await bindingGate;
            authorityBinding = {
              authority_turn_id: String(params[0]),
              user_id: UID.toString(),
              dispatch_model: "glm-5.2",
              canonical_model: "glm-5.2",
              session_id: "sess-post-lookup-close",
              dispatch_id: String(params[5]),
              attempt_no: 1,
            };
            return { rows: [] };
          }
          if (/FROM authority_turn_dispatches/.test(sql)) return { rows: [authorityBinding] };
          throw new Error(`unexpected authority query: ${sql}`);
        },
        release: () => {},
      }),
    };
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      holdDispatchReceipt: true,
      pgPool,
      admitUserTurn: async (input) => {
        const admitted = fakeAdmittedDispatch(input);
        if (admitted.kind !== "admitted") throw new Error("unreachable");
        return { ...admitted, dispatch: { ...admitted.dispatch, ownerId: "test-owner" } };
      },
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({
        clientMessageId: "cm-post-lookup-close",
        idempotencyKey: "web:cm-post-lookup-close:0",
        peer: { id: "sess-post-lookup-close", kind: "dm" },
      }));
      await waitFor(() => bindingStarted);
      for (const container of rig.containerWss.clients) container.close(1011, "post lookup close");
      await waitFor(
        () => queries.some((q) => q.params[1] === "bridge-admission-handoff"),
        1_500,
      );
      releaseBinding();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(rig.containerSeen.some((row) => row.includes('"clientMessageId":"cm-post-lookup-close"')), false);
      ws.terminate();
    } finally {
      releaseBinding();
      await stopRig(rig);
    }
  });

  test("R4-B8 rejected duplicate receipt never becomes cron injected success", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    let admittedRow: TurnDispatchRow | null = null;
    let authorityBinding: Record<string, unknown> | null = null;
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (/SELECT model_id FROM client_sessions/.test(sql)) {
          return { rows: [{ model_id: "glm-5.2" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
          if (/FROM turn_dispatches/.test(sql) && /FOR UPDATE/.test(sql)) {
            const d = admittedRow;
            assert.ok(d);
            return { rows: [{
              user_id: d.userId.toString(),
              session_id: d.sessionId,
              model: d.model,
              attempt_no: d.attemptNo,
              status: d.status,
              owner_id: d.ownerId,
              lease_epoch: String(d.leaseEpoch),
              lease_until: d.leaseUntil,
            }] };
          }
          if (/INSERT INTO authority_turn_dispatches/.test(sql)) {
            authorityBinding = {
              authority_turn_id: String(params[0]),
              user_id: String(params[1]),
              dispatch_model: params[2],
              canonical_model: String(params[3]),
              session_id: String(params[4]),
              dispatch_id: String(params[5]),
              attempt_no: Number(params[6]),
            };
            return { rows: [] };
          }
          if (/FROM authority_turn_dispatches/.test(sql)) return { rows: [authorityBinding] };
          throw new Error(`unexpected authority query: ${sql}`);
        },
        release: () => {},
      }),
    };
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      receiptState: "rejected",
      pgPool,
      admitUserTurn: async (input) => {
        const admitted = fakeAdmittedDispatch(input);
        if (admitted.kind !== "admitted") throw new Error("unreachable");
        admittedRow = admitted.dispatch;
        return admitted;
      },
    });
    try {
      const ws = await openClient(rig.port);
      await waitFor(() => rig.bridge._testGetCronOriginExecutor(String(UID)) !== null);
      const result = await rig.bridge.injectCronOriginTurn({
        uid: BigInt(UID),
        sessionId: "sess-cron-rejected",
        text: "continue",
        clientMessageId: "cron-origin-rejected-1",
        agentId: "main",
      });
      assert.notEqual(result.kind, "injected");
      assert.ok(
        queries.some((q) => /status = 'terminal'/.test(q.sql) && q.params[1] === "not_accepted"),
        "rejected receipt converges Master admitted instead of accepted",
      );
      assert.equal(
        queries.some((q) => /SET status = 'accepted'/.test(q.sql)),
        false,
        "rejected receipt must never run accepted CAS",
      );
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  test("R4-B9 accepted receipt synchronously beats close before delayed send callback", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const sendCompletions: Array<() => void> = [];
    let admittedRow: TurnDispatchRow | null = null;
    let authorityBinding: Record<string, unknown> | null = null;
    let receiptCasStarted = false;
    let releaseReceiptCas: () => void = () => {};
    const receiptCasGate = new Promise<void>((resolve) => { releaseReceiptCas = resolve; });
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (/SET status = 'accepted'/.test(sql)) {
          receiptCasStarted = true;
          await receiptCasGate;
        }
        return { rows: [], rowCount: 0 };
      },
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
          if (/FROM turn_dispatches/.test(sql) && /FOR UPDATE/.test(sql)) {
            const d = admittedRow;
            assert.ok(d);
            return { rows: [{
              user_id: d.userId.toString(),
              session_id: d.sessionId,
              model: d.model,
              attempt_no: d.attemptNo,
              status: d.status,
              owner_id: d.ownerId,
              lease_epoch: String(d.leaseEpoch),
              lease_until: d.leaseUntil,
            }] };
          }
          if (/INSERT INTO authority_turn_dispatches/.test(sql)) {
            authorityBinding = {
              authority_turn_id: String(params[0]),
              user_id: String(params[1]),
              dispatch_model: params[2],
              canonical_model: String(params[3]),
              session_id: String(params[4]),
              dispatch_id: String(params[5]),
              attempt_no: Number(params[6]),
            };
            return { rows: [] };
          }
          if (/FROM authority_turn_dispatches/.test(sql)) return { rows: [authorityBinding] };
          throw new Error(`unexpected authority query: ${sql}`);
        },
        release: () => {},
      }),
    };
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      pgPool,
      deferContainerSendCompletionForTest: (complete) => sendCompletions.push(complete),
      admitUserTurn: async (input) => {
        const admitted = fakeAdmittedDispatch(input);
        if (admitted.kind !== "admitted") throw new Error("unreachable");
        admittedRow = admitted.dispatch;
        return admitted;
      },
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({
        clientMessageId: "cm-receipt-close-race",
        idempotencyKey: "web:cm-receipt-close-race:0",
        peer: { id: "sess-receipt-close-race", kind: "dm" },
      }));
      await waitFor(() => receiptCasStarted && sendCompletions.length === 1);
      for (const container of rig.containerWss.clients) container.close(1011, "receipt race close");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(
        queries.some((q) => /status = 'terminal'/.test(q.sql)),
        false,
        "validated accepted receipt owns the sync fence before PG await",
      );
      releaseReceiptCas();
      for (const complete of sendCompletions.splice(0)) complete();
      ws.terminate();
    } finally {
      releaseReceiptCas();
      for (const complete of sendCompletions.splice(0)) complete();
      await stopRig(rig);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// M7(R3)— durable dispatch drain 窗口:有在飞 admitted dispatch 时 ≥60s(默认),
// drain 定时 = max(billing, dispatch)。
// ─────────────────────────────────────────────────────────────────────────────
describe("M7 readDispatchDrainMs — 默认 ≥60s / clamp ≤120s / env 覆盖", () => {
  const KEY = "OC_DISPATCH_DRAIN_MS";
  function withEnv(v: string | undefined, fn: () => void): void {
    const prev = process.env[KEY];
    if (v === undefined) delete process.env[KEY];
    else process.env[KEY] = v;
    try { fn(); } finally {
      if (prev === undefined) delete process.env[KEY];
      else process.env[KEY] = prev;
    }
  }
  test("缺省 → 60_000(≥60s)", () => {
    withEnv(undefined, () => assert.equal(_readDispatchDrainMs(), 60_000));
  });
  test("env 覆盖 90s → 90_000", () => {
    withEnv("90000", () => assert.equal(_readDispatchDrainMs(), 90_000));
  });
  test("env 200s → clamp 到硬上限 120_000", () => {
    withEnv("200000", () => assert.equal(_readDispatchDrainMs(), 120_000));
  });
  test("env 非法/过小 → 回落 60_000", () => {
    withEnv("nope", () => assert.equal(_readDispatchDrainMs(), 60_000));
    withEnv("10", () => assert.equal(_readDispatchDrainMs(), 60_000));
  });
});

describe("M7 drain 窗口:有 admitted dispatch → max(billing, dispatch)（非 5s billing 窗口）", () => {
  test("admitted 未终态 + user close → drain 取 dispatch 窗口(远大于 billing)", async () => {
    const prevBilling = process.env.DRAIN_BILLING_MS;
    const prevDispatch = process.env.OC_DISPATCH_DRAIN_MS;
    // billing=100ms、dispatch=700ms:有 admitted → max=700ms;若误用 billing 窗口则 ~100ms。
    process.env.DRAIN_BILLING_MS = "100";
    process.env.OC_DISPATCH_DRAIN_MS = "700";
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      holdDispatchReceipt: true,
      // admit 成功且不失败 goal → dispatch 保持 admitted(mock 容器不发 receipt/terminal,不掉出 map)。
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
    });
    // 捕获 bridge→容器 socket 的 close 时刻(drain 结束时 finalCleanup 关它)。
    let containerCloseAt = 0;
    rig.containerWss.on("connection", (ws) => {
      ws.on("close", () => { if (containerCloseAt === 0) containerCloseAt = Date.now(); });
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(
        inboundFrame({
          clientMessageId: "cm-m7",
          idempotencyKey: "web:cm-m7:0",
          peer: { id: "sess-m7", kind: "dm" },
        }),
      );
      // 等 dispatch 受理并转发(容器收到 inbound.message → dispatch 已 admitted 且在飞)。
      await waitFor(() =>
        rig.containerSeen.some((s) => {
          try { return (JSON.parse(s) as { type?: string }).type === "inbound.message"; }
          catch { return false; }
        }),
      );
      const closedAt = Date.now();
      ws.close(); // client_close → 有 admitted dispatch → 进 drain
      // 等 drain 结束(容器 socket 被 finalCleanup 关闭)。
      await waitFor(() => containerCloseAt > 0, 4000);
      const elapsed = containerCloseAt - closedAt;
      // 取 dispatch 窗口(700ms)而非 billing(100ms):留足抖动余量,断言明显 > billing 窗口。
      assert.ok(elapsed >= 500, `drain 应取 dispatch 窗口(~700ms),实测 ${elapsed}ms(billing=100ms 会 ~100ms)`);
    } finally {
      if (prevBilling === undefined) delete process.env.DRAIN_BILLING_MS;
      else process.env.DRAIN_BILLING_MS = prevBilling;
      if (prevDispatch === undefined) delete process.env.OC_DISPATCH_DRAIN_MS;
      else process.env.OC_DISPATCH_DRAIN_MS = prevDispatch;
      await stopRig(rig);
    }
  });
});


test("OCV5-179: inferred marketplace auto is signed AND forwarded as a concrete model", async () => {
  // A stale container defaults.model must never decide this auto turn.
  const map = buildAgentModelSnapshot(
    [{ slug: "auto-agent", rawManifest: JSON.stringify({ model: "auto" }) } as never], [],
    new Map([["main", { model: "glm-5.2", provider: "zhipu" }]]),
  );
  const rig = await startRig({ attest: "yes", loadAgentModelResolver: async () => id => map.get(id) ?? null });
  try {
    const ws = await openClient(rig.port);
    ws.send(inboundFrame({ agentId: "auto-agent", model: undefined }));
    await waitFor(() => rig.containerSeen.some(s => s.includes(MODEL_AUTHORITY_FIELD)));
    const f = firstInbound(rig.containerSeen);
    const bundle = f[MODEL_AUTHORITY_FIELD] as { authority: string; lease: string };
    const authority = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
    assert.equal(authority.canonicalModel, "glm-5.2");
    assert.equal(f.model, "glm-5.2", "concrete frame model outranks container agent:auto/defaults.model");
    ws.close();
  } finally {
    await stopRig(rig);
  }
});

const identityProfile = { profileId: 'uid3-butler-unification', legacyAgentId: 'butler', canonicalAgentId: 'personal-butler', localPersonaPath: 'agents/butler/CLAUDE.md', localSkillStorageId: 'butler' };
for (const requestedId of ['butler', 'personal-butler']) {
  test(`OCV5-179 identity: ${requestedId} explicit model cannot bypass fresh unavailable authority`, async () => {
    const resolver = (() => 'glm-5.2') as AgentModelResolver;
    resolver.isIdentityRegistered = (id) => id === "butler" || id === "personal-butler";
    resolver.authorizeExecution = async () => { throw new Error('COMPAT_NOT_READY'); };
    const rig = await startRig({ attest: 'yes', loadAgentModelResolver: async () => resolver });
    try {
      const ws = await openClient(rig.port);
      const received: string[] = [];
      ws.on('message', data => received.push(data.toString()));
      const closed = new Promise<void>(resolve => ws.once('close', () => resolve()));
      ws.send(inboundFrame({ agentId: requestedId, model: 'glm-5.2' }));
      await Promise.race([closed, waitFor(() => received.some(s => s.includes('UNRESOLVED_AGENT_MODEL')))]);
      assert.ok(received.some(s => s.includes('UNRESOLVED_AGENT_MODEL')));
      assert.equal(rig.containerSeen.some(s => s.includes('inbound.message')), false, 'unavailable identity must not reach the runner');
    } finally { await stopRig(rig); }
  });
}

test('OCV5-179 identity: signed model uses returned execution snapshot, raw routing stays legacy, warm revocation rejects', async () => {
  let ready = true;
  const resolver = (() => 'gpt-5.6-sol') as AgentModelResolver; // deliberately stale display projection
  resolver.isIdentityRegistered = (id) => id === "butler" || id === "personal-butler";
  resolver.isRuntimeDenied = () => true; // must not override this frame's fresh positive authority
  resolver.authorizeExecution = async (requestedId) => {
    if (!ready) throw new Error('COMPAT_AUTHORITY_UNAVAILABLE');
    return { identity: { requestedId, executionAgentId: 'personal-butler', profile: identityProfile, status: 'registered-ready' }, model: 'glm-5.2' };
  };
  const rig = await startRig({ attest: 'yes', loadAgentModelResolver: async () => resolver });
  try {
    const ws = await openClient(rig.port);
    ws.send(inboundFrame({ agentId: 'butler', model: undefined, clientMessageId: 'identity-first', peer: {id: 'legacy-peer', kind: 'dm'} }));
    await waitFor(() => rig.containerSeen.some(s => s.includes(MODEL_AUTHORITY_FIELD)));
    const frame = firstInbound(rig.containerSeen);
    assert.equal(frame.agentId, 'butler', 'raw owner/key routing is not canonicalized');
    assert.equal((frame.peer as { id: string }).id, 'legacy-peer');
    assert.equal(frame.model, 'glm-5.2');
    const bundle = frame[MODEL_AUTHORITY_FIELD] as {authority: string};
    assert.equal(verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now()).canonicalModel, 'glm-5.2');
    const before = rig.containerSeen.filter(s => s.includes('inbound.message')).length;
    ready = false;
    const received: string[] = [];
    ws.on('message', data => received.push(data.toString()));
    ws.send(inboundFrame({ agentId: 'butler', model: 'glm-5.2', clientMessageId: 'identity-second', peer: {id: 'legacy-peer', kind: 'dm'} }));
    await waitFor(() => received.some(s => s.includes('UNRESOLVED_AGENT_MODEL')));
    assert.equal(rig.containerSeen.filter(s => s.includes('inbound.message')).length, before, 'warm explicit-model turn is freshly gated');
    ws.close();
  } finally { await stopRig(rig); }
});


test('OCV5-179 identity: slow readiness cannot be overtaken on the same raw peer, and cleanup prevents late forwarding', async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const resolver = (() => 'glm-5.2') as AgentModelResolver;
  resolver.isIdentityRegistered = (id) => id === 'butler' || id === 'personal-butler';
  resolver.authorizeExecution = async (requestedId) => {
    calls.push(requestedId);
    if (calls.length === 1) await slow;
    return {identity: {requestedId, executionAgentId: 'personal-butler', profile: identityProfile, status: 'registered-ready'}, model:'glm-5.2'};
  };
  const rig = await startRig({attest:'yes',loadAgentModelResolver:async()=>resolver});
  try {
    const ws = await openClient(rig.port);
    const peer = {id:'same-legacy-peer',kind:'dm'};
    ws.send(inboundFrame({agentId:'butler',clientMessageId:'slow-first',peer}));
    await waitFor(()=>calls.length===1);
    ws.send(inboundFrame({agentId:'personal-butler',clientMessageId:'fast-second',peer}));
    // A control frame remains responsive while execution readiness is pending.
    ws.send(JSON.stringify({type:'hello',peer}));
    await waitFor(()=>rig.containerSeen.some(s=>s.includes('hello')));
    assert.deepEqual(calls,['butler'], 'second same-peer readiness must not start ahead of first');
    assert.equal(rig.containerSeen.some(s=>s.includes('inbound.message')),false);
    const closed = new Promise<void>(resolve=>ws.once('close',()=>resolve()));
    ws.close();
    await closed;
    release();
    await slow;
    await new Promise(resolve=>setTimeout(resolve,75));
    assert.deepEqual(calls,['butler'], 'closed bridge must not start the queued readiness read');
    assert.equal(rig.containerSeen.some(s=>s.includes('inbound.message')),false,'late readiness must not execute after cleanup');
  } finally {release();await stopRig(rig);}
});


test("OCV5-511 exact replay snapshot commits before ACK and survives shutdown during delayed enrichment", async () => {
  let admitted: AdmitUserTurnInput | undefined;
  let releaseHistory!: (rows: unknown[]) => void;
  let historyStarted = false;
  const gate = new Promise<unknown[]>((resolve) => { releaseHistory = resolve; });
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const rig = await startRig({ attest: "yes", durableDispatch: true,
    pgPool: { query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params }); return { rows: [], rowCount: 1 };
    } },
    admitUserTurn: async (input) => { admitted = input; return fakeAdmittedDispatch(input); },
    loadMasterSessionMessages: async () => { historyStarted = true; return gate; },
  });
  try {
    const ws = await openClient(rig.port);
    const received = frameCollector(ws);
    ws.send(inboundFrame({ clientMessageId: "cm-511-shutdown", idempotencyKey: "web:cm-511-shutdown:0",
      peer: { id: "sess-511-shutdown", kind: "dm" }, model: "glm-5.2", serviceTier: "fast",
      contextTier: "1m", collabMode: "advisor", advisorModel: "gpt-6-astra", conversationMode: "plan" }));
    const ack = await received.next();
    assert.equal(ack.type, "outbound.ack");
    assert.ok(admitted?.message._admissionRestartRequest, "snapshot supplied to transactional admission before ACK");
    const snapshot = admitted.message._admissionRestartRequest as { version: number; wireBase64: string };
    assert.equal(snapshot.version, 1);
    const request = JSON.parse(Buffer.from(snapshot.wireBase64, "base64").toString("utf8"));
    assert.equal(request.serviceTier, "fast"); assert.equal(request.contextTier, "1m");
    assert.equal(request.collabMode, "advisor"); assert.equal(request.advisorModel, "gpt-6-astra");
    assert.equal(request.conversationMode, "plan");
    await waitFor(() => historyStarted);
    await rig.bridge.shutdown();
    await waitFor(() => queries.some(q => q.params[1] === "bridge-admission-handoff"));
    releaseHistory([]);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(rig.containerSeen.some(row => row.includes('"clientMessageId":"cm-511-shutdown"')), false);
  } finally { releaseHistory([]); await stopRig(rig); }
});


describe('OCV5-610 independent help sidecar', () => {
  for (const capable of [false, true, "v2"] as const) test(`help capability ${capable} keeps dispatch wire intact and strips browser-forged context`, { timeout: 15000 }, async () => {
    const scopes: Parameters<NonNullable<UserChatBridgeDeps['issueSystemHelpBootstrap']>>[0][] = []
    let original: TurnDispatchRow | undefined
    const rig = await startRig({ attest: 'yes', durableDispatch: true, verifyDispatchReceipt: true, systemHelp: capable,
      extraPgQuery: sql => sql.includes("AS user_epoch")
        ? { rows: [{ role: 'user', user_epoch: '7', session_epoch: '3', generation: 'test-runtime' }], rowCount: 1 }
        : null,
      issueSystemHelpBootstrap: scope => { scopes.push(scope); return { token: 'synthetic-server-help', expiresAt: Date.now() + 1000 } },
      admitUserTurn: async input => {
        const result = fakeAdmittedDispatch(input)
        if (result.kind !== 'admitted') throw new Error('fixture admission failed')
        result.dispatch.ownerId = 'synthetic-original-owner'
        result.dispatch.leaseEpoch = 7
        original = result.dispatch
        return result
      },
    })
    let client: WebSocket | undefined
    try {
      client = await openClient(rig.port)
      client.send(inboundFrame({ clientMessageId: 'cm-610-independent-help', peer: { id: 'sess-610-independent-help', kind: 'dm' }, [SYSTEM_HELP_BOOTSTRAP_FIELD]: 'synthetic-browser-forgery' }))
      await waitFor(() => rig.receiptCasCalls.length === 1)
      assert.deepEqual(rig.dispatchValidationErrors, [])
      const inbound = rig.containerSeen.map(raw => JSON.parse(raw)).find(frame => frame.type === 'inbound.message')
      assert.ok(inbound)
      assert.equal(inbound[SYSTEM_HELP_BOOTSTRAP_FIELD], capable ? 'synthetic-server-help' : undefined)
      assert.equal(JSON.stringify(inbound).includes('synthetic-browser-forgery'), false)
      assert.equal(scopes.length, capable ? 1 : 0)
      if (capable) {
        assert.equal(scopes[0]!.ownerId, original!.ownerId)
        assert.equal(scopes[0]!.dispatchLeaseEpoch, '7')
        assert.equal(scopes[0]!.attemptNo, original!.attemptNo)
        assert.equal(scopes[0]!.dispatchId, original!.dispatchId)
        assert.equal(scopes[0]!.sessionId, original!.sessionId)
        assert.equal(scopes[0]!.agentId, original!.agentId)
        if (capable === 'v2') {
          assert.deepEqual(scopes[0]!.admission, {
            source: 'interactive_main', execMode: 'interactive', actorRoleCap: 'user',
            allowedKinds: ['catalog', 'read', 'prepare', 'result', 'lookup-by-key'],
            userAuthzEpoch: '7', sessionAgentEpoch: '3', containerGeneration: 'test-runtime',
            orgScopeCap: null, orgGlobalEpoch: null, orgMembershipEpoch: null,
          })
        } else assert.equal(scopes[0]!.admission, undefined)
      }
    } finally { client?.close(); await stopRig(rig) }
  })
})

test('OCV5-610 binary JSON also strips forged help before reaching an old gateway', { timeout: 15000 }, async () => {
  const rig = await startRig({ attest: 'yes' })
  let client: WebSocket | undefined
  try {
    client = await openClient(rig.port)
    client.send(JSON.stringify({ type: 'ping', id: 'synthetic-help-binary', [SYSTEM_HELP_BOOTSTRAP_FIELD]: 'synthetic-forged-binary-help' }), { binary: true })
    await waitFor(() => rig.containerSeen.some(raw => raw.includes('synthetic-help-binary')))
    const frame = JSON.parse(rig.containerSeen.find(raw => raw.includes('synthetic-help-binary'))!)
    assert.equal(SYSTEM_HELP_BOOTSTRAP_FIELD in frame, false)
    assert.equal(frame.id, 'synthetic-help-binary')
  } finally { client?.close(); await stopRig(rig) }
})


test("RF-step3: attested tabs share the same executor through owner detach", async () => {
  const rig = await startRig({
    containerLinkEnabled: true,
    attest: "yes",
    durableDispatch: true,
    admitUserTurn: async () => { throw new Error("no turn expected"); },
  });
  try {
    const a = await openClient(rig.port);
    await waitFor(() => rig.bridge._testGetCronOriginExecutor(String(UID)) !== null);
    const executor = rig.bridge._testGetCronOriginExecutor(String(UID));
    const b = await openClient(rig.port);
    await waitFor(() => rig.bridge.containerLinkSnapshots!()[0]?.subscribers === 2);
    assert.equal(rig.bridge._testGetCronOriginExecutor(String(UID)), executor);
    const closed = new Promise<void>((resolve) => a.once("close", () => resolve()));
    a.close();
    await closed;
    await waitFor(() => rig.bridge.containerLinkSnapshots!()[0]?.subscribers === 1);
    assert.equal(rig.bridge._testGetCronOriginExecutor(String(UID)), executor);
    b.close();
  } finally { await stopRig(rig); }
});
describe('remote-pool lane authority', () => {
  const operationId = '00000000-0000-4000-8000-000000000123';
  const sessionKey = 'agent:main:webchat:dm:cc5-native-chat';
  test('a remote-pool model signs its chat lane, owns its context and suppresses auxiliary models', async () => {
    const calls: unknown[] = [];
    const rig = await startRig({ attest: 'yes', async cc5BackendSelector(input) {
      calls.push(input);
      return {kind:'cc5-interactive-v1', sessionKey: input.sessionKey, operationId};
    } });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({ model: 'claude-opus-5-5-remote', peer: {id:'cc5-native-chat',kind:'dm'},
        executionBackend: {kind:'cc5-interactive-v1',sessionKey:'forged',operationId:'forged'},
        sessionKey: 'forged' }));
      await waitFor(() => rig.containerSeen.some(s => s.includes(MODEL_AUTHORITY_FIELD)));
      const frame = firstInbound(rig.containerSeen);
      const bundle = frame[MODEL_AUTHORITY_FIELD] as {authority:string;lease:string};
      const payload = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
      const lease = verifyTurnLease(bundle.lease, rig.signer.publicKeyring(), Date.now());
      assert.deepEqual(payload.executionBackend, {kind:'cc5-interactive-v1',sessionKey,operationId});
      assert.equal((payload.executionDescriptor.capabilityProfile as {ccb?:{contextOwner?:string}}).ccb?.contextOwner,
        'box-native-v1');
      assert.deepEqual(payload.auxModels, []); assert.deepEqual(lease.auxModels, []);
      assert.doesNotThrow(() => assertLeaseMatchesAuthority(lease,payload));
      assert.deepEqual(calls, [{uid:UID,containerId:CONTAINER_ID,sessionKey,
        canonicalModel:'claude-opus-5-5-remote',engine:'ccb',placement:'remote_pool'}]);
      ws.close();
    } finally { await stopRig(rig); }
  });
  test('a local model never consults the lane selector, even with a forged backend in the frame', async () => {
    let calls = 0;
    const rig = await startRig({attest:'yes', cc5BackendSelector: async () => { calls++; return undefined; }});
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({model:'box-claude-sonnet-5', executionBackend:{kind:'cc5-interactive-v1',sessionKey,operationId}}));
      await waitFor(() => rig.containerSeen.some(s => s.includes(MODEL_AUTHORITY_FIELD)));
      const bundle = firstInbound(rig.containerSeen)[MODEL_AUTHORITY_FIELD] as {authority:string};
      const payload = verifyAuthority(bundle.authority,rig.signer.publicKeyring(),Date.now());
      assert.equal(payload.executionBackend,undefined); assert.ok((payload.auxModels ?? []).length>0);
      assert.equal(calls, 0);
      ws.close();
    } finally {await stopRig(rig);}
  });
  for (const [name, selector] of [
    ['an unready lane', async () => { throw new Error('node unreachable'); }],
    ['a missing lane', async () => undefined],
  ] as const) {
    test(`${name} rejects a remote-pool turn before any execution frame can fall back`, async () => {
      const rig = await startRig({attest:'yes', cc5BackendSelector: selector});
      try {
        const ws = await openClient(rig.port); const frames = frameCollector(ws);
        ws.send(inboundFrame({model:'claude-opus-5-5-remote',peer:{id:'cc5-native-chat',kind:'dm'}}));
        const error = await frames.next(); assert.equal(error.code,'REMOTE_NATIVE_UNAVAILABLE');
        assert.equal(rig.containerSeen.some(s => s.includes('inbound.message')),false);
        ws.close();
      } finally {await stopRig(rig);}
    });
  }
});

test('Codex remote signed dispatch bypasses local Codex account acquisition and keeps its engine',async()=>{
  let localRouteCalls=0;
  const rig=await startRig({attest:'yes',createCodexRoute:async()=>{localRouteCalls++;throw new Error('LOCAL_ROUTE_FORBIDDEN')},
    cc5BackendSelector:async input=>({kind:'codex-app-server-v1',version:1,operationId:'00000000-0000-4000-8000-000000000746',
      sessionKey:input.sessionKey,generation:'1',profileId:'default',authEpoch:'1'})});
  try {
    const ws=await openClient(rig.port);
    ws.send(inboundFrame({model:'gpt-6-luna-remote',peer:{id:'codex-native-chat',kind:'dm'}}));
    await waitFor(()=>rig.containerSeen.some(s=>s.includes(MODEL_AUTHORITY_FIELD)));
    const frame=firstInbound(rig.containerSeen),bundle=frame[MODEL_AUTHORITY_FIELD] as {authority:string};
    const payload=verifyAuthority(bundle.authority,rig.signer.publicKeyring(),Date.now());
    assert.equal(payload.engine,'codex');assert.equal(payload.executionBackend?.kind,'codex-app-server-v1');
    assert.equal(localRouteCalls,0);assert.equal(frame.__oc_codex_route,undefined);
    assert.deepEqual(payload.executionDescriptor.supportedEfforts,['low']);ws.close();
  } finally {await stopRig(rig);}
});

const CODEX_REMOTE_BACKEND = (sessionKey: string) => ({
  kind: 'codex-app-server-v1' as const, version: 1 as const,
  operationId: '00000000-0000-4000-8000-000000000746',
  sessionKey, generation: '1', profileId: 'default', authEpoch: '1',
});

describe('OCV5-746 chat turn model authority', () => {
  test('codex -remote first frame is consumable by the real gateway (requestId === signed billingRequestId)', async () => {
    const rig = await startRig({
      attest: 'yes',
      durableDispatch: true,
      cc5BackendSelector: async (input) => CODEX_REMOTE_BACKEND(input.sessionKey),
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
    });
    try {
      const ws = await openClient(rig.port);
      ws.send(inboundFrame({
        model: 'gpt-6-luna-remote',
        peer: { id: 'codex-remote-746', kind: 'dm' },
        clientMessageId: 'cm-746-codex',
        idempotencyKey: 'web:cm-746-codex:0',
      }));
      await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
      const frame = firstInbound(rig.containerSeen);
      const bundle = frame[MODEL_AUTHORITY_FIELD] as { authority: string; lease: string };
      const payload = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
      assert.equal(payload.engine, 'codex');
      assert.equal(payload.executionBackend?.kind, 'codex-app-server-v1');
      assert.match(String(frame.requestId), /^[0-9a-f]{32}$/);
      assert.equal(frame.requestId, payload.billingRequestId,
        'frame.requestId 必须与签名里的 billingRequestId 同源同值');
      assert.ok(rig.containerConsumer && rig.containerConn, 'durable attest must expose the real consumer');
      assert.doesNotThrow(
        () => rig.containerConsumer!.consume(frame, rig.containerConn!),
        '真实 gateway consume 不得以 billing_request_mismatch 拒掉首轮',
      );
      ws.close();
    } finally { await stopRig(rig); }
  });

  test('antigravity -remote (remote-driver-v4) first frame is consumable by the real gateway without MODEL_CONFIG_CHANGED_RETRY_TURN', async () => {
    let selectedInput: Record<string, unknown> | null = null;
    const rig = await startRig({
      attest: 'yes',
      durableDispatch: true,
      cc5BackendSelector: async (input) => {
        selectedInput = input as unknown as Record<string, unknown>;
        return {
          kind: 'remote-driver-v4' as const,
          version: 4 as const,
          sessionKey: input.sessionKey,
          operationId: '11111111-1111-4111-8111-111111111111',
          driverId: 'antigravity',
          engineId: 'antigravity',
          authorityEngine: 'antigravity' as const,
          driverVersion: '1.0.0',
          generation: '1',
          profileId: '22222222-2222-4222-8222-222222222222',
          authEpoch: 'epoch-agy-1',
        };
      },
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
    });
    try {
      const ws = await openClient(rig.port);
      const browserErrors: Array<Record<string, unknown>> = [];
      ws.on('message', (data) => {
        try {
          const f = JSON.parse(data.toString()) as Record<string, unknown>;
          if (f.type === 'error') browserErrors.push(f);
        } catch { /* ignore */ }
      });
      ws.send(inboundFrame({
        model: 'antigravity-gemini-4-carbon-remote',
        peer: { id: 'agy-remote-785', kind: 'dm' },
        clientMessageId: 'cm-785-agy',
        idempotencyKey: 'web:cm-785-agy:0',
      }));
      await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
      assert.equal(browserErrors.length, 0, `unexpected error frame: ${JSON.stringify(browserErrors)}`);
      const seenSelection = selectedInput as Record<string, unknown> | null;
      assert.equal(seenSelection?.engine, 'antigravity');
      assert.equal(seenSelection?.placement, 'remote_pool');
      const frame = firstInbound(rig.containerSeen);
      const bundle = frame[MODEL_AUTHORITY_FIELD] as { authority: string; lease: string };
      const payload = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now());
      assert.equal(payload.engine, 'antigravity');
      assert.equal(payload.executionBackend?.kind, 'remote-driver-v4');
      assert.match(String(frame.requestId), /^[0-9a-f]{32}$/);
      assert.equal(frame.requestId, payload.billingRequestId);
      assert.ok(rig.containerConsumer && rig.containerConn);
      assert.doesNotThrow(() => rig.containerConsumer!.consume(frame, rig.containerConn!));
      ws.close();
    } finally { await stopRig(rig); }
  });

  test('container authority rejection terminalizes the dispatch, releases the remote binding and shows a bound error card', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    let admittedRow: Extract<ReturnType<typeof fakeAdmittedDispatch>, { kind: 'admitted' }>['dispatch'] | null = null;
    let authorityBinding: Record<string, unknown> | null = null;
    // OCV5-746: 不再只断言"发过 SQL" —— 夹具要真的命中 CAS / journal abort / 绑定释放,
    // 否则即使一行都没改用例也会绿(独立审查指出的假绿)。
    let terminalCasHits = 0;
    let journalAbortParams: unknown[] | null = null;
    let terminalCasParams: unknown[] | null = null;
    let chatBindingParams: unknown[] | null = null;
    let bindingReleaseHits = 0;
    const reservationReleases: Array<{ userId: string; requestId: string }> = [];
    // R2-C1:终态 CAS 与 journal abort 必须落在同一事务且顺序固定(BEGIN→CAS→ABORT→COMMIT)。
    const txLog: string[] = [];
    const clientQueries: Array<{ sql: string; params: unknown[] }> = [];
    let dispatchStatus: 'admitted' | 'terminal' = 'admitted';
    let journalStatus: 'inflight' | 'aborted' = 'inflight';
    const remoteBinding = {
      operation_id: '00000000-0000-4000-8000-000000000746', generation: '1',
      state: 'running', engine: 'codex', remote_start_attempted: false,
    };
    const terminalRowOf = () => {
      const d = admittedRow!;
      return {
        trace_id: d.traceId, dispatch_id: d.dispatchId, user_id: d.userId.toString(),
        session_id: d.sessionId, client_message_id: d.clientMessageId, agent_id: d.agentId,
        model: d.model, request_hash: d.requestHash, billing_request_id: d.billingRequestId,
        attempt_no: d.attemptNo, status: 'terminal', outcome: 'executed_error',
        failure_code: 'model_authority_rejected', conflict_reason: null, resolution: null,
        resolved_at: null, client_notified: false, owner_id: d.ownerId,
        lease_epoch: String(d.leaseEpoch), lease_until: null,
        anchor_seq: d.anchorSeq === null ? null : d.anchorSeq.toString(),
        admitted_at: d.admittedAt, accepted_at: null, terminal_at: new Date(),
        last_attempt_at: new Date(), visible_head: null, visible_at: null,
        producer_fenced_at: null, shutdown_ctx: null,
        agent_container_id: null, runtime_kind: null,
      };
    };
    // 受理需要 authority→dispatch 事务绑定;这里给出最小可核对的 client 桩。
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (/remote_agent_bindings/.test(sql) && /operation_id::text/.test(sql)) {
          chatBindingParams = params;
          // uid + session_key 精确匹配:传错命名空间(如浏览器 peer id)就必须查不到行。
          const hit = params.every((p) => p !== undefined) &&
            String(params[0]) === String(UID) && String(params[1]) === laneSessionKey;
          return {
            rows: hit ? [{ operation_id: remoteBinding.operation_id, generation: remoteBinding.generation }] : [],
            rowCount: hit ? 1 : 0,
          };
        }
        if (/SELECT \* FROM remote_agent_bindings/.test(sql)) {
          // 按 operation_id/generation 精确匹配(R2-W1:不再恒返回一条绑定)。
          const hit = params[0] === remoteBinding.operation_id &&
            String(params[1]) === remoteBinding.generation;
          return { rows: hit ? [{ ...remoteBinding }] : [], rowCount: hit ? 1 : 0 };
        }
        if (/UPDATE remote_agent_bindings/.test(sql)) {
          if (remoteBinding.state === 'released') return { rows: [], rowCount: 0 };
          remoteBinding.state = 'released';
          bindingReleaseHits++;
          return { rows: [], rowCount: 1 };
        }
        // R2-C1:终态 CAS / journal 补偿只允许在事务 client 上发生;pool 层遇到即 0 行,
        // 让「退回非事务实现」的回归直接失败,而不是被夹具兜住。
        return { rows: [], rowCount: 0 };
      },
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          clientQueries.push({ sql, params });
          if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) {
            txLog.push(sql);
            return { rows: [] };
          }
          // R2-C1:终态 CAS 与 journal abort 走同一事务 client,夹具按真实状态机 CAS。
          if (/UPDATE turn_dispatches/.test(sql) && /status = 'terminal'/.test(sql)) {
            if (dispatchStatus !== 'admitted') return { rows: [], rowCount: 0 };
            dispatchStatus = 'terminal';
            terminalCasHits++;
            terminalCasParams = params;
            txLog.push('CAS');
            return { rows: [terminalRowOf()], rowCount: 1 };
          }
          if (/UPDATE request_finalize_journal/.test(sql)) {
            if (journalStatus !== 'inflight') return { rows: [], rowCount: 0 };
            journalStatus = 'aborted';
            journalAbortParams = params;
            txLog.push('ABORT');
            return { rows: [{ user_id: String(admittedRow!.userId), request_id: 'req-746' }], rowCount: 1 };
          }
          if (/FROM turn_dispatches/.test(sql) && /FOR UPDATE/.test(sql)) {
            const d = admittedRow!;
            return {
              rows: [{
                user_id: d.userId.toString(), session_id: d.sessionId, model: d.model,
                attempt_no: d.attemptNo, status: d.status, owner_id: d.ownerId,
                lease_epoch: String(d.leaseEpoch), lease_until: d.leaseUntil,
              }],
            };
          }
          if (/INSERT INTO authority_turn_dispatches/.test(sql)) {
            authorityBinding = {
              authority_turn_id: String(params[0]), user_id: String(params[1]),
              dispatch_model: params[2], canonical_model: String(params[3]),
              session_id: String(params[4]), dispatch_id: String(params[5]),
              attempt_no: Number(params[6]),
            };
            return { rows: [] };
          }
          if (/FROM authority_turn_dispatches/.test(sql)) {
            return { rows: authorityBinding ? [authorityBinding] : [] };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
    };
    let dispatchId: string | null = null;
    let billingRequestId: string | null = null;
    let laneSessionKey: string | null = null;
    const rig = await startRig({
      attest: 'yes',
      durableDispatch: true,
      // 保持受理记录在 bridge map 里,直到我们注入拒帧(不让 mock 容器先回 receipt)。
      holdDispatchReceipt: true,
      pgPool,
      // OCV5-746: journal 被永久 waiver 后,对应 preCheck 预留必须一并释放(否则额度占死)。
      preCheckRedis: {
        releaseReservation: async (ref: { userId: string; requestId: string }) => {
          reservationReleases.push(ref);
          return true;
        },
      },
      cc5BackendSelector: async (input) => {
        laneSessionKey = input.sessionKey;
        return CODEX_REMOTE_BACKEND(input.sessionKey);
      },
      admitUserTurn: async (input) => {
        dispatchId = input.dispatchId;
        billingRequestId = input.billingRequestId;
        const admitted = fakeAdmittedDispatch(input);
        if (admitted.kind !== 'admitted') throw new Error('fixture must admit the turn');
        admittedRow = admitted.dispatch;
        return admitted;
      },
    });
    try {
      const ws = await openClient(rig.port);
      const frames = frameCollector(ws);
      ws.send(inboundFrame({
        model: 'gpt-6-luna-remote',
        peer: { id: 'codex-remote-746', kind: 'dm' },
        clientMessageId: 'cm-746-codex',
        idempotencyKey: 'web:cm-746-codex:0',
      }));
      await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
      const forwarded = firstInbound(rig.containerSeen);
      assert.equal(forwarded.requestId, billingRequestId);

      const container = [...rig.containerWss.clients][0];
      assert.ok(container, 'container socket must be connected');
      container.send(JSON.stringify({
        type: 'error',
        code: 'MODEL_AUTHORITY_REJECTED',
        error: 'model authority rejected',
        message: 'model authority rejected',
        peer: { id: 'codex-remote-746', kind: 'dm' },
        clientMessageId: 'cm-746-codex',
        model: 'gpt-6-luna-remote',
      }));

      // 1) dispatch 真的进入终态(executed_error)+ client_notified=false + epoch fence;
      //    夹具按 epoch/status 真 CAS,只有 admitted 才命中。
      await waitFor(() => terminalCasHits === 1);
      assert.equal(terminalCasParams![0], dispatchId);
      assert.equal(terminalCasParams![1], 'executed_error');
      assert.equal(terminalCasParams![2], 'model_authority_rejected');
      assert.equal(terminalCasParams![3], false);
      assert.equal(terminalCasParams![6], '1', '必须带受理时的 lease epoch 作为 CAS fence');
      // 2) trajectory: BEGIN → CAS → ABORT → COMMIT 必须在**同一事务**里完成,
      //    reconciler ③ 无法插进 CAS 与 journal 补偿之间(R2-C1)。
      await waitFor(() => txLog.includes('ABORT'));
      // 末段事务 = 拒帧收敛(前面还有受理时 authority→dispatch 的那个事务)。
      assert.deepEqual(txLog.slice(-4), ['BEGIN', 'CAS', 'ABORT', 'COMMIT']);
      // 本地 Codex 的 pre-forward inflight journal 按 never-executed waiver abort,
      // 且内嵌 no-usage 守卫(有账就不动 → 财务绝不静默免单)。
      await waitFor(() => journalAbortParams !== null);
      const abortQuery = clientQueries.find((q) => /UPDATE request_finalize_journal/.test(q.sql))!;
      assert.equal(journalAbortParams![0], dispatchId);
      assert.match(abortQuery.sql, /state='inflight'/);
      assert.match(abortQuery.sql, /NOT EXISTS \(SELECT 1 FROM usage_records/);
      // 2b) 被 abort 的 pre-forward journal 对应预留额度真的被释放,且用户身份来自 journal 行。
      await waitFor(() => reservationReleases.length === 1);
      assert.deepEqual(reservationReleases[0], { userId: String(UID), requestId: 'req-746' });
      // 3) 远端绑定释放用的是受理时的**引擎 sessionKey**,不是浏览器 peer id;
      //    并且真的走到了 proof-only 的 released CAS。
      await waitFor(() => bindingReleaseHits === 1);
      assert.equal(laneSessionKey, 'agent:main:webchat:dm:codex-remote-746');
      assert.deepEqual(chatBindingParams, [UID, laneSessionKey]);
      // 最终状态,不只是调用计数:dispatch 终态、journal 永久 waiver、绑定 released。
      assert.equal(dispatchStatus, 'terminal');
      assert.equal(journalStatus, 'aborted');
      assert.equal(remoteBinding.state, 'released');
      // 3) 浏览器收到能绑定到本轮的明确错误卡(peer + clientMessageId)。
      let errFrame: Record<string, unknown> | null = null;
      for (let i = 0; i < 30 && errFrame === null; i++) {
        const f = await Promise.race([
          frames.next(),
          new Promise<Record<string, unknown>>((r) => setTimeout(() => r({ type: '__timeout' }), 200)),
        ]);
        if (f.type === 'error' && f.code === 'MODEL_AUTHORITY_REJECTED') errFrame = f;
        else if (f.type === '__timeout') break;
      }
      assert.ok(errFrame, '用户必须收到 MODEL_AUTHORITY_REJECTED 错误卡');
      assert.deepEqual(errFrame.peer, { id: 'codex-remote-746', kind: 'dm' });
      assert.equal(errFrame.clientMessageId, 'cm-746-codex');
      ws.close();
    } finally { await stopRig(rig); }
  });

  type RejectProbe = {
    terminalCasHits: number;
    journalAbortHits: number;
    bindingReleaseHits: number;
    bindingState: string;
    browserErrorFrames: Array<Record<string, unknown>>;
  };
  // 同一受理夹具:终态 CAS 恒 0 行(未命中),只观察拒帧会不会触发副作用。
  const runRejectionProbe = async (rejectFrame: Record<string, unknown>): Promise<RejectProbe> => {
    let admittedRow: Extract<ReturnType<typeof fakeAdmittedDispatch>, { kind: 'admitted' }>['dispatch'] | null = null;
    let authorityBinding: Record<string, unknown> | null = null;
    let terminalCasHits = 0;
    let journalAbortHits = 0;
    let bindingReleaseHits = 0;
    let laneSessionKey: string | null = null;
    const remoteBinding = {
      operation_id: '00000000-0000-4000-8000-000000000747', generation: '1',
      state: 'running', engine: 'codex', remote_start_attempted: false,
    };
    const pgPool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (/remote_agent_bindings/.test(sql) && /operation_id::text/.test(sql)) {
          const hit = String(params[1]) === laneSessionKey;
          return {
            rows: hit ? [{ operation_id: remoteBinding.operation_id, generation: remoteBinding.generation }] : [],
            rowCount: hit ? 1 : 0,
          };
        }
        if (/SELECT \* FROM remote_agent_bindings/.test(sql)) {
          const hit = params[0] === remoteBinding.operation_id &&
            String(params[1]) === remoteBinding.generation;
          return { rows: hit ? [{ ...remoteBinding }] : [], rowCount: hit ? 1 : 0 };
        }
        if (/UPDATE remote_agent_bindings/.test(sql)) {
          remoteBinding.state = 'released';
          bindingReleaseHits++;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
          if (/UPDATE turn_dispatches/.test(sql) && /status = 'terminal'/.test(sql)) {
            terminalCasHits++;
            return { rows: [], rowCount: 0 };
          }
          if (/UPDATE request_finalize_journal/.test(sql)) {
            journalAbortHits++;
            return { rows: [], rowCount: 0 };
          }
          if (/FROM turn_dispatches/.test(sql) && /FOR UPDATE/.test(sql)) {
            const d = admittedRow!;
            return {
              rows: [{
                user_id: d.userId.toString(), session_id: d.sessionId, model: d.model,
                attempt_no: d.attemptNo, status: d.status, owner_id: d.ownerId,
                lease_epoch: String(d.leaseEpoch), lease_until: d.leaseUntil,
              }],
            };
          }
          if (/INSERT INTO authority_turn_dispatches/.test(sql)) {
            authorityBinding = {
              authority_turn_id: String(params[0]), user_id: String(params[1]),
              dispatch_model: params[2], canonical_model: String(params[3]),
              session_id: String(params[4]), dispatch_id: String(params[5]),
              attempt_no: Number(params[6]),
            };
            return { rows: [] };
          }
          if (/FROM authority_turn_dispatches/.test(sql)) {
            return { rows: authorityBinding ? [authorityBinding] : [] };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
    };
    const rig = await startRig({
      attest: 'yes',
      durableDispatch: true,
      holdDispatchReceipt: true,
      pgPool,
      cc5BackendSelector: async (input) => {
        laneSessionKey = input.sessionKey;
        return CODEX_REMOTE_BACKEND(input.sessionKey);
      },
      admitUserTurn: async (input) => {
        const admitted = fakeAdmittedDispatch(input);
        if (admitted.kind !== 'admitted') throw new Error('fixture must admit the turn');
        admittedRow = admitted.dispatch;
        return admitted;
      },
    });
    try {
      const ws = await openClient(rig.port);
      const browserErrorFrames: Array<Record<string, unknown>> = [];
      ws.on('message', (data) => {
        try {
          const f = JSON.parse(data.toString()) as Record<string, unknown>;
          if (f.type === 'error' && f.code === 'MODEL_AUTHORITY_REJECTED') browserErrorFrames.push(f);
        } catch { /* non-JSON */ }
      });
      ws.send(inboundFrame({
        model: 'gpt-6-luna-remote',
        peer: { id: 'codex-remote-747', kind: 'dm' },
        clientMessageId: 'cm-747-codex',
        idempotencyKey: 'web:cm-747-codex:0',
      }));
      await waitFor(() => rig.containerSeen.some((s) => s.includes(MODEL_AUTHORITY_FIELD)));
      const container = [...rig.containerWss.clients][0];
      assert.ok(container, 'container socket must be connected');
      container.send(JSON.stringify({
        type: 'error',
        code: 'MODEL_AUTHORITY_REJECTED',
        error: 'model authority rejected',
        message: 'model authority rejected',
        model: 'gpt-6-luna-remote',
        ...rejectFrame,
      }));
      // 给错误路径充足时间真的跑到(若错误地释放/终态,这里必然能观察到)。
      await new Promise((r) => setTimeout(r, 400));
      ws.close();
      return {
        terminalCasHits, journalAbortHits, bindingReleaseHits,
        bindingState: remoteBinding.state, browserErrorFrames,
      };
    } finally { await stopRig(rig); }
  };

  const unverifiedRejections: Array<[string, Record<string, unknown>]> = [
    ['mismatched peer', { peer: { id: 'someone-else', kind: 'dm' }, clientMessageId: 'cm-747-codex' }],
    ['missing peer', { clientMessageId: 'cm-747-codex' }],
    ['null peer', { peer: null, clientMessageId: 'cm-747-codex' }],
    ['empty peer id', { peer: { id: '', kind: 'dm' }, clientMessageId: 'cm-747-codex' }],
    ['missing clientMessageId', { peer: { id: 'codex-remote-747', kind: 'dm' } }],
  ];
  for (const [label, fields] of unverifiedRejections) {
    test(`rejection with ${label} has zero side effects and shows no error card`, async () => {
      // audit R1-C1/W1:身份字段缺失或不匹配一律 fail-closed —— 不终态、不免单、不释放绑定、不发卡。
      const probe = await runRejectionProbe(fields);
      assert.equal(probe.terminalCasHits, 0, `${label}: 不得终态 dispatch`);
      assert.equal(probe.journalAbortHits, 0, `${label}: 不得免单 journal`);
      assert.equal(probe.bindingReleaseHits, 0, `${label}: 不得释放远端绑定`);
      assert.equal(probe.bindingState, 'running');
      assert.equal(probe.browserErrorFrames.length, 0, `${label}: 不得给用户发终止错误卡`);
    });
  }

  test('verified rejection whose terminal CAS misses does not release the remote lane', async () => {
    // audit R1-W2:身份对上但 CAS 未命中(别的路径已接管) → 不得撤销 lane。
    const probe = await runRejectionProbe({
      peer: { id: 'codex-remote-747', kind: 'dm' },
      clientMessageId: 'cm-747-codex',
    });
    assert.equal(probe.terminalCasHits, 1, '身份合法的拒帧必须尝试终态 CAS');
    assert.equal(probe.journalAbortHits, 0, 'CAS 未命中不得免单');
    assert.equal(probe.bindingReleaseHits, 0, 'CAS 未命中不得释放远端绑定');
    assert.equal(probe.bindingState, 'running');
    assert.equal(probe.browserErrorFrames.length, 1, '身份合法的拒帧仍要给用户可绑定错误卡');
  });
});

describe("OCV5-821: offline keepAlive and detached ContainerLink cron_origin delivery", () => {
  test("rebuilt keepAlive recoveryOnly link delivers lsc-* callback when no browser is connected", { timeout: 15_000 }, async () => {
    const admissions: AdmitUserTurnInput[] = [];
    let carrierReturned = false;
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      containerLinkEnabled: true,
      containerLinkRecoveryEnabled: true,
      verifyDispatchReceipt: true,
      extraPgQuery: (sql) => {
        if (/SELECT model_id FROM client_sessions/.test(sql)) {
          return { rows: [{ model_id: "glm-5.2" }], rowCount: 1 };
        }
        if (/SELECT DISTINCT d\.user_id, d\.agent_container_id::int AS container_id/.test(sql)) {
          if (carrierReturned) return { rows: [], rowCount: 0 };
          carrierReturned = true;
          return { rows: [{ user_id: String(UID), container_id: CONTAINER_ID }], rowCount: 1 };
        }
        if (/SELECT d\.session_id,d\.client_message_id,d\.agent_id,d\.dispatch_id,d\.attempt_no,d\.lease_epoch/.test(sql)) {
          return {
            rows: [{
              session_id: "sess-821-existing",
              client_message_id: "existing-open",
              agent_id: "main",
              dispatch_id: "11111111-1111-4111-8111-111111111111",
              attempt_no: 1,
              lease_epoch: "1",
            }],
            rowCount: 1,
          };
        }
        if (/FROM client_session_live_frames|AS after_seq/.test(sql)) {
          return { rows: [{ after_seq: null, active_message_ids: [] }], rowCount: 1 };
        }
        if (/FROM turn_recovery_jobs/.test(sql)) {
          return { rows: [], rowCount: 0 };
        }
        if (/FROM turn_dispatches/.test(sql) && /WHERE user_id = \$1 AND session_id = \$2 AND client_message_id = \$3/.test(sql)) {
          return { rows: [], rowCount: 0 };
        }
        return null;
      },
      admitUserTurn: async (input) => {
        admissions.push(input);
        return fakeAdmittedDispatch(input);
      },
    });
    try {
      // Rebuild a background ContainerLink (recoveryOnly=true, userDetached=true, subscribers=0)
      await rig.bridge.rebuildContainerLinks!();
      await waitFor(() =>
        rig.bridge.containerLinkSnapshots!().some((s) => s.uid === String(UID) && s.subscribers === 0) &&
        rig.bridge._testGetCronOriginExecutor(String(UID)) !== null,
      );

      const res = await rig.bridge.injectCronOriginTurn({
        uid: BigInt(UID),
        sessionId: "sess-821-offline",
        clientMessageId: "lsc-821-offline-keepalive",
        agentId: "main",
        text: "发布列车已上线",
      });

      assert.equal(res.kind, "injected", "offline rebuilt container-link must deliver cron_origin instead of returning no_transport after admit");
      assert.equal(admissions.length, 1);
      const sentFrame = rig.containerSeen
        .map((raw) => JSON.parse(raw) as Record<string, unknown>)
        .find((f) => f.type === "inbound.message" && f.clientMessageId === "lsc-821-offline-keepalive");
      assert.ok(sentFrame, "container must physically receive the lsc-* inbound.message frame");
    } finally {
      await stopRig(rig);
    }
  });

  test("last browser tab detaching while a dispatch is open still delivers lsc-* callback without orphaned admit", { timeout: 15_000 }, async () => {
    const admissions: AdmitUserTurnInput[] = [];
    const admittedByKey = new Map<string, TurnDispatchRow>();
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      containerLinkEnabled: true,
      verifyDispatchReceipt: true,
      extraPgQuery: (sql, params) => {
        if (/SELECT model_id FROM client_sessions/.test(sql)) {
          return { rows: [{ model_id: "glm-5.2" }], rowCount: 1 };
        }
        if (/FROM client_session_live_frames|AS after_seq/.test(sql)) {
          return { rows: [{ after_seq: null, active_message_ids: [] }], rowCount: 1 };
        }
        if (/FROM turn_recovery_jobs/.test(sql)) {
          return { rows: [], rowCount: 0 };
        }
        if (/container_link_heartbeat|UPDATE turn_dispatches SET lease_until/.test(sql)) {
          return { rows: [], rowCount: 1 };
        }
        if (/FROM turn_dispatches/.test(sql) && /WHERE user_id = \$1 AND session_id = \$2 AND client_message_id = \$3/.test(sql)) {
          const d = admittedByKey.get(`${String(params[1])}:${String(params[2])}`);
          if (!d) return { rows: [], rowCount: 0 };
          return {
            rows: [{
              dispatch_id: d.dispatchId,
              user_id: d.userId.toString(),
              session_id: d.sessionId,
              client_message_id: d.clientMessageId,
              agent_id: d.agentId,
              model: d.model,
              request_hash: d.requestHash,
              billing_request_id: d.billingRequestId,
              attempt_no: d.attemptNo,
              status: d.status,
              outcome: d.outcome,
              failure_code: d.failureCode,
              conflict_reason: d.conflictReason,
              resolution: d.resolution,
              resolved_at: d.resolvedAt,
              client_notified: d.clientNotified,
              owner_id: d.ownerId,
              lease_epoch: String(d.leaseEpoch),
              lease_until: d.leaseUntil,
              anchor_seq: d.anchorSeq !== null ? d.anchorSeq.toString() : null,
              admitted_at: d.admittedAt,
              accepted_at: d.acceptedAt,
              terminal_at: d.terminalAt,
              last_attempt_at: d.lastAttemptAt,
              visible_head: d.visibleHead,
              visible_at: d.visibleAt,
              producer_fenced_at: d.producerFencedAt,
              shutdown_ctx: d.shutdownCtx,
              agent_container_id: CONTAINER_ID,
              runtime_kind: "docker",
              trace_id: d.traceId,
            }],
            rowCount: 1,
          };
        }
        return null;
      },
      admitUserTurn: async (input) => {
        admissions.push(input);
        const res = fakeAdmittedDispatch(input);
        if (res.kind === "admitted") {
          admittedByKey.set(`${input.sessionId}:${input.clientMessageId}`, res.dispatch);
        }
        return res;
      },
    });
    let ws: WebSocket | undefined;
    try {
      ws = await openClient(rig.port);
      await waitFor(() => rig.bridge._testGetCronOriginExecutor(String(UID)) !== null);
      // Send a normal browser turn and have the container emit a non-final stream frame so hasOpenDispatches stays true.
      ws.send(inboundFrame({
        model: "glm-5.2",
        peer: { id: "sess-821-open", kind: "dm" },
        clientMessageId: "cm-821-open-turn",
        idempotencyKey: "web:cm-821-open-turn:0",
      }));
      await waitFor(() => rig.containerSeen.some((raw) => raw.includes("cm-821-open-turn")));
      const container = [...rig.containerWss.clients][0];
      assert.ok(container);
      container.send(JSON.stringify({
        type: "outbound.message",
        peer: { id: "sess-821-open", kind: "dm" },
        clientMessageId: "cm-821-open-turn",
        isFinal: false,
        blocks: [{ kind: "text", text: "still running" }],
      }));
      await new Promise((r) => setTimeout(r, 30));
      // Close the last browser tab (triggers detachUserSide -> userDetached=true, subscribers=0, link stays alive).
      ws.close();
      await waitFor(() =>
        rig.bridge.containerLinkSnapshots!().some((s) => s.uid === String(UID) && s.subscribers === 0),
      );

      const res = await rig.bridge.injectCronOriginTurn({
        uid: BigInt(UID),
        sessionId: "sess-821-cb",
        clientMessageId: "lsc-821-detached-open",
        agentId: "main",
        text: "发布列车已上线(离线回调)",
      });
      assert.equal(res.kind, "injected", "detached link with open dispatch must deliver cron_origin");
      await waitFor(() => rig.containerSeen.some((raw) => raw.includes("lsc-821-detached-open")));
      const sentFrame = rig.containerSeen
        .map((raw) => JSON.parse(raw) as Record<string, unknown>)
        .find((f) => f.type === "inbound.message" && f.clientMessageId === "lsc-821-detached-open");
      assert.ok(sentFrame, "container must physically receive lsc-821-detached-open");
    } finally {
      ws?.terminate();
      await stopRig(rig);
    }
  });

  test("closed browser with no open dispatch or keepAlive returns no_transport before calling admitUserTurn", { timeout: 15_000 }, async () => {
    const admissions: AdmitUserTurnInput[] = [];
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      containerLinkEnabled: true,
      admitUserTurn: async (input) => {
        admissions.push(input);
        return fakeAdmittedDispatch(input);
      },
    });
    let ws: WebSocket | undefined;
    try {
      ws = await openClient(rig.port);
      await waitFor(() => rig.bridge._testGetCronOriginExecutor(String(UID)) !== null);
      ws.close();
      await waitFor(() => rig.bridge.containerLinkSnapshots!().length === 0);

      const res = await rig.bridge.injectCronOriginTurn({
        uid: BigInt(UID),
        sessionId: "sess-821-idle",
        clientMessageId: "lsc-821-no-link",
        agentId: "main",
        text: "should not admit without transport",
      });
      assert.deepEqual(res, { kind: "no_transport" });
      assert.equal(admissions.length, 0, "must never leave an orphaned admitted row when no transport is available");
    } finally {
      ws?.terminate();
      await stopRig(rig);
    }
  });

  test("rebuilt link loads bundleRev authz context for model-less cron_origin and fails closed when authz load fails", { timeout: 15_000 }, async () => {
    const seenBundleRevs: Array<string | undefined> = [];
    const buildQuery = (carrierFlag: { done: boolean }) => (sql: string) => {
      if (/SELECT model_id FROM client_sessions/.test(sql)) {
        return { rows: [{ model_id: null }], rowCount: 1 };
      }
      if (/SELECT DISTINCT d\.user_id, d\.agent_container_id::int AS container_id/.test(sql)) {
        if (carrierFlag.done) return { rows: [], rowCount: 0 };
        carrierFlag.done = true;
        return { rows: [{ user_id: String(UID), container_id: CONTAINER_ID }], rowCount: 1 };
      }
      if (/SELECT d\.session_id,d\.client_message_id,d\.agent_id,d\.dispatch_id,d\.attempt_no,d\.lease_epoch/.test(sql)) {
        return {
          rows: [{
            session_id: "sess-821-existing",
            client_message_id: "existing-open",
            agent_id: "main",
            dispatch_id: "11111111-1111-4111-8111-111111111111",
            attempt_no: 1,
            lease_epoch: "1",
          }],
          rowCount: 1,
        };
      }
      if (/FROM client_session_live_frames|AS after_seq/.test(sql)) {
        return { rows: [{ after_seq: null, active_message_ids: [] }], rowCount: 1 };
      }
      if (/FROM turn_recovery_jobs/.test(sql)) return { rows: [], rowCount: 0 };
      if (/FROM turn_dispatches/.test(sql) && /WHERE user_id = \$1 AND session_id = \$2 AND client_message_id = \$3/.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      return null;
    };

    // Part A: authz loads with exact container bundleRev -> model-less main callback resolves glm-5.2 and injects.
    const flagA = { done: false };
    const rigA = await startRig({
      attest: "yes",
      durableDispatch: true,
      containerLinkEnabled: true,
      containerLinkRecoveryEnabled: true,
      endpointBundleRev: "a1b2c3d4e5f6",
      verifyDispatchReceipt: true,
      loadAllowedModelChecker: async () => (modelId) => modelId === "glm-5.2",
      loadAgentModelResolver: async (_uid, opts) => {
        seenBundleRevs.push(opts?.bundleRev);
        const fn = ((agentId: string) => (agentId === "main" ? "glm-5.2" : null)) as Awaited<ReturnType<NonNullable<UserChatBridgeDeps["loadAgentModelResolver"]>>>;
        return fn;
      },
      extraPgQuery: buildQuery(flagA),
      admitUserTurn: async (input) => fakeAdmittedDispatch(input),
    });
    try {
      await rigA.bridge.rebuildContainerLinks!();
      await waitFor(() =>
        rigA.bridge.containerLinkSnapshots!().some((s) => s.uid === String(UID) && s.subscribers === 0) &&
        rigA.bridge._testGetCronOriginExecutor(String(UID)) !== null,
      );
      const resA = await rigA.bridge.injectCronOriginTurn({
        uid: BigInt(UID),
        sessionId: "sess-821-nomodel",
        clientMessageId: "lsc-821-authz-ok",
        agentId: "main",
        text: "no saved session model",
      });
      assert.equal(resA.kind, "injected");
      assert.deepEqual(seenBundleRevs, ["a1b2c3d4e5f6"], "rebuilt bridge must load resolver with exact container bundleRev");
    } finally {
      await stopRig(rigA);
    }

    // Part B: authz load throws -> link still rebuilds for recovery, but origin fails closed without admitting.
    const admissionsB: AdmitUserTurnInput[] = [];
    const flagB = { done: false };
    const rigB = await startRig({
      attest: "yes",
      durableDispatch: true,
      containerLinkEnabled: true,
      containerLinkRecoveryEnabled: true,
      loadAgentModelResolver: async () => { throw new Error("seed bundle missing"); },
      extraPgQuery: buildQuery(flagB),
      admitUserTurn: async (input) => {
        admissionsB.push(input);
        return fakeAdmittedDispatch(input);
      },
    });
    try {
      await rigB.bridge.rebuildContainerLinks!();
      await waitFor(() =>
        rigB.bridge.containerLinkSnapshots!().some((s) => s.uid === String(UID) && s.subscribers === 0),
      );
      const resB = await rigB.bridge.injectCronOriginTurn({
        uid: BigInt(UID),
        sessionId: "sess-821-failclosed",
        clientMessageId: "lsc-821-authz-fail",
        agentId: "main",
        text: "must fail closed",
      });
      assert.deepEqual(resB, { kind: "no_transport" });
      assert.equal(admissionsB.length, 0, "authz-unready rebuilt link must not admit cron_origin");
    } finally {
      await stopRig(rigB);
    }
  });

  test("cron_origin fresh identity rejection does not tear down shared ContainerLink or kill sibling in-flight stream", { timeout: 15_000 }, async () => {
    const persistedFinalFrames: Array<{ sessionId: string; clientMessageId: string; frameSeq: number }> = [];
    const admittedByKey = new Map<string, TurnDispatchRow>();
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      containerLinkEnabled: true,
      verifyDispatchReceipt: true,
      persistOutboundFrame: async (row) => {
        const parsed = JSON.parse(row.payload) as { isFinal?: boolean };
        if (parsed.isFinal === true) {
          persistedFinalFrames.push({ sessionId: row.sessionId, clientMessageId: row.clientMessageId ?? "", frameSeq: row.frameSeq });
        }
      },
      loadAgentModelResolver: async () => {
        const fn = ((agentId: string) => (agentId === "main" ? "glm-5.2" : null)) as Awaited<ReturnType<NonNullable<UserChatBridgeDeps["loadAgentModelResolver"]>>>;
        fn.isIdentityRegistered = (agentId: string) => agentId === "broken-agent";
        fn.authorizeExecution = async (agentId: string) => {
          if (agentId === "broken-agent") throw new Error("identity not ready");
          return { identity: { requestedId: agentId, executionAgentId: agentId, status: "no-registration" as const }, model: "glm-5.2" };
        };
        return fn;
      },
      extraPgQuery: (sql, params) => {
        if (/SELECT model_id FROM client_sessions/.test(sql)) return { rows: [{ model_id: "glm-5.2" }], rowCount: 1 };
        if (/FROM client_session_live_frames|AS after_seq/.test(sql)) return { rows: [{ after_seq: null, active_message_ids: [] }], rowCount: 1 };
        if (/FROM turn_recovery_jobs/.test(sql)) return { rows: [], rowCount: 0 };
        if (/container_link_heartbeat|UPDATE turn_dispatches SET lease_until|SET status = 'terminal'/.test(sql)) return { rows: [], rowCount: 1 };
        if (/FROM turn_dispatches/.test(sql) && /WHERE user_id = \$1 AND session_id = \$2 AND client_message_id = \$3/.test(sql)) {
          const d = admittedByKey.get(`${String(params[1])}:${String(params[2])}`);
          if (!d) return { rows: [], rowCount: 0 };
          return {
            rows: [{
              dispatch_id: d.dispatchId, user_id: d.userId.toString(), session_id: d.sessionId,
              client_message_id: d.clientMessageId, agent_id: d.agentId, model: d.model,
              request_hash: d.requestHash, billing_request_id: d.billingRequestId, attempt_no: d.attemptNo,
              status: d.status, outcome: d.outcome, failure_code: d.failureCode,
              conflict_reason: d.conflictReason, resolution: d.resolution, resolved_at: d.resolvedAt,
              client_notified: d.clientNotified, owner_id: d.ownerId, lease_epoch: String(d.leaseEpoch),
              lease_until: d.leaseUntil, anchor_seq: d.anchorSeq !== null ? d.anchorSeq.toString() : null,
              admitted_at: d.admittedAt, accepted_at: d.acceptedAt, terminal_at: d.terminalAt,
              last_attempt_at: d.lastAttemptAt, visible_head: d.visibleHead, visible_at: d.visibleAt,
              producer_fenced_at: d.producerFencedAt, shutdown_ctx: d.shutdownCtx,
              agent_container_id: CONTAINER_ID, runtime_kind: "docker", trace_id: d.traceId,
            }],
            rowCount: 1,
          };
        }
        return null;
      },
      admitUserTurn: async (input) => {
        const res = fakeAdmittedDispatch(input);
        if (res.kind === "admitted") admittedByKey.set(`${input.sessionId}:${input.clientMessageId}`, res.dispatch);
        return res;
      },
    });
    let ws: WebSocket | undefined;
    try {
      ws = await openClient(rig.port);
      await waitFor(() => rig.bridge._testGetCronOriginExecutor(String(UID)) !== null);
      // Start sibling stream A and keep it open while the last browser tab detaches.
      ws.send(inboundFrame({
        model: "glm-5.2",
        peer: { id: "sess-821-survivor", kind: "dm" },
        clientMessageId: "cm-821-survivor",
        idempotencyKey: "web:cm-821-survivor:0",
      }));
      await waitFor(() => rig.containerSeen.some((raw) => raw.includes("cm-821-survivor")));
      const container = [...rig.containerWss.clients][0];
      assert.ok(container);
      container.send(JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:sess-821-survivor",
        frameSeq: 1,
        peer: { id: "sess-821-survivor", kind: "dm" },
        clientMessageId: "cm-821-survivor",
        isFinal: false,
        blocks: [{ kind: "text", text: "part 1" }],
      }));
      await new Promise((r) => setTimeout(r, 30));
      ws.close();
      await waitFor(() => rig.bridge.containerLinkSnapshots!().some((s) => s.uid === String(UID) && s.subscribers === 0));

      // Inject failing cron_origin B whose registered identity rejects execution.
      const resB = await rig.bridge.injectCronOriginTurn({
        uid: BigInt(UID),
        sessionId: "sess-821-rejected-id",
        clientMessageId: "lsc-821-bad-identity",
        agentId: "broken-agent",
        text: "should reject without killing link",
      });
      assert.equal(resB.kind, "failed");
      assert.equal(
        rig.containerSeen.some((raw) => raw.includes("lsc-821-bad-identity")),
        false,
        "rejected identity must never be forwarded to container",
      );
      assert.equal(rig.bridge.containerLinkSnapshots!().length, 1, "shared ContainerLink must survive cron_origin identity rejection");

      // Sibling stream A emits its final frame and must still be received and persisted.
      container.send(JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:sess-821-survivor",
        frameSeq: 2,
        peer: { id: "sess-821-survivor", kind: "dm" },
        clientMessageId: "cm-821-survivor",
        isFinal: true,
        blocks: [{ kind: "text", text: "done" }],
      }));
      await waitFor(() => persistedFinalFrames.some((f) => f.clientMessageId === "cm-821-survivor" && f.frameSeq === 2));
    } finally {
      ws?.terminate();
      await stopRig(rig);
    }
  });

  test("legacy bridge (no ContainerLink) in drain returns no_transport before calling admitUserTurn", { timeout: 15_000 }, async () => {
    const admissions: AdmitUserTurnInput[] = [];
    const rig = await startRig({
      attest: "yes",
      durableDispatch: true,
      containerLinkEnabled: false,
      holdDispatchReceipt: true,
      admitUserTurn: async (input) => {
        admissions.push(input);
        return fakeAdmittedDispatch(input);
      },
    });
    let ws: WebSocket | undefined;
    try {
      ws = await openClient(rig.port);
      await waitFor(() => rig.bridge._testGetCronOriginExecutor(String(UID)) !== null);
      // Put legacy bridge into in-flight admitted state so closing ws enters drain (detachUserSide without finalCleanup).
      ws.send(inboundFrame({
        model: "glm-5.2",
        peer: { id: "sess-821-legacy", kind: "dm" },
        clientMessageId: "cm-821-legacy-inflight",
        idempotencyKey: "web:cm-821-legacy-inflight:0",
      }));
      await waitFor(() => rig.containerSeen.some((raw) => raw.includes("cm-821-legacy-inflight")));
      assert.equal(admissions.length, 1);
      await detachClient(rig, ws);

      // Bridge is still in drain (container socket still open, executor still registered in map).
      assert.equal(rig.containerWss.clients.size, 1, "legacy bridge must still be draining");
      const res = await rig.bridge.injectCronOriginTurn({
        uid: BigInt(UID),
        sessionId: "sess-821-legacy-cb",
        clientMessageId: "lsc-821-legacy-drain",
        agentId: "main",
        text: "must not admit during legacy drain",
      });
      assert.deepEqual(res, { kind: "no_transport" });
      assert.equal(admissions.length, 1, "legacy bridge in drain must not call admitUserTurn for cron_origin");
    } finally {
      ws?.terminate();
      for (const c of rig.containerWss.clients) c.terminate();
      await stopRig(rig);
    }
  });
});
// Bound DM turns must take the same signed admission path, even with zero browsers open.
test("personal chat: paired DM traverses durable admission and only its own final is returned", {timeout:20000}, async()=>{
  const admissions:AdmitUserTurnInput[]=[]
  const rig=await startRig({attest:"yes",durableDispatch:true,verifyDispatchReceipt:true,
    admitUserTurn:async input=>{admissions.push(input);return fakeAdmittedDispatch(input)}})
  const abort=new AbortController()
  try{
    const peer="im1260", cmid="im-1260"
    const response=rig.bridge.pairedTurn!({uid:BigInt(UID),peer,agent:"main",model:"glm-5.2",message:cmid,text:"hello",
      signal:abort.signal,current:async()=>true})
    await waitFor(()=>rig.receiptCasCalls.length>0,8000)
    assert.equal(admissions.length,1)
    assert.equal(admissions[0]!.sessionId,peer)
    assert.deepEqual(rig.dispatchValidationErrors,[])
    const container=[...rig.containerWss.clients][0]!
    for(const [clientMessageId,text] of [["im-other","not for this user"],[cmid,"own result"]]){
      container.send(JSON.stringify({type:"outbound.message",sessionKey:"agent:main:webchat:dm:"+peer,channel:"webchat",
        peer:{kind:"dm",id:peer},clientMessageId,blocks:[{kind:"text",text}],isFinal:true}))
    }
    assert.equal(await response,"own result")
  }finally{abort.abort();await stopRig(rig)}
})
