import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'pg'
import { USER_LIFECYCLE_LOCK_NS } from '../agent-sandbox/v3supervisor/types.js'
import type { ColdReceipt } from '../../scripts/lib/generatedTierFile.js'
import {
  loadBackup,
  promoteBackup,
  saveBackup,
  volumeIdle,
} from '../../scripts/lib/generatedTierLedger.js'

const host = '00000000-0000-4000-8000-000000000001'
const file: ColdReceipt = {
  uid: 12001,
  relPath: 'generated/fixture.pdf',
  size: 90123,
  mtimeMs: 1700000000123,
  sha256: 'a'.repeat(64),
  ref: 'ocv1:' + 'b'.repeat(64),
}
const fields = [String(file.uid), file.relPath, file.sha256, file.size, file.mtimeMs, file.ref]
const backup = {
  state: 'backed_up',
  cooling: false,
  sha256: file.sha256,
  cold_blob_ref: file.ref,
  size_bytes: String(file.size),
  orig_mtime_ms: String(file.mtimeMs),
}

// Script only the pg boundary. Exercise the real lock helper, admission, SQL
// predicates, receipt mapping and transaction cleanup without opening a socket.
function fixture(
  opts: {
    locked?: boolean
    allowed?: (boolean | null | undefined)[]
    affected?: number
    row?: typeof backup
    errors?: string[]
  } = {},
) {
  const events: string[] = []
  const event = (name: string) => {
    events.push(name)
    if (opts.errors?.includes(name)) throw new Error('fixture ' + name)
  }
  const detach = async () => {
    event('detach')
  }

  async function query(sql: string, values?: unknown[]) {
    const q = sql.toLowerCase().replace(/\s+/g, '')
    if (['begin', 'commit', 'rollback'].includes(q)) {
      event(q)
    } else if (q.startsWith('setlocal')) {
      assert.match(q, /^setlocal(lock_timeout|statement_timeout)=/)
    } else if (q.includes('pg_try_advisory_xact_lock')) {
      assert.deepEqual(values, [USER_LIFECYCLE_LOCK_NS, file.uid])
      event('lock')
      return { rows: [{ locked: opts.locked !== false }] }
    } else if (q.endsWith('asallowed')) {
      assert.deepEqual(values, [String(file.uid), host])
      assert.ok(q.includes("fromuserswhereid=$1andstatus='active'anddeleted_atisnull"))
      assert.ok(
        q.includes("notexists(select1fromagent_containerswhereuser_id=$1andstate='active')"),
      )
      assert.ok(
        q.includes('notexists(select1fromturn_dispatcheswhereuser_id=$1andterminal_atisnull)'),
      )
      assert.ok(q.includes('selecthost_uuid=$2::uuidfromagent_containerswhereuser_id=$1'))
      assert.ok(q.includes("runtime_kind='docker'andruntime_channel='v5'andstate='vanished'"))
      assert.ok(q.includes('container_internal_idisnotnullorderbyiddesclimit1'))
      event('idle')
      const allowed = opts.allowed ? opts.allowed.shift() : true
      return { rows: allowed === undefined ? [] : [{ allowed }] }
    } else if (q.startsWith('selectstate,')) {
      assert.deepEqual(values, [String(file.uid), file.relPath])
      assert.ok(q.includes("rehydrated_at>now()-interval'30days'"))
      assert.ok(q.includes('whereuser_id=$1andrel_path=$2'))
      event('load')
      return { rows: opts.row ? [opts.row] : [] }
    } else if (q.startsWith('insertintocold_volume_files')) {
      assert.deepEqual(values, fields)
      assert.ok(q.includes("wherecold_volume_files.statein('backed_up','rehydrated')"))
      assert.ok(q.includes("cold_volume_files.cold_blob_reflike'ocv1:%'"))
      assert.ok(q.includes("cold_volume_files.rehydrated_at<=now()-interval'30days'"))
      event('save')
    } else if (q.startsWith("updatecold_volume_filessetstate='archived'")) {
      assert.deepEqual(values, fields)
      for (const [pos, field] of [
        'user_id',
        'rel_path',
        'sha256',
        'size_bytes',
        'orig_mtime_ms',
        'cold_blob_ref',
      ].entries()) {
        assert.ok(q.includes(field + '=$' + (pos + 1)), field)
      }
      assert.ok(q.includes("andstate='backed_up'"))
      assert.ok(q.includes("archived_at<=now()-interval'24hours'"))
      assert.ok(q.includes("rehydrated_at<=now()-interval'30days'"))
      event('promote')
    } else {
      assert.fail('unexpected ledger query')
    }
    return { rows: [], rowCount: opts.affected ?? 1 }
  }

  let checkedOut = false
  const pool = {
    async query(sql: string, values?: unknown[]) {
      assert.equal(checkedOut, false, 'transaction queries must use the locked client')
      return query(sql, values)
    },
    async connect() {
      assert.equal(checkedOut, false)
      checkedOut = true
      return {
        query,
        release(failed: boolean) {
          assert.equal(checkedOut, true)
          checkedOut = false
          event(failed ? 'discard' : 'release')
        },
      }
    },
  } as unknown as Pool
  return { pool, events, detach }
}

