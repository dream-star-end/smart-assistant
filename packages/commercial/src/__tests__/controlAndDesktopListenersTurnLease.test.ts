import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import { TURN_LEASE_TTL_MS, verifyTurnLease } from "@openclaude/protocol";
import type { Pool, PoolClient } from "pg";
import { type ContainerIdentityRepo, hashSecret } from "../auth/containerIdentity.js";
import { createDesktopTurnLeaseRenewHandler } from "../bootstrap/proxy/controlAndDesktopListeners.js";
import type { assertFlavorIdentity } from "../flavor/assertFlavor.js";
import { AuthoritySigner } from "../ws/authoritySigner.js";

const ORIGINAL = 1_780_000_000_000;
const TURN_KEY = "e".repeat(64);
const SECRET = "cd".repeat(32);

class Req extends Readable {
  method = "POST";
  headers = { authorization: `Bearer oc-v3.7.${SECRET}` };
  constructor(body: unknown) {
    super();
    this.push(Buffer.from(JSON.stringify(body)));
    this.push(null);
  }
}

class Res {
  statusCode = 0;
  headersSent = false;
  chunks: Buffer[] = [];
  setHeader(): void {}
  end(chunk?: string | Buffer): void {
    if (chunk !== undefined) this.chunks.push(Buffer.from(chunk));
    this.headersSent = true;
  }
  json(): any {
    return JSON.parse(Buffer.concat(this.chunks).toString("utf8"));
  }
}

const identityRepo: ContainerIdentityRepo = {
  async findActiveByHostAndBoundIp() {
    return {
      id: 7,
      user_id: 42,
      bound_ip: "127.0.0.1",
      host_uuid: "desktop-host-1",
      secret_hash: hashSecret(SECRET),
    };
  },
};

const deskVerify = async () => ({
  userId: 42,
  containerId: 7,
  boundIp: "127.0.0.1",
  hostUuid: "desktop-host-1",
});

function mintDesktopLease(signer: AuthoritySigner) {
  return signer.signBundle(
    {
      uid: 42,
      containerId: 7,
      connectionChallenge: "desktop-challenge-1",
      canonicalModel: "antigravity-gemini-4-neon-remote",
      engine: "antigravity",
      executionDescriptor: {
        capabilityProfile: {},
        capabilitySchemaVersion: 1,
        contextWindow: 262_144,
        supportedEfforts: [],
        supportsVision: true,
      },
      executionRevision: "f".repeat(64),
      securityEpoch: 9,
      auxModels: [],
    },
    { now: ORIGINAL },
  );
}

