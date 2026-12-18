-- order-dependency: 20261218185127_selfhost_inert_catalog_price
-- skip-auto-app-grant
-- OCV5-1381. Expand only: no existing rows, users or host IDs are touched.
-- Existing binaries do not read these relations. Never rewind a consumed
-- credential on binary rollback; leave both append-only ledgers in place.
-- Only the offline recovery principal inserts. No runtime DML grants.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.v5_move_batches (
 receipt_sha256 text PRIMARY KEY CHECK (receipt_sha256 ~ '^[0-9a-f]{64}$'),
 instance_sha256 text NOT NULL CHECK (instance_sha256 ~ '^[0-9a-f]{64}$'),
 epoch bigint NOT NULL UNIQUE CHECK (epoch > 0),
 job_sha256 text NOT NULL UNIQUE CHECK (job_sha256 ~ '^[0-9a-f]{64}$'),
 source_host uuid NOT NULL,
 target_host uuid NOT NULL CHECK (target_host <> source_host),
 manifest_sha256 text NOT NULL UNIQUE CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
 batch_sha256 text NOT NULL UNIQUE CHECK (batch_sha256 ~ '^[0-9a-f]{64}$'),
 approval jsonb NOT NULL CHECK (jsonb_typeof(approval) = 'object'),
 user_count integer NOT NULL CHECK (user_count > 0),
 consumed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.v5_move_bindings (
 receipt_sha256 text NOT NULL REFERENCES public.v5_move_batches(receipt_sha256),
 user_id bigint NOT NULL CHECK(user_id > 0),
 prior_container_row bigint NOT NULL CHECK(prior_container_row > 0),
 prior_observed_us bigint NOT NULL,
 credential_sha256 text NOT NULL UNIQUE CHECK (credential_sha256 ~ '^[0-9a-f]{64}$'),
 physical jsonb NOT NULL CHECK(jsonb_typeof(physical)='object'
   AND physical ?& ARRAY['data','proj','codex','userlocal','userconfig']),
 contents jsonb NOT NULL CHECK(jsonb_typeof(contents)='object'
   AND contents ?& ARRAY['data','proj','codex','userlocal','userconfig']),
 PRIMARY KEY(receipt_sha256, user_id)
);

REVOKE ALL PRIVILEGES ON TABLE public.v5_move_batches, public.v5_move_bindings FROM PUBLIC;
DO $permissions$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openclaude_app') THEN
    REVOKE ALL PRIVILEGES ON TABLE public.v5_move_batches, public.v5_move_bindings FROM openclaude_app;
    GRANT SELECT ON TABLE public.v5_move_batches, public.v5_move_bindings TO openclaude_app;
  END IF;
END
$permissions$;
