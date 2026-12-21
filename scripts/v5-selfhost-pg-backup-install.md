# v5 selfhost PostgreSQL backup: host install (OCV5-443)

The release train does not install these units. Run the steps below once on
v5-dev after the commit carrying `scripts/v5-selfhost-pg-backup.sh` is live
(the service runs the copy under `/opt/openclaude/openclaude-v5-selfhost-live`).

## What it backs up

| tier | content | where | when |
|---|---|---|---|
| core | schema of every table + data of every table except `client_session_turn_tape_records`, `client_session_live_frames`, `client_session_turn_tape_model_records` | `/var/backups/openclaude-v5-selfhost/core-<UTC>.dump` (+ `.sha256`), newest 7 kept; with `V5SB_OFFSITE` also encrypted to R2 `pg/core/`, newest 7 kept | daily 03:40 Asia/Taipei (`openclaude-v5-selfhost-pg-backup.timer`) |
| full | whole database | streamed to the off-host sink: `V5SB_OFFSITE` (R2, below) or `V5SB_FULL_SINK` (an executable you provide, gets the file name as `$1` and the dump on stdin); nothing is written locally | weekly, Sunday 04:00 Asia/Taipei (`openclaude-v5-selfhost-pg-backup-full.timer`, OCV5-600); see also the opt-in Drive route below |

The two mutexes are independent (OCV5-600, OCV5-1523):

- **Backup lock** (fd 9): one entire job, including verification, rotation and
  status publication. The weekly unit waits up to `V5SB_LOCK_WAIT_SEC=5400`;
  a host-specific daily override can wait behind a full (7200 seconds on the
  personal host). Leave room for deployment waits and the job itself inside
  the systemd timeout. A lock timeout still exits 4.
- **Deploy lock** (fd 7): shared for the entire database dump. It prevents a
  migration from queuing DDL behind the dump's table locks. The private
  lock directory must exist; a missing regular lock file is created without
  truncation. While held, `/run/openclaude-v5-selfhost/deploy.lock.backup`
  identifies the run by pid, starttime and tier. The worker can dispatch on
  its next eligible tick after unlock. The manual deployer's separate wait
  budget is `OC_V5_SELFHOST_DEPLOY_LOCK_BACKUP_WAIT` (4 h).
- **Drive full only**: pin the standalone driver via an open Linux file
  descriptor across live changes. For `--tier full`, perform the account
  capacity check before taking the deploy lock. Stream while holding the lock;
  release only after the foreground pg_dump command exits, even on errors.
  The upload process does not inherit fd 7. Upload finalization, full
  ciphertext read-back, marker publication and verification can overlap a
  release, **not** a second backup. Never promote unless dump and upload both
  succeeded. Slow upload can still backpressure the dump. R2 and custom
  sinks retain their original lock lifetime; `--tier all` locks before core
  and retains that lock at least through the last dump.

For a successful Drive full, inspect `full.precheckSec`, `deployHeldSec`,
`dumpSec`, `uploadTailSec` and `verifyCommitSec` (whole seconds) in the
status JSON. The intervals overlap: do not sum them. The legacy `durationSec`
still starts at the dump, not at precheck. The journal records release of
the deploy lock and completion of the upload separately. A released lock
does not mean an archive was committed.

Without a sink the core tier still protects identity, billing, usage, catalog,
settings and audit data. Chat content (the tape tables) is only protected once
a full sink is configured. On 2026-10-16 a full zstd dump was estimated at
about 7.5 GB, which does not fit on the local disk next to the 8 GiB release gate.

Status: `scripts/v5-selfhost-pg-backup.sh status` (JSON, also at
`/var/lib/openclaude-v5-selfhost/pg-backup-status.json`). Non-zero exits go
through `openclaude-v5-selfhost-watch-alert@`.

## Install

