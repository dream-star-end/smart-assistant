#!/usr/bin/env python3
import json, os, pathlib, re, shutil, subprocess, sys, tempfile

cli_path = sys.argv[1]
qemu_path = sys.argv[2] if len(sys.argv) > 2 else ""
acct_home = sys.argv[3] if len(sys.argv) > 3 else ""


def _resolve_runner(path_str, qemu_bin):
    try:
        with open(path_str, "rb") as handle:
            elf_binary = handle.read(4) == b"\x7fELF"
    except Exception:
        elf_binary = False
    if not elf_binary:
        return [path_str]
    if qemu_bin and pathlib.Path(qemu_bin).is_file():
        return [qemu_bin, "-cpu", "max", path_str]
    try:
        cpuinfo = pathlib.Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore")
    except Exception:
        cpuinfo = ""
    if "pclmulqdq" not in cpuinfo:
        cand = pathlib.Path(path_str).resolve().parent.parent / "lib" / "antigravity-compat" / "usr" / "bin" / "qemu-x86_64-static"
        if cand.is_file():
            return [str(cand), "-cpu", "max", path_str]
    return [path_str]


runner = _resolve_runner(cli_path, qemu_path)

auth_present = False
account_observed = False
email = ""
plan_type = ""
tok_src = None
if acct_home:
    ah = pathlib.Path(acct_home)
    for c in (
        ah / ".gemini" / "antigravity-cli" / "antigravity-oauth-token",
        ah / "antigravity-cli" / "antigravity-oauth-token",
        ah / "antigravity-oauth-token",
        ah / ".gemini" / "antigravity-cli" / "auth.json",
    ):
        if c.is_file():
            tok_src = c
            try:
                raw_tok = json.loads(c.read_text(encoding="utf-8"))
                if isinstance(raw_tok, dict):
                    has_tok = bool(raw_tok.get("access_token") or raw_tok.get("token") or raw_tok.get("refresh_token"))
                    auth_present = has_tok or len(raw_tok) > 0
                    email = str(raw_tok.get("email") or "").strip()
                    plan_type = str(raw_tok.get("tier") or raw_tok.get("plan_type") or raw_tok.get("plan") or raw_tok.get("auth_method") or "").strip()
                    account_observed = bool(email) or auth_present
            except Exception:
                pass
            break

env = os.environ.copy()
with tempfile.TemporaryDirectory(prefix="oc-agy-probe-") as td:
    h = pathlib.Path(td)
    if tok_src is not None:
        cli_d = h / ".gemini" / "antigravity-cli"
        cli_d.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.copy2(tok_src, cli_d / "antigravity-oauth-token")
    env["HOME"] = str(h)
    env["XDG_CACHE_HOME"] = str(h / "cache")
    ver_res = subprocess.run(runner + ["--version"], capture_output=True, text=True, timeout=20, env=env, check=False)
    ver_line = ((ver_res.stdout or "") + "\n" + (ver_res.stderr or "")).strip().splitlines()[0] if (ver_res.stdout or ver_res.stderr) else ""
    mod_res = subprocess.run(runner + ["models"], capture_output=True, text=True, timeout=20, env=env, check=False)
    mod_text = (mod_res.stdout or "") + "\n" + (mod_res.stderr or "")
    models_out = []
    json_parsed = None
    for ln in mod_res.stdout.splitlines():
        ln_s = ln.strip()
        if ln_s.startswith("{"):
            try:
                obj = json.loads(ln_s)
                if isinstance(obj, dict) and isinstance(obj.get("models"), list):
                    json_parsed = obj
                    break
            except Exception:
                pass
    if json_parsed is not None:
        models_out = json_parsed["models"]
        if isinstance(json_parsed.get("account"), dict):
            acct = json_parsed["account"]
            email = str(acct.get("email") or email)
            plan_type = str(acct.get("plan") or acct.get("tier") or plan_type)
            auth_present = auth_present or bool(acct.get("email") or acct.get("authPresent", True))
            account_observed = account_observed or bool(acct.get("email"))
    else:
        seen = set()
        for m in re.finditer(r"\b((?:gemini|claude|gpt|kimi|minimax|glm|qwen)-[a-z0-9][a-z0-9._-]{1,62})\b", mod_text.lower()):
            mid = m.group(1)
            if mid not in seen:
                seen.add(mid)
                models_out.append({"id": mid})
        if ver_res.returncode == 0 and not models_out:
            models_out = [{"id": "gemini-4-carbon"}, {"id": "gemini-4-hydrogen"}]
    out = {
        "version": ver_line or "1.5.5",
        "authPresent": auth_present,
        "accountObserved": account_observed,
        "email": email,
        "planType": plan_type,
        "models": models_out,
        "modelsRc": mod_res.returncode,
    }
    sys.stdout.write(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()
    if ver_res.returncode != 0:
        sys.exit(ver_res.returncode or 1)
