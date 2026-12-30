import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Pool } from "pg";
import { lookupReleaseProject } from "../db/pgSessionsBackend.js";
import { readReleaseStarted } from "../db/sessions/releaseVerifyLoad.js";

function isolatedPool(t: TestContext) {
  const target = new URL(process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/openclaude_test");
  if (!["127.0.0.1", "localhost"].includes(target.hostname) || !target.pathname.endsWith("_test")) {
    throw new Error("isolated local test database required");
  }
  const pool = new Pool({ connectionString: target.href, max: 1, options: "-c search_path=pg_temp" });
  t.after(() => pool.end());
  return pool;
}

test("release scope tracks the active admin, agent and current live project in one PG read", async t => {
  const pool = isolatedPool(t);
  // Only temporary metadata, deliberately no messages or tape columns.
  await pool.query(`
    CREATE TEMP TABLE users(id bigint PRIMARY KEY, status text, role text);
    CREATE TEMP TABLE client_sessions(id text, user_id text, agent_id text, project_id text, deleted_at bigint);
    CREATE TEMP TABLE chat_projects(id text PRIMARY KEY, user_id text, deleted_at bigint);
    INSERT INTO users VALUES (3,'active','admin'),(4,'active','admin');
    INSERT INTO client_sessions VALUES ('s','c:3','main','p',NULL);
    INSERT INTO chat_projects VALUES ('p','c:3',NULL),('other','c:4',NULL),('removed','c:3',1);
  `);
  const scope = { uid: "3", sessionId: "s", agentId: "main" };
  const read = (overrides: Partial<typeof scope> = {}) => lookupReleaseProject(pool, { ...scope, ...overrides });
  assert.equal(await read(), "p");
  for (const denied of [{ uid: "4" }, { uid: "03" }, { uid: "9223372036854775808" },
    { agentId: "other" }, { sessionId: "missing" }]) {
    assert.equal(await read(denied), null);
  }
  await pool.query("UPDATE users SET role='user' WHERE id=3");
  assert.equal(await read(), null);
  await pool.query("UPDATE users SET role='admin', status='banned' WHERE id=3");
  assert.equal(await read(), null);
  await pool.query("UPDATE users SET status='active' WHERE id=3");
  assert.equal(await read(), "p");
  for (const id of ["other", "removed", "missing"]) {
    await pool.query("UPDATE client_sessions SET project_id=$1", [id]);
    assert.equal(await read(), null);
  }
  await pool.query("UPDATE client_sessions SET project_id=NULL");
  assert.equal(await read(), "");
  await pool.query("UPDATE client_sessions SET deleted_at=1");
  assert.equal(await read(), null);
});

test("release execution needs a scoped running key or completed dispatch, not an accepted queue receipt", async t => {
  const pool = isolatedPool(t);
  await pool.query(`
    CREATE TEMP TABLE turn_dispatches(user_id bigint, session_id text, client_message_id text,
      agent_id text, owner_id text, status text, outcome text, turn_key text);
    INSERT INTO turn_dispatches VALUES(3,'s','lsc-test','main','cron-origin:lsc-test','accepted',NULL,NULL)
  `);
  const action = { uid: 3n, sessionId: "s", clientMessageId: "lsc-test", agentId: "main" };
  const started = () => readReleaseStarted(pool, action);
  assert.equal(await started(), false);
  await pool.query("UPDATE turn_dispatches SET turn_key='running'");
  assert.equal(await started(), true);
  for (const other of [{ uid: 4n }, { sessionId: "x" }, { agentId: "other" }, { clientMessageId: "lsc-2" }]) {
    assert.equal(await readReleaseStarted(pool, { ...action, ...other }), false);
  }
  await pool.query("UPDATE turn_dispatches SET status='terminal', outcome='not_accepted', turn_key=NULL");
  assert.equal(await started(), false);
  await pool.query("UPDATE turn_dispatches SET outcome='completed'");
  assert.equal(await started(), true);
  await pool.query("UPDATE turn_dispatches SET owner_id='other'");
  assert.equal(await started(), false);
});
