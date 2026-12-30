#!/usr/bin/env bash
# Run as an unprivileged user from the repository root. A fresh, socket-only PG
# cluster exercises the real catalog/price/grant triggers, never an existing DB.
set -euo pipefail
[[ $EUID != 0 ]] || { echo 'run as an unprivileged test user' >&2; exit 1; }
root=$(mktemp -d)
bin="$(pg_config --bindir)"
trap '"$bin/pg_ctl" -D "$root/data" -m immediate -w stop >/dev/null 2>&1 || true; rm -r -- "$root"' EXIT
"$bin/initdb" -D "$root/data" -U postgres -A trust -E UTF8 --no-locale >/dev/null
"$bin/pg_ctl" -D "$root/data" -w -l "$root/postgres.log" -o "-k $root -c listen_addresses='' -p 5432" start >/dev/null
db() {
  env -i PATH=/usr/bin:/bin stdbuf -oL "$bin/psql" -XqAtw -h "$root" -p 5432 -U postgres -v ON_ERROR_STOP=1 "$@"
}
db -d postgres -c 'CREATE DATABASE openclaude_commercial'
m=packages/commercial/src/db/migrations
{
  echo "CREATE TABLE users(id bigint primary key,role text,status text,deleted_at timestamptz);
        INSERT INTO users VALUES(1,'admin','active',NULL);"
  cat "$m"/{0002_init_billing,0006_init_audit,0049_model_visibility}.sql
  echo "ALTER TABLE model_pricing ADD COLUMN default_effort text, ADD COLUMN extra_system_prompt text,
        ADD COLUMN min_plan_code text, ADD COLUMN promo_label text;"
  cat "$m"/0143_model_catalog.sql
  echo "ALTER TABLE model_catalog DROP CONSTRAINT model_catalog_engine_check;
        INSERT INTO model_pricing(model_id,display_name,input_per_mtok,output_per_mtok,cache_read_per_mtok,cache_write_per_mtok)
        SELECT x,x,1,1,1,1 FROM unnest(ARRAY['glm-5.2','gpt-5.6-sol','deepseek-v4-pro','MiniMax-M3','kimi-k2.7-code','deepseek-v4-flash']) x;"
  cat "$m"/0144_model_authority_guards.sql
  sed -n '/^CREATE TABLE IF NOT EXISTS deploy_state (/,/^ON CONFLICT (singleton) DO NOTHING;/p' "$m"/0135_deploy_state.sql
  sed -n '/^-- sync-section: 0333_remote_agent_pool/,$p' "$m"/0340_commercial_sync_compat.sql
  sed -n '/^CREATE TABLE IF NOT EXISTS model_logical_pool_bindings (/,/^);/p' "$m"/0350_commercial_three_layer_pool_unification.sql
  cat <<'SQL'
INSERT INTO model_catalog(model_id,engine,provider_id,capability_profile,state)
VALUES ('gpt-6-luna','codex','codex','{}','staged'),
       ('antigravity-gemini-4-neon','antigravity','antigravity','{}','staged');
INSERT INTO model_pricing(model_id,display_name,input_per_mtok,output_per_mtok,cache_read_per_mtok,cache_write_per_mtok,min_plan_code)
SELECT model_id,model_id,731,41,3,8,'paid' FROM model_catalog WHERE state='staged';
SQL
} | db -d openclaude_commercial -1 -f -
db -d postgres -c 'CREATE DATABASE openclaude_v5_selfhost TEMPLATE openclaude_commercial'
pin="SHA256:$(printf 'x%.0s' {1..43})"
db -d openclaude_v5_selfhost -v pin="$pin" <<'SQL'
INSERT INTO remote_agent_nodes(label,ssh_host,ssh_user,host_key_fp,key_id,controller_sha256,status)
VALUES ('cc5-us','192.0.2.2','box',:'pin','never-export',repeat('a',64),'active');
INSERT INTO remote_agent_profiles(node_id,engine,profile_name,account_fingerprint,account_hint,driver_id,execution_ready,verified_fingerprint,execution_manifest)
SELECT id,e,'default',repeat('b',64),'never-export',e,true,repeat('c',64),'{"backendKind":"remote-driver-v4","secret":"never-export"}'
FROM remote_agent_nodes CROSS JOIN unnest(ARRAY['codex','antigravity']) e;
INSERT INTO remote_model_offers(profile_id,upstream_model_id,canonical_model_id,base_display_name)
SELECT p.id,t.upstream,t.model,'never-export' FROM remote_agent_profiles p JOIN
 (VALUES ('codex','gpt-6-luna','gpt-6-luna-remote'),
         ('antigravity','gemini-4-neon-high','antigravity-gemini-4-neon-remote'),
         ('antigravity','gemini-helium-high','antigravity-gemini-helium-remote')) t(engine,upstream,model)
 USING(engine);
