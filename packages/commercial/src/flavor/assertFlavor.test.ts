import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hostFlavorInputs } from "../configRegistry/instanceDirectories.js";
import { FlavorIdentityError as PolicyError, isDogfoodEnv as policyIsDogfood } from "./identityPolicy.js";

import {
  FlavorIdentityError,
  assertAllows,
  assertFlavorForMigrate,
  assertFlavorIdentity,
  isDogfoodEnv,
  isProdEnv,
  parseFlavorManifest,
  pathMatchesExpectedRoot,
} from "./assertFlavor.js";

test("host flavor adapter keeps policy identity and projects only the five proof inputs", () => {
  assert.equal(FlavorIdentityError, PolicyError);
  assert.equal(isDogfoodEnv, policyIsDogfood);
  const proof = {
    OC_SELFHOST_ENGINE_LOCAL_TURNS: "1",
    SELFHOST_CURSOR_EGRESS: "",
    OC_SELFHOST_CURSOR_EGRESS: "0",
    PGOPTIONS: " -c openclaude.migration_profile=v5-selfhost ",
    DATABASE_URL: undefined,
  };
  const projected = hostFlavorInputs({
    ...proof,
    get OTHER_SETTING(): string { throw new Error("unrelated setting read"); },
  });
  assert.deepEqual(projected, proof);
});

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

type Case = {
  name: string;
  manifest: string;
  hostname: string;
  installRoot: string;
  dbName: string;
  env: Record<string, string>;
  sidecar18992?: boolean;
  expect: "pass" | "fail";
  errorContains?: string;
};

const cases = JSON.parse(readFileSync(path.join(fixtures, "cases.json"), "utf8")) as Case[];

function writeFixture(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "flavor-case-"));
  const manifestPath = path.join(dir, "flavor.manifest.json");
  writeFileSync(manifestPath, readFileSync(path.join(fixtures, name)));
  return manifestPath;
}

describe("parseFlavorManifest", () => {
  test("accepts valid selfhost and commercial fixtures", () => {
    parseFlavorManifest(JSON.parse(readFileSync(path.join(fixtures, "valid-selfhost.json"), "utf8")));
    parseFlavorManifest(JSON.parse(readFileSync(path.join(fixtures, "valid-commercial.json"), "utf8")));
  });

  test("rejects cross-builder and missing fields", () => {
    assert.throws(
      () => parseFlavorManifest(JSON.parse(readFileSync(path.join(fixtures, "cross-builder.json"), "utf8"))),
      FlavorIdentityError,
    );
    assert.throws(
      () => parseFlavorManifest(JSON.parse(readFileSync(path.join(fixtures, "missing-field.json"), "utf8"))),
      /missing fields/,
    );
  });
});

describe("assertFlavorIdentity fixtures", () => {
  for (const item of cases) {
    test(item.name, () => {
      const signals = {
        manifestPath: writeFixture(item.manifest),
        hostname: item.hostname,
        installRoot: item.installRoot,
        dbName: item.dbName,
        env: { ...item.env, OC_FLAVOR_DOCKERENV: "0" },
        sidecar18992: item.sidecar18992 === true,
        dockerenv: false,
      };
      if (item.expect === "pass") {
        const got = assertFlavorIdentity(signals);
        assert.equal(got.status, "ok");
      } else {
        assert.throws(
          () => assertFlavorIdentity(signals),
          (err: unknown) => {
            assert.ok(err instanceof FlavorIdentityError, String(err));
            if (item.errorContains) assert.match((err as Error).message, new RegExp(item.errorContains));
            return true;
          },
        );
      }
    });
  }
});

describe("commercial mainland host cj-volc-gz", () => {
  test("commercial manifest on cj-volc-gz passes identity", () => {
    const got = assertFlavorIdentity({
      manifestPath: writeFixture("valid-commercial.json"),
      hostname: "cj-volc-gz",
      installRoot: "/opt/openclaude/openclaude-v5",
      dbName: "openclaude",
      env: { OC_FLAVOR_DOCKERENV: "0" },
      dockerenv: false,
    });
    assert.equal(got.status, "ok");
  });

  test("selfhost manifest in a container on cj-volc-gz fails as other-flavor host", () => {
    assert.throws(
      () => assertFlavorIdentity({
        manifestPath: writeFixture("valid-selfhost.json"),
        hostname: "cj-volc-gz",
        installRoot: "/opt/openclaude/openclaude-v5-selfhost",
        dbName: "openclaude_v5_selfhost",
        dockerenv: true,
        env: {},
      }),
      /belongs to the other flavor/,
    );
  });
});

