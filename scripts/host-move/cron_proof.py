"""Read-only durable cron evidence for frozen V5 data volumes.

Use only on a verified immutable snapshot. Never import a user job or run
a scheduler, a recovery hook, a notifier, or a delivery adapter.
"""
import os
import re
import stat

from outbox_proof import strict_json
from snapshot import Refused, canonical, check, digest

DOMAIN = "oc-v5-cron-receipts/v1"
MAX_DOC = 4 << 20
MAX_TOTAL = 64 << 20
MAX_FILES = 65536
TERMINAL = ("delivered", "execution_terminal", "delivery_terminal")
OTHER = ("prepared", "executing", "completed", "delivery_pending", "needs_confirmation")
BLOCKERS = ("active", "both", "needsConfirmation", "watermarkBehind", "retryExecution",
            "retryDelivery", "notices", "orphanTapes")
FIELDS = (*BLOCKERS, "settled", "settledRetries", "tapes", "definitions")


def delivery(job, minute):
    # cronTypes.ts: cronDeliveryId. An occurrence is per user, never global.
    check(isinstance(job, str) and 0 < len(job) <= 1024 and "\x00" not in job
          and type(minute) is int and 0 <= minute < 2**53, "invalid cron identity")
    return "cron." + digest(f"{job}\x00{minute}".encode())


def optional(path, directory=False):
    try:
        st = path.lstat()
    except FileNotFoundError:
        return None
    check(stat.S_ISDIR(st.st_mode) if directory else
          stat.S_ISREG(st.st_mode) and st.st_nlink == 1, "unsafe cron ledger")
    return st


def unchanged(path, before):
    after = path.lstat()
    check(os.path.samestat(before, after) and before.st_ctime_ns == after.st_ctime_ns,
          "cron ledger drift")


