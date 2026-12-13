/**
 * Lightweight `better-sqlite3` compatibility layer backed by Node 22+ built-in
 * `node:sqlite` (`DatabaseSync`), with automatic fallback to native
 * `better-sqlite3` on Node 20 hosts where `node:sqlite` is unavailable.
 *
 * Used by `build-desktop-gateway.mjs` so packaged Electron 43 (Node 22+) runs
 * the embedded local Gateway on Windows/macOS with zero native ABI rebuilds.
 */
import fs from 'node:fs'
import { createRequire } from 'node:module'

const dynamicRequire = createRequire(import.meta.url)

export class SqliteError extends Error {
  constructor(message, code = 'SQLITE_ERROR') {
    super(message)
    this.name = 'SqliteError'
    this.code = code
  }
}

function normalizeCell(value) {
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  }
  return value
}

function normalizeRow(row, { pluck = false, raw = false } = {}) {
  if (row === undefined || row === null) return undefined
  if (Array.isArray(row)) {
    if (pluck) return normalizeCell(row[0])
    if (raw) return row.map(normalizeCell)
    return row.map(normalizeCell)
  }
  if (pluck) {
    const keys = Object.keys(row)
    return keys.length > 0 ? normalizeCell(row[keys[0]]) : undefined
  }
  if (raw) {
    return Object.values(row).map(normalizeCell)
  }
  const out = {}
  for (const key of Object.keys(row)) {
    out[key] = normalizeCell(row[key])
  }
  return out
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value) || ArrayBuffer.isView(value) || Buffer.isBuffer(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeParamValue(value) {
  if (value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  return value
}

function normalizeBindArgs(boundArgs, callArgs) {
  const combined = boundArgs.length > 0 ? [...boundArgs, ...callArgs] : callArgs
  if (combined.length === 0) return []
  const flattened = []
  for (const item of combined) {
    if (Array.isArray(item)) {
      for (const el of item) flattened.push(el)
    } else {
      flattened.push(item)
    }
  }
  if (flattened.length === 1 && isPlainObject(flattened[0])) {
    const named = {}
    for (const [k, v] of Object.entries(flattened[0])) {
      named[k] = sanitizeParamValue(v)
    }
    return [named]
  }
  return flattened.map((item) => {
    if (isPlainObject(item)) {
      const named = {}
      for (const [k, v] of Object.entries(item)) {
        named[k] = sanitizeParamValue(v)
      }
      return named
    }
    return sanitizeParamValue(item)
  })
}

function wrapStatement(rawStmt) {
  rawStmt.setAllowBareNamedParameters?.(true)
  rawStmt.setAllowUnknownNamedParameters?.(true)
  let isPluck = false
  let isRaw = false
  let boundArgs = []

  const wrapper = {
    get(...args) {
      const params = normalizeBindArgs(boundArgs, args)
      const row = rawStmt.get(...params)
      return normalizeRow(row, { pluck: isPluck, raw: isRaw })
    },
    all(...args) {
      const params = normalizeBindArgs(boundArgs, args)
      const rows = rawStmt.all(...params)
      return rows.map((row) => normalizeRow(row, { pluck: isPluck, raw: isRaw }))
    },
    run(...args) {
      const params = normalizeBindArgs(boundArgs, args)
      const result = rawStmt.run(...params)
      const lastInsertRowid = typeof result?.lastInsertRowid === 'bigint'
        ? Number(result.lastInsertRowid)
        : (result?.lastInsertRowid ?? 0)
      return {
        changes: Number(result?.changes ?? 0),
        lastInsertRowid,
      }
    },
    *iterate(...args) {
      const params = normalizeBindArgs(boundArgs, args)
      for (const row of rawStmt.iterate(...params)) {
        yield normalizeRow(row, { pluck: isPluck, raw: isRaw })
      }
    },
    pluck(toggle = true) {
      isPluck = Boolean(toggle)
      if (isPluck) isRaw = false
      rawStmt.setReturnArrays?.(isPluck || isRaw)
      return wrapper
    },
    raw(toggle = true) {
      isRaw = Boolean(toggle)
      if (isRaw) isPluck = false
      rawStmt.setReturnArrays?.(isPluck || isRaw)
      return wrapper
    },
    bind(...args) {
      boundArgs = args.slice()
      return wrapper
    },
    columns() {
      return typeof rawStmt.columns === 'function' ? rawStmt.columns() : []
    },
    safeIntegers(toggle = true) {
      rawStmt.setReadBigInts?.(Boolean(toggle))
      return wrapper
    },
  }
  return wrapper
}

export function createNodeSqliteDatabaseClass(DatabaseSync) {
  function NodeSqliteDatabase(filename = ':memory:', options = {}) {
    if (!(this instanceof NodeSqliteDatabase)) {
      return new NodeSqliteDatabase(filename, options)
    }
    const loc = filename == null || filename === '' ? ':memory:' : String(filename)
    const opts = options && typeof options === 'object' ? options : {}
    const isMemory = loc === ':memory:' || loc === ''
    if (opts.fileMustExist && !isMemory && !loc.startsWith('file:') && !fs.existsSync(loc)) {
      throw new SqliteError(`unable to open database file: ${loc}`, 'SQLITE_CANTOPEN')
    }
    const syncOpts = {
      open: true,
      readOnly: Boolean(opts.readonly),
      enableForeignKeyConstraints: true,
      allowExtension: true,
    }
    if (typeof opts.timeout === 'number' && Number.isFinite(opts.timeout) && opts.timeout > 0) {
      syncOpts.timeout = Math.trunc(opts.timeout)
    }
    this._db = new DatabaseSync(loc, syncOpts)
    this._open = true
    this._txDepth = 0
    this.name = loc
    this.readonly = Boolean(opts.readonly)
    this.memory = isMemory
    if (typeof opts.timeout === 'number' && Number.isFinite(opts.timeout) && opts.timeout > 0) {
      try {
        this._db.exec(`PRAGMA busy_timeout = ${Math.trunc(opts.timeout)}`)
      } catch {
        /* ignore if readonly forbids */
      }
    }
  }

  Object.defineProperty(NodeSqliteDatabase.prototype, 'open', {
    get() {
      return this._open
    },
    enumerable: true,
  })

  Object.defineProperty(NodeSqliteDatabase.prototype, 'inTransaction', {
    get() {
      return this._txDepth > 0
    },
    enumerable: true,
  })

  NodeSqliteDatabase.prototype.prepare = function prepare(sql) {
    return wrapStatement(this._db.prepare(String(sql)))
  }

  NodeSqliteDatabase.prototype.exec = function exec(sql) {
    this._db.exec(String(sql))
    return this
  }

  NodeSqliteDatabase.prototype.pragma = function pragma(source, options = {}) {
    const stmt = this._db.prepare(`PRAGMA ${String(source)}`)
    const rows = stmt.all()
    if (options && options.simple) {
      if (!rows || rows.length === 0) return undefined
      const first = rows[0]
      const keys = Object.keys(first)
      return keys.length > 0 ? normalizeCell(first[keys[0]]) : undefined
    }
    return rows.map((row) => normalizeRow(row))
  }

  NodeSqliteDatabase.prototype.transaction = function transaction(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('Expected first argument to be a function')
    }
    const self = this
    const makeRunner = (mode) => function runTransaction(...args) {
      const depth = self._txDepth
      const spName = `oc_sp_${depth}`
      if (depth === 0) {
        self._db.exec(mode ? `BEGIN ${mode}` : 'BEGIN')
      } else {
        self._db.exec(`SAVEPOINT ${spName}`)
      }
      self._txDepth += 1
      try {
        const result = fn.apply(this, args)
        if (depth === 0) {
          self._db.exec('COMMIT')
        } else {
          self._db.exec(`RELEASE SAVEPOINT ${spName}`)
        }
        return result
      } catch (err) {
        try {
          if (depth === 0) {
            self._db.exec('ROLLBACK')
          } else {
            self._db.exec(`ROLLBACK TO SAVEPOINT ${spName}`)
            self._db.exec(`RELEASE SAVEPOINT ${spName}`)
          }
        } catch {
          /* rollback best-effort */
        }
        throw err
      } finally {
        self._txDepth = Math.max(0, self._txDepth - 1)
      }
    }

    const runner = makeRunner('')
    runner.default = runner
    runner.deferred = makeRunner('DEFERRED')
    runner.immediate = makeRunner('IMMEDIATE')
    runner.exclusive = makeRunner('EXCLUSIVE')
    return runner
  }

  NodeSqliteDatabase.prototype.function = function registerFunction(name, optionsOrFn, maybeFn) {
    let opts = {}
    let fn = optionsOrFn
    if (typeof optionsOrFn === 'object' && optionsOrFn !== null) {
      opts = optionsOrFn
      fn = maybeFn
    }
    if (typeof fn !== 'function') {
      throw new TypeError('Expected function callback for db.function()')
    }
    const nodeOpts = {
      deterministic: Boolean(opts.deterministic),
      directOnly: Boolean(opts.directOnly),
      varargs: Boolean(opts.varargs),
    }
    this._db.function(String(name), nodeOpts, fn)
    return this
  }

  NodeSqliteDatabase.prototype.loadExtension = function loadExtension(extPath) {
    if (typeof this._db.loadExtension !== 'function') {
      throw new SqliteError('loadExtension is not supported by this SQLite runtime', 'SQLITE_ERROR')
    }
    this._db.loadExtension(String(extPath))
    return this
  }

  NodeSqliteDatabase.prototype.close = function close() {
    if (this._open) {
      this._open = false
      this._db.close()
    }
    return this
  }

  NodeSqliteDatabase.prototype.defaultSafeIntegers = function defaultSafeIntegers() {
    return this
  }

  NodeSqliteDatabase.prototype.unsafeMode = function unsafeMode() {
    return this
  }

  NodeSqliteDatabase.SqliteError = SqliteError
  return NodeSqliteDatabase
}

function loadDefaultDatabaseImplementation() {
  try {
    const mod = dynamicRequire('node:sqlite')
    if (mod && typeof mod.DatabaseSync === 'function') {
      return {
        Database: createNodeSqliteDatabaseClass(mod.DatabaseSync),
        backend: 'node:sqlite',
      }
    }
  } catch {
    /* node:sqlite unavailable (e.g. Node 20 or Node 22.12 without --experimental-sqlite) */
  }
  try {
    const nativeName = `${'better'}-${'sqlite3'}`
    const NativeDatabase = dynamicRequire(nativeName)
    return {
      Database: NativeDatabase?.default || NativeDatabase,
      backend: 'better-sqlite3',
    }
  } catch (err) {
    const loadErr = err instanceof Error ? err : new Error(String(err))
    function UnavailableSqliteDatabase() {
      throw new Error(
        `SQLite backend unavailable: requires Node 22.13+/Electron (node:sqlite), --experimental-sqlite on Node 22.12, or better-sqlite3 (${loadErr.message})`,
      )
    }
    UnavailableSqliteDatabase.SqliteError = SqliteError
    return {
      Database: UnavailableSqliteDatabase,
      backend: 'unavailable',
    }
  }
}

const resolved = loadDefaultDatabaseImplementation()
export const SQLITE_SHIM_BACKEND = resolved.backend
export default resolved.Database
