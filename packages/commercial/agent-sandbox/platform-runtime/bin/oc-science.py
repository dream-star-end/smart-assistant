#!/usr/bin/env python3
"""Science compute: return after admission, never poll or execute the submitted code here."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import stat
import sys
from urllib import error, request
from uuid import UUID, uuid4

# Pin once to this finalized platform revision (no sibling scripts or SDK required).
SELF_ROOT = Path(__file__).resolve().parent.parent
CSV_LIMIT = 1024 * 1024
SCRIPT_LIMIT = 64 * 1024
RPC_LIMIT = 5 * CSV_LIMIT


def read_text(path: Path, limit: int) -> str:
    with open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NONBLOCK)) as fp:
        if not stat.S_ISREG(os.fstat(fp.fileno()).st_mode):
            raise ValueError("expected a regular file")
        data = fp.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"file exceeds {limit} bytes")
    return data.decode("utf-8-sig")


def identity() -> tuple[str, str]:
    # Same paired source as ocResearchClient: never combine a user-supplied base
    # with a fallback bearer. Codex shells normally have only container-auth.json.
    base = os.environ.get("OPENCLAUDE_V3_MASTER_BASE_URL", "").strip()
    token = os.environ.get("OPENCLAUDE_V3_CONTAINER_TOKEN", "").strip()
    token_file = os.environ.get("OPENCLAUDE_V3_CONTAINER_TOKEN_FILE")
    if base and not token and token_file:
        token = read_text(Path(token_file), 8192).strip()
    if not (base and token):
        home = Path(os.environ.get("OPENCLAUDE_HOME") or Path.home() / ".openclaude")
        try:
            pair = json.loads(read_text(home / "container-auth.json", 16384))
            base, token = pair["masterBaseUrl"].strip(), pair["containerToken"].strip()
        except (ValueError, AttributeError, TypeError, KeyError, OSError):
            raise ValueError("container identity unavailable") from None
    if not token or not base.startswith(("https://", "http://")):
        raise ValueError("invalid container endpoint")
    return base.rstrip("/"), token


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def call(op: str, body: dict) -> dict:
    base, token = identity()
    data = json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")
    req = request.Request(f"{base}/v3/research/compute/{op}", data=data, method="POST",
                          headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"})
    opener = request.build_opener(request.ProxyHandler({}), NoRedirect())
    # Only the short admission/status request has an HTTP timeout. Once admitted
    # the backend owns the job independently of this CLI or the originating turn.
    try:
        with opener.open(req, timeout=45) as res:
            raw = res.read(RPC_LIMIT + 1)
    except error.HTTPError as ex:
        message = f"HTTP {ex.code}"
        try:
            detail = json.loads(ex.read(4096))
            if isinstance(detail, dict):
                message += " " + " ".join(
                    detail[k][:240] for k in ("error", "message") if isinstance(detail.get(k), str)
                )
        except ValueError:
            pass
        raise ValueError(message.replace(token, "[redacted]")) from None
    except (error.URLError, OSError, ValueError):
        raise ValueError("platform connection failed; submission outcome may be unknown") from None
    if len(raw) > RPC_LIMIT:
        raise ValueError("oversized job response")
    reply = json.loads(raw)
    if not isinstance(reply, dict):
        raise ValueError("invalid platform response")
    return reply


def parse_args() -> argparse.Namespace:
    cli = argparse.ArgumentParser(prog="oc-science", description=__doc__)
    subparsers = cli.add_subparsers(dest="op", required=True)
    submit = subparsers.add_parser("submit", help="queue a Python/Octave file; no wait")
    submit.add_argument("--engine", choices=["python", "octave"], required=True)
    submit.add_argument("--script", type=Path, required=True, help="UTF-8 source that writes result.csv")
    submit.add_argument("--title", help="1–48 characters")
    submit.add_argument("--params", type=Path, help="JSON file: up to 32 named finite numbers")
    submit.add_argument("--input", type=Path, help="CSV with header, 2–4 numeric columns, up to 4096 samples")
    submit.add_argument("--request-id", type=UUID, help="reuse this ID only for an identical request")
    submit.add_argument("--parent-id", type=UUID, help="rerun of an existing job with new parameters")
    submit.add_argument("--no-notify", action="store_true", help="omit origin-session callback")
    subparsers.add_parser("list", help="recent job summaries")
    subparsers.add_parser("status", help="read one job summary").add_argument("id", type=UUID)
    subparsers.add_parser("cancel", help="request cancellation").add_argument("id", type=UUID)
    result = subparsers.add_parser("result", help="save completed CSV without overwriting")
    result.add_argument("id", type=UUID)
    result.add_argument("--out", type=Path, required=True, help="new .csv file")
    return cli.parse_args()


def specification(args: argparse.Namespace) -> dict:
    title = (args.title if args.title is not None else args.script.stem[:48]).strip()
    params = json.loads(read_text(args.params, 16384)) if args.params else {}
    if not isinstance(params, dict) or len(params) > 32 or any(
        not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,31}", k)
        or type(v) not in (float, int) or not abs(v) <= 1e12
        for k, v in params.items()
    ):
        raise ValueError("params must contain up to 32 named numbers with |value| <= 1e12")
    if not 1 <= len(title) <= 48:
        raise ValueError("title must contain 1–48 characters")
    script = read_text(args.script, SCRIPT_LIMIT)
    if not script.strip():
        raise ValueError("empty script")
    spec = {"title": title, "engine": args.engine, "params": params, "script": script}
    if args.input:
        spec["inputCsv"] = read_text(args.input, CSV_LIMIT)
    return spec


def summary(job: dict) -> dict:
    # Do not include user scripts, params, input data or large outputs in context.
    if not isinstance(job, dict) or not job.get("id") or not job.get("status"):
        raise ValueError("missing job in platform response")
    keys = ("id", "status", "progress", "position", "cancelRequested", "parentId",
            "createdAt", "startedAt", "finishedAt", "error")
    result = {k: job[k] for k in keys if k in job}
    spec = job.get("spec")
    if isinstance(spec, dict):
        result.update({k: spec[k] for k in ("title", "engine") if k in spec})
    return result


def main(args: argparse.Namespace, receipt: dict) -> dict:
    if args.op == "list":
        jobs = call("list", {}).get("jobs")
        if not isinstance(jobs, list):
            raise ValueError("missing job list")
        return {"jobs": [summary(j) for j in jobs]}
    if args.op == "submit":
        receipt["requestId"] = str(args.request_id or uuid4())
        body = {**receipt, "spec": specification(args)}
        if args.parent_id:
            body["parentId"] = str(args.parent_id)
        session = os.environ.get("OC_SESSION_KEY") or os.environ.get("OPENCLAUDE_SESSION_KEY")
        if session and not args.no_notify:
            body["sessionKey"] = session
    else:
        body = {"id": str(args.id)}
    job = call("status" if args.op == "result" else args.op, body).get("job")
    result = {"job": summary(job)}
    if args.op != "submit" and job["id"] != body["id"]:
        raise ValueError("job identity mismatch")
    if args.op == "result":
        csv = job.get("resultCsv")
        if job["status"] != "completed" or not isinstance(csv, str) or not csv:
            raise ValueError("CSV not available: " + str(job["status"]))
        if args.out.suffix.lower() != ".csv" or len(csv.encode()) > CSV_LIMIT:
            raise ValueError("expected a .csv output up to 1 MiB")
        with open(args.out, "x", encoding="utf-8", newline="",
                           opener=lambda name, flags: os.open(name, flags, 0o600)) as fp:
            fp.write(csv)
        result["path"] = str(args.out.absolute())
    return result


if __name__ == "__main__":
    receipt = {}
    try:
        result = main(parse_args(), receipt)
    except (ValueError, OSError, RecursionError) as exc:
        print(json.dumps({"ok": False, **receipt, "error": str(exc)[:480]}, ensure_ascii=False),
              file=sys.stderr)
        sys.exit(1)
    print(json.dumps({"ok": True, **receipt, **result}, ensure_ascii=False))
