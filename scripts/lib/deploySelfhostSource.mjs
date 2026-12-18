import { readFileSync } from "node:fs";
import path from "node:path";

const SOURCE_RE =
  /^source "\$SCRIPT_DIR\/(lib\/deploy-selfhost\/[0-9a-zA-Z._-]+\.sh)"\r?$/gm;

export function readDeploySelfhostSourceSync(repoRoot) {
  const scriptsDir = path.join(repoRoot, "scripts");
  const entry = readFileSync(
    path.join(scriptsDir, "deploy-v5-selfhost.sh"),
    "utf8",
  );
  return entry.replace(SOURCE_RE, (_line, rel) =>
    readFileSync(path.join(scriptsDir, rel), "utf8"),
  );
}