```bash
L=/opt/openclaude/openclaude-v5-selfhost-live
test -x "$L/scripts/v5-selfhost-pg-backup.sh"
install -m 644 "$L/deploy/v5-selfhost/openclaude-v5-selfhost-pg-backup.service" /etc/systemd/system/
install -m 644 "$L/deploy/v5-selfhost/openclaude-v5-selfhost-pg-backup.timer" /etc/systemd/system/
install -m 644 "$L/deploy/v5-selfhost/openclaude-v5-selfhost-pg-backup-full.service" /etc/systemd/system/
install -m 644 "$L/deploy/v5-selfhost/openclaude-v5-selfhost-pg-backup-full.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now openclaude-v5-selfhost-pg-backup.timer
# only once the off-host sink below is configured; without it the full tier reports "unconfigured"
systemctl enable --now openclaude-v5-selfhost-pg-backup-full.timer
# first run now instead of waiting for the night (core only takes about a minute)
systemctl start openclaude-v5-selfhost-pg-backup.service
"$L/scripts/v5-selfhost-pg-backup.sh" status
```

## Off-host copies on Cloudflare R2 (OCV5-600)

`scripts/v5-selfhost-pg-backup-r2.sh` encrypts each copy to a gpg public key and
streams it with rclone into bucket `ocv5-personal-backup`. Use the live
`v5-selfhost-pg-backup.sh run --tier full` entry via the installed unit, not
a pipeline into a helper: only the parent knows whether pg_dump succeeded.
Keep its exclusive backup lock and sole-writer bucket contract.

**Personal full, OCV5-1381.** The built-in R2 helper and its adjacent
`v5-selfhost-pg-backup-r2-receipt.py` now upload a new random-named ciphertext
under `pg/retained/v1/`. No second full copy or rename. After both pg_dump and
upload succeed, compare a complete read-back with the byte count and SHA-256
computed on the encrypted stream. Publish a small receipt named with its own
digest and compare the read-back byte for byte. A ciphertext alone is never
a committed backup. A warning after success (exit 5) preserves the receipt
and alerts. A later skip or failure preserves the prior success and pin.

- No automatic full rotation, including legacy `pg/full/`. No changes to daily
  core rotation, the Drive opt-in or the separately installed commercial
  workflow. Do not roll back the full writer to a version that rotates the
  legacy namespace. Do not issue raw delete, cleanup or discard commands.
- Failed stages may leave uncommitted ciphertext or incomplete parts. These
  are not restore points; count them against capacity. Pending uploads or
  legacy staged candidates block the personal full rather than being cleared
  by that job. Reconcile under the writer lock; cleanup and retention require
  separate authorization after a successful recovery drill. This is application
  policy, not provider-enforced object lock.
- Budget for **all** existing generations, one more full, its marker, daily
  core headroom and future growth. The cap (`V5SB_R2_CAP_BYTES`, default
  9.5e9 bytes) and warning line (`V5SB_R2_WARN_BYTES`, default 9e9) are
  unchanged. An increase that covers one new full is not indefinite retention.
  Read-back entails additional reads and bandwidth; no extra cloud account
  or higher spending limit is enabled by this release.

### Forecast capacity before the next full (read-only)

Run on the personal host with the same trusted settings as the full unit.
Do **not** use `precheck` for observation: legacy versions and the commercial
path can abort uploads and remove stale stages. The following command only lists
objects and unfinished uploads and queries the database size. It never starts
a dump, changes the backup status or adjusts the limits.

```bash
(
  set -eu
  set -a
  . /etc/openclaude/selfhost-pg-backup.env
  set +a
  /opt/openclaude/openclaude-v5-selfhost-live/scripts/v5-selfhost-pg-backup-r2.sh capacity
)
```