test('commercial GCS promotion stays default-closed and requires exact bucket authorization', async () => {
  const ref = `ocv1:gcs:oc-commercial-test:123:${file.sha256}`
  const gcsFile = { ...file, ref }
  const gcsFields = [
    String(gcsFile.uid),
    gcsFile.relPath,
    gcsFile.sha256,
    gcsFile.size,
    gcsFile.mtimeMs,
    gcsFile.ref,
  ]
  for (const opts of [undefined, { allowGcsBucket: 'oc-commercial-other' }]) {
    const { pool, events, detach } = fixture()
    assert.equal(await promoteBackup(pool, host, gcsFile, detach, opts), false)
    assert.deepEqual(events, [])
  }
  {
    const events: string[] = []
    const detach = async () => {
      events.push('detach')
    }
    const client = {
      async query(sql: string, values?: unknown[]) {
        const q = sql.toLowerCase().replace(/\s+/g, '')
        if (['begin', 'commit', 'rollback'].includes(q)) events.push(q)
        else if (q.startsWith('setlocal')) return { rows: [], rowCount: 0 }
        else if (q.includes('pg_try_advisory_xact_lock')) {
          events.push('lock')
          return { rows: [{ locked: true }] }
        } else if (q.endsWith('asallowed')) {
          events.push('idle')
          return { rows: [{ allowed: true }] }
        } else if (q.startsWith("updatecold_volume_filessetstate='archived'")) {
          assert.deepEqual(values, gcsFields)
          assert.ok(q.includes("archived_at<=now()-interval'24hours'"))
          assert.ok(q.includes("rehydrated_at<=now()-interval'30days'"))
          events.push('promote')
          return { rows: [], rowCount: 1 }
        } else assert.fail('unexpected query: ' + sql)
        return { rows: [], rowCount: 1 }
      },
      release() {
        events.push('release')
      },
    }
    const pool = { connect: async () => client } as unknown as Pool
    assert.equal(
      await promoteBackup(pool, host, gcsFile, detach, { allowGcsBucket: 'oc-commercial-test' }),
      true,
    )
    assert.deepEqual(events, ['begin', 'lock', 'idle', 'promote', 'detach', 'commit', 'release'])
  }
  for (const state of ['backed_up', 'rehydrated']) {
    const db = fixture({ row: { ...backup, state } })
    assert.equal(await loadBackup(db.pool, file.uid, file.relPath, true), 'pinned')
  }
  assert.deepEqual(
    await loadBackup(
      fixture({ row: { ...backup, cold_blob_ref: ref, state: 'backed_up' } }).pool,
      file.uid,
      file.relPath,
      { allowGcsBucket: 'oc-commercial-test' },
    ),
    gcsFile,
  )
  for (const bad of [
    { cold_blob_ref: ref, state: 'rehydrated' },
    { cold_blob_ref: ref, state: 'archived' },
    { cold_blob_ref: ref, cooling: true },
    { cold_blob_ref: `ocv1:gcs:oc-commercial-other:123:${file.sha256}` },
    { cold_blob_ref: file.ref },
  ]) {
    assert.equal(
      await loadBackup(fixture({ row: { ...backup, ...bad } }).pool, file.uid, file.relPath, {
        allowGcsBucket: 'oc-commercial-test',
      }),
      'pinned',
    )
  }
})