class Frozen:
    def __init__(self):
        self.files = self.size = 0
        self.counts = dict.fromkeys(FIELDS, 0)

    def account(self):
        self.files += 1
        check(self.files <= MAX_FILES, "excess cron artifacts")

    def read(self, path, *, missing=False, text=False):
        before = optional(path)
        if missing and before is None:
            return {}
        self.account()
        check(before and 0 < before.st_size <= MAX_DOC, "invalid cron document size")
        self.size += before.st_size
        check(self.size <= MAX_TOTAL, "oversize cron ledger")
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as stream:
            check(os.path.samestat(before, os.fstat(stream.fileno())), "cron ledger replaced")
            raw = stream.read(MAX_DOC+1)
        unchanged(path, before)
        check(len(raw) == before.st_size, "short cron read")
        if text:
            return raw.decode("utf8")
        value = strict_json(raw.decode("utf8"))
        check(isinstance(value, dict), "invalid cron document")
        return value

    def directory(self, parent, name, suffix=".json"):
        folder = parent/name
        before = optional(folder, directory=True)
        if before is None:
            return
        for f in folder.iterdir():
            key = f.name.removesuffix(suffix)
            check(f.name == key+suffix and re.fullmatch(r"cron\.[a-f0-9]{64}", key),
                  "unknown cron artifact")
            yield f, key
        unchanged(folder, before)

    def owner(self, root, *, projection=None):
        check(root.resolve(strict=True) == root and optional(root, True), "missing data volume")
        counts = self.counts
        if optional(root/"cron.yaml"):
            counts["definitions"] += 1
            if projection is not None:
                projection["yaml"] = self.read(root/"cron.yaml", text=True)
        folder = root/"cron"
        before = optional(folder, True)
        if before is None:
            return
        check(optional(folder/"occurrences.json") is None, "unsupported legacy cron index")
        watermarks = self.read(folder/"last-run.json", missing=True)
        if projection is not None:
            projection["lastRun"] = watermarks
        for job, minute in watermarks.items():
            delivery(job, minute)
        active, settled = set(), set()
        for name, keys in (("occurrences", active), ("occurrences-settled", settled)):
            for path, key in self.directory(folder, name):
                record = self.read(path)
                job, minute, state = record["jobId"], record["dueMinuteKey"], record["state"]
                check(type(record["version"]) is int and record["version"] == 1
                      and record["deliveryId"] == key == delivery(job, minute)
                      and isinstance(record["schedule"], str) and isinstance(record["sessionKey"], str)
                      and state in (*TERMINAL, *OTHER), "wrong cron occurrence")
                keys.add(key)
                if keys is active:
                    counts["active"] += 1
                    continue
                check(state in (*TERMINAL, "needs_confirmation"), "incomplete settled receipt")
                counts["settled"] += 1
                if projection is not None:
                    projection["settled"].append([key, record["schedule"], state])
                if state == "needs_confirmation":
                    counts["needsConfirmation"] += 1
                if watermarks.get(job, -1) < minute:
                    counts["watermarkBehind"] += 1
        counts["both"] += len(active & settled)
        for job, entry in self.read(folder/"retry-state.json", missing=True).items():
            key = delivery(job, entry["dueMinuteKey"])
            phase = entry.get("phase", "execution")
            check(entry.get("deliveryId", key) == key and phase in ("execution", "delivery"),
                  "wrong cron retry identity")
            # The gateway has a specific repair path for stale retries. Do
            # not perform it here, or count a stale retry as permission to run.
            counts["retryDelivery" if phase == "delivery" else "retryExecution"] += 1
            if key in settled:
                counts["settledRetries"] += 1
        for path, key in self.directory(folder, "pending-notices"):
            notice = self.read(path)
            ctx = notice["deliveryContext"]
            check(type(notice["version"]) is int and notice["version"] == 1
                  and ctx["deliveryId"] == key == delivery(notice["job"]["id"], ctx["dueMinuteKey"]),
                  "wrong cron confirmation identity")
            counts["notices"] += 1
        # A settled tape may have been GCed. Never read raw tool events.
        for path, key in self.directory(folder, "occurrence-tapes", ".jsonl"):
            self.account()
            check(optional(path), "missing cron tape")
            counts["tapes"] += 1
            if key not in active and key not in settled:
                counts["orphanTapes"] += 1
        unchanged(folder, before)


def report(ctx, manifest, counts):
    check(isinstance(counts, dict) and set(counts) == set(FIELDS)
          and all(type(v) is int and 0 <= v <= MAX_FILES for v in counts.values()),
          "invalid cron counts")
    check(counts["definitions"] <= len(ctx["uids"]) and counts["orphanTapes"] <= counts["tapes"]
          and counts["both"] <= min(counts["active"], counts["settled"])
          and max(counts["watermarkBehind"], counts["needsConfirmation"],
                  counts["settledRetries"]) <= counts["settled"]
          and counts["settledRetries"] <= counts["retryExecution"]+counts["retryDelivery"],
          "inconsistent cron counts")
    binding = digest(canonical([DOMAIN, ctx, manifest, counts]))
    return {"domain": DOMAIN, "counts": counts, "binding": binding,
            "durableClear": not any(counts[k] for k in BLOCKERS), "windowVerified": False}


def inspect(payload, ctx, manifest):
    reader = Frozen()
    try:
        for uid in ctx["uids"]:
            reader.owner(payload/"volumes"/str(uid)/"data")
        return report(ctx, manifest, reader.counts)
    except (OSError, ValueError, KeyError, TypeError, RecursionError, RuntimeError):
        raise Refused("unreadable or inconsistent frozen cron evidence") from None


def validate(ctx, request, evidence):
    scope = request.get("cron")
    check(isinstance(scope, dict) and isinstance(evidence, dict), "missing cron rehearsal")
    expected = report(ctx, request["manifestSha256"], scope.get("counts"))
    check(canonical(scope) == canonical(expected) == canonical(evidence.get("cron")),
          "cron rehearsal drift")
    check(expected["durableClear"], "unresolved scheduled work; no automatic replay")