describe("missing manifest", () => {
  // Resolve generation inside the fixture too: a real installation may already
  // carry a .complete seal, in which case absence must fail closed.
  test("skips when no manifest is present", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "flavor-none-"));
    const got = assertFlavorIdentity({
      manifestPath: path.join(dir, "flavor.manifest.json"),
      hostname: "kl-mirror",
      installRoot: dir,
      env: {},
      dockerenv: false,
    });
    assert.equal(got.status, "skipped");
  });

  test("fail-closed when required", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "flavor-req-"));
    assert.throws(
      () => assertFlavorIdentity({
        manifestPath: path.join(dir, "flavor.manifest.json"),
        hostname: "kl-mirror",
        installRoot: dir,
        env: { OC_FLAVOR_GUARD_REQUIRED: "1" },
        required: true,
        dockerenv: false,
      }),
      /missing/,
    );
  });
});

describe("assertAllows", () => {
  test("selfhost unit-install allowed; commercial denied", () => {
    const ok = assertAllows("selfhost-unit-install", {
      manifestPath: writeFixture("valid-selfhost.json"),
      hostname: "v3-dev-sg",
      installRoot: "/opt/openclaude/openclaude-v5-selfhost",
      env: { OC_FLAVOR_DOCKERENV: "0" },
      dockerenv: false,
    });
    assert.equal(ok.status, "ok");
    assert.throws(
      () => assertAllows("selfhost-unit-install", {
        manifestPath: writeFixture("valid-commercial.json"),
        hostname: "kl-mirror",
        installRoot: "/opt/openclaude/openclaude-v5",
        env: { OC_FLAVOR_DOCKERENV: "0" },
        dockerenv: false,
      }),
      /forbidden/,
    );
  });

  test("cursor egress needs explicit flag even on selfhost", () => {
    const selfPath = writeFixture("valid-selfhost.json");
    const base = {
      manifestPath: selfPath,
      hostname: "v3-dev-sg",
      installRoot: "/opt/openclaude/openclaude-v5-selfhost",
      dockerenv: false,
    };
    assert.throws(
      () => assertAllows("selfhost-cursor-egress", { ...base, env: { OC_FLAVOR_DOCKERENV: "0" } }),
      /SELFHOST_CURSOR_EGRESS/,
    );
    const ok = assertAllows("selfhost-cursor-egress", {
      ...base,
      env: { OC_FLAVOR_DOCKERENV: "0", SELFHOST_CURSOR_EGRESS: "1" },
    });
    assert.equal(ok.status, "ok");
  });
});

describe("assertFlavorForMigrate", () => {
  test("commercial + inherited v5-selfhost profile throws before querying DB", async () => {
    let queried = false;
    await assert.rejects(
      () => assertFlavorForMigrate(
        {
          manifestPath: writeFixture("valid-commercial.json"),
          hostname: "kl-mirror",
          installRoot: "/opt/openclaude/openclaude-v5",
          env: {
            OC_FLAVOR_DOCKERENV: "0",
            PGOPTIONS: "-c openclaude.migration_profile=v5-selfhost",
          },
          dockerenv: false,
        },
        async () => {
          queried = true;
          return { dbName: "openclaude", dbProfile: "v5-selfhost" };
        },
      ),
      /cannot be upgraded/,
    );
    assert.equal(queried, false, "must not query current_database after identity fail");
  });

  test("selfhost + expected db + profile is allowed", async () => {
    const got = await assertFlavorForMigrate({
      manifestPath: writeFixture("valid-selfhost.json"),
      hostname: "v3-dev-sg",
      installRoot: "/opt/openclaude/openclaude-v5-selfhost",
      dbName: "openclaude_v5_selfhost",
      dbProfile: "v5-selfhost",
      env: {
        PGOPTIONS: "-c openclaude.migration_profile=v5-selfhost",
      },
      dockerenv: false,
    });
    assert.equal(got.status, "ok");
  });

  test("B4: commercial + DATABASE_URL options profile fails without querying", async () => {
    let queried = false;
    await assert.rejects(
      () => assertFlavorForMigrate(
        {
          manifestPath: writeFixture("valid-commercial.json"),
          hostname: "kl-mirror",
          installRoot: "/opt/openclaude/openclaude-v5",
          dockerenv: false,
          env: {
            DATABASE_URL: "postgres://x@127.0.0.1:5432/openclaude?options=-c%20openclaude.migration_profile%3Dv5-selfhost",
          },
        },
        async () => {
          queried = true;
          return { dbName: "openclaude", dbProfile: "" };
        },
      ),
      /cannot be upgraded/,
    );
    assert.equal(queried, false);
  });

  test("B4: commercial session profile v5-selfhost fails even with clean PGOPTIONS", async () => {
    await assert.rejects(
      () => assertFlavorForMigrate({
        manifestPath: writeFixture("valid-commercial.json"),
        hostname: "kl-mirror",
        installRoot: "/opt/openclaude/openclaude-v5",
        dbName: "openclaude",
        dbProfile: "v5-selfhost",
        dockerenv: false,
        env: {},
      }),
      /v5-selfhost/,
    );
  });
});

