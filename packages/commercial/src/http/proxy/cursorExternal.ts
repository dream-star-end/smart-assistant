/**
 * External API-key proxy → Cursor Sand (`cursor-*` models) on the master.
 *
 * Why this exists: `makeAnthropicProxyHandler` only knows `oauth` (Anthropic
 * account pool) and `static` (key providers) upstreams. Cursor models are an
 * *engine* — inside a user container the CCB subprocess talks to a local
 * `CursorSandRelay` that translates Anthropic Messages ⇄ Cursor Sand connect
 * frames. A local Claude Code connecting through `/api/anthropic/v1/messages`
 * with an `oc-cc.*` key has no container, so the master has to run that relay
 * itself: pick an eligible `claude_accounts(provider='cursor')` row, decrypt
 * its credential, serve the request through `CursorSandRelay.serveMessages`
 * and settle credits from the returned usage via `settleCursorExternalUsage`
 * (the same path the web engine's usage frames take).
 *
 * Handler contract: `handle()` is invoked by `http/proxy/index.ts` after the
 * shared identity / rate-limit / concurrency / body steps, only when
 * `deps.cursorExternal` is injected (external API-key instance) and
 * `isCursorEngineModel(body.model)`. It owns the response from that point on
 * (every early exit writes a JSON error; the relay writes SSE / JSON itself).
 *
 * Deliberately NOT done here (operator decisions 2026-09-06):
 *   - no `OC_V5_CURSOR_CREDENTIAL_UIDS` check — API-key access is governed by
 *     model authorization only (role / grants / min_plan / visibility);
 *   - no pre-reservation (preCheck/journal): balance <= 0 → 402, otherwise
 *     settle clamps like the web engine does;
 *   - no server-side session refresh: expired session rows are skipped.
 *
 * Credential hygiene: decrypted token buffers are copied into a per-account
 * relay cache (keyed by sha256 fingerprint so a re-login rebuilds the relay)
 * and zeroed on `close()`. The relay zeroes whatever `readApiKey()` hands it
 * after each use, so `readApiKey` must return a fresh copy every call.
 */

import { AccountHealthTracker, InMemoryHealthRedis } from "../../account-pool/health.js";
import {
  canHandoffRequest, isQuotaRefusal, isSelfContainedRequest, readHandoffPreview,
} from "../../account-pool/policy/requestHandoff.js";
import { cursorModelFamily } from "../../account-pool/cursorQuota.js";
import type { PoolOutcome } from "../../account-pool/policy/outcome.js";
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import {
  CursorSandRelay,
  isNonRetryableUpstreamReason,
  stripNonRetryableMarker,
  type CursorSandServeResult,
  type RelayCredentialKind,
  type ServeMessagesOptions,
  type TerminalEvidence,
} from "@openclaude/gateway";
import type { Logger } from "../../logging/logger.js";
import {
  defaultCutoverInFlightTracker,
  rejectIfCutoverFencing,
} from "../../logging/cutoverInFlight.js";
import type { ProxyIdentity } from "../../types/proxyAuthorization.js";
import { AuthzDeniedError, AuthzLoadError } from "../../types/proxyAuthorization.js";
import type { ModelPricing, PricingCache } from "../../billing/pricing.js";
import { readTotalSpendableBalance } from "../../billing/preCheck.js";
import {
  captureCursorPricingBasis,
  freezePreparedCursorSettlePlan,
  mapCursorReportedUsage,
  planCursorExternalSettle,
  settleCursorExternalUsage,
} from "../../billing/cursorExternalSettle.js";
import type { SettleResult } from "../../billing/proxyBilling.js";
import {
  describeRequestShape,
  extractLastUserMessage,
  recordApiKeyMessageAudit,
  usageCounts,
  type ApiKeyMessageAuditRow,
} from "../../billing/apiKeyMessageAudit.js";
import {
  consumeReadyRecord,
  newCursorExternalBillingId,
  type CursorExternalApiOutbox,
  type CursorExternalIntentRecord,
  type CursorExternalReadyRecord,
} from "../../billing/cursorExternalApiOutbox.js";
import {
  getCursorTokenSnapshot,
  listAccounts,
  type AccountRow,
  type CursorTokenSnapshot,
} from "../../account-pool/store.js";
import { cursorSelectableAccounts, selectCursorAccount } from "../../account-pool/cursorAccountSelection.js";
import { affinitySettings, resolveAffinity, underRateCap, noteAdmission } from "../../account-pool/policy/affinity.js";

/**
 * OCV5-424 user affinity for the Cursor pool: the user's bound account among the
 * selectable ones (spill/migrate per the shared rules). Null → the previous sticky /
 * weighted pick decides. Best-effort: never blocks a request.
 */
