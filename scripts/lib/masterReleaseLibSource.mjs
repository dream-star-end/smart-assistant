import { readFileSync } from "node:fs";
import path from "node:path";

const SOURCE_RE =
  /^source "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/(lib\/master-release\/[0-9a-zA-Z._-]+\.sh)"\r?$/gm;

export function readMasterReleaseLibSourceSync(repoRoot) {
  const scriptsDir = path.join(repoRoot, "scripts");
  const entry = readFileSync(
    path.join(scriptsDir, "v5-selfhost-master-release-lib.sh"),
    "utf8",
  );
  return entry.replace(SOURCE_RE, (_line, rel) =>
    readFileSync(path.join(scriptsDir, rel), "utf8"),
  );
}
