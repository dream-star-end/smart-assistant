import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

const SOURCE_RE =
  /^source "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/(lib\/master-release\/[0-9a-zA-Z._-]+\.sh)"\r?$/gm;

export function readMasterReleaseLibSourceSync(repoRoot: string): string {
  const scriptsDir = path.join(repoRoot, "scripts");
  const entry = readFileSync(
    path.join(scriptsDir, "v5-selfhost-master-release-lib.sh"),
    "utf8",
  );
  return entry.replace(SOURCE_RE, (_line, rel: string) =>
    readFileSync(path.join(scriptsDir, rel), "utf8"),
  );
}

export async function readMasterReleaseLibSource(
  repoRoot: string,
): Promise<string> {
  const scriptsDir = path.join(repoRoot, "scripts");
  const entry = await readFile(
    path.join(scriptsDir, "v5-selfhost-master-release-lib.sh"),
    "utf8",
  );
  const matches = [...entry.matchAll(SOURCE_RE)];
  if (matches.length === 0) return entry;
  const parts: string[] = [];
  let last = 0;
  for (const m of matches) {
    const idx = m.index ?? 0;
    parts.push(entry.slice(last, idx));
    parts.push(await readFile(path.join(scriptsDir, m[1]), "utf8"));
    last = idx + m[0].length;
  }
  parts.push(entry.slice(last));
  return parts.join("");
}