async function cursorUserAffinity(
  uid: bigint,
  args: { accounts: AccountRow[]; model: string; now: Date; cooled: ReadonlySet<string> },
): Promise<bigint | null> {
  try {
    const caps = await affinitySettings();
    const selectable = cursorSelectableAccounts(args).filter(({ row }) =>
      underRateCap("cursor", row.id.toString(), caps.ratePerMin));
    if (selectable.length === 0) return null;
    const resolved = await resolveAffinity({
      service: "cursor",
      userId: uid,
      candidates: selectable.map(({ row, weight }) => ({ memberKind: "account" as const, id: row.id.toString(), capacity: weight })),
      maxUsers: caps.maxUsersPerSubscription,
      boundState: async (b) => {
        const row = args.accounts.find((r) => r.id.toString() === b.memberId);
        if (!row) return { status: null, cooldownReason: null, cooldownUntil: null };
        if (args.cooled.has(b.memberId)) return { status: "cooldown", cooldownReason: null, cooldownUntil: null };
        return { status: row.status, cooldownReason: null, cooldownUntil: row.cooldown_until ?? null };
      },
    });
    if (!resolved) return null;
    noteAdmission("cursor", resolved.member.id);
    return BigInt(resolved.member.id);
  } catch {
    return null;
  }
}
export { selectCursorAccount, CURSOR_EXTERNAL_SESSION_MIN_REMAINING_MS } from
  "../../account-pool/cursorAccountSelection.js";
import { incrAnthropicProxyReject, incrAnthropicProxySettle } from "../../admin/metrics.js";
import { trackModelRequestStart, trackModelRequestEnd } from "./inflightTracker.js";
import {
  errSummary,
  extractUsageAttribution,
  sendJsonError,
  type ProxyBody,
} from "./shared.js";

// ─── public types ──────────────────────────────────────────────────────────

/** Minimal relay surface used here; lets tests inject a fake without Sand. */
export interface CursorSandRelayLike {
  serveMessages(
    body: Record<string, unknown>,
    res: ServerResponse,
    signal: AbortSignal,
    options?: ServeMessagesOptions,
  ): Promise<CursorSandServeResult>;
  close(): Promise<void>;
}

export interface CursorExternalRelayFactoryArgs {
  credentialKind: RelayCredentialKind;
  machineId: string | null;
  readApiKey: () => Buffer;
  fetchImpl?: typeof fetch;
}

export interface CursorExternalDeps {
  pgPool: Pool;
  pricing: PricingCache;
  logger?: Logger;
  now?: () => number;
  /** Optional outbound fetch override (defaults to the process-global fetch,
   * which on the master already goes through the global EnvHttpProxyAgent). */
  fetchImpl?: typeof fetch;
  // ── test seams (defaults are the production store / billing helpers) ──
  listCursorAccounts?: () => Promise<AccountRow[]>;
  loadSnapshot?: (id: bigint) => Promise<CursorTokenSnapshot | null>;
  readBalance?: (uid: bigint) => Promise<bigint>;
  settle?: typeof settleCursorExternalUsage;
  /** 0279 message-audit writer (default: INSERT into api_key_message_audit via pgPool). */
  recordMessageAudit?: (row: ApiKeyMessageAuditRow) => Promise<void>;
  relayFactory?: (args: CursorExternalRelayFactoryArgs) => CursorSandRelayLike;
  /** Per-uid account stickiness window (default 15 min, mirrors oc-cursor.sh). */
  stickyTtlMs?: number;
  /** In-process cooldown after a credential rejection (default 10 min). */
  credentialCooldownMs?: number;
  /**
   * OCV5-424:把上游拒绝交共享策略持久化(401 → auth 冷却+自动探测;429 → rate_limited)。
   * 进程内 cooled 仍立即生效;持久冷却让重启后和 Box 路由同样看见。测试可注入。
   */
  reportAccountOutcome?: (accountId: bigint, outcome: PoolOutcome) => Promise<unknown>;
  /**
   * Durable FS outbox. Required in the selfhost composition; unit tests may
   * omit it and keep the in-process settle-after-return path.
   */
  outbox?: CursorExternalApiOutbox;
  /** Test-only: force the collect-then-emit streaming pipe. */
  forceBufferedStreaming?: boolean;
}

