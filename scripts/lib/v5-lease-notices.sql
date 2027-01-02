-- Subscription is immutable and opt-in. No historical callbacks are replayed.
-- Keep event/outbox byte-compatible with workers from before the rollout.
.bail on
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS release_subscription_v1(
 lease_id TEXT PRIMARY KEY, uid TEXT NOT NULL, session_key TEXT NOT NULL,
 project TEXT NOT NULL, on_success TEXT NOT NULL CHECK(on_success IN ('notice','verify'))
);
CREATE INDEX IF NOT EXISTS release_scope_v1 ON release_subscription_v1(uid,session_key,project);
CREATE TABLE IF NOT EXISTS release_notice_v1(
 revision INTEGER PRIMARY KEY AUTOINCREMENT, lease_id TEXT NOT NULL,
 phase TEXT NOT NULL, incident TEXT, sha TEXT, recorded TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS release_history_v1 ON release_notice_v1(lease_id,revision);
-- One immutable fact per scope and proof. The existing notice revision is
-- the transport cursor, not the release generation or the observer's sequence.
CREATE TABLE IF NOT EXISTS release_effect_v1(
 revision INTEGER PRIMARY KEY REFERENCES release_notice_v1(revision),
 lease_id TEXT NOT NULL REFERENCES release_subscription_v1(lease_id),
 want TEXT NOT NULL, version INTEGER NOT NULL, generation INTEGER NOT NULL,
 feature TEXT NOT NULL, scope TEXT NOT NULL,
 source TEXT NOT NULL CHECK(source IN ('git','runtime','flag','reverse','acceptance')),
 seq INTEGER NOT NULL CHECK(seq>=0),
 code TEXT NOT NULL CHECK(code IN ('contained','absent','unknown','policy_required')),
 activation TEXT NOT NULL CHECK(activation IN ('unverified','active','reverted','disabled')),
 acceptance TEXT NOT NULL CHECK(acceptance IN ('unverified','passed','failed')),
 CHECK(activation='active' OR acceptance='unverified'),
 CHECK((source='git')=(seq=0)),
 UNIQUE(lease_id,want,feature,scope,version,seq)
);
CREATE TRIGGER IF NOT EXISTS release_effect_update_guard_v1 BEFORE UPDATE ON release_effect_v1
BEGIN SELECT RAISE(ABORT,'immutable release effect'); END;
CREATE TRIGGER IF NOT EXISTS release_effect_delete_guard_v1 BEFORE DELETE ON release_effect_v1
BEGIN SELECT RAISE(ABORT,'immutable release effect'); END;
-- The existing SHA trigger runs on insert, before the fact binds that revision.
CREATE TRIGGER IF NOT EXISTS release_effect_notice_update_v1 BEFORE UPDATE ON release_notice_v1
WHEN EXISTS(SELECT 1 FROM release_effect_v1 WHERE revision=OLD.revision)
BEGIN SELECT RAISE(ABORT,'immutable release notice'); END;
CREATE TRIGGER IF NOT EXISTS release_effect_notice_delete_v1 BEFORE DELETE ON release_notice_v1
WHEN EXISTS(SELECT 1 FROM release_effect_v1 WHERE revision=OLD.revision)
BEGIN SELECT RAISE(ABORT,'immutable release notice'); END;
-- Freeze the change revision as observed, including after a PR re-lock.
CREATE TRIGGER IF NOT EXISTS release_revision_v1 AFTER INSERT ON release_notice_v1
BEGIN
 UPDATE release_notice_v1 SET sha=substr(coalesce(
   (SELECT want_sha FROM lease WHERE id=NEW.lease_id),
   (SELECT json_extract(result_json,'$.prAutoMerge.lockedHeadSha') FROM pr_lease
       WHERE id=NEW.lease_id AND json_valid(result_json))),1,12)
 WHERE revision=NEW.revision;
END;
-- Only event kinds, not actor names, callback bodies, log paths or raw details.
CREATE TRIGGER IF NOT EXISTS release_event_v1 AFTER INSERT ON event
WHEN NEW.event IN ('pr-registered','pr-automerge-relocked','pr-auto-merged','pr-promoted',
 'registered','satisfied','failed','cancelled','pr-cancelled','pr-coalesced')
BEGIN
 INSERT INTO release_notice_v1(lease_id,phase)
 SELECT lease_id,NEW.event FROM release_subscription_v1 WHERE lease_id=NEW.subject_id;
END;
-- Platform incidents affect the queue, not an assertion of train membership.
CREATE TRIGGER IF NOT EXISTS release_queue_v1 AFTER INSERT ON event
WHEN NEW.event IN ('recovery-opened','recovery-started','recovery-closed','escalation-receipt')
 AND NEW.subject_id GLOB 'recovery-[0-9]*'
BEGIN
 INSERT INTO release_notice_v1(lease_id,phase,incident)
 SELECT s.lease_id,NEW.event,NEW.subject_id FROM release_subscription_v1 s
 JOIN lease l ON l.id=s.lease_id WHERE l.status='registered';
END;
CREATE TRIGGER IF NOT EXISTS release_outbox_v1 AFTER INSERT ON outbox
WHEN NEW.target_kind='session' AND NEW.status='pending' AND EXISTS(
 SELECT 1 FROM release_subscription_v1 WHERE lease_id=NEW.lease_id AND session_key=NEW.target)
BEGIN
 INSERT INTO release_notice_v1(lease_id,phase)
 SELECT NEW.lease_id,CASE WHEN NEW.id LIKE 'lease:%:pr-ci-failed:%' OR NEW.id LIKE 'lease:%:ci-failed:%' THEN 'ci-failed' ELSE 'blocked' END
 WHERE NEW.kind='alert';
 -- Tombstone rather than fake a successful dispatch. Old workers skip these too.
 UPDATE outbox SET status='expired',last_error='superseded:notice-only'
 WHERE id=NEW.id AND ((NEW.kind='alert' AND NEW.id NOT LIKE 'lease:%:pr-ci-failed:%'
   AND NEW.id NOT LIKE 'lease:%:ci-failed:%')
 OR (NEW.kind='satisfied' AND EXISTS(SELECT 1 FROM release_subscription_v1
     WHERE lease_id=NEW.lease_id AND on_success='notice')));
END;
CREATE TRIGGER IF NOT EXISTS release_receipt_v1 AFTER UPDATE OF status,target_kind,last_error ON outbox
WHEN (NEW.status<>OLD.status OR NEW.target_kind<>OLD.target_kind OR
 (NEW.last_error='in_flight' AND OLD.last_error IS NOT 'in_flight'))
 AND OLD.target_kind='session' AND NEW.last_error IS NOT 'superseded:notice-only'
BEGIN
 INSERT INTO release_notice_v1(lease_id,phase)
 SELECT lease_id,CASE WHEN NEW.target_kind='ticket' THEN 'fallback'
   WHEN NEW.status='delivered' THEN 'accepted'
   WHEN NEW.status='expired' THEN 'expired' ELSE 'busy' END
 FROM release_subscription_v1 WHERE lease_id=NEW.lease_id;
END;
COMMIT;
