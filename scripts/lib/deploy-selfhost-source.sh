# shellcheck shell=bash
# Expand scripts/deploy-v5-selfhost.sh with its sourced lib/deploy-selfhost/*.sh modules in place.
# Used by shell unit tests that extract individual functions via awk/sed/python.
deploy_selfhost_expand_source() { # <deploy-script-path>
  local deploy_path="$1"
  local scripts_dir
  scripts_dir="$(cd "$(dirname "$deploy_path")" && pwd)"
  python3 - "$deploy_path" "$scripts_dir" <<'PY'
import re, sys
from pathlib import Path

deploy_path = Path(sys.argv[1])
scripts_dir = Path(sys.argv[2])
src = deploy_path.read_text(encoding="utf-8")
pattern = re.compile(
    r'^source "\$SCRIPT_DIR/(lib/deploy-selfhost/[0-9a-zA-Z._-]+\.sh)"\r?$',
    re.MULTILINE,
)
sys.stdout.write(pattern.sub(lambda m: (scripts_dir / m.group(1)).read_text(encoding="utf-8"), src))
PY
}