export interface CursorExternalHandleArgs {
  req: IncomingMessage;
  res: ServerResponse;
  requestId: string;
  uid: bigint;
  identity: ProxyIdentity;
  /**
   * Body with `model` already normalised to the internal `cursor-*` variant id
   * (family + client `output_config.effort` resolved by the proxy handler via
   * `resolveCursorPublicModel`).
   */
  body: ProxyBody;
  /**
   * Model id exactly as the client sent it (public family id `fable-5.1`,
   * effort-suffixed `fable-5.1-high`, or legacy internal `cursor-fable-5.1-high`).
   * Used for every client-visible surface — error text and the `model` echoed
   * in the Anthropic response — so third parties never see the engine prefix
   * or the resolved thinking-depth suffix. Defaults to `body.model`.
   */
  requestedModel?: string;
  /**
   * How the thinking depth was chosen (0279 audit): the effort actually applied
   * and whether it came from the client (`request`), a clamp, the family default
   * or an effort-pinned id. Optional — the container path never sets it.
   */
  effort?: string | null;
  effortSource?: string | null;
  /** `deps.identity.authorize(identity, pricing, model)` bound by the handler. */
  authorize: (pricing: ModelPricing) => Promise<void>;
  appendCostCredits?: (
    requestId: string,
    userId: string,
    costCredits: string,
    sessionId?: string | null,
    parentSessionId?: string | null,
    delegateAgentId?: string | null,
    turnKey?: string | null,
    parentTurnKey?: string | null,
  ) => Promise<unknown>;
  broadcastToUser?: (uid: bigint, payload: unknown) => void;
  userLog: Logger;
}

export interface CursorExternalRoute {
  handle(args: CursorExternalHandleArgs): Promise<void>;
  close(): Promise<void>;
  /** Test/inspection hook: account ids currently in credential cooldown. */
  _cooledAccountIds(): bigint[];
}

// ─── constants ─────────────────────────────────────────────────────────────

/**
 * Client-visible name of the upstream in relay error messages. Neutral on
 * purpose: the external API-key surface never names the engine (operator
 * decision 2026-09-07 — no "cursor" anywhere a third-party client can see).
 */
export const CURSOR_EXTERNAL_UPSTREAM_LABEL = "Upstream";

export const CURSOR_EXTERNAL_STICKY_TTL_MS = 15 * 60_000;
export const CURSOR_EXTERNAL_CREDENTIAL_COOLDOWN_MS = 10 * 60_000;

// ─── implementation ────────────────────────────────────────────────────────

interface CachedRelay {
  relay: CursorSandRelayLike;
  fingerprint: string;
  token: Buffer;
}

interface StickyPick {
  accountId: bigint;
  expiresAt: number;
}

function tokenFingerprint(token: Buffer, machineId: string | null, kind: string): string {
  return createHash("sha256")
    .update(kind)
    .update("\u0000")
    .update(machineId ?? "")
    .update("\u0000")
    .update(token)
    .digest("hex");
}

function isAbortLike(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || /abort/i.test(err.message);
}

