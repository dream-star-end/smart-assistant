import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const GATEWAY_DIST = join(REPO_ROOT, "packages/gateway/dist");
const BUILD_SCRIPT = join(REPO_ROOT, "packages/gateway/scripts/build-oc-clis.sh");
const BIN_DIR = join(REPO_ROOT, "packages/commercial/agent-sandbox/platform-runtime/bin");

const PRECOMPILED_CLIS = [
  { name: "oc-lit", bundle: "oc-lit.cjs", src: "packages/gateway/src/ocLitCli.ts", usage: "usage: oc-lit", badExit: 1 },
  { name: "oc-cite", bundle: "oc-cite.cjs", src: "packages/gateway/src/ocCiteCli.ts", usage: "oc-cite verify", badExit: 1 },
  { name: "oc-ingest", bundle: "oc-ingest.cjs", src: "packages/gateway/src/ocIngestCli.ts", usage: "usage: oc-ingest", badExit: 1 },
  { name: "oc-litrag", bundle: "oc-litrag.cjs", src: "packages/gateway/src/ocLitragCli.ts", usage: "usage: oc-litrag", badExit: 1 },
  { name: "oc-task", bundle: "oc-task.cjs", src: "packages/gateway/src/ocTaskCli.ts", usage: "usage: oc-task", badExit: 2 },
] as const;

describe("precompiled research & task CLIs (oc-lit / oc-cite / oc-ingest / oc-litrag / oc-task)", () => {
  it("shell wrappers preserve SELF_ROOT, help-fast-path, precompiled CJS fast-path, and tsx fallback", () => {
    for (const cli of PRECOMPILED_CLIS) {
      const wrapperPath = join(BIN_DIR, `${cli.name}.sh`);
      const text = readFileSync(wrapperPath, "utf8");
      assert.match(text, /SELF_ROOT=/, `${cli.name}.sh must pin SELF_ROOT`);
      assert.match(text, /# help-fast-path/, `${cli.name}.sh must preserve help-fast-path`);
      assert.ok(
        text.includes(`/opt/openclaude/packages/gateway/dist/${cli.bundle}`),
        `${cli.name}.sh must prefer precompiled ${cli.bundle}`,
      );
      assert.ok(
        text.includes(`exec npx --no-install tsx ${cli.src} "$@"`),
        `${cli.name}.sh must keep tsx fallback`,
      );
    }
  });

  it("build-oc-clis.sh produces runnable CJS bundles with working --help and CJS main dispatch", () => {
    const missingAny = PRECOMPILED_CLIS.some((c) => !existsSync(join(GATEWAY_DIST, c.bundle)));
    if (missingAny) {
      execFileSync("bash", [BUILD_SCRIPT], { cwd: REPO_ROOT, stdio: "pipe" });
    }

    for (const cli of PRECOMPILED_CLIS) {
      const bundlePath = join(GATEWAY_DIST, cli.bundle);
      assert.ok(existsSync(bundlePath), `missing built bundle: ${bundlePath}`);

      const helpOut = execFileSync(process.execPath, [bundlePath, "--help"], {
        encoding: "utf8",
      });
      assert.ok(
        helpOut.includes(cli.usage),
        `${cli.bundle} --help should include "${cli.usage}", got: ${helpOut.slice(0, 120)}`,
      );

      // Verify CJS entrypoint guard actually runs main() for non-help args (catches import.meta.url regressions)
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [bundlePath, "__unknown_subcmd_probe__"], {
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch (err) {
        exitCode = (err as { status?: number }).status ?? -1;
      }
      assert.equal(
        exitCode,
        cli.badExit,
        `${cli.bundle} unknown subcommand should exit ${cli.badExit}, got ${exitCode}`,
      );
    }
  });
});
