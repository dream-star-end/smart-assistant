import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CommercialBootstrapRegistry,
  type BootstrapDisposeError,
} from "../bootstrap/moduleRegistry.js";

describe("CommercialBootstrapRegistry", () => {
  test("registers modules in declared sequential order and disposes in strict reverse order", async () => {
    const events: string[] = [];
    const ctx = { order: events };

    const registry = new CommercialBootstrapRegistry<typeof ctx>().addAll([
      {
        name: "db",
        async register(c) {
          await Promise.resolve();
          c.order.push("register:db");
        },
        async dispose(c) {
          await Promise.resolve();
          c.order.push("dispose:db");
        },
      },
      {
        name: "proxy",
        register(c) {
          c.order.push("register:proxy");
        },
        dispose(c) {
          c.order.push("dispose:proxy");
        },
      },
      {
        name: "schedulers",
        async register(c) {
          c.order.push("register:schedulers");
        },
        async dispose(c) {
          c.order.push("dispose:schedulers");
        },
      },
    ]);

    assert.deepEqual(registry.names(), ["db", "proxy", "schedulers"]);
    await registry.startAll(ctx);
    assert.deepEqual(registry.registeredNames(), ["db", "proxy", "schedulers"]);

    const disposeErrors = await registry.disposeAll(ctx);
    assert.deepEqual(disposeErrors, []);
    assert.deepEqual(registry.registeredNames(), []);
    assert.deepEqual(events, [
      "register:db",
      "register:proxy",
      "register:schedulers",
      "dispose:schedulers",
      "dispose:proxy",
      "dispose:db",
    ]);
  });

  test("rejects duplicate or empty module names and additions after startAll", async () => {
    const registry = new CommercialBootstrapRegistry<Record<string, never>>();
    assert.throws(() => registry.add({ name: "   ", register() {} }), /non-empty/);
    registry.add({ name: "alpha", register() {} });
    assert.throws(() => registry.add({ name: "alpha", register() {} }), /duplicate/);

    await registry.startAll({});
    assert.throws(() => registry.add({ name: "beta", register() {} }), /after startAll/);
    await assert.rejects(() => registry.startAll({}), /already called/);
  });

  test("preserves fail-fast startup semantics by default and supports rollbackOnError", async () => {
    const events: string[] = [];
    const registryNoRollback = new CommercialBootstrapRegistry<string[]>().addAll([
      {
        name: "first",
        register(c) {
          c.push("register:first");
        },
        dispose(c) {
          c.push("dispose:first");
        },
      },
      {
        name: "second",
        register() {
          throw new Error("boom-no-rollback");
        },
        dispose(c) {
          c.push("dispose:second");
        },
      },
    ]);

    await assert.rejects(() => registryNoRollback.startAll(events), /boom-no-rollback/);
    assert.deepEqual(events, ["register:first"]);
    assert.deepEqual(registryNoRollback.registeredNames(), ["first"]);

    const rollbackEvents: string[] = [];
    const registryWithRollback = new CommercialBootstrapRegistry<string[]>().addAll([
      {
        name: "first",
        register(c) {
          c.push("register:first");
        },
        dispose(c) {
          c.push("dispose:first");
        },
      },
      {
        name: "second",
        register(c) {
          c.push("register:second");
        },
        dispose(c) {
          c.push("dispose:second");
        },
      },
      {
        name: "third",
        register() {
          throw new Error("boom-with-rollback");
        },
      },
    ]);

    await assert.rejects(
      () => registryWithRollback.startAll(rollbackEvents, { rollbackOnError: true }),
      /boom-with-rollback/,
    );
    assert.deepEqual(rollbackEvents, [
      "register:first",
      "register:second",
      "dispose:second",
      "dispose:first",
    ]);
    assert.deepEqual(registryWithRollback.registeredNames(), []);
  });

  test("isolates disposal errors so earlier modules still dispose", async () => {
    const events: string[] = [];
    const observed: BootstrapDisposeError[] = [];
    const registry = new CommercialBootstrapRegistry<string[]>().addAll([
      {
        name: "first",
        register() {},
        dispose(c) {
          c.push("dispose:first");
        },
      },
      {
        name: "second",
        register() {},
        dispose() {
          throw new Error("dispose-second-failed");
        },
      },
      {
        name: "third",
        register() {},
        dispose(c) {
          c.push("dispose:third");
        },
      },
    ]);

    await registry.startAll(events);
    const errors = await registry.disposeAll(events, (err) => observed.push(err));
    assert.deepEqual(events, ["dispose:third", "dispose:first"]);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.module, "second");
    assert.equal(observed.length, 1);
  });
});
