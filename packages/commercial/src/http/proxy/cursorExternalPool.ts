/** Per-route pool. Only this owner retains relay credential buffers and retires
 * them on rotation/close. HTTP framing, terminal evidence and settlement stay at the route. */
import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { CursorSandServeResult, RelayCredentialKind, ServeMessagesOptions } from "@openclaude/gateway";
import type { AccountRow, CursorTokenSnapshot } from "../../account-pool/store.js";
import { cursorSelectableAccounts, selectCursorAccount } from "../../account-pool/cursorAccountSelection.js";
import { affinitySettings, resolveAffinity, underRateCap, noteAdmission } from "../../account-pool/policy/affinity.js";
import type { Logger } from "../../logging/logger.js";
import { errSummary } from "./shared.js";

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

interface PoolOptions {
  log?: Logger;
  now: () => number;
  fetchImpl?: typeof fetch;
  loadSnapshot: (id: bigint) => Promise<CursorTokenSnapshot | null>;
  relayFactory: (args: CursorExternalRelayFactoryArgs) => CursorSandRelayLike;
}

/** Relay credentials never escape this cache. The pool only compares them by account id. */
function createRelayCache(deps: PoolOptions) {
  const { log, loadSnapshot, relayFactory } = deps;
  const relays = new Map<string, CachedRelay>();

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

  function distinctCredentials(previous: bigint, next: bigint): boolean {
    const prior = relays.get(previous.toString());
    const replacement = relays.get(next.toString());
    return !!prior && !!replacement && !prior.token.equals(replacement.token);
  }

  async function close(): Promise<void> {
    const entries = [...relays.values()];
    relays.clear();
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

  return { relayFor, distinctCredentials, close };
}

export function createCursorExternalPool(deps: PoolOptions) {
  const { now } = deps;
  const cache = createRelayCache(deps);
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

  function selection(uid: bigint, model: string, userLog: Logger, excluded: Set<string>) {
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
          const relay = await cache.relayFor(candidate);
          if (relay) return { account: candidate, relay };
        } catch (err) {
          userLog.warn("cursor_external_snapshot_failed", { accountId: candidate.id.toString(), err: errSummary(err) });
        }
        excluded.add(candidate.id.toString());
      }
    };
    return choose;
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    sticky.clear();
    cooled.clear();
    await cache.close();
  }

  return {
    selection, distinctCredentials: cache.distinctCredentials, pruneCooldowns, close,
    isClosed: () => closed,
    remember(uid: bigint, accountId: bigint, expiresAt: number) {
      sticky.set(uid.toString(), { accountId, expiresAt });
    },
    cooldown(accountId: bigint, until: number) {
      cooled.set(accountId.toString(), until);
    },
    forget(uid: bigint, expected?: bigint) {
      if (expected == null || sticky.get(uid.toString())?.accountId === expected) sticky.delete(uid.toString());
    },
    cooledAccountIds: () => [...cooled.keys()].map((id) => BigInt(id)),
  };
}
