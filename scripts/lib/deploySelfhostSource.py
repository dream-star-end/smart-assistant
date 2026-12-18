from pathlib import Path
import re

_SOURCE_RE = re.compile(
    r'^source "\$SCRIPT_DIR/(lib/deploy-selfhost/[0-9a-zA-Z._-]+\.sh)"\r?$',
    re.MULTILINE,
)


def read_deploy_selfhost_source(repo_root: Path) -> str:
    scripts_dir = Path(repo_root) / "scripts"
    entry = (scripts_dir / "deploy-v5-selfhost.sh").read_text(encoding="utf-8")
    return _SOURCE_RE.sub(
        lambda m: (scripts_dir / m.group(1)).read_text(encoding="utf-8"),
        entry,
    )