JSON exit codes: **0** estimated staging fits, **3** over cap, **4** uncertain
(unknown estimate, pending multipart uploads or staged objects without a
known deficit); **1/2** read/config error. `coexistBytes` is all currently
listed bytes plus the estimate (previous full scaled by database growth + 5%
with unchanged compression) plus `markerReserveBytes` (512 for personal).
`shortfallBytes` is the deficit against the configured cap. Both totals are
null when no estimate is available. `retainedBytes` counts all visible bytes
in the new namespace, including uncommitted blobs. `retainedBlobs` and
`retainedMarkers` count file suffixes only, not verified generations.
This isn't a reservation: it excludes
unlisted parts and future core growth. Check again outside an active backup.
Changing compression invalidates
the estimate; it does not create room. Never pre-delete the previous full.
If space is still insufficient, obtain approval for a suitable alternate
encrypted destination or additional capacity before changing storage or cost.

### Installation

One-time setup (root). Credential values never go to argv, logs or stdout:

```bash
# rclone, a pinned release checked against its SHA256SUMS
# account-2 credentials, copied from the operator box over stdin into /etc/openclaude/r2/ (0700, files 0600):
#   account-id, access-key-id, secret-access-key
install -m 600 /dev/null /etc/openclaude/r2-rclone.conf
python3 -I - /etc/openclaude/r2 /etc/openclaude/r2-rclone.conf <<'EOF_PY'
import sys, pathlib
d, out = pathlib.Path(sys.argv[1]), sys.argv[2]
r = lambda n: (d / n).read_text().strip()
open(out, "w").write(
  "[r2]\ntype = s3\nprovider = Cloudflare\n"
  f"access_key_id = {r('access-key-id')}\nsecret_access_key = {r('secret-access-key')}\n"
  f"endpoint = https://{r('account-id')}.r2.cloudflarestorage.com\nno_check_bucket = true\n")
EOF_PY
# public key only (the private key is kept off this host)
install -d -m 700 /etc/openclaude/backup-gpg
GNUPGHOME=/etc/openclaude/backup-gpg gpg --batch --import ocv5-backup-pubkey.asc
# /etc/openclaude/selfhost-pg-backup.env (0600):
#   V5SB_OFFSITE=/opt/openclaude/openclaude-v5-selfhost-live/scripts/v5-selfhost-pg-backup-r2.sh
#   V5SB_R2_GPG_RECIPIENT=<fingerprint>
"$L/scripts/v5-selfhost-pg-backup-r2.sh" usage   # read-only: bucket inventory
```

Status: `coreOffsite` and `full` in the status JSON; the last full upload's size
is in `/var/lib/openclaude-v5-selfhost/pg-backup-r2.json`.

### Recover a personal R2 full outside the source

Escrow the trusted pair `full.lastOkFile` and `full.lastOkReceiptSha256` from
the status file independently of the bucket and source. Check `lastOkSink=r2`.
Also preserve the local receipt from the private `r2-receipts` directory
beside the R2 state file. A digest obtained only from an object listing is
**not** a trusted pin. If status publication failed, reconcile the private
receipt separately; never choose an orphan by date.

On the authorized recovery machine use the same logical remote name, bucket,
prefix, approved full public fingerprint and a read-only rclone configuration
(0600). Supply the independent name and pin below. Neither operation needs
the original PG instance or local receipts. Use a private 0700 directory on
an encrypted volume, sufficient space and a **new** output name.

```bash
set -eu
umask 077
# Export the trusted V5SB_R2_* configuration on this machine first.
R2="$KIT/scripts/v5-selfhost-pg-backup-r2.sh"
# Optional read-only check without download to disk:
"$R2" verify-full "$NAME" "$PIN"
# Fetch performs the same verification; the output is linked only on success.
"$R2" fetch-full "$NAME" "$PIN" "$PRIVATE_DIR/recovered.dump.gpg"
```

A pre-upgrade legacy full lacks a pin: recover its independently verified
`pg/full/<name>.gpg` separately. Do not retrofit a current receipt or claim
it was read back at backup time. For either format, decrypt only off the
source with the authorized private key, check GPG success, then restore into
a **new isolated database**. Check application data and the matching volume
and object snapshot before considering activation. A ciphertext receipt
alone proves neither restorability nor a consistent migration point.

## Restore drill

