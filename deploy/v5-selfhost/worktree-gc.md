# Personal worktree collector

The installed daily disk service remains the only scheduler for
`v5-host-disk-gc.sh --apply` (03:45 UTC). Do not add the legacy 04:15 cron.
The separate merged checkout timer probes at :15 UTC. Below 85% it scans
at 00/06/12/18 UTC and keeps 24h; at 85%+ it scans hourly and keeps 6h.
A pressure batch starting at 88%+ stops once below 88%. Two completed
high-water runs without worktree yield enqueue a warning in the existing
watch spool, repeated every six such runs. Exit 75 means lock/build skip.
At 88%+ only the scheduled apply path can wait once for 90s on a
deployment lock or a detected build during preflight. It drops all locks
first, rechecks pressure, then repeats admission before any discovery.
Another GC, a noncommitted cutover, reviewed/manual runs, and contention
after discovery starts never trigger retries. No timer change is needed.

### Daily disk GC and the release window

The 03:45 UTC job runs the canonical checkout's `scripts/v5-host-disk-gc.sh`.
Use `--dry-run` for inspection. The daily apply owns its own `disk-gc.lock`
throughout. It briefly tests the release fence, **drops it for discovery**,
then tries deploy → prepare → prewarm without waiting. A missing/replaced
lock, a train/ride reservation, changed cutover, changed protection set or
recycled path invalidates the plan before any deletion (75). Never unlink
lock files. A later invocation builds a fresh private plan.

The lock probe has a 3 s alarm. Revalidation and mutations share a 25 s
group timeout with 2 s termination grace. An interrupted commit can be
partial and must not be treated as a safe skip. Inspect `journalctl -u
openclaude-v5-disk-gc.service` for `commit_seconds`, the outcome and
`tsx_deleted`. The summary lists **planned** work, not measured free space.
For TSX the daily job only considers old, unopened, single-link flat cache
keys (six hours since both access and modification). An incomplete process
view retains the batch. The hourly collector's independent 48h policy and
the two schedules are unchanged. No unit replacement for script-only updates.

After the reviewed code reaches the personal canonical tree, compare the
two worktree unit templates to the installed files, back up the originals,
verify with systemd-analyze, install the matching pair, daemon-reload and
restart only the timer. Do not restart the gateway. Roll back the pair
together with the CLI version (the old CLI has no --scheduled).

Preview with `bash scripts/gc-merged-worktrees.sh --dry-run`. Inspect
journalctl -u openclaude-v5-worktree-gc.service. For one-off execution,
pass --apply and repeat --reviewed with exact fresh name:HEAD:fingerprint
tokens. This excludes new candidates and global caches. The digest detects
metadata drift; it never substitutes for a clean Git tree or merge proof.
The original local branch and commits remain. To recreate a checkout use
the logged branch and verify its SHA before git worktree add; restore
ignored dependencies and build outputs from the lockfile.

Only direct registered wt-/ocv5- children of the personal workspace qualify.
Detached, anonymous, unaccepted or unverified tickets, WIP, unusual ignored
roots, nested activity, unavailable evidence, leases and referenced trees
are not disposable. Both discovery and pre-removal snapshots use the
personal CLI's OCV5 done list (200 rows/page; stop once all required IDs
are proven, 8 pages or 45s maximum per snapshot). Missing IDs are never
assumed done. Errors, inconsistent pages and timeouts invalidate a snapshot.
A fresh HEAD log inode is not a checkout: the last complete
matching record is used. Large independent installs are reclaimed first with
their completed tree, not by sweeping node_modules in open projects.
Cache GC selects only old unshared host TSX files and stale unpinned legacy
declarations, never the current private compiler seed, live releases, volumes,
session directories, SDKs, user output or databases. Check df before and
after; estimated file blocks are not measured net filesystem savings.


## Capacity and recovery (personal host only)