INSERT INTO model_catalog(model_id,engine,provider_id,capability_profile,state,placement)
SELECT canonical_model_id,engine,engine,'{}','staged','remote_pool' FROM remote_model_offers JOIN remote_agent_profiles ON profile_id=remote_agent_profiles.id;
INSERT INTO model_pricing(model_id,display_name,input_per_mtok,output_per_mtok,cache_read_per_mtok,cache_write_per_mtok)
SELECT model_id,model_id,999,999,3,8 FROM model_catalog WHERE state='staged';
SQL
doc=$(db -d openclaude_v5_selfhost -f scripts/v5-commercial-remote-export.sql)
[[ $doc == *gpt-6-luna* && $doc != *never-export* && $doc != *execution_ready* ]]
for database in openclaude_v5_selfhost openclaude_commercial; do
  db -d "$database" -1 -f "$m/20261230125500_remote_node_macos_support.sql"
done
[[ $(db -d openclaude_v5_selfhost -f scripts/v5-commercial-remote-export.sql) == "$doc" ]]
for assignment in "node_os='darwin'" "home_dir='/Users/box'" "python_path='/opt/homebrew/bin/python3'"; do
  db -d openclaude_v5_selfhost -c "UPDATE remote_agent_nodes SET $assignment"
  if db -d openclaude_v5_selfhost -f scripts/v5-commercial-remote-export.sql >"$root/log" 2>&1; then exit 1; fi
  grep -q 'no rows returned' "$root/log"
  db -d openclaude_v5_selfhost -c "UPDATE remote_agent_nodes SET node_os=DEFAULT, home_dir=DEFAULT, python_path=DEFAULT"
done
cluster=$(db -d postgres -c 'SELECT system_identifier FROM pg_control_system()')
target() { db -d openclaude_commercial "$@"; }
stage() {
  target -v manifest="$doc" -v cluster_id="$cluster" -v key_id=oc-rpool-prod-test -v host_fp="$pin" "$@"
}
sql=scripts/v5-commercial-remote-stage.sql
target -c "UPDATE users SET role='user' WHERE id=1"
if stage -f "$sql" >"$root/log" 2>&1; then exit 1; fi
grep -q 'inactive commercial owner' "$root/log"
target -c "UPDATE users SET role='admin' WHERE id=1"
for col in input_per_mtok output_per_mtok multiplier; do
  target -c "UPDATE model_pricing SET $col=0 WHERE model_id='gpt-6-luna'"
  if stage -f "$sql" >"$root/log" 2>&1; then exit 1; fi
  grep -q 'luna-remote.*SKIP' "$root/log"
  target -c "UPDATE model_pricing SET input_per_mtok=731,output_per_mtok=41,multiplier=2 WHERE model_id='gpt-6-luna'"
