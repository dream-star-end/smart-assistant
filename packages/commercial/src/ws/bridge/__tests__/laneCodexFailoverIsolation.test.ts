import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  isMasterEngineLocalTurnExempt,
  resolveMasterFailoverRoutable,
} from "../laneCodex.js";
import type { BridgeConnectionCtx } from "../types.js";

function makeAuthorityCtx(opts: {
  activeModels?: ReadonlySet<string>;
  aliases?: ReadonlyMap<string, string>;
  throwOnAssertFresh?: boolean;
}): Pick<BridgeConnectionCtx, "authorityDeps"> {
  const activeModels = opts.activeModels ?? new Set<string>();
  const aliases = opts.aliases ?? new Map<string, string>();
  return {
    authorityDeps: {
      catalog: {
        async assertFresh() {
          if (opts.throwOnAssertFresh) {
            throw new Error("catalog refresh unavailable");
          }
          return {
            aliasToCanonical: (candidate: string) => aliases.get(candidate) ?? candidate,
            resolve: (canonical: string) => (activeModels.has(canonical) ? { modelId: canonical } : null),
          };
        },
      },
    } as unknown as NonNullable<BridgeConnectionCtx["authorityDeps"]>,
  };
}

describe("laneCodex master failover remote-model isolation", () => {
  test("fails closed (() => false) when authorityDeps is missing or catalog.assertFresh throws", async () => {
    const noDepsRoutable = await resolveMasterFailoverRoutable(
      { authorityDeps: undefined },
      { OC_SELFHOST_ENGINE_LOCAL_TURNS: "1" },
    );
    assert.equal(noDepsRoutable("antigravity-gemini-4-neon"), false);
    assert.equal(noDepsRoutable("antigravity-gemini-4-neon-remote"), false);

    const errRoutable = await resolveMasterFailoverRoutable(
      makeAuthorityCtx({ throwOnAssertFresh: true }),
      {},
    );
    assert.equal(errRoutable("antigravity-gemini-4-neon"), false);
    assert.equal(errRoutable("antigravity-gemini-4-neon-remote"), false);
  });

  test("commercial mode (!isMasterEngineLocalTurnExempt) rejects all -remote candidates and aliases", async () => {
    const commercialEnv = {};
    assert.equal(isMasterEngineLocalTurnExempt(commercialEnv), false);

    const ctx = makeAuthorityCtx({
      activeModels: new Set([
        "antigravity-gemini-4-neon",
        "antigravity-gemini-4-neon-remote",
        "antigravity-gemini-4-hydrogen-remote",
      ]),
      aliases: new Map([["agy-remote-alias", "antigravity-gemini-4-neon-remote"]]),
    });

    const isRoutable = await resolveMasterFailoverRoutable(ctx, commercialEnv);
    assert.equal(isRoutable("antigravity-gemini-4-neon"), true);
    assert.equal(isRoutable("antigravity-gemini-4-carbon"), false);
    assert.equal(isRoutable("antigravity-gemini-4-neon-remote"), false);
    assert.equal(isRoutable("antigravity-gemini-4-hydrogen-remote"), false);
    assert.equal(isRoutable("ANTIGRAVITY-GEMINI-4-NEON-REMOTE"), false);
    assert.equal(isRoutable("agy-remote-alias"), false);
  });

  test("selfhost mode (OC_SELFHOST_ENGINE_LOCAL_TURNS=1) delegates to catalog active set", async () => {
    const selfhostEnv = { OC_SELFHOST_ENGINE_LOCAL_TURNS: "1" };
    assert.equal(isMasterEngineLocalTurnExempt(selfhostEnv), true);

    const ctx = makeAuthorityCtx({
      activeModels: new Set(["antigravity-gemini-4-neon", "antigravity-gemini-4-neon-remote"]),
    });

    const isRoutable = await resolveMasterFailoverRoutable(ctx, selfhostEnv);
    assert.equal(isRoutable("antigravity-gemini-4-neon"), true);
    assert.equal(isRoutable("antigravity-gemini-4-neon-remote"), true);
    assert.equal(isRoutable("antigravity-gemini-4-hydrogen-remote"), false);
  });
});
