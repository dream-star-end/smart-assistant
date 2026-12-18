"""Disposable application-shaped test data, only inside test_rebind.py's new network namespace."""
FIXTURE = """
CREATE TABLE public.users(id bigint PRIMARY KEY, status text NOT NULL, deleted_at timestamptz);
CREATE TABLE public.compute_hosts(id uuid PRIMARY KEY, status text NOT NULL);
CREATE TABLE public.agent_containers(
 id bigint PRIMARY KEY, user_id bigint NOT NULL REFERENCES public.users(id),
 host_uuid uuid REFERENCES public.compute_hosts(id), container_internal_id text, updated_at timestamptz,
 state text, runtime_channel text, runtime_kind text);
INSERT INTO public.compute_hosts VALUES
 ('11111111-1111-1111-1111-111111111111','broken'),
 ('22222222-2222-2222-2222-222222222222','quarantined');
INSERT INTO public.users VALUES (2,'active',NULL),(5,'banned',NULL),(7,'deleted',now()),(8,'active',NULL);
INSERT INTO public.agent_containers
 SELECT u, u, '11111111-1111-1111-1111-111111111111'::uuid,'cid-'||u,now(),
        'vanished','v5','docker' FROM unnest(ARRAY[2,5,7]) AS x(u);
INSERT INTO public.agent_containers VALUES
 (32,2,'11111111-1111-1111-1111-111111111111',NULL,now(),'vanished','v5','docker'),
 (42,2,NULL,'desktop',now(),'active','v5','desktop'),
 (52,5,NULL,'other',now(),'active','v3','docker');
"""

# Test-only contract. Not a live schema installer.
LEDGER = """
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
"""