* The existing scheduled worktree job emits a numeric ocv5-space-v1 sample even if its
  admission check then defers. No additional timer. Use
  `python3 -IB scripts/lib/v5_space_budget.py` to review the 8 GiB headroom,
  the 70% gap and the last seven days. Projection needs three complete UTC days
  (at least twelve hourly buckets each, including yesterday, on the current capacity).
  A null estimate is not zero growth. Before creating an explicit --fresh checkout
  require 2.5 GiB for checkout, dependencies and temporary files above the release reserve.
  Never silently change a cold-install request into a shared dependency check.
* For missing root + nested OpenUI scopes on the personal symlink path, a sealed
  matching release supplies the bytes. A root-owned cache at
  /var/cache/openclaude-v5/worktree/web-scopes-v1 holds up to four generations.
  Keys cover the lock and all staged contents. Root, package name, peer version,
  peer real path and read-only layout must match before sharing. The developer
  workspaces and build products remain private. Otherwise keep verified private
  copies; never retarget or remove an old entry while a worktree may use it.
  If a tree is already linked, recreate the disposable checkout rather than
  editing a sealed package in place.
* Read-only storage diagnostics: `python3 -IB scripts/v5-selfhost-image-space.py`
  compares the runtime layers with available space; --check-rebuild returns 75
  on insufficient staging, not permission to prune. The separate
  `python3 -IB scripts/lib/v5_tape_storage_report.py` reports PostgreSQL catalog
  sizes, not session payloads. TOAST and indexes are included. Cold copies on
  the same disk, ordinary vacuum and duplicated files are not reclaimed bytes.
  A data move requires independent verified restoration and its own authorization.

During a scheduled run at 88% or higher the existing cold-cache sweep precedes
expensive ticket, GitHub and checkout discovery. It still requires the release,
build and open-inode fences and runs only once. This does not move any worktree
deletion before acceptance, authorize a manual sweep, or retry after mutation.

## Host checkout and Web compiler paths (OCV5-1508)

* On the personal host, both v5-worktree-new (canonical donor, aliases included)
  and oc-dev-wt create (personal host workspace) take worktree-create.lock
  around the capacity decision, checkout and initialization, never a deploy
  lock. A competitor defers (75) instead of spending the same headroom twice.
  Keep 8 GiB plus 512 MiB for shared checkouts or 2.5 GiB for a clean or
  hardlink checkout. These are admission estimates, not disk reservations.
  Raw git commands and other hosts are not covered. Check the existing task's
  branch, status, lease and users before reusing an idle tree. Never switch
  another session's branch, override local files or substitute a shared install
  for a requested clean build.
* Dry-run reports missingDone (no positive done proof, not necessarily open),
  ticket=unidentified and recheckUTC (earliest age check only). Dirty or
  protected trees and direct donors can be vetoed before the expensive full
  link walk. The stages line shows counts and durations. Any remaining candidate
  requires all original roots including ineligible consumers to be scanned;
  the final checks under the locks are still mandatory.
* The flat Three/QuickJS dependency closure uses private Web-level paths, not
  the donor's linked @types. Only the known flat layout of the sealed,
  lock-identical release qualifies. A complete verified, read-only copy may
  be shared across personal checkouts under web-flat-v1 (up to four entries,
  no eviction). Cache errors fall back to validated private copies. Do not
  delete referenced entries when rolling back. No runtime links to releases.
* The prebuild/pretypecheck hook first tries both exact generations. For at
  most 32 edits to existing regular Web src .ts/.tsx inputs, an otherwise
  matching snapshot may supply old state to TypeScript **in memory only**.
  The solution must run with force, diagnostics must pass, and every new probe
  is replayed before private installation. A change to file membership,
  declaration, lock, config, peer path or compiler does not qualify. A helper
  upgrade invalidates the old format identity. CLI tsc -b still runs; CI,
  direct restore-web, existing local outputs and root solutions get no relaxed
  restore path. The log distinguishes verified private web seed (exact),
  rechecked delta (incremental) and ordinary published web (cold).