Restores the newest core dump into a scratch database
(`openclaude_v5_selfhost_restore_drill`), compares row counts of a few key
tables with the live database, and drops the scratch database. It refuses to
run if the scratch database already exists. Needs roughly the core size again
in free space while it runs.

```bash
/opt/openclaude/openclaude-v5-selfhost-live/scripts/v5-selfhost-pg-backup.sh drill
```

## Restore for real (core)

Only with the user's approval, with master stopped and no train running:

```bash
pg_restore --list /var/backups/openclaude-v5-selfhost/core-<UTC>.dump | head   # check first
# restore into a new database, check it, then switch DATABASE_URL; never restore over the live DB in place
```

## Optional env (`/etc/openclaude/selfhost-pg-backup.env`, root 0600)

`V5SB_FULL_SINK`, `V5SB_KEEP` (7), `V5SB_MIN_FREE_GIB` (10), `V5SB_ABORT_FREE_GIB` (9),
`V5SB_DIR`, `V5SB_COMPRESS` (`zstd:3`), `V5SB_DEPLOY_WAIT_SEC` (3600), `V5SB_LOCK_WAIT_SEC` (0 = exit 4 at once).
Off-host (OCV5-600): `V5SB_OFFSITE`, `V5SB_FULL_COMPRESS` (= `V5SB_COMPRESS`),
`V5SB_R2_GPG_RECIPIENT` (required), `V5SB_R2_REMOTE` (`r2:ocv5-personal-backup`),
`V5SB_R2_PREFIX` (`pg`), `V5SB_R2_RCLONE_CONF` (`/etc/openclaude/r2-rclone.conf`),
`V5SB_R2_GPG_HOME` (`/etc/openclaude/backup-gpg`), `V5SB_R2_CAP_BYTES` (9500000000),
`V5SB_R2_WARN_BYTES` (9000000000), `V5SB_R2_CORE_KEEP` (7), `V5SB_R2_FULL_EST_BYTES`
(0 = unknown until the first upload).

## OCV5-1381: independent full-only Drive destination (explicit opt-in)

The existing daily core/R2 route and the last R2 full stay in place. The default
is unchanged. Never provision a new destination, copy another service's credentials,
raise the R2 cap, or remove a recovery point without the corresponding authorization.

After approving the account and region, install a dedicated root-only (0600)
rclone configuration with a remote named gdrive in
`/etc/openclaude/selfhost-drive/rclone.conf`. It must support Drive quota and read-back.
Use the previously approved full GPG fingerprint, public key only. Enable
`V5SB_FULL_DRIVE=1` in the existing selfhost backup environment after verifying the
deployed executable. Do not set V5SB_FULL_SINK. The original full unit and lock
invoke the driver; the core unit still uses V5SB_OFFSITE. Setting the opt-in back
to 0 returns to the existing R2 path on the next job, which may still lack space.

- Private prefix: gdrive:OpenClaude-Selfhost-Backups/v1. Each attempt has a new
  nonce; a blob without a matching JSON commit marker is never a recovery point.
  The parent checks pg_dump exit; the sink re-reads and hashes the entire encrypted
  stream before publishing and reading the marker. No automatic deletion. Budget:
  12 GiB/object and 128 GiB for the namespace (includes abandoned uploads), plus
  1 GiB account reserve. Plan owner-approved archival before reaching the cap.
- Preserve the receipt under `/var/lib/openclaude-v5-selfhost/drive-receipts`
  and its independently pinned lastOkReceiptSha256 from the status file, outside
  the source host. The receipt is also the remote marker. With the same protected
  configuration, run the driver as `verify-full <lastOkFile> <receipt-sha256>`.
  In recovery use the pinned marker and its name/nonce to locate the .gpg object;
  verify its size and SHA-256, decrypt on the authorized recovery machine and
  restore into a new isolated DB. No private key belongs on the source.
- The verification field "ciphertext" is NOT proof of decryption, DB restore,
  cross-store consistency or permission to cut over. Follow the separate
  [offline recovery drill](host-move/README.md).
