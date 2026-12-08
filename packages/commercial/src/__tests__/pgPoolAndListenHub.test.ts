import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import {
  DEFAULT_PG_POOL_MAX,
  MAX_PG_POOL_MAX,
  MIN_PG_POOL_MAX,
  resolvePgPoolMax,
} from "../db/index.js";
import {
  PG_LISTEN_HUB_APPLICATION_NAME,
  PgListenHub,
  isSharedPgListenHubDisabled,
  type PgListenClientLike,
} from "../db/pgListenHub.js";
import { PricingCache } from "../billing/pricing.js";
import {
  CATALOG_CHANNEL,
  EPOCH_CHANNEL,
  ModelCatalogCache,
} from "../billing/modelCatalog.js";

class FakeListenClient extends EventEmitter implements PgListenClientLike {
  readonly queries: string[] = [];
  connected = false;
  ended = false;
  failConnect = false;

  constructor(
    readonly connectionString: string,
    readonly applicationName: string,
  ) {
    super();
  }

  async connect(): Promise<void> {
    if (this.failConnect) throw new Error("fake connect failed");
    this.connected = true;
  }

  async query(sql: string): Promise<void> {
    this.queries.push(sql);
  }

  async end(): Promise<void> {
    this.ended = true;
  }

  emitNotification(channel: string, payload?: string): void {
    this.emit("notification", { channel, payload });
  }

  emitDisconnect(err?: Error): void {
    if (err) this.emit("error", err);
    this.emit("end");
  }
}

describe("resolvePgPoolMax (OCV5-1145 1.3)", () => {
  test("defaults to 50 when unset and accepts integer values in [5..50]", () => {
    assert.equal(resolvePgPoolMax(undefined), DEFAULT_PG_POOL_MAX);
    assert.equal(resolvePgPoolMax(""), DEFAULT_PG_POOL_MAX);
    assert.equal(resolvePgPoolMax("5"), MIN_PG_POOL_MAX);
    assert.equal(resolvePgPoolMax("20"), 20);
    assert.equal(resolvePgPoolMax(50), MAX_PG_POOL_MAX);
  });

  test("rejects out-of-range and non-integer COMMERCIAL_PG_POOL_MAX values", () => {
    assert.throws(() => resolvePgPoolMax("4"), RangeError);
    assert.throws(() => resolvePgPoolMax("51"), RangeError);
    assert.throws(() => resolvePgPoolMax("0"), RangeError);
    assert.throws(() => resolvePgPoolMax("-10"), RangeError);
    assert.throws(() => resolvePgPoolMax("12.5"), RangeError);
    assert.throws(() => resolvePgPoolMax("abc"), RangeError);
  });
});

describe("PgListenHub (OCV5-1145 1.3)", () => {
  test("multiplexes PricingCache and ModelCatalogCache onto a single shared LISTEN client and closes on last unsubscribe", async () => {
    const clients: FakeListenClient[] = [];
    const hub = new PgListenHub({
      connectionString: "postgres://fake/db",
      baseReconnectMs: 15,
      maxReconnectMs: 50,
      createClient: (cs, appName) => {
        const c = new FakeListenClient(cs, appName);
        clients.push(c);
        return c;
      },
    });

    const pricing = new PricingCache();
    let pricingReloads = 0;
    pricing.load = async () => {
      pricingReloads += 1;
    };

    const catalog = new ModelCatalogCache();
    let catalogRebuilds = 0;
    catalog.rebuild = async () => {
      catalogRebuilds += 1;
      const snap = {
        securityEpoch: BigInt(catalogRebuilds),
        executionRevision: "r",
        billingRevision: "b",
        entries: new Map(),
        aliases: new Map(),
        loadedAt: Date.now(),
      };
      catalog._setForTests(snap as never);
      return snap as never;
    };

    await Promise.all([
      pricing.startListener("postgres://fake/db", { hub }),
      catalog.startListener("postgres://fake/db", { hub }),
    ]);

    assert.equal(clients.length, 1, "pricing + modelCatalog must share a single pg.Client");
    assert.equal(clients[0]!.applicationName, PG_LISTEN_HUB_APPLICATION_NAME);
    assert.deepEqual(
      new Set(clients[0]!.queries),
      new Set([
        "LISTEN pricing_changed",
        `LISTEN ${CATALOG_CHANNEL}`,
        `LISTEN ${EPOCH_CHANNEL}`,
      ]),
    );

    clients[0]!.emitNotification("pricing_changed");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pricingReloads, 1);
    assert.equal(catalogRebuilds, 0);

    clients[0]!.emitNotification(CATALOG_CHANNEL);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pricingReloads, 2);
    assert.equal(catalogRebuilds, 1);

    // Stopping only pricing keeps the shared connection alive for modelCatalog
    await pricing.stopListener();
    assert.equal(clients[0]!.ended, false);
    assert.equal(clients[0]!.queries.includes("UNLISTEN pricing_changed"), true);
    assert.equal(clients[0]!.queries.includes(`UNLISTEN ${CATALOG_CHANNEL}`), false);

    // Stopping modelCatalog drops subscriber count to 0 and closes the shared client
    await catalog.stopListener();
    assert.equal(clients[0]!.ended, true);
    assert.equal(hub.subscriberCount(), 0);
    assert.equal(hub.isConnected(), false);
  });

  test("reconnects with backoff after unexpected disconnect and invokes onReconnect full refresh", async () => {
    const clients: FakeListenClient[] = [];
    let attempt = 0;
    const hub = new PgListenHub({
      connectionString: "postgres://fake/db",
      baseReconnectMs: 15,
      maxReconnectMs: 60,
      createClient: (cs, appName) => {
        attempt += 1;
        const c = new FakeListenClient(cs, appName);
        if (attempt === 2) c.failConnect = true; // first reconnect fails, second succeeds
        clients.push(c);
        return c;
      },
    });

    let reconnects = 0;
    const errors: unknown[] = [];
    const sub = await hub.subscribeChannel({
      channel: "pricing_changed",
      onNotification: () => {},
      onReconnect: () => {
        reconnects += 1;
      },
      onError: (err) => errors.push(err),
    });

    assert.equal(clients.length, 1);
    clients[0]!.emitDisconnect(new Error("connection terminated unexpectedly"));

    const deadline = Date.now() + 1500;
    while (reconnects < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(reconnects, 1, "must trigger onReconnect full refresh after reconnect");
    assert.ok(clients.length >= 3, "expected retry after failed reconnect attempt");
    assert.ok(errors.length >= 1);
    assert.deepEqual(clients[clients.length - 1]!.queries, ["LISTEN pricing_changed"]);

    await sub.unsubscribe();
    assert.equal(clients[clients.length - 1]!.ended, true);
  });

  test("respects COMMERCIAL_PG_LISTEN_HUB_DISABLED fallback flag", () => {
    assert.equal(isSharedPgListenHubDisabled(undefined), false);
    assert.equal(isSharedPgListenHubDisabled("0"), false);
    assert.equal(isSharedPgListenHubDisabled("1"), true);
  });
});
