-- no-transaction
-- order-dependency: 0132_native_image_billing
-- lock-timeout: 3s
-- statement-timeout: 5min
-- OCV5-1590. Keep the old unique guard until the weighted guard is active.
-- No change to rows, request/job keys, price or reservation states. A code
-- rollback needs no down migration: old clients handle SQLSTATE 23505.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_image_usage_reserved_by_user
  ON image_generation_usage_records (user_id) WHERE status = 'reserved';

-- compat: Catalog read only; a failed online build must not silently remove the previous index.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index
     WHERE indrelid = 'image_generation_usage_records'::regclass
       AND indexrelid = 'idx_image_usage_reserved_by_user'::regclass
       AND indisvalid AND indisready AND indislive
  ) THEN
    RAISE EXCEPTION 'Invalid idx_image_usage_reserved_by_user; repair the interrupted concurrent build before retrying';
  END IF;
END $$;

-- compat: Same user lock as reserveImageUsage; no new columns or grants. Legacy writers and retries use this guard too.
CREATE OR REPLACE FUNCTION enforce_image_usage_capacity() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- A fresh snapshot after the lock is required, even for a caller that did
  -- not take it before the statement. All current writers use READ COMMITTED.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'image admission requires read committed isolation' USING ERRCODE = '25000';
  END IF;
  PERFORM pg_advisory_xact_lock(NEW.user_id);
  -- Studio emits one image per task. Preserve the native n=4 batch contract
  -- as one exclusive request, without changing 50 x n accounting.
  IF (SELECT SUM(LEAST(image_count, 3)) FROM image_generation_usage_records
       WHERE user_id = NEW.user_id AND status = 'reserved') > 3 THEN
    RAISE EXCEPTION 'Image generation capacity reached'
      USING ERRCODE = '23505', CONSTRAINT = 'image_usage_inflight_capacity';
  END IF;
  RETURN NULL;
END $$;

-- compat: AFTER covers new rows and failed/expired retries, not no-op ON CONFLICT replays or charge completion. No backfill.
CREATE OR REPLACE TRIGGER trg_image_usage_capacity
  AFTER INSERT OR UPDATE OF status, image_count, user_id ON image_generation_usage_records
  FOR EACH ROW WHEN (NEW.status = 'reserved')
  EXECUTE FUNCTION enforce_image_usage_capacity();

-- compat: Replaced online by the preceding trigger and lookup index. All old UPSERTs use (user_id,request_id), never this partial index.
DROP INDEX CONCURRENTLY IF EXISTS uq_image_usage_one_inflight;