test('cold ledger: lifecycle lock contention skips admission and mutations', async () => {
  const { pool, events, detach } = fixture({ locked: false })
  assert.equal(await promoteBackup(pool, host, file, detach), false)
  assert.deepEqual(events, ['begin', 'lock', 'rollback', 'release'])
})

test('cold ledger: rechecks owner, host and activity after locking even if preflight passed', async () => {
  for (const denied of [false, null, undefined]) {
    const { pool, events, detach } = fixture({ allowed: [true, denied] })
    assert.equal(await volumeIdle(pool, file.uid, host), true)
    assert.equal(await promoteBackup(pool, host, file, detach), false)
    assert.deepEqual(events, ['idle', 'begin', 'lock', 'idle', 'rollback', 'release'])
  }
  const { pool, events } = fixture({ allowed: [false] })
  assert.equal(await saveBackup(pool, host, file), false)
  assert.deepEqual(events, ['begin', 'lock', 'idle', 'rollback', 'release'])
})

test('cold ledger: copy only commits on a confirmed guarded upsert', async () => {
  for (const affected of [0, 1]) {
    const { pool, events } = fixture({ affected })
    assert.equal(await saveBackup(pool, host, file), affected === 1)
    assert.deepEqual(events, [
      'begin',
      'lock',
      'idle',
      'save',
      affected ? 'commit' : 'rollback',
      'release',
    ])
  }
})

test('cold ledger: changed or ambiguous receipt never detaches; one match detaches before commit', async () => {
  for (const affected of [0, 2]) {
    const { pool, events, detach } = fixture({ affected })
    assert.equal(await promoteBackup(pool, host, file, detach), false)
    assert.deepEqual(events, ['begin', 'lock', 'idle', 'promote', 'rollback', 'release'])
  }
  const { pool, events, detach } = fixture()
  assert.equal(await promoteBackup(pool, host, file, detach), true)
  assert.deepEqual(events, ['begin', 'lock', 'idle', 'promote', 'detach', 'commit', 'release'])
})

test('cold ledger: transaction and detach exceptions roll back; failed rollback discards client', async () => {
  const stages = ['begin', 'lock', 'idle', 'promote', 'detach', 'commit']
  for (const stage of stages) {
    const { pool, events, detach } = fixture({ errors: [stage] })
    await assert.rejects(promoteBackup(pool, host, file, detach), { message: 'fixture ' + stage })
    const beforeFailure = stages.slice(0, stages.indexOf(stage) + 1)
    assert.deepEqual(events, [
      ...beforeFailure,
      ...(stage === 'begin' ? [] : ['rollback']),
      'release',
    ])
  }
  const { pool, events, detach } = fixture({ errors: ['detach', 'rollback'] })
  await assert.rejects(promoteBackup(pool, host, file, detach), { message: 'fixture detach' })
  assert.deepEqual(events.slice(-3), ['detach', 'rollback', 'discard'])
})

test('cold ledger: archived, cooling and legacy plaintext rows are pinned, not fresh copies', async () => {
  const load = (row?: typeof backup) => loadBackup(fixture({ row }).pool, file.uid, file.relPath)
  assert.equal(await load(), null)
  assert.deepEqual(await load(backup), file)
  assert.equal(await load({ ...backup, state: 'rehydrated' }), null)
  for (const change of [
    { state: 'archived' },
    { state: 'rehydrated', cooling: true },
    { cooling: true },
    { cold_blob_ref: 'cas://sha256/' + file.sha256 },
    { cold_blob_ref: 'ocv1:invalid' },
  ]) {
    assert.equal(await load({ ...backup, ...change }), 'pinned')
  }
})
