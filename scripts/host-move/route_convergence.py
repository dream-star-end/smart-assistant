"""M-20: compare authenticated *offline* routing evidence. No network/URL input.

This narrowly supported profile is one A and one AAAA per host. The old
host explicitly fences writes (including stale DNS and retained sockets).
Two fresh, independently observed target requests must share a single
committed idempotency record. A disconnect or timeout is NOT a negative
write receipt. Other topologies require separate evidence, never a fallback.

The controller must authenticate the plan and both collectors independently,
reject duplicate JSON keys before parsing and provide a trusted Unix clock.
It must hold its anti-replay ledger lock and persist the updated set before
using the result. This check cannot authenticate a self-reported document,
prove physical fencing, authorize a writer, or operate the gateway.
"""
import hashlib
import ipaddress
import json
import re
from threading import Lock

DOMAIN = "oc-v5-route-convergence/v1"
_LOCK = Lock()


class Refused(ValueError):
    """Invalid, incomplete or replayed evidence."""


def _require(ok):
    if not ok:
        raise Refused("route evidence incomplete, inconsistent or replayed")


def _fields(obj, names):
    _require(type(obj) is dict and set(obj) == set(names.split()))


def _token(value):
    _require(type(value) is str and re.fullmatch("[0-9a-f]{64}", value) and value != "0"*64)


def _number(value):
    _require(type(value) is int and 0 < value < 2**53)


def digest(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode("ascii")).hexdigest()


def _plan(p, now):
    _fields(p, "domain hostname instance epoch source target challenge requestId "
               "payloadSha256 changedAt ttlSeconds expiresAt")
    _require(p["domain"] == DOMAIN)
    name = p["hostname"]
    _require(type(name) is str and 3 <= len(name) <= 253 and "." in name
             and re.fullmatch("[a-z]{2,63}", name.split(".")[-1]))
    for label in name.split("."):
        _require(re.fullmatch("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label))
    for k in ("instance", "challenge", "requestId", "payloadSha256"):
        _token(p[k])
    for v in (now, p["epoch"], p["changedAt"], p["expiresAt"]):
        _number(v)
    ttl = p["ttlSeconds"]
    _require(type(ttl) is int and 0 <= ttl <= 86400 and p["epoch"] < 2**53-1)
    after = p["changedAt"] + ttl
    _require(after <= now < p["expiresAt"] <= after + 300)
    for side in ("source", "target"):
        host = p[side]
        _fields(host, "node certSha256 A AAAA")
        _token(host["node"])
        _token(host["certSha256"])
        for key, version in (("A", 4), ("AAAA", 6)):
            text = host[key]
            _require(type(text) is str and len(text) <= 39 and "%" not in text)
            try:
                addr = ipaddress.ip_address(text)
            except ValueError:
                raise Refused("invalid route address") from None
            _require(addr.version == version and str(addr) == text and not addr.is_loopback
                     and not addr.is_unspecified and not addr.is_multicast and not addr.is_link_local
                     and not getattr(addr, "ipv4_mapped", None))
    for k in ("node", "A", "AAAA"):
        _require(p["source"][k] != p["target"][k])
    return after


def _report(p, data, side, now, after):
    _fields(data, "side planSha256 observedAt inFlight openOldConnections dns probes writes")
    _number(data["observedAt"])
    _require(data["side"] == side and data["planSha256"] == digest(p)
             and max(after, now-120) <= data["observedAt"] <= now)
    for k in ("inFlight", "openOldConnections"):
        _require(type(data[k]) is int and data[k] == 0)
    expected = {k:p["target"][k] for k in ("A", "AAAA")}
    _require(type(data["dns"]) is dict and data["dns"] == expected)
    _require(type(data["probes"]) is list and type(data["writes"]) is list)


def _probe(p, data, q, rr, path, after, used):
    _fields(q, "path rr address hostname certSha256 tlsVerified instance node epoch "
               "connection openedAt at requestId payloadSha256 status outcome commit")
    side = data["side"]
    host = p[side]
    for k in ("hostname", "instance", "requestId", "payloadSha256"):
        _require(q[k] == p[k])
    _require(q["node"] == host["node"] and q["certSha256"] == host["certSha256"]
             and q["tlsVerified"] is True and q["address"] == host[rr]
             and q["rr"] == rr and q["path"] == path)
    _token(q["connection"])
    _require(q["connection"] not in used)
    used.add(q["connection"])
    for k in ("epoch", "openedAt", "at", "status"):
        _number(q[k])
    _require(after <= q["at"] <= data["observedAt"] and q["openedAt"] <= q["at"])
    if path in ("keepalive", "websocket"):
        _require(q["openedAt"] < p["changedAt"])
    else:
        _require(q["openedAt"] >= after)
    if side == "source":
        _require(q["epoch"] == p["epoch"] and q["outcome"] == "fenced"
                 and q["status"] == (4409 if path == "websocket" else 409)
                 and q["commit"] is None)
    else:
        _require(q["epoch"] == p["epoch"] + 1)
        _token(q["commit"])


def verify(plan, source, target, *, now, seen):
    """Consume one synthetic challenge. 'seen' must cover prior challenges,
    request IDs, connection tokens and write receipts for this controller.
    No raw endpoint, certificate, user or receipt is returned.
    """
    after = _plan(plan, now)
    _report(plan, source, "source", now, after)
    _report(plan, target, "target", now, after)
    _require(not source["writes"] and len(target["writes"]) == 1)
    _require(len(source["probes"]) == 6 and len(target["probes"]) == 2)
    used = {plan["challenge"], plan["requestId"]}
    _require(len(used) == 2)
    paths = ("keepalive", "websocket", "stale-address")
    for i, rr in enumerate(("A", "AAAA")):
        for j, path in enumerate(paths):
            _probe(plan, source, source["probes"][3*i+j], rr, path, after, used)
        _probe(plan, target, target["probes"][i], rr, "fresh", after, used)
    first, again = target["probes"]
    _require((first["status"], first["outcome"]) == (201, "committed")
             and (again["status"], again["outcome"]) == (200, "deduplicated")
             and first["commit"] == again["commit"] and first["commit"] not in used
             and first["at"] <= again["at"] <= source["observedAt"])
    used.add(first["commit"])
    record = target["writes"][0]
    _fields(record, "commit instance node epoch requestId payloadSha256 at")
    _number(record["epoch"])
    _number(record["at"])
    _require(record == {k:first[k] for k in record})
    binding = digest([DOMAIN, plan, source, target])
    with _LOCK:
        _require(type(seen) is set and not seen.intersection(used))
        seen.update(used)
    return {"domain":DOMAIN, "binding":binding, "observed":True, "oldDenied":6,
            "newAttempts":2, "newCommits":1, "canCutover":False}