describe("adversarial identity", () => {
  test("B1: OC_FLAVOR_HOSTNAME env cannot mint selfhost identity", () => {
    assert.throws(
      () => assertFlavorIdentity({
        manifestPath: writeFixture("valid-selfhost.json"),
        hostname: "not-a-flavor-host",
        installRoot: "/opt/openclaude/openclaude-v5-selfhost",
        dockerenv: false,
        env: { OC_FLAVOR_HOSTNAME: "v3-dev-sg" },
      }),
      /hostname/,
    );
  });

  test("B2: generation=1 missing manifest is fail-closed", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "flavor-gen-"));
    assert.throws(
      () => assertFlavorIdentity({
        manifestPath: path.join(dir, "flavor.manifest.json"),
        hostname: "kl-mirror",
        installRoot: "/opt/openclaude/openclaude-v5",
        dockerenv: false,
        generation: 1,
      }),
      /guardGeneration/,
    );
  });

  test("B2: commercial .complete generation fail-closes stripped manifest", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "flavor-complete-gen-"));
    writeFileSync(path.join(dir, ".complete"), JSON.stringify({
      schemaVersion: 2,
      flavorGuardGeneration: 1,
    }));
    assert.throws(
      () => assertFlavorIdentity({
        installRoot: dir,
        hostname: "kl-mirror",
        dockerenv: false,
      }),
      /guardGeneration/,
    );
  });

  test("B3: schema boolean true is rejected", () => {
    assert.throws(
      () => parseFlavorManifest(JSON.parse(readFileSync(path.join(fixtures, "schema-bool-true.json"), "utf8"))),
      /schema must be integer/,
    );
  });

  test("OCV5-854: dual-slot -slot-A and -slot-B symlinks match expectedRoots while invalid slots reject", () => {
    assert.equal(pathMatchesExpectedRoot("/opt/openclaude/openclaude-v5-selfhost-slot-A", ["/opt/openclaude/openclaude-v5-selfhost"]), true);
    assert.equal(pathMatchesExpectedRoot("/opt/openclaude/openclaude-v5-selfhost-slot-B/scripts/lib", ["/opt/openclaude/openclaude-v5-selfhost"]), true);
    assert.equal(pathMatchesExpectedRoot("/opt/openclaude/openclaude-v5-selfhost-slot-C", ["/opt/openclaude/openclaude-v5-selfhost"]), false);
    assert.equal(pathMatchesExpectedRoot("/opt/openclaude/openclaude-v5-slot-B", ["/opt/openclaude/openclaude-v5-selfhost"]), false);
  });
});