done
stage -f "$sql" >"$root/plan"
grep -q 'helium-remote.*SKIP' "$root/plan"
grep -q DRY_RUN_ROLLED_BACK "$root/plan"
[[ $(target -c 'SELECT count(*) FROM remote_agent_nodes') == 0 ]]
if stage -v host_fp=bad -f "$sql" >"$root/log" 2>&1; then exit 1; fi
grep -q 'host pin' "$root/log"
stage -v apply=STAGE -f "$sql" >"$root/log"
grep -q STAGED_PENDING_LEASE_RECHECK "$root/log"
[[ $(target -c 'SELECT count(*) FROM remote_agent_nodes') == 0 ]]
# Exercise the same bidirectional \echo -> COMMIT handshake as the lease wrapper.
coproc DB { stage -v apply=STAGE -f -; }
dbpid=$DB_PID
exec 3>&"${DB[1]}" 4<&"${DB[0]}"
cat "$sql" >&3
while IFS= read -rt 10 line <&4; do
  if [[ $line == STAGED_PENDING_LEASE_RECHECK ]]; then
    printf 'COMMIT;\n\\q\n' >&3
    wait "$dbpid"
    break
  fi
done
[[ $(target -c "SELECT count(*) FROM model_pricing p JOIN model_catalog c USING(model_id)
 WHERE c.state='staged' AND c.placement='remote_pool' AND p.visibility='admin' AND NOT p.enabled
 AND p.input_per_mtok=731 AND p.min_plan_code='paid'") == 2 ]]
[[ $(target -c 'SELECT count(*) FROM remote_agent_profiles WHERE NOT execution_ready AND driver_id IS NULL') == 2 ]]
[[ $(target -c 'SELECT count(*) FROM model_visibility_grants') == 0 ]]
if stage -f "$sql" >"$root/log" 2>&1; then exit 1; fi
grep -q 'not pristine' "$root/log"
# 0144 gives the commercial app SELECT only on the catalog. An update to the
# legacy pricing mirror must activate only the exact staged row via its trigger.
target <<'SQL'
CREATE ROLE stage_test_app NOLOGIN;
SELECT fn_model_authority_grant_app_role('stage_test_app');
GRANT SELECT, UPDATE ON model_pricing TO stage_test_app;
SET ROLE stage_test_app;
DO $$
DECLARE
  wanted bigint;
  prior_epoch bigint;
BEGIN
  SELECT epoch INTO STRICT prior_epoch FROM model_security_epoch;
  SELECT c.entry_id INTO STRICT wanted FROM model_catalog c JOIN model_pricing m USING(model_id)
   WHERE c.model_id='gpt-6-luna-remote' AND c.placement='remote_pool' AND c.state='staged'
     AND m.visibility='admin' AND NOT m.enabled FOR UPDATE OF m;
  BEGIN
    UPDATE model_catalog SET state='active' WHERE entry_id=wanted;
    RAISE EXCEPTION 'catalog write was not blocked';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE model_pricing m SET enabled=TRUE, updated_at=NOW()
   WHERE m.model_id='gpt-6-luna-remote' AND NOT m.enabled AND m.visibility='admin'
     AND EXISTS (SELECT FROM model_catalog c WHERE c.entry_id=wanted AND c.model_id=m.model_id
                  AND c.state='staged' AND c.placement='remote_pool');
  IF NOT FOUND OR NOT EXISTS (
    SELECT FROM model_catalog c JOIN model_pricing m USING(model_id)
     WHERE c.entry_id=wanted AND c.state='active' AND c.placement='remote_pool'
       AND m.enabled AND m.visibility='admin' AND m.min_plan_code='paid')
     OR (SELECT epoch FROM model_security_epoch) <> prior_epoch + 1
     OR (SELECT count(*) FROM model_catalog WHERE state='active' AND placement='remote_pool') <> 1
  THEN RAISE EXCEPTION 'pricing mirror did not activate exactly one fenced admin row'; END IF;
END $$;
SQL
[[ $(target -c 'SELECT count(*) FROM model_visibility_grants') == 0 ]]
echo 'PASS: app direct catalog denial, fenced admin activation through price, positive-price gate'
echo 'PASS: restricted export, dry-run, wrong owner and pin, rollback, handshake, commercial pricing, staged-only, duplicate refusal'
