"""Disposable application-shaped test data, only inside test_rebind.py's new network namespace."""
from pathlib import Path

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

# A separate synthetic local-only compute pool for the two-physical-node
# profile. No remote row or credential; the old FK is always the same.
SINGLE_FIXTURE = FIXTURE[:FIXTURE.index("INSERT INTO public.compute_hosts")] + """
ALTER TABLE public.compute_hosts
  ADD COLUMN name text UNIQUE, ADD COLUMN host text, ADD COLUMN ssh_password_nonce bytea,
  ADD COLUMN ssh_password_ct bytea, ADD COLUMN agent_psk_nonce bytea, ADD COLUMN agent_psk_ct bytea,
  ADD COLUMN ssh_fingerprint text, ADD COLUMN agent_cert_pem text, ADD COLUMN agent_cert_not_before timestamptz,
  ADD COLUMN agent_cert_not_after timestamptz, ADD COLUMN agent_cert_fingerprint_sha256 text,
  ADD COLUMN bridge_cidr text, ADD COLUMN egress_proxy_endpoint text, ADD COLUMN expires_at timestamptz;
INSERT INTO public.compute_hosts(id,status,name,host,ssh_password_nonce,ssh_password_ct,agent_psk_nonce,agent_psk_ct)
  VALUES ('11111111-1111-1111-1111-111111111111','ready','self','127.0.0.1','','','','');
CREATE TABLE public.agent_migrations(phase text NOT NULL);
CREATE TABLE public.claude_accounts(egress_host_uuid uuid);
""" + FIXTURE[FIXTURE.index("INSERT INTO public.users"):] + """
ALTER TABLE public.users ADD COLUMN pinned_host_uuid uuid;
"""

# Both namespace drills exercise the real application migration, not a
# parallel test schema. The worker receives a read-only file binding.
HERE = Path(__file__).resolve().parent
LEDGER_PATH = (Path("/ledger.sql") if HERE == Path("/code") else
               HERE.parents[1] / "packages/commercial/src/db/migrations/20261218194624_v5_move_ledger.sql")
LEDGER = LEDGER_PATH.read_text()

# Minimal columns used by the drain policy. The end-to-end test also
# exercises this policy against a fresh instance with the full migrations.
DRAIN_FIXTURE = """
CREATE TABLE public.turn_dispatches(status text, outcome text, terminal_at timestamptz,
  client_notified boolean, resolved_at timestamptz, resolution text);
CREATE TABLE public.prompt_queue_heads(active_turn_id text, active_item_id text,
  active_started_at timestamptz, active_trace_id text, steer_delivery text);
CREATE TABLE public.prompt_queue_items(state text);
CREATE TABLE public.turn_control_requests(status text);
CREATE TABLE public.turn_permission_requests(status text);
CREATE TABLE public.turn_recovery_jobs(status text);
CREATE TABLE public.request_finalize_journal(state text);
CREATE TABLE public.ocp_agent_processes(process_id text PRIMARY KEY, root_task_id uuid,
  step_seq bigint, event_seq bigint, lease_epoch bigint, state text);
CREATE TABLE public.ocp_step_journal(process_id text, root_task_id uuid, step_seq bigint,
  event_seq bigint, lease_epoch bigint, state text, PRIMARY KEY(process_id,step_seq));
CREATE TABLE public.ocp_effect_intents(process_id text, root_task_id uuid,
  step_seq bigint, lease_epoch bigint, status text);
"""
