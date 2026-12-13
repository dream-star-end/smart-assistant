import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
  const variants = [{ name: `default(${SQLITE_SHIM_BACKEND})`, Ctor: DefaultDatabase }]
  try {
    const mod = await import('node:sqlite')
    if (mod && typeof mod.DatabaseSync === 'function' && SQLITE_SHIM_BACKEND !== 'node:sqlite') {
      variants.push({ name: 'node:sqlite', Ctor: createNodeSqliteDatabaseClass(mod.DatabaseSync) })
    }
  } catch {
    /* Node 20 host does not have node:sqlite; default better-sqlite3 fallback still tested */
  }
  return variants
}

test('sqlite-node-shim supports pragma, prepare, iterate, transaction, savepoints, function, open/close', async () => {
  const variants = await loadDatabaseVariants()
  assert.ok(variants.length >= 1)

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
