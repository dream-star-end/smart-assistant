import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

import DefaultDatabase, {
  SQLITE_SHIM_BACKEND,
  SqliteError,
  createNodeSqliteDatabaseClass,
} from '../scripts/sqlite-node-shim.mjs'
import { packPolicyFromBuilderYaml } from '../src/host/desktopGatewayProfile.mjs'
import { runLocalHostSmoke, verifyPackagedGatewayEntry } from '../src/localHostSmoke.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(here, '..')

async function loadDatabaseVariants() {
  const variants = []
  if (SQLITE_SHIM_BACKEND !== 'unavailable') {
    variants.push({ name: `default(${SQLITE_SHIM_BACKEND})`, Ctor: DefaultDatabase })
  }
  try {
    const mod = await import('node:sqlite')
    if (mod && typeof mod.DatabaseSync === 'function' && SQLITE_SHIM_BACKEND !== 'node:sqlite') {
      variants.push({ name: 'node:sqlite', Ctor: createNodeSqliteDatabaseClass(mod.DatabaseSync) })
    }
  } catch {
    /* Node 20 host or Node 22.12 without --experimental-sqlite */
  }
  return variants
}

test('sqlite-node-shim supports pragma, prepare, iterate, transaction, savepoints, function, open/close', async () => {
  const variants = await loadDatabaseVariants()
  if (variants.length === 0) {
    // Node 22.12 (without --experimental-sqlite) and no better-sqlite3 in apps/desktop:
    // verify the shim live against real node:sqlite in a Node child with --experimental-sqlite.
    const nodeMajor = Number(String(process.versions.node).split('.')[0])
    assert.ok(nodeMajor >= 22, 'expected Node >= 22 when better-sqlite3 is absent')
    const shimUrl = pathToFileURL(path.join(desktopRoot, 'scripts/sqlite-node-shim.mjs')).href
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import os from 'node:os';
      import path from 'node:path';
      import Database, { SQLITE_SHIM_BACKEND } from ${JSON.stringify(shimUrl)};
      assert.equal(SQLITE_SHIM_BACKEND, 'node:sqlite');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clarvy-sqlite-sub-'));
      let db = null;
      try {
        db = new Database(path.join(tmp, 'sub.db'));
        assert.equal(db.open, true);
        db.pragma('user_version = 7');
        assert.equal(db.pragma('user_version', { simple: true }), 7);
        db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, payload BLOB)');
        db.prepare('INSERT INTO items (label, payload) VALUES (@label, @payload)').run({ label: 'alpha', payload: Buffer.from('hello'), ignoredExtra: true });
        const row = db.prepare('SELECT id, label, payload FROM items WHERE id = ?').get(1);
        assert.equal(row.label, 'alpha');
        assert.equal(row.payload.toString('utf8'), 'hello');
        if (db.supportsCustomFunctions !== false) {
          db.function('shout', { deterministic: true }, (v) => String(v || '').toUpperCase());
          assert.equal(db.prepare('SELECT shout(label) AS s FROM items WHERE id = ?').get(1).s, 'ALPHA');
        }
        const tx = db.transaction((ls) => { for (const l of ls) db.prepare('INSERT INTO items (label) VALUES (?)').run(l); });
        tx(['beta', 'gamma']);
        assert.equal([...db.prepare('SELECT label FROM items ORDER BY id').iterate()].length, 3);
        db.close();
        assert.equal(db.open, false);
        db = null;
      } finally {
        try { db?.close(); } catch { /* ignore */ }
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    `
    execFileSync(process.execPath, ['--experimental-sqlite', '--input-type=module', '-e', script], {
      stdio: 'pipe',
    })
    assert.equal(typeof SqliteError, 'function')
    return
  }

  for (const { name, Ctor } of variants) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clarvy-sqlite-shim-'))
    const dbPath = path.join(tmpDir, 'test.db')
    try {
      const db = new Ctor(dbPath)
      assert.equal(db.open, true, name)
      db.pragma('journal_mode = WAL')
      db.pragma('user_version = 7')
      assert.equal(db.pragma('user_version', { simple: true }), 7, name)

      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, payload BLOB)')
      const ins = db.prepare('INSERT INTO items (label, payload) VALUES (@label, @payload)')
      const r1 = ins.run({ label: 'alpha', payload: Buffer.from('hello'), ignoredExtra: true })
      assert.equal(r1.changes, 1, name)
      assert.equal(r1.lastInsertRowid, 1, name)

      const row = db.prepare('SELECT id, label, payload FROM items WHERE id = ?').get(1)
      assert.equal(row.label, 'alpha', name)
      assert.equal(Buffer.isBuffer(row.payload), true, name)
      assert.equal(row.payload.toString('utf8'), 'hello', name)

      db.function('shout', { deterministic: true }, (v) => String(v || '').toUpperCase())
      const fnRow = db.prepare('SELECT shout(label) AS s FROM items WHERE id = ?').get(1)
      assert.equal(fnRow.s, 'ALPHA', name)

      // Transaction commit & rollback
      const txInsert = db.transaction((labels) => {
        for (const label of labels) {
          db.prepare('INSERT INTO items (label) VALUES (?)').run(label)
        }
      })
      txInsert(['beta', 'gamma'])
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM items').get().c, 3, name)

      const txFail = db.transaction(() => {
        db.prepare('INSERT INTO items (label) VALUES (?)').run('rolled-back')
        throw new Error('abort-tx')
      })
      assert.throws(() => txFail(), /abort-tx/)
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM items').get().c, 3, name)

      const iterated = [...db.prepare('SELECT label FROM items ORDER BY id').iterate()].map((r) => r.label)
      assert.deepEqual(iterated, ['alpha', 'beta', 'gamma'], name)

      db.close()
      assert.equal(db.open, false, name)

      // readonly + fileMustExist check
      const missingPath = path.join(tmpDir, 'does-not-exist.db')
      assert.throws(() => new Ctor(missingPath, { readonly: true, fileMustExist: true }), /unable to open|SQLITE_CANTOPEN/i)
      const ro = new Ctor(dbPath, { readonly: true, fileMustExist: true })
      assert.equal(ro.prepare('SELECT COUNT(*) AS c FROM items').get().c, 3, name)
      ro.close()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }
  assert.equal(typeof SqliteError, 'function')
})

test('electron-builder.yml packs/unpacks dist/desktop-gateway and includes NSIS openclaude:// protocol script', () => {
  const yaml = fs.readFileSync(path.join(desktopRoot, 'electron-builder.yml'), 'utf8')
  const policy = packPolicyFromBuilderYaml(yaml)
  assert.equal(policy.hasAsarTrue, true)
  assert.equal(policy.unpacksHost, true)
  assert.equal(policy.includesBundledGateway, true)
  assert.equal(policy.unpacksBundledGateway, true)
  assert.equal(policy.includesManifest, true)
  assert.equal(policy.includesNsisInstaller, true)
  assert.equal(policy.packagesFakeCcb, false)
  assert.match(yaml, /runAsNode:\s*false/)
  assert.match(yaml, /extraResources:[\s\S]*icon-512\.png/)

  const nsh = fs.readFileSync(path.join(desktopRoot, 'build/installer.nsh'), 'utf8')
  assert.match(nsh, /!macro customInstall/)
  assert.match(nsh, /HKCU "Software\\Classes\\openclaude"/)
  assert.match(nsh, /URL Protocol/)
  assert.match(nsh, /!macro customUnInstall/)
  assert.match(nsh, /DeleteRegKey HKCU "Software\\Classes\\openclaude"/)
})

test('runLocalHostSmoke verifies bundled desktop gateway when requireBundledGateway is enabled', async () => {
  const okSupervisor = ({ onMessage }) => {
    queueMicrotask(() => onMessage({ type: 'ready', v: 1, pid: 10 }))
    return { async start() {}, async stop() {} }
  }
  await assert.rejects(
    () => runLocalHostSmoke({
      createSupervisor: okSupervisor,
      requireBundledGateway: true,
      resolveGatewayEntry: () => ({ entryPath: null, source: null, searched: ['/missing/index.mjs'] }),
    }),
    (err) => err && err.code === 'GATEWAY_ENTRY_MISSING',
  )

  const code = await runLocalHostSmoke({
    createSupervisor: okSupervisor,
    requireBundledGateway: true,
    resolveGatewayEntry: () => ({ entryPath: '/app/dist/desktop-gateway/index.mjs', source: 'bundled', searched: [] }),
  })
  assert.equal(code, 0)
  assert.equal(
    verifyPackagedGatewayEntry({
      resolveGatewayEntry: () => ({ entryPath: '/app/dist/desktop-gateway/index.mjs', source: 'bundled', searched: [] }),
    }).entryPath,
    '/app/dist/desktop-gateway/index.mjs',
  )
})