describe("OCV5-1163 deployEnv dual-compat hard lock (dogfood | prod)", () => {
  test("accepts dual deployEnv=dogfood manifest and enforces exact v5-selfhost profile for historical 0210 safety", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "flavor-dogfood-"));
    const manifestPath = path.join(dir, "flavor.manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        flavor: "selfhost",
        deployEnv: "dogfood",
        sourceCommit: "a".repeat(40),
        builder: "deploy-v5-selfhost.sh",
        expectedHosts: ["v3-dev-sg"],
        expectedRoots: ["/opt/openclaude/openclaude-v5-selfhost"],
        expectedDbNames: ["openclaude_v5_selfhost"],
        guardGeneration: 1,
      }),
    );
    const id = assertFlavorIdentity({
      manifestPath,
      hostname: "v3-dev-sg",
      installRoot: "/opt/openclaude/openclaude-v5-selfhost",
      dbName: "openclaude_v5_selfhost",
      dockerenv: false,
      env: {},
    });
    assert.equal(id.status, "ok");
    if (id.status === "ok") {
      assert.equal(id.deployEnv, "dogfood");
      assert.equal(id.flavor, "selfhost");
    }
    const allowed = assertAllows("dogfood-host-channel", {
      manifestPath,
      hostname: "v3-dev-sg",
      installRoot: "/opt/openclaude/openclaude-v5-selfhost",
      dockerenv: false,
      env: {},
    });
    assert.equal(allowed.status, "ok");
    await assert.rejects(
      () =>
        assertFlavorForMigrate({
          manifestPath,
          hostname: "v3-dev-sg",
          installRoot: "/opt/openclaude/openclaude-v5-selfhost",
          dbName: "openclaude_v5_selfhost",
          dbProfile: "",
          dockerenv: false,
          env: {},
        }),
      /requires exact session profile "v5-selfhost"/,
    );
    // Whitespace-padded profile would bypass historical 0210 exact equality check in PG — must reject.
    await assert.rejects(
      () =>
        assertFlavorForMigrate({
          manifestPath,
          hostname: "v3-dev-sg",
          installRoot: "/opt/openclaude/openclaude-v5-selfhost",
          dbName: "openclaude_v5_selfhost",
          dbProfile: " v5-selfhost ",
          dockerenv: false,
          env: {},
        }),
      /requires exact session profile "v5-selfhost"/,
    );
    // Commercial prod still conservatively rejects whitespace-padded v5-selfhost profile.
    await assert.rejects(
      () =>
        assertFlavorForMigrate({
          manifestPath: writeFixture("valid-commercial.json"),
          hostname: "kl-mirror",
          installRoot: "/opt/openclaude/openclaude-v5",
          dbName: "openclaude",
          dbProfile: " v5-selfhost ",
          dockerenv: false,
          env: {},
        }),
      /cannot be upgraded|v5-selfhost/,
    );
    const mig = await assertFlavorForMigrate({
      manifestPath,
      hostname: "v3-dev-sg",
      installRoot: "/opt/openclaude/openclaude-v5-selfhost",
      dbName: "openclaude_v5_selfhost",
      dbProfile: "v5-selfhost",
      dockerenv: false,
      env: { PGOPTIONS: "-c openclaude.migration_profile=v5-selfhost" },
    });
    assert.equal(mig.status, "ok");
  });

  test("rejects flavor/deployEnv mismatch and keeps prod fail-closed on dogfood effects & selfhost DB", () => {
    assert.throws(
      () =>
        parseFlavorManifest({
          schema: 1,
          flavor: "commercial",
          deployEnv: "dogfood",
          sourceCommit: "b".repeat(40),
          builder: "deploy-v5.sh",
          expectedHosts: ["kl-mirror"],
          expectedRoots: ["/opt/openclaude/openclaude-v5"],
          expectedDbNames: ["openclaude"],
          guardGeneration: 1,
        }),
      /deployEnv mismatch/,
    );
    assert.throws(
      () =>
        assertAllows("dogfood-host-channel", {
          manifestPath: writeFixture("valid-commercial.json"),
          hostname: "kl-mirror",
          installRoot: "/opt/openclaude/openclaude-v5",
          dockerenv: false,
          env: {},
        }),
      /forbidden/,
    );
  });
});

describe("isDogfoodEnv / isProdEnv (deployEnv hard-lock helpers)", () => {
  test("only a proven status=ok identity can be dogfood or prod", () => {
    for (const id of [null, undefined, { status: "skipped" }, { status: "failed", flavor: "selfhost" }]) {
      assert.equal(isDogfoodEnv(id), false);
      assert.equal(isProdEnv(id), false);
    }
  });

  test("deployEnv is authoritative; legacy flavor maps selfhost->dogfood, commercial->prod", () => {
    assert.equal(isDogfoodEnv({ status: "ok", deployEnv: "dogfood" }), true);
    assert.equal(isProdEnv({ status: "ok", deployEnv: "dogfood" }), false);
    assert.equal(isProdEnv({ status: "ok", deployEnv: "prod" }), true);
    assert.equal(isDogfoodEnv({ status: "ok", deployEnv: "prod" }), false);
    assert.equal(isDogfoodEnv({ status: "ok", flavor: "selfhost" }), true);
    assert.equal(isProdEnv({ status: "ok", flavor: "commercial" }), true);
    assert.equal(isDogfoodEnv({ status: "ok", flavor: "commercial" }), false);
  });

  test("unknown / malformed values fail closed for both helpers", () => {
    assert.equal(isDogfoodEnv({ status: "ok" }), false);
    assert.equal(isProdEnv({ status: "ok" }), false);
    assert.equal(isDogfoodEnv({ status: "ok", flavor: "selfhost", deployEnv: "staging" }), false);
    assert.equal(isProdEnv({ status: "ok", flavor: "commercial", deployEnv: "staging" }), false);
    assert.equal(isDogfoodEnv({ status: "ok", flavor: "weird" }), false);
  });
});
