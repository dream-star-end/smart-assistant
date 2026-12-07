import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ALLOWED_TOOL_FAILURE_SENTINELS } from '@openclaude/protocol'
import { Pool } from 'pg'

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://test:test@127.0.0.1:55432/openclaude_test'
const REQUIRE_TEST_DB = process.env.CI === 'true' || process.env.REQUIRE_TEST_DB === '1'
const SCHEMA = 'oc_migration0360_test'
const here = path.dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = path.resolve(here, '../db/migrations')
const ROLLBACKS_DIR = path.resolve(here, '../db/rollbacks')
const VERSION_0360 = (() => {
  const legacy = '0360_agent_audit_privacy_guard_sentinels'
  if (existsSync(path.join(MIGRATIONS_DIR, `${legacy}.sql`))) return legacy
  const matched = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^20\d{12}_agent_audit_privacy_guard_sentinels\.sql$/.test(f))
    .sort()
    .at(-1)
  assert.ok(matched, 'missing agent_audit_privacy_guard_sentinels migration (0360 or 20* timestamp)')
  return matched.slice(0, -'.sql'.length)
})()
const UP_0254 = path.resolve(here, '../db/migrations/0254_agent_audit_error_msg.sql')
const UP_0360 = path.join(MIGRATIONS_DIR, `${VERSION_0360}.sql`)
const ROLLBACK_0360 = path.join(ROLLBACKS_DIR, `${VERSION_0360}.sql`)
const RELEASE_METADATA = path.resolve(here, '../../../../deploy/v5/release-metadata.json')

let pool: Pool
let up0254Sql = ''
let up0360Sql = ''
let rollback0360Sql = ''
let pgAvailable = false

before(async () => {
  up0254Sql = await readFile(UP_0254, 'utf8')
  up0360Sql = await readFile(UP_0360, 'utf8')
  rollback0360Sql = await readFile(ROLLBACK_0360, 'utf8')

  const probe = new Pool({ connectionString: TEST_DB_URL, max: 1, connectionTimeoutMillis: 1500 })
  try {
    await probe.query('SELECT 1')
    pgAvailable = true
  } catch {
    if (REQUIRE_TEST_DB) throw new Error('Postgres test fixture required')
  } finally {
    await probe.end().catch(() => undefined)
  }
  if (!pgAvailable) return

  const admin = new Pool({ connectionString: TEST_DB_URL, max: 1 })
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await admin.query(`CREATE SCHEMA ${SCHEMA}`)
  await admin.end()
  pool = new Pool({ connectionString: TEST_DB_URL, max: 2, options: `-c search_path=${SCHEMA}` })

  await pool.query(`
    CREATE TABLE schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE users (id BIGINT PRIMARY KEY);
    CREATE TABLE agent_audit (
      id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, session_id TEXT NOT NULL,
      tool TEXT NOT NULL, input_meta JSONB NOT NULL DEFAULT '{}', input_hash TEXT,
      output_hash TEXT, duration_ms INTEGER, success BOOLEAN NOT NULL, error_msg TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE FUNCTION agent_audit_privacy_guard()
    RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      NEW.input_meta := NEW.input_meta - 'input_preview';
      NEW.error_msg := NULL;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER trg_agent_audit_privacy_guard
      BEFORE INSERT OR UPDATE ON agent_audit
      FOR EACH ROW EXECUTE FUNCTION agent_audit_privacy_guard();
    CREATE TABLE agent_tool_rollup_reports (
      report_id TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      container_id BIGINT NOT NULL,
      reporter_run_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      window_started_at TIMESTAMPTZ NOT NULL,
      window_ended_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE agent_tool_rollup_counts (
      report_id TEXT NOT NULL REFERENCES agent_tool_rollup_reports(report_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      outcome TEXT NOT NULL,
      error_class TEXT NOT NULL CHECK (error_class IN (
        'none', 'unknown_skill', 'command_not_found', 'not_executable',
        'file_not_found', 'permission_denied', 'edit_conflict', 'timeout',
        'cancelled', 'validation_error', 'rate_limited', 'service_unavailable',
        'network_error', 'process_exit', 'other'
      )),
      failure_kind TEXT NOT NULL,
      call_count INTEGER NOT NULL,
      PRIMARY KEY (report_id, agent_id, tool, outcome, error_class, failure_kind)
    );
    INSERT INTO users(id) VALUES (1);
  `)
  await pool.query(up0254Sql)
})

