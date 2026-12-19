"""Pure PG16 fast-path checks. Never connect, advance a slot, or authorize writes.

The caller must provide observations from the same fenced plan and transaction
boundary. Names are canonical, schema-qualified relation identities, not counts.
This limited profile excludes partitioning and non-default sequence arithmetic.
"""


class Blocked(ValueError):
    pass


def require(ok, reason):
    if not ok:
        raise Blocked(reason)


def natural(n):
    return type(n) is int and n >= 0


def names(values):
    require(type(values) in (list, tuple) and values and
            all(type(v) is str and v for v in values) and
            len(values) == len(set(values)), "invalid relation list")
    return set(values)


def eligible(scope, published, *, wal, identity_gaps, unsupported, slots_free):
    require(wal == "logical", "logical WAL unavailable")
    require(natural(identity_gaps) and identity_gaps == 0, "replica identity")
    require(natural(unsupported) and unsupported == 0, "unsupported objects")
    require(natural(slots_free) and slots_free >= 2, "no slot headroom")
    require(names(scope) == names(published), "publication coverage")


def budget(retained, free, *, maximum, reserve):
    # restart_lsn (not confirmed_flush_lsn) determines the retention liability.
    require(all(natural(n) for n in (retained, free, maximum, reserve))
            and maximum > 0 and reserve > 0, "unknown slot budget")
    require(retained < maximum, "slot backlog")
    require(free > reserve, "disk reserve")


def applied(scope, ready, marker, observed, barrier_lsn, origin_lsn):
    # Compare publisher WAL positions in bytes. Receiver, slot feedback and
    # target-local WAL positions are NOT subscriber apply progress.
    require(names(scope) == names(ready), "initial copy incomplete")
    require(type(marker) is str and marker and observed == marker, "barrier missing")
    require(natural(barrier_lsn) and barrier_lsn > 0 and natural(origin_lsn)
            and origin_lsn >= barrier_lsn, "apply lag")


def reconciled(scope, source, target, sequences, original, restored, *, stopped):
    """Compare per-relation SHA-256 and all owned increasing, noncycling sequences.

    Values in each sequence map are (last_value, is_called, max_column_value).
    No nextval() is necessary on the source. Empty columns use maximum zero.
    """
    require(stopped is True, "replication still active")
    require(type(source) is dict and type(target) is dict and
            set(source) == set(target) == names(scope), "data coverage")
    for name, value in source.items():
        require(type(value) is str and len(value) == 64 and
                all(c in "0123456789abcdef" for c in value) and
                target[name] == value, "table mismatch")
    require(type(original) is dict and type(restored) is dict and
            set(original) == set(restored) == names(sequences), "sequence coverage")
    for name in original:
        for item in (original[name], restored[name]):
            require(type(item) is tuple and len(item) == 3, "sequence evidence")
            last, called, top = item
            require(natural(last) and last > 0 and type(called) is bool and
                    natural(top) and top < last + int(called) < 2**63, "sequence collision")
        require(original[name] == restored[name], "sequence mismatch")
