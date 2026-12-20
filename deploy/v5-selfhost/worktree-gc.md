# Personal worktree collector

The installed daily disk service remains the only scheduler for
`v5-host-disk-gc.sh --apply` (03:45 UTC). Do not add the legacy 04:15 cron.
The separate merged checkout timer probes at :15 UTC. Below 85% it scans
at 00/06/12/18 UTC and keeps 24h; at 85%+ it scans hourly and keeps 6h.
A pressure batch starting at 88%+ stops once below 88%. Two completed
high-water runs without worktree yield enqueue a warning in the existing
watch spool, repeated every six such runs. Exit 75 means lock/build skip.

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
Detached, anonymous, unaccepted or paged-out tickets, WIP, unusual ignored
roots, nested activity, unavailable evidence, leases and referenced trees
are not disposable. Task evidence comes from the personal CLI's most recent
150 done tickets. A fresh HEAD log inode is not a checkout: the last complete
matching record is used. Large independent installs are reclaimed first with
their completed tree, not by sweeping node_modules in open projects.
Cache GC selects only old unshared host TSX files and stale unpinned legacy
declarations, never the current private compiler seed, live releases, volumes,
session directories, SDKs, user output or databases. Check df before and
after; estimated file blocks are not measured net filesystem savings.