function fakeDesktopPool(opts: { epoch: bigint; scope: boolean }) {
  const sql: string[] = [];
  const client = {
    async query(raw: any) {
      const text = (typeof raw === "string" ? raw : raw.text).replace(/\s+/g, " ").trim();
      sql.push(text);
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(text) || /pg_advisory_xact_lock/.test(text)) {
        return { rowCount: 0, rows: [] };
      }
      if (/FROM server_authored_turn_anchor_map|FROM turn_waivers/.test(text)) {
        return { rowCount: 0, rows: [] };
      }
      if (/FROM authority_turn_dispatches atd/.test(text)) {
        return {
          rowCount: 1,
          rows: [
            {
              billing_request_id: "req-desk-1",
              dispatch_id: "dispatch-desk-1",
              turn_key: TURN_KEY,
              canonical_model: "antigravity-gemini-4-neon-remote",
              attempt_no: 1,
              dispatch_attempt_no: 1,
              status: "accepted",
              terminal_at: null,
              producer_fenced_at: null,
              agent_container_id: "7",
            },
          ],
        };
      }
      if (/FROM remote_lease_epoch_scope/.test(text)) {
        return { rowCount: 1, rows: [{ bound: true, allowed: opts.scope }] };
      }
      if (/FROM model_security_epoch/.test(text)) {
        return { rowCount: 1, rows: [{ epoch: String(opts.epoch) }] };
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
    release() {},
  } as unknown as PoolClient;
  return { pool: { async connect() { return client; } } as unknown as Pool, sql };
}

type FlavorId = ReturnType<typeof assertFlavorIdentity>;

function makeFlavor(
  status: "ok" | "skipped",
  flavor: "selfhost" | "commercial",
): FlavorId {
  if (status === "skipped") {
    return { status: "skipped", reason: "test" } as unknown as FlavorId;
  }
  return { status: "ok", flavor } as unknown as FlavorId;
}

test("OCV5-1412: desktop turnLease enables selfhostRemoteScopes on v5 selfhost and fails closed elsewhere", async () => {
  const signer = AuthoritySigner.createEphemeral();
  const initial = mintDesktopLease(signer);
  const now = ORIGINAL + 30 * 60_000;
  const ctx = { hostUuid: "desktop-host-1", boundIp: "127.0.0.1" };

  // 1) v5 selfhost + unrelated epoch increment -> renews lease across epoch
  const okDb = fakeDesktopPool({ epoch: 10n, scope: true });
  const selfhostHandler = createDesktopTurnLeaseRenewHandler({
    deps: {
      runtimeChannel: "v5",
      flavorIdentity: makeFlavor("ok", "selfhost"),
      getModelAuthoritySigner: () => signer,
    },
    identityRepo,
    pgPool: okDb.pool,
    verify: deskVerify,
    now: () => now,
  });
  const okRes = new Res();
  await selfhostHandler(
    new Req({ turnKey: TURN_KEY, lease: initial.bundle.lease }) as unknown as IncomingMessage,
    okRes as unknown as ServerResponse,
    ctx,
  );
  assert.equal(okRes.statusCode, 200);
  const renewed = verifyTurnLease(okRes.json().lease, signer.publicKeyring(), now);
  assert.equal(renewed.securityEpoch, 9);
  assert.equal(renewed.expiresAt, now + TURN_LEASE_TTL_MS);
  assert.equal(okDb.sql.some((q) => /FROM remote_lease_epoch_scope/.test(q)), true);

  // 2) v5 selfhost + epoch touched this model -> 409 REMOTE_LEASE_REVOKED
  const revokedDb = fakeDesktopPool({ epoch: 10n, scope: false });
  const revokedHandler = createDesktopTurnLeaseRenewHandler({
    deps: {
      runtimeChannel: "v5",
      flavorIdentity: makeFlavor("ok", "selfhost"),
      getModelAuthoritySigner: () => signer,
    },
    identityRepo,
    pgPool: revokedDb.pool,
    verify: deskVerify,
    now: () => now,
  });
  const revokedRes = new Res();
  await revokedHandler(
    new Req({ turnKey: TURN_KEY, lease: initial.bundle.lease }) as unknown as IncomingMessage,
    revokedRes as unknown as ServerResponse,
    ctx,
  );
  assert.equal(revokedRes.statusCode, 409);
  assert.equal(revokedRes.json().error.code, "REMOTE_LEASE_REVOKED");
  assert.equal(revokedDb.sql.at(-1), "ROLLBACK");

  // 3) commercial or non-v5 or skipped flavor -> fails closed with MODEL_CONFIG_CHANGED, never queries scope table
  for (const deps of [
    { runtimeChannel: "v5", flavorIdentity: makeFlavor("ok", "commercial") },
    { runtimeChannel: "v3", flavorIdentity: makeFlavor("ok", "selfhost") },
    { runtimeChannel: "v5", flavorIdentity: makeFlavor("skipped", "selfhost") },
  ]) {
    const db = fakeDesktopPool({ epoch: 10n, scope: true });
    const handler = createDesktopTurnLeaseRenewHandler({
      deps: { ...deps, getModelAuthoritySigner: () => signer },
      identityRepo,
      pgPool: db.pool,
      verify: deskVerify,
      now: () => now,
    });
    const res = new Res();
    await handler(
      new Req({ turnKey: TURN_KEY, lease: initial.bundle.lease }) as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      ctx,
    );
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, "MODEL_CONFIG_CHANGED");
    assert.equal(db.sql.some((q) => /FROM remote_lease_epoch_scope/.test(q)), false);
  }
});
