import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "__tests__") continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out.sort();
}

/** 去掉注释与字符串/模板字面量内容，只保留可执行代码里的标识符。 */
function stripNonCode(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/`(?:\\.|[^`\\])*`/g, "``");
}

const FORBIDDEN = [
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "BroadcastChannel",
  "navigator",
  "location",
  "HTMLElement",
  "requestAnimationFrame",
  "MutationObserver",
  "IntersectionObserver",
  "Worker",
  "XMLHttpRequest",
  "IDBFactory",
  "IDBDatabase",
];
const FORBIDDEN_RE = new RegExp(`(?<![\\w$.])(?:${FORBIDDEN.join("|")})(?![\\w$])(?!\\s*\\??:)`);

describe("client-core is zero-DOM", () => {
  const files = walk(SRC);

  it("has files to check", () => {
    assert.ok(files.length > 50, `expected the migrated modules, got ${files.length}`);
  });

  it("no source file references a browser global or React/DOM package", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const code = stripNonCode(readFileSync(file, "utf8"));
      const hit = FORBIDDEN_RE.exec(code);
      if (hit) offenders.push(`${relative(SRC, file)}: ${hit[0]}`);
      if (/from\s+["'](?:react|react-dom|lucide-react|vite)(?:\/[^"']*)?["']/.test(readFileSync(file, "utf8"))) {
        offenders.push(`${relative(SRC, file)}: UI import`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  it("never reaches into web-react by relative path", () => {
    const offenders = files.filter((file) => /["'](?:\.\.\/)+(?:web-react|packages\/web-react)\b/.test(readFileSync(file, "utf8")));
    assert.deepEqual(offenders.map((f) => relative(SRC, f)), []);
  });

  it("every module can be imported and evaluated in a bare Node process", async () => {
    const g = globalThis as Record<string, unknown>;
    for (const name of ["window", "document", "localStorage", "indexedDB", "BroadcastChannel", "navigator"]) {
      if (name === "navigator" || name === "BroadcastChannel") continue; // Node 20/22 expose these natively; checked statically above
      assert.equal(g[name], undefined, `test host must be DOM-free: ${name}`);
    }
    const failures: string[] = [];
    for (const file of files) {
      if (file.endsWith(".d.ts")) continue;
      try {
        await import(pathToFileURL(file).href);
      } catch (error) {
        failures.push(`${relative(SRC, file)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    assert.deepEqual(failures, []);
  });
});