export function makeCursorExternalRoute(deps: CursorExternalDeps): CursorExternalRoute {
  const log = deps.logger;
  const now = deps.now ?? (() => Date.now());
  const stickyTtl = deps.stickyTtlMs ?? CURSOR_EXTERNAL_STICKY_TTL_MS;
  const cooldownMs = deps.credentialCooldownMs ?? CURSOR_EXTERNAL_CREDENTIAL_COOLDOWN_MS;
  const reportAccountOutcome =
    deps.reportAccountOutcome
    ?? ((id: bigint, outcome: PoolOutcome) =>
      new AccountHealthTracker({ redis: new InMemoryHealthRedis() }).applyOutcome(id, outcome));
  const listCursorAccounts =
    deps.listCursorAccounts
    ?? (() => listAccounts({ provider: "cursor", status: "active", limit: 500 }));
  const loadSnapshot = deps.loadSnapshot ?? ((id: bigint) => getCursorTokenSnapshot(id));
  const readBalance = deps.readBalance ?? ((uid: bigint) => readTotalSpendableBalance(uid));
  const settle = deps.settle ?? settleCursorExternalUsage;
  const writeMessageAudit =
    deps.recordMessageAudit ?? ((row: ApiKeyMessageAuditRow) => recordApiKeyMessageAudit(deps.pgPool, row));
  const relayFactory =
    deps.relayFactory
    ?? ((args: CursorExternalRelayFactoryArgs): CursorSandRelayLike =>
      new CursorSandRelay({
        credentialKind: args.credentialKind,
        machineId: args.machineId,
        readApiKey: args.readApiKey,
        fetchImpl: args.fetchImpl,
        // The master has no internal loopback proxy to hand non-Sand models to;
        // serveMessages already 400s NOT_SAND_ROUTE before reaching passthrough.
        passthrough: null,
        upstreamLabel: CURSOR_EXTERNAL_UPSTREAM_LABEL,
      }));

  const relays = new Map<string, CachedRelay>();
  const sticky = new Map<string, StickyPick>();
  const cooled = new Map<string, number>();
  let closed = false;

  function pruneCooldowns(nowMs: number): Set<string> {
    const active = new Set<string>();
    for (const [id, until] of cooled) {
      if (until <= nowMs) cooled.delete(id);
      else active.add(id);
    }
    return active;
  }

  function stickyFor(uid: bigint, nowMs: number): bigint | null {
    const hit = sticky.get(uid.toString());
    if (!hit) return null;
    if (hit.expiresAt <= nowMs) {
      sticky.delete(uid.toString());
      return null;
    }
    return hit.accountId;
  }

  async function relayFor(account: AccountRow): Promise<CursorSandRelayLike | null> {
    const snapshot = await loadSnapshot(account.id);
    if (!snapshot) return null;
    try {
      if (snapshot.id !== account.id) return null;
      if (snapshot.credential_kind === "session" && !snapshot.machine_id) {
        log?.warn("cursor_external_session_machine_id_missing", { accountId: account.id.toString() });
        return null;
      }
      const fingerprint = tokenFingerprint(snapshot.token, snapshot.machine_id, snapshot.credential_kind);
      const key = account.id.toString();
      const cached = relays.get(key);
      if (cached && cached.fingerprint === fingerprint) return cached.relay;
      if (cached) {
        relays.delete(key);
        cached.token.fill(0);
        void cached.relay.close().catch(() => undefined);
      }
      const token = Buffer.from(snapshot.token);
      let relay: CursorSandRelayLike;
      try {
        relay = relayFactory({
          credentialKind: snapshot.credential_kind,
          machineId: snapshot.machine_id,
          readApiKey: () => Buffer.from(token),
          fetchImpl: deps.fetchImpl,
        });
      } catch (err) {
        token.fill(0);
        log?.warn("cursor_external_relay_build_failed", {
          accountId: key,
          credentialKind: snapshot.credential_kind,
          err: errSummary(err),
        });
        return null;
      }
      relays.set(key, { relay, fingerprint, token });
      return relay;
    } finally {
      snapshot.token.fill(0);
      snapshot.refresh?.fill(0);
    }
  }

  async function handle(args: CursorExternalHandleArgs): Promise<void> {
    const { req, res, requestId, uid, body, userLog } = args;
    const model = body.model;
    const requestedModel = args.requestedModel ?? model;
    const nowMs = now();

    // 1) pricing — unknown / disabled cursor model
    const pricing = deps.pricing.get(model);
    if (!pricing || !pricing.enabled) {
      userLog.warn("proxy_unknown_model", { model, cursorExternal: true });
      incrAnthropicProxyReject("unknown_model");
      sendJsonError(res, 400, "UNKNOWN_MODEL", `model '${requestedModel}' not enabled`, requestId);
      return;
    }

    // 2) authorization (role / grants / min_plan / visibility) — same strategy as
    //    the regular path; API-key access is governed by this alone.
    try {
      await args.authorize(pricing);
    } catch (err) {
      if (err instanceof AuthzLoadError) {
        userLog.error("proxy_authz_load_failed", { err: errSummary(err.cause), cursorExternal: true });
        sendJsonError(res, 500, "INTERNAL", "internal error", requestId);
        return;
      }
      if (err instanceof AuthzDeniedError) {
        userLog.warn("proxy_unauthorized_model", { model: err.modelId, role: err.role, cursorExternal: true });
        incrAnthropicProxyReject("unauthorized_model");
        sendJsonError(res, 403, "NOT_AUTHORIZED", "model not authorized", requestId);
        return;
      }
      throw err;
    }

    // 3) balance pre-check — no reservation, just refuse an empty wallet.
    const balance = await readBalance(uid);
    if (balance <= 0n) {
      userLog.warn("proxy_insufficient_credits", { balance: balance.toString(), cursorExternal: true });
      incrAnthropicProxyReject("insufficient");
      sendJsonError(
        res,
        402,
        "INSUFFICIENT_CREDITS",
        `insufficient credits: balance=${balance.toString()} required=1`,
        requestId,
      );
      return;
    }

    // 4) pick an eligible cursor pool row (+ build/reuse its relay). A row whose
    //    credential cannot be materialised is dropped and we try the next one.
    const accounts = await listCursorAccounts();
    const excluded = pruneCooldowns(nowMs);
    const choose = async (rows: AccountRow[]) => {
      const at = now();
      const date = new Date(at);
      for (;;) {
        const candidate = selectCursorAccount({
          accounts: rows, model, now: date, cooled: excluded,
          sticky: (await cursorUserAffinity(uid, { accounts: rows, model, now: date, cooled: excluded })) ?? stickyFor(uid, at),
        });
        if (!candidate) return null;
        try {
          const relay = await relayFor(candidate);
          if (relay) return { account: candidate, relay };
        } catch (err) {
          userLog.warn("cursor_external_snapshot_failed", { accountId: candidate.id.toString(), err: errSummary(err) });
        }
        excluded.add(candidate.id.toString());
      }
    };
    const chosen = await choose(accounts);
    const account = chosen?.account;
    const relay = chosen?.relay;
    if (!account || !relay) {
      userLog.warn("cursor_external_pool_unavailable", {
        model,
        candidates: accounts.length,
        excluded: excluded.size,
      });
      incrAnthropicProxyReject("account_pool");
      // Error code / text are engine-neutral: this is a third-party-facing surface.
      sendJsonError(
        res,
        503,
        "MODEL_POOL_UNAVAILABLE",
        "no upstream capacity available for this model, retry later",
        requestId,
        { "retry-after": "30" },
      );
      return;
    }
    let accountId = account.id;
    sticky.set(uid.toString(), { accountId, expiresAt: nowMs + stickyTtl });

    // 5) run the relay. Anthropic semantics: missing `stream` = non-streaming.
    trackModelRequestStart(model);
    res.once("close", () => trackModelRequestEnd(model));
    const attribution = extractUsageAttribution(body.metadata);
    const relayBody: Record<string, unknown> = { ...body };
    if (body.stream !== true) relayBody.stream = false;
    const billingRequestId = newCursorExternalBillingId(() => randomBytes(16));
    const basis = captureCursorPricingBasis(pricing, undefined, new Date(nowMs));
    const outbox = deps.outbox;

    const intent: CursorExternalIntentRecord = {
      schema: 1,
      phase: "intent",
      billingId: billingRequestId,
      userId: uid.toString(),
      modelId: model,
      accountId: accountId.toString(),
      apiKeyId: args.identity.apiKey?.id?.toString() ?? null,
      sessionId: attribution.sessionId,
      turnKey: attribution.turnKey,
      parentTurnKey: attribution.parentTurnKey,
      parentSessionId: attribution.parentSessionId,
      delegateAgentId: attribution.delegateAgentId,
      basis,
      createdAt: new Date(nowMs).toISOString(),
    };
    if (outbox) {
      try {
        await outbox.writeIntent(intent);
      } catch (err) {
        userLog.error("cursor_external_intent_persist_failed", {
          model,
          accountId: accountId.toString(),
          err: errSummary(err),
        });
        sendJsonError(res, 500, "INTERNAL", "internal error", requestId);
        return;
      }
    }

    // Client-disconnect detection: `res` emits 'close' both after a normal
    // `end()` and when the peer hangs up. Only the latter happens while the
    // response is still writable, so sample `writableEnded` at close time
    // instead of reading `signal.aborted` afterwards (core.ts has the same
    // caveat: our own end() would otherwise look like an abort).
    const ac = new AbortController();
    let clientAborted = false;
    const onClose = () => {
      if (!res.writableEnded) clientAborted = true;
      ac.abort();
    };
    res.on("close", onClose);

    let sealedReady: CursorExternalReadyRecord | null = null;
    // The nonstream rejected result omits usage; keep actual terminal observation for the audit projection.
    let reportedUsage: unknown;
    let sealPromise: Promise<CursorExternalReadyRecord | null> | null = null;
    const sealOnce = (ev: TerminalEvidence): Promise<CursorExternalReadyRecord | null> => {
      if (!sealPromise) {
        sealPromise = (async () => {
          let engineStatus: "success" | "error" = ev.outcome === "completed" ? "success" : "error";
          let terminalCode = ev.terminalCode ?? null;
          if (clientAborted) {
            engineStatus = "error";
            terminalCode = "USER_CANCELLED";
          }
          if (ev.evidence.kind === "unobserved") {
            if (engineStatus === "success") {
              throw new Error("CURSOR_EXTERNAL_UNOBSERVED_SUCCESS");
            }
            return null;
          }
          reportedUsage = ev.evidence.usage;
          const usage = mapCursorReportedUsage(ev.evidence.usage);
          const plan = freezePreparedCursorSettlePlan(
            planCursorExternalSettle({
              engineStatus,
              usage,
              pricing,
              pricingBasis: basis,
              terminalCode,
            }),
          );
          const ready: CursorExternalReadyRecord = {
            ...intent,
            phase: "ready",
            accountId: accountId.toString(),
            engineStatus,
            terminalCode,
            usage: ev.evidence.usage,
            plan,
            sealedAt: new Date(now()).toISOString(),
          };
          if (outbox) {
            sealedReady = await outbox.writeReady(ready);
            return sealedReady;
          }
          sealedReady = ready;
          return ready;
        })();
      }
      return sealPromise;
    };

    let result: CursorSandServeResult | null = null;
    let failure: unknown = null;
    const startedAt = nowMs;
    let exhausted: bigint | null = null;
    const committed = () => closed || req.aborted || res.destroyed || res.writableEnded || res.headersSent || !!sealPromise;
    const serve = (target: CursorSandRelayLike, attempt: 0 | 1): Promise<CursorSandServeResult> => {
      const options: ServeMessagesOptions = {
        echoModel: requestedModel,
        ...(outbox ? { onTerminal: (ev) => sealOnce(ev).then(() => undefined) } : {}),
        ...(deps.forceBufferedStreaming ? { bufferedStreaming: true } : {}),
      };
      // Legacy, ungrouped credentials have no authorized peer boundary.
      if (account.group_id != null) {
        options.onInitialRefusal = async (response) => {
          const refusal = { status: response.status, headers: response.headers, body: await readHandoffPreview(response) };
          if (!isQuotaRefusal(refusal)) return null;
          exhausted = accountId;
          cooled.set(accountId.toString(), now() + cooldownMs);
          excluded.add(accountId.toString());
          if (sticky.get(uid.toString())?.accountId === accountId) sticky.delete(uid.toString());
          void reportAccountOutcome(accountId, { kind: "quota_exhausted" }).catch(() => {});
          if (!canHandoffRequest({ ...refusal, signal: ac.signal, committed: committed(), attempt }) ||
              !isSelfContainedRequest(relayBody)) return null;

          // Only the rejected stateless inference is re-encoded. A cannot
          // seal the outbox before delivery of B's evidence.
          let next: Awaited<ReturnType<typeof choose>>;
          try {
            const rows = await listCursorAccounts();
            if (committed() || ac.signal.aborted) return null;
            const caps = await affinitySettings();
            const at = now();
            for (const id of pruneCooldowns(at)) excluded.add(id);
            next = await choose(rows.filter(row =>
              row.group_id === account.group_id && row.runtime_channel === account.runtime_channel &&
              !/BLOCKED/i.test(row.cursor_sand_access_state ?? "") &&
              ((row.cursor_sand_usage_pct ?? 0) < 100 || (row.cursor_sand_next_reset_at?.getTime() ?? Infinity) <= at) &&
              (cursorModelFamily(model) !== "other_models" || row.cursor_quota_class !== "cursor_only") &&
              underRateCap("cursor", row.id.toString(), caps.ratePerMin)));
            if (!next || committed() || ac.signal.aborted) return null;
            const prior = relays.get(accountId.toString());
            const replacement = relays.get(next.account.id.toString());
            if (!prior || !replacement || prior.token.equals(replacement.token)) return null;
            // Same logical billing id. writeIntent refuses to replace a ready record.
            await outbox?.writeIntent({ ...intent, accountId: next.account.id.toString() });
          } catch {
            userLog.warn("cursor_external_handoff_unavailable", { model, requestId });
            return null;
          }
          if (committed() || ac.signal.aborted) return null;
          accountId = next.account.id;
          sticky.set(uid.toString(), { accountId, expiresAt: now() + stickyTtl });
          void response.body?.cancel().catch(() => {});
          userLog.info("cursor_external_quota_handoff", { model, requestId, nextAccountId: accountId.toString() });
          return serve(next.relay, 1);
        };
      }
      return target.serveMessages(relayBody, res, ac.signal, options);
    };
    try {
      result = await serve(relay, 0);
    } catch (err) {
      failure = err;
    } finally {
      res.off("close", onClose);
    }

    // 6) classify → settle
    type Outcome = {
      engineStatus: "success" | "error";
      terminalCode: string | null;
      usage: unknown;
      settleKind: "final" | "partial" | "aborted";
    };
    let outcome: Outcome;
    /** Client-visible failure text for the 0279 audit row (null on success). */
    let auditError: string | null = null;
    if (result && result.kind === "completed") {
      outcome = { engineStatus: "success", terminalCode: null, usage: result.usage, settleKind: "final" };
    } else if (result && result.kind === "failed") {
      // Mid-stream failure: the relay already emitted an SSE `error` event.
      // A client that hung up mid-stream is still charged for what reached it
      // (same USER_CANCELLED semantics as the web engine's Stop button); a
      // genuine upstream fault leaves an audit row with no debit.
      const nonRetryable = isNonRetryableUpstreamReason(result.reason);
      outcome = {
        engineStatus: "error",
        terminalCode: clientAborted ? "USER_CANCELLED" : "CURSOR_STREAM_FAILED",
        usage: result.usage,
        settleKind: clientAborted ? "aborted" : "partial",
      };
      auditError = clientAborted ? "client disconnected" : stripNonRetryableMarker(result.reason);
      userLog.warn("cursor_external_stream_failed", {
        model,
        accountId: accountId.toString(),
        reason: stripNonRetryableMarker(result.reason),
        nonRetryable,
        clientAborted,
      });
    } else if (result && result.kind === "rejected") {
      const reason = stripNonRetryableMarker(result.reason);
      const nonRetryable = isNonRetryableUpstreamReason(result.reason);
      if (result.status === 401) {
        cooled.set(accountId.toString(), nowMs + cooldownMs);
        sticky.delete(uid.toString());
        void reportAccountOutcome(accountId, { kind: "auth_invalid", detail: "cursor_http_401" }).catch(() => {});
        userLog.warn("cursor_external_credential_rejected", {
          model,
          accountId: accountId.toString(),
          reason,
          cooldownMs,
        });
        incrAnthropicProxyReject("upstream_auth");
      } else {
        if (result.status === 429 && exhausted !== accountId) {
          void reportAccountOutcome(accountId, { kind: "rate_limited", retryAfterMs: null }).catch(() => {});
        }
        userLog.warn("cursor_external_upstream_rejected", {
          model,
          accountId: accountId.toString(),
          status: result.status,
          reason,
          nonRetryable,
        });
      }
      if (!result.written && !res.headersSent) {
        // Provider said "don't bother retrying" → tell Claude Code so it stops its 10× loop.
        if (nonRetryable) res.setHeader("x-should-retry", "false");
        sendJsonError(
          res,
          result.status,
          "UPSTREAM_REJECTED",
          // Internal reasons are `CURSOR_SAND_*` / `NOT_SAND_ROUTE`; strip the engine prefix for the wire.
          reason.replace(/^CURSOR_SAND_/, ""),
          requestId,
        );
      }
      // Terminal code is a DB/billing key: keep it short and marker-free.
      outcome = { engineStatus: "error", terminalCode: reason.slice(0, 200), usage: {}, settleKind: "aborted" };
      auditError = reason;
    } else {
      if (clientAborted || (isAbortLike(failure) && ac.signal.aborted)) {
        userLog.info("cursor_external_client_aborted", { model, accountId: accountId.toString() });
        outcome = { engineStatus: "error", terminalCode: "USER_CANCELLED", usage: {}, settleKind: "aborted" };
        auditError = "client disconnected";
      } else {
        userLog.error("cursor_external_relay_failed", {
          model,
          accountId: accountId.toString(),
          err: errSummary(failure),
        });
        if (!res.headersSent) {
          sendJsonError(res, 502, "UPSTREAM_FAILED", "upstream request failed", requestId);
        } else if (!res.writableEnded) {
          res.end();
        }
        outcome = { engineStatus: "error", terminalCode: "CURSOR_RELAY_FAILED", usage: {}, settleKind: "aborted" };
        auditError = `relay failed: ${errSummary(failure)}`;
      }
    }
    if (!res.writableEnded) res.end();

    let settled: SettleResult | null = null;
    const settleFromReady = async (ready: CursorExternalReadyRecord): Promise<SettleResult | null> => {
      if (outbox) {
        const consumed = await consumeReadyRecord({
          pool: deps.pgPool,
          pricing: deps.pricing,
          record: ready,
          unlink: (id) => outbox.unlink(id),
          settle,
          logger: userLog,
        });
        return consumed.settled;
      }
      return settle({
        pool: deps.pgPool,
        pricing: deps.pricing,
        userId: uid,
        requestId: billingRequestId,
        modelId: model,
        sessionId: attribution.sessionId,
        engineStatus: ready.engineStatus,
        terminalCode: ready.terminalCode,
        usage: ready.usage,
        accountId,
        turnKey: attribution.turnKey,
        parentTurnKey: attribution.parentTurnKey,
        parentSessionId: attribution.parentSessionId,
        delegateAgentId: attribution.delegateAgentId,
        apiKeyId: args.identity.apiKey?.id ?? null,
        preparedPlan: ready.plan,
      });
    };

    try {
      if (sealedReady) {
        settled = await settleFromReady(sealedReady);
      } else if (outbox) {
        const existing = await outbox.read(billingRequestId);
        if (existing && existing.phase === "ready") {
          settled = await settleFromReady(existing);
        } else if (result?.kind === "rejected") {
          const zeros = {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          };
          const ready = await sealOnce({
            evidence: { kind: "reported", usage: zeros },
            outcome: "failed",
            terminalCode: result.reason,
          });
          if (ready) settled = await settleFromReady(ready);
        }
        // unobserved failed/cancelled: leave intent; do not invent a zero ready.
      } else {
        settled = await settle({
          pool: deps.pgPool,
          pricing: deps.pricing,
          userId: uid,
          requestId: billingRequestId,
          modelId: model,
          sessionId: attribution.sessionId,
          engineStatus: outcome.engineStatus,
          terminalCode: outcome.terminalCode,
          usage: outcome.usage,
          accountId,
          turnKey: attribution.turnKey,
          parentTurnKey: attribution.parentTurnKey,
          parentSessionId: attribution.parentSessionId,
          delegateAgentId: attribution.delegateAgentId,
          apiKeyId: args.identity.apiKey?.id ?? null,
          pricingBasis: basis,
        });
      }
    } catch (err) {
      userLog.error("cursor_external_settle_failed", { model, accountId: accountId.toString(), err: errSummary(err) });
    }
    incrAnthropicProxySettle(outcome.settleKind);

    // 6b) 0279 message audit — admin-visible record of what the user sent and
    //     what came back. Fire-and-forget: never delays the response (already
    //     ended above) and never affects billing. Success and failure both land
    //     (usage_records only keeps billable rows).
    void writeMessageAudit({
      requestId,
      userId: uid,
      apiKeyId: args.identity.apiKey?.id ?? null,
      requestedModel,
      model,
      effort: args.effort ?? null,
      effortSource: args.effortSource ?? null,
      accountId,
      shape: describeRequestShape(body),
      lastUserMessage: extractLastUserMessage(body.messages),
      status: outcome.engineStatus,
      terminalCode: outcome.terminalCode,
      errorMessage: auditError,
      durationMs: now() - startedAt,
      usage: usageCounts(reportedUsage ?? outcome.usage),
      clientUserAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 256) : null,
    }).catch((err: unknown) => {
      userLog.warn("cursor_external_audit_failed", { requestId, err: errSummary(err) });
    });

    // 7) post-commit — same order as core.ts: persist first, broadcast second;
    //    both fail-soft. append is request-keyed on the server billing id;
    //    cost_charged broadcasts only on a new debit.
    if (settled) {
      const persisted =
        settled.attributionCredits !== null
          ? settled.attributionCredits
          : settled.debitedCredits !== null && settled.debitedCredits > 0n
            ? settled.debitedCredits
            : null;
      if (persisted !== null && args.appendCostCredits) {
        try {
          await args.appendCostCredits(
            billingRequestId,
            uid.toString(),
            persisted.toString(),
            attribution.sessionId,
            attribution.parentSessionId,
            attribution.delegateAgentId,
            attribution.turnKey,
            attribution.parentTurnKey,
          );
        } catch (err) {
          userLog.warn("proxy_persist_costcredits_failed", { err: errSummary(err), requestId: billingRequestId });
        }
      }
      if (settled.debitedCredits !== null && settled.debitedCredits > 0n && args.broadcastToUser) {
        try {
          args.broadcastToUser(uid, {
            type: "outbound.cost_charged",
            requestId: billingRequestId,
            costCredits: settled.debitedCredits.toString(),
            balanceAfter: settled.balanceAfter === null ? null : settled.balanceAfter.toString(),
            sessionId: attribution.sessionId,
            parentSessionId: attribution.parentSessionId,
          });
        } catch (err) {
          userLog.warn("proxy_broadcast_cost_failed", { err: errSummary(err) });
        }
      }
    }
    userLog.info("cursor_external_settled", {
      model,
      accountId: accountId.toString(),
      billingRequestId,
      traceRequestId: requestId,
      engineStatus: outcome.engineStatus,
      terminalCode: outcome.terminalCode,
      usage: outcome.usage,
      outboxPhase: sealedReady ? "ready" : outbox ? "intent" : null,
      debitedCredits: settled?.debitedCredits?.toString() ?? null,
      clamped: settled?.clamped ?? null,
      commitDisposition: settled?.commitDisposition ?? null,
      durationMs: now() - startedAt,
    });
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    const entries = [...relays.values()];
    relays.clear();
    sticky.clear();
    cooled.clear();
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await entry.relay.close();
        } finally {
          entry.token.fill(0);
        }
      }),
    );
  }

  return {
    handle: async (args: CursorExternalHandleArgs): Promise<void> => {
      if (rejectIfCutoverFencing(args.res)) return;
      const release = defaultCutoverInFlightTracker.begin("cursorExternal", args.res);
      try {
        await handle(args);
      } finally {
        release();
      }
    },
    close,
    _cooledAccountIds: () => [...cooled.keys()].map((id) => BigInt(id)),
  };
}