after(async () => {
  if (!pgAvailable) return
  await pool.end()
  const admin = new Pool({ connectionString: TEST_DB_URL, max: 1 })
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await admin.end()
})

function maybePg(name: string, fn: () => Promise<void>): void {
  test(name, async (t) => {
    if (!pgAvailable) return t.skip('Postgres unavailable')
    await fn()
  })
}

describe('0360_agent_audit_privacy_guard_sentinels', () => {
  test('static SQL contract: online-compatible CREATE OR REPLACE, compat comment, zero DROP, secret check before sentinel allowlist', async () => {
    assert.match(up0360Sql, /--\s*compat:\s*\S+/i)
    assert.match(up0360Sql, /CREATE OR REPLACE FUNCTION agent_audit_privacy_guard\(\)/)
    assert.equal(/\bDROP\s+(?:TABLE|COLUMN|FUNCTION|TRIGGER|CONSTRAINT|INDEX)\b/i.test(up0360Sql), false)
    assert.equal(/\bDROP\s+(?:TABLE|COLUMN|FUNCTION|TRIGGER|CONSTRAINT|INDEX)\b/i.test(rollback0360Sql), false)
    assert.match(rollback0360Sql, /CREATE OR REPLACE FUNCTION agent_audit_privacy_guard\(\)/)

    const secretBranchIdx = up0360Sql.indexOf('ELSIF v_secret THEN')
    const sentinelBranchIdx = up0360Sql.indexOf("ELSIF v_msg ~* '^tool_failed:' THEN")
    assert.ok(secretBranchIdx > 0, 'v_secret branch must exist')
    assert.ok(sentinelBranchIdx > secretBranchIdx, 'v_secret check must precede sentinel allowlist')
    assert.equal(
      up0360Sql.includes("'^tool_failed:[a-z0-9_]+(:[a-z0-9_.-]+)?$'"),
      false,
      'must not use open format regex for tool_failed:* allowlist',
    )
    assert.equal(
      up0360Sql.includes('ELSIF char_length(v_msg) > 240 THEN'),
      false,
      'must not persist arbitrary free-text error messages verbatim',
    )

    // Parity check: SQL closed allowlist must match ALLOWED_TOOL_FAILURE_SENTINELS exactly
    const inBlockMatch = up0360Sql.match(/IF v_msg NOT IN \(([\s\S]*?)\)\s+AND v_msg !~/)
    assert.ok(inBlockMatch, 'SQL closed sentinel NOT IN block must exist')
    const sqlSentinels = Array.from(inBlockMatch[1].matchAll(/'(tool_failed:[^']+)'/g), (m) => m[1])
    assert.deepEqual(
      [...sqlSentinels].sort(),
      [...ALLOWED_TOOL_FAILURE_SENTINELS].sort(),
      'SQL closed sentinel allowlist must stay strictly in sync with protocol ALLOWED_TOOL_FAILURE_SENTINELS',
    )

    const meta = JSON.parse(await readFile(RELEASE_METADATA, 'utf8')) as {
      requiredMigrations: string[]
    }
    assert.ok(
      meta.requiredMigrations.includes(VERSION_0360),
      `${VERSION_0360} migration must be registered in deploy/v5/release-metadata.json`,
    )
  })

  maybePg('red->green trigger behavior: 0254 washes new sentinels; 0360 persists them while still blocking dumps and secrets; rollback restores 0254', async () => {
    // 1. RED baseline under 0254: new OCV5-925 sentinels get washed to redacted_output
    await pool.query(`
      INSERT INTO agent_audit(user_id,session_id,tool,input_meta,duration_ms,success,error_msg)
      VALUES
        (1,'pre-file','Read','{"event_id":"pre1"}',1,false,'tool_failed:file_not_found'),
        (1,'pre-bash','Bash','{"event_id":"pre2"}',1,false,'tool_failed:bash_exit_code:1')
    `)
    const preRows = await pool.query<{
      session_id: string
      error_msg: string | null
      input_meta: Record<string, unknown>
    }>("SELECT session_id,error_msg,input_meta FROM agent_audit WHERE session_id IN ('pre-file','pre-bash')")
    const preById = Object.fromEntries(preRows.rows.map((r) => [r.session_id, r]))
    assert.equal(preById['pre-file'].error_msg, 'tool_failed:redacted_output')
    assert.equal(preById['pre-file'].input_meta.redacted_reason, 'unmatched_template')
    assert.equal(preById['pre-bash'].error_msg, 'tool_failed:redacted_output')
    assert.equal(preById['pre-bash'].input_meta.redacted_reason, 'unmatched_template')

    // 2. Apply 0360 migration
    await pool.query(up0360Sql)

    // 3. GREEN: privacy-safe constant sentinels persist intact with accurate fallback error_class
    const validSentinels: Array<[string, string, string]> = [
      ['s-file', 'tool_failed:file_not_found', 'file_not_found'],
      ['s-perm', 'tool_failed:permission_denied', 'permission_denied'],
      ['s-to', 'tool_failed:timeout', 'timeout'],
      ['s-val', 'tool_failed:validation_error', 'validation_error'],
      ['s-bash1', 'tool_failed:bash_exit_code:1', 'process_exit'],
      ['s-bash127', 'tool_failed:bash_exit_code:127', 'command_not_found'],
      ['s-bash126', 'tool_failed:bash_exit_code:126', 'not_executable'],
      ['s-tb400', 'tool_failed:taskboard_approve_validation_400', 'validation_error'],
      ['s-skill', 'tool_failed:skill_not_found', 'unknown_skill'],
      ['s-path', 'tool_failed:container_path_mismatch', 'other'],
      ['s-del', 'tool_failed:delegate_model_family_not_allowed', 'validation_error'],
      ['s-tool', 'tool_failed:tool_not_available', 'validation_error'],
      ['s-empty', 'tool_failed:empty_output', 'empty_output'],
      ['s-redacted', 'tool_failed:redacted_output', 'other'],
      ['s-exact-cmd', 'command not found', 'command_not_found'],
    ]
    for (const [sid, sentinel] of validSentinels) {
      await pool.query(
        `INSERT INTO agent_audit(user_id,session_id,tool,input_meta,duration_ms,success,error_msg)
         VALUES (1,$1,'Bash','{"input_preview":"drop-me"}',1,false,$2)`,
        [sid, sentinel],
      )
    }
    const postValid = await pool.query<{
      session_id: string
      error_msg: string | null
      input_meta: Record<string, unknown>
    }>(
      'SELECT session_id,error_msg,input_meta FROM agent_audit WHERE session_id = ANY($1)',
      [validSentinels.map(([sid]) => sid)],
    )
    const validById = Object.fromEntries(postValid.rows.map((r) => [r.session_id, r]))
    for (const [sid, sentinel, expectedClass] of validSentinels) {
      assert.equal(validById[sid].error_msg, sentinel, sid)
      assert.equal(validById[sid].input_meta.error_class, expectedClass, sid)
      assert.equal('redacted_reason' in validById[sid].input_meta, false, sid)
      assert.equal('input_preview' in validById[sid].input_meta, false, sid)
    }

    // 3b. Zero free-text pass-through: customer PII (email, paths, IDs) embedded in
    //     template-matching errors MUST be normalized to constant sentinels and NEVER stored raw
    const normalizedFreeTextCases: Array<[string, string, string, string, string]> = [
      [
        'n-perm-email',
        'permission denied for alice@example.com',
        'tool_failed:permission_denied',
        'permission_denied',
        'alice@example.com',
      ],
      [
        'n-enoent-path',
        'ENOENT: no such file or directory, open /srv/customers/acme/payroll.xlsx',
        'tool_failed:file_not_found',
        'file_not_found',
        'payroll.xlsx',
      ],
      [
        'n-cmd-home',
        'command not found /home/alice/.ssh/id_rsa',
        'tool_failed:command_not_found',
        'command_not_found',
        'id_rsa',
      ],
      [
        'n-val-pii',
        'validation error for customer_id=99881 email=bob@corp.io',
        'tool_failed:validation_error',
        'validation_error',
        'bob@corp.io',
      ],
      [
        'n-timeout-url',
        'request timed out calling https://tenant-a.internal/billing',
        'tool_failed:timeout',
        'timeout',
        'tenant-a',
      ],
      [
        'n-task-email',
        'No task found with ID: alice@example.com',
        'tool_failed:task_not_found',
        'task_not_found',
        'alice@example.com',
      ],
      [
        'n-task-dead',
        'task alice@example.com already killed',
        'tool_failed:task_dead',
        'task_dead',
        'alice@example.com',
      ],
      [
        'n-taskout',
        'TaskOutput: empty failed output task_id=alice@example.com engine=cursor status=failed',
        'tool_failed:empty_output',
        'empty_output',
        'alice@example.com',
      ],
    ]
    for (const [sid, raw] of normalizedFreeTextCases) {
      await pool.query(
        `INSERT INTO agent_audit(user_id,session_id,tool,input_meta,duration_ms,success,error_msg)
         VALUES (1,$1,'Bash','{}',1,false,$2)`,
        [sid, raw],
      )
    }
    const postNorm = await pool.query<{
      session_id: string
      error_msg: string | null
      input_meta: Record<string, unknown>
    }>(
      'SELECT session_id,error_msg,input_meta FROM agent_audit WHERE session_id = ANY($1)',
      [normalizedFreeTextCases.map(([sid]) => sid)],
    )
    const normById = Object.fromEntries(postNorm.rows.map((r) => [r.session_id, r]))
    for (const [sid, _raw, expectedSentinel, expectedClass, forbiddenNeedle] of normalizedFreeTextCases) {
      assert.equal(normById[sid].error_msg, expectedSentinel, sid)
      assert.equal(normById[sid].input_meta.error_class, expectedClass, sid)
      assert.equal(String(normById[sid].error_msg).includes(forbiddenNeedle), false, `${sid} leaked ${forbiddenNeedle}`)
      assert.equal('redacted_reason' in normById[sid].input_meta, false, sid)
    }

    // 4. Fail-closed: secrets, unlisted tool_failed:* customer identifiers, out-of-range exit codes,
    //    and raw/malformed strings MUST still be redacted
    const blockedCases: Array<[string, string, string]> = [
      ['b-dump', 'random dump from a core file with no known template', 'unmatched_template'],
      ['b-cust', 'tool_failed:other:customer_12345', 'unmatched_template'],
      ['b-cust-to', 'tool_failed:timeout:customer_12345', 'unmatched_template'],
      ['b-cust-val', 'tool_failed:validation:customer_12345', 'unmatched_template'],
      ['b-cust-uc', 'Tool_Failed:timeout:customer_12345', 'unmatched_template'],
      ['b-unknown', 'tool_failed:unknown_custom_code', 'unmatched_template'],
      ['b-exit0', 'tool_failed:bash_exit_code:0', 'unmatched_template'],
      ['b-exit256', 'tool_failed:bash_exit_code:256', 'unmatched_template'],
      ['b-exitstr', 'tool_failed:bash_exit_code:1_customer', 'unmatched_template'],
      ['b-space', 'tool_failed:file_not_found leaked raw text', 'unmatched_template'],
      ['b-upper', 'tool_failed:File_Not_Found', 'unmatched_template'],
      ['b-3seg', 'tool_failed:a:b:c', 'unmatched_template'],
      ['b-sk', 'tool_failed:sk-1234567890abcdef', 'secret_pattern'],
      ['b-ghp', 'tool_failed:ghp_1234567890abcdef', 'secret_pattern'],
      ['b-xai', 'tool_failed:xai-secretkey', 'secret_pattern'],
      ['b-bearer', 'Authorization: Bearer super-secret', 'secret_pattern'],
      ['b-perm-sec', 'permission denied Authorization: Bearer sk-1234567890abcdef', 'secret_pattern'],
      ['b-pem', '-----BEGIN RSA PRIVATE KEY----- MIIEvQIBADAN', 'secret_pattern'],
    ]
    for (const [sid, raw] of blockedCases) {
      await pool.query(
        `INSERT INTO agent_audit(user_id,session_id,tool,input_meta,duration_ms,success,error_msg)
         VALUES (1,$1,'Bash','{}',1,false,$2)`,
        [sid, raw],
      )
    }
    const postBlocked = await pool.query<{
      session_id: string
      error_msg: string | null
      input_meta: Record<string, unknown>
    }>(
      'SELECT session_id,error_msg,input_meta FROM agent_audit WHERE session_id = ANY($1)',
      [blockedCases.map(([sid]) => sid)],
    )
    const blockedById = Object.fromEntries(postBlocked.rows.map((r) => [r.session_id, r]))
    for (const [sid, _raw, expectedReason] of blockedCases) {
      assert.equal(blockedById[sid].error_msg, 'tool_failed:redacted_output', sid)
      assert.equal(blockedById[sid].input_meta.redacted_reason, expectedReason, sid)
    }

    // 4b. Success rows MUST NEVER persist error_msg (nor input_preview / redacted_reason),
    //     even if a caller supplies sensitive PII on INSERT or flips success=true on UPDATE.
    await pool.query(`
      INSERT INTO agent_audit(user_id,session_id,tool,input_meta,duration_ms,success,error_msg)
      VALUES
        (1,'ok-pii','Bash','{"input_preview":"secret","redacted_reason":"unmatched_template","event_id":"ok1"}',1,true,'permission denied for alice@example.com'),
        (1,'ok-bearer','Bash','{"input_preview":"secret"}',1,true,'Authorization: Bearer sk-1234567890abcdef'),
        (1,'ok-flip','Bash','{}',1,false,'tool_failed:permission_denied')
    `)
    await pool.query(
      `UPDATE agent_audit
          SET success = true,
              error_msg = 'leaked bob@example.com on update',
              input_meta = input_meta || '{"input_preview":"leaked","redacted_reason":"secret_pattern"}'::jsonb
        WHERE session_id = 'ok-flip'`,
    )
    const okRows = await pool.query<{
      session_id: string
      error_msg: string | null
      input_meta: Record<string, unknown>
    }>("SELECT session_id,error_msg,input_meta FROM agent_audit WHERE session_id IN ('ok-pii','ok-bearer','ok-flip')")
    const okById = Object.fromEntries(okRows.rows.map((r) => [r.session_id, r]))
    for (const sid of ['ok-pii', 'ok-bearer', 'ok-flip']) {
      assert.equal(okById[sid].error_msg, null, `${sid} must clear error_msg on success=true`)
      assert.equal('input_preview' in okById[sid].input_meta, false, `${sid} must strip input_preview`)
      assert.equal('redacted_reason' in okById[sid].input_meta, false, `${sid} must strip redacted_reason`)
    }
    assert.equal(okById['ok-pii'].input_meta.event_id, 'ok1')

    // 5. Rollback restores 0254 behavior cleanly in-place
    await pool.query(rollback0360Sql)
    await pool.query(`
      INSERT INTO agent_audit(user_id,session_id,tool,input_meta,duration_ms,success,error_msg)
      VALUES
        (1,'rb-file','Read','{}',1,false,'tool_failed:file_not_found'),
        (1,'rb-cmd','Bash','{}',1,false,'command not found')
    `)
    const rbRows = await pool.query<{
      session_id: string
      error_msg: string | null
      input_meta: Record<string, unknown>
    }>("SELECT session_id,error_msg,input_meta FROM agent_audit WHERE session_id IN ('rb-file','rb-cmd')")
    const rbById = Object.fromEntries(rbRows.rows.map((r) => [r.session_id, r]))
    assert.equal(rbById['rb-file'].error_msg, 'tool_failed:redacted_output')
    assert.equal(rbById['rb-file'].input_meta.redacted_reason, 'unmatched_template')
    assert.equal(rbById['rb-cmd'].error_msg, 'command not found')
  })
})
