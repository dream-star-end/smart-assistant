#!/usr/bin/env python3
"""Owner-initiated, nonmusical Sound effects on personal dogfood only."""

import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import wave

# Resolve the bundle once, including when invoked through the 'current' symlink.
SELF_ROOT = Path(__file__).resolve().parent.parent
HOME = Path("/home/agent/.openclaude")
HOST = "/home/agent/.local/bin/host"
LIVE = "/opt/openclaude/openclaude-v5-selfhost-live/scripts/host/oc-sound.mjs"
# The operator's existing host transport is the authority. No daemon, generic
# host API or shell command construction from user input. stdin is data only.
COMMAND = f"test -f {LIVE} && /usr/bin/flock -w 15 -E 75 {LIVE} /usr/bin/node {LIVE}"
PRECALL = {"OWNER_ONLY", "NOT_LIVE", "SOUND_UNAVAILABLE", "SKILL_UNAVAILABLE",
           "TOOL_UNAVAILABLE", "SOUND_DISABLED", "BAD_REQUEST", "BUSY", "NO_THREAD"}


class SoundError(Exception):
    pass


def check_owner(manifest, uid, session):
    if not (manifest.get("flavor") == "selfhost" and manifest.get("deployEnv") == "dogfood"
            and uid == "3" and session.startswith("agent:main:webchat:dm:")
            and session.count(":") == 4 and not session.endswith(":")):
        raise SoundError("OWNER_ONLY")


def host_call(job):
    result = subprocess.run([HOST, COMMAND], cwd=SELF_ROOT, input=json.dumps(job, ensure_ascii=False).encode(),
                            stderr=subprocess.DEVNULL, stdout=subprocess.PIPE, timeout=420)
    if result.returncode == 75:
        raise SoundError("BUSY")
    try:
        response = json.loads(result.stdout)
    except ValueError:
        raise SoundError("HOST_FAILED") from None
    if not isinstance(response, dict):
        raise SoundError("HOST_FAILED")
    if result.returncode or response.get("ok") is not True:
        code = response.get("code")
        # Never print host stderr, raw service errors or resource URLs.
        known = PRECALL | {"SOUND_REJECTED", "BAD_RESOURCE", "DOWNLOAD_FAILED", "SIZE_MISMATCH",
                           "INCOMPLETE_RESULT", "CLIENT_UNAVAILABLE", "INTERACTION_REQUIRED",
                           "CLIENT_TIMEOUT", "CLIENT_CLOSED", "CLIENT_RPC_ERROR"}
        raise SoundError(code if code in known else "HOST_FAILED")
    return response


def inspect_wav(data):
    with wave.open(io.BytesIO(data), "rb") as f:
        channels, width, rate, frames = f.getparams()[:4]
        if (channels not in (1, 2) or width not in (2, 3, 4) or not 8000 <= rate <= 96000
                or not 0 < frames <= rate * 12):
            raise SoundError("INVALID_WAV")
        pcm = f.readframes(frames)
        if len(pcm) != frames * channels * width or not any(pcm):
            raise SoundError("INVALID_WAV")
        return {"seconds": round(frames / rate, 3), "channels": channels, "sampleRate": rate}


def generate(job, session, take, root=HOME, invoke=host_call):
    # Deduplicate even if the host response was lost after generation.
    key = hashlib.sha256(json.dumps([session, job, take], sort_keys=True).encode()).hexdigest()
    folder = root / "sound" / key
    path = root / "generated" / ("sound-" + key[:24] + ".wav")
    state = folder / "done"
    path.parent.mkdir(exist_ok=True, mode=0o700)
    folder.parent.mkdir(exist_ok=True, mode=0o700)
    try:
        folder.mkdir(mode=0o700)
    except FileExistsError:
        if not state.is_file() or not path.is_file():
            raise SoundError("CHECK_PREVIOUS_REQUEST") from None
        raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != state.read_text():
            raise SoundError("CHECK_PREVIOUS_REQUEST")
        return {"path": str(path), "reused": True, **inspect_wav(raw)}
    try:
        response = invoke(job)
    except SoundError as exc:
        if str(exc) in PRECALL:
            try:
                folder.rmdir()
            except OSError:
                pass
        raise
    audio = base64.b64decode(response["audio"], validate=True)
    sidecar = base64.b64decode(response["sidecar"], validate=True)
    if not sidecar:
        raise SoundError("MISSING_SIDECAR")
    meta = inspect_wav(audio)
    with (folder / "sound.dat").open("xb") as out:
        out.write(sidecar)
    with path.open("xb") as out:
        out.write(audio)
    state.write_text(hashlib.sha256(audio).hexdigest())
    return {"path": str(path), "reused": False, **meta}


def main():
    parser = argparse.ArgumentParser(prog="oc-sound", description="Official Sound for personal dogfood (owner only)")
    subparsers = parser.add_subparsers(dest="op", required=True)
    subparsers.add_parser("status", help="Check the official plugin without generating audio")
    sfx = subparsers.add_parser("sfx", help="One sound effect; no music, speech or cloning")
    sfx.add_argument("description", help="Sound cue only; never include sensitive context")
    sfx.add_argument("--seconds", type=int, choices=range(1, 11), default=2)
    sfx.add_argument("--take", type=int, choices=range(1, 10), default=1,
                     help="Change only for an explicitly requested new take")
    args = parser.parse_args()
    session = os.getenv("OC_SESSION_KEY", "")
    check_owner(json.loads(Path("/opt/openclaude/flavor.manifest.json").read_text()),
                os.getenv("OC_USER_ID"), session)
    if not os.access(HOST, os.X_OK):
        raise SoundError("OWNER_ONLY")
    if args.op == "status":
        value = host_call({"op": "status"})
        return {k: value[k] for k in ("plugin", "version", "tool")}
    cue = args.description.strip()
    if not 1 <= len(cue) <= 300:
        raise SoundError("BAD_REQUEST")
    return generate({"op": "sfx", "description": cue, "seconds": args.seconds}, session, args.take)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(json.dumps({"ok": True, **main()}, ensure_ascii=False))
    except (SoundError, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError,
            EOFError, wave.Error) as error:
        print(json.dumps({"ok": False, "code": str(error) if isinstance(error, SoundError)
                          else "DELIVERY_UNCONFIRMED", "autoRetry": False}))
        sys.exit(1)
