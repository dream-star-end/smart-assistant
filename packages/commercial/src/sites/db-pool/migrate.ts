import type { NodeDiskStats, NodeHealthReport } from '../db-agent/types.js'
import type { SiteDbAgentClient, SiteDbAgentEndpoint } from './agentClient.js'
import type { SiteDbPoolRepo } from './repo.js'
import { SiteDbPoolError, type StoredSiteDbHostRow } from './types.js'

function requireState(ok: unknown, message: string): asserts ok {
  if (!ok) throw new SiteDbPoolError('CONFLICT', message, 409)
}

// Effective capacity matches df: reserved blocks are not available for new data.
// Keep the full site quota, not just today's compressed dump, below the 80% line.
export function fitsMigration(disk: NodeDiskStats | null | undefined, reserve: number): boolean {
  if (!disk) return false
  const { totalBytes, usedBytes, availBytes } = disk
  return (
    [totalBytes, usedBytes, availBytes, reserve].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    availBytes > 0 &&
    usedBytes + availBytes <= totalBytes &&
    usedBytes + reserve <= (usedBytes + availBytes) * 0.8
  )
}

function checkTarget(host: StoredSiteDbHostRow) {
  requireState(
    host.status === 'ready' && (!host.expiresAt || host.expiresAt.getTime() > Date.now()),
    '目标节点不可用或已过期',
  )
  requireState(host.activeDatabases < host.maxDatabases, '目标节点库数量已达上限')
}

function checkHealth(health: NodeHealthReport) {
  requireState(
    health.ok &&
      health.pgOk &&
      health.pgbouncerOk &&
      Math.abs(Date.now() - Date.parse(health.checkedAt)) <= 60_000,
    '数据库节点健康检查未通过或已过期',
  )
}

function checkSpace(health: NodeHealthReport, reserve: number) {
  requireState(health.supportsFreshRestore === true, '目标代理不支持仅新建恢复，请先升级目标节点')
  requireState(
    fitsMigration(health.pgDisk, reserve) && fitsMigration(health.disk, 0),
    '目标数据库卷或代理卷容量不明，或预留配额后超过 80%',
  )
}

function sameEndpoint(a: StoredSiteDbHostRow, b: StoredSiteDbHostRow) {
  return (
    a.id === b.id &&
    a.agentUrl === b.agentUrl &&
    a.tlsCertPem === b.tlsCertPem &&
    a.agentSecretEnc === b.agentSecretEnc
  )
}

async function tableCount(client: SiteDbAgentClient, ep: SiteDbAgentEndpoint, siteId: string) {
  const result = await client.query(ep, {
    siteId,
    readOnly: true,
    maxRows: 1,
    sql: "SELECT count(*)::int AS n FROM pg_catalog.pg_tables WHERE schemaname = 'public'",
  })
  const n = result.rows[0]?.n
  requireState(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0, '无法核实站点库表数')
  return n
}

export async function migratePreservingSource(
  repo: SiteDbPoolRepo,
  client: SiteDbAgentClient,
  siteId: string,
  targetHostId: string,
  endpoint: (host: StoredSiteDbHostRow) => SiteDbAgentEndpoint,
  invalidate: () => void,
) {
  const source = await repo.getSiteDatabaseWithHost(siteId)
  if (!source) throw new SiteDbPoolError('NOT_FOUND', '该站点尚未开通云端 PostgreSQL', 404)
  const { db, host } = source
  const target = await repo.getHostById(targetHostId)
  if (!target) throw new SiteDbPoolError('NOT_FOUND', '目标数据库节点不存在', 404)
  requireState(db.status === 'active', '源库不在正常读写状态，请先核实是否正在迁移')
  requireState(host.id !== target.id && host.agentUrl !== target.agentUrl, '不能迁入同一节点')
  checkTarget(target)
  const src = endpoint(host)
  const dst = endpoint(target)
  const key = db.siteKey
  const [a, b, original, copies] = await Promise.all([
    client.getHealth(src),
    client.getHealth(dst),
    client.listDbs(src),
    client.listDbs(dst),
  ])
  checkHealth(a)
  checkHealth(b)
  const backup = a.backup
  const time = Date.parse(backup?.lastRunAt ?? '')
  requireState(
    backup?.ok === true &&
      backup.remoteConfigured &&
      backup.databaseCount >= original.length &&
      backup.totalDumpBytes > 0 &&
      time >= db.createdAt.getTime() &&
      time <= Date.now() + 60_000 &&
      Date.now() - time <= 24 * 3600_000,
    '缺少近期的源节点异地备份记录，请先备份并验证',
  )
  const from = original.find((item) => item.siteId === key && item.dbName === db.dbName)
  requireState(
    from && from.readOnly === false && from.sizeBytes > 0 && from.sizeBytes <= db.maxBytes,
    '源库身份、读写状态或容量不满足迁移条件',
  )
  requireState(
    !copies.some((row) => row.siteId === key || row.dbName === db.dbName),
    '目标已存在同名库，不会覆盖或清理，请先核查',
  )
  requireState(
    b.databaseCount < target.maxDatabases && copies.length < target.maxDatabases,
    '目标节点物理库数量已达上限',
  )
  checkSpace(b, db.maxBytes)

  // Commit the write fence BEFORE streaming. Never hold a catalog transaction
  // during the dump, and never put remote side effects inside a retryable tx.
  const transition = async (step: 'claim' | 'abort' | 'publish', bytes: number) => {
    const publish = step === 'publish'
    const status = step === 'claim' ? 'migrating' : 'active'
    const nextId = publish ? target.id : host.id
    const run = async (r: SiteDbPoolRepo) => {
      await r.lockMigrationHosts?.(host.id, target.id)
      const current = await r.getSiteDatabaseWithHost(siteId)
      requireState(
        current &&
          sameEndpoint(current.host, host) &&
          current.db.siteKey === key &&
          current.db.hostId === host.id &&
          current.db.maxBytes === db.maxBytes &&
          current.db.status === (step === 'claim' ? 'active' : 'migrating'),
        '源库路由或状态已变化',
      )
      if (step !== 'abort') {
        const dest = await r.getHostById(target.id)
        requireState(dest && sameEndpoint(dest, target), '目标节点已变更')
        checkTarget(dest)
      }
      const saved = await r.updateSiteDatabaseHostAndSize(siteId, nextId, bytes, status, current.db)
      requireState(
        saved &&
          saved.hostId === nextId &&
          saved.siteId === siteId &&
          saved.status === status &&
          saved.siteKey === key,
        '路由变更未确认',
      )
      return saved
    }
    try {
      return repo.withOwnerLock
        ? await repo.withOwnerLock(siteId, (scope) => run(scope.repo))
        : await run(repo)
    } finally {
      invalidate()
    }
  }
  const freeze = async (readOnly: boolean) => {
    const receipt = await client.setFreeze(src, key, readOnly)
    requireState(
      receipt.siteId === key && receipt.dbName === db.dbName && receipt.readOnly === readOnly,
      '源库状态变更未确认',
    )
  }
  await transition('claim', db.sizeBytes)
  let frozen = false
  let publishing = false
  try {
    await freeze(true)
    frozen = true
    const count = await tableCount(client, src, key)
    const restored = await client.transferDump(src, dst, key, db.maxBytes)
    requireState(
      restored.tableCount === count &&
        Number.isSafeInteger(restored.sizeBytes) &&
        restored.sizeBytes > 0 &&
        restored.sizeBytes <= db.maxBytes,
      '导入回执与源库或配额不符',
    )
    const [post, inventory, verifiedCount] = await Promise.all([
      client.getHealth(dst),
      client.listDbs(dst),
      tableCount(client, dst, key),
    ])
    checkHealth(post)
    const copy = inventory.find((item) => item.siteId === key && item.dbName === db.dbName)
    requireState(
      copy &&
        copy.readOnly === false &&
        copy.sizeBytes > 0 &&
        copy.sizeBytes <= db.maxBytes &&
        copy.maxBytes === db.maxBytes &&
        verifiedCount === count,
      '目标库读回校验失败',
    )
    checkSpace(post, db.maxBytes - copy.sizeBytes)
    requireState(
      post.databaseCount <= target.maxDatabases && inventory.length <= target.maxDatabases,
      '目标节点物理库数量已超限',
    )
    // COMMIT may succeed even when its acknowledgement is lost. Past this
    // point neither an error nor a stale read permits unfreezing the old DB.
    publishing = true
    const row = await transition('publish', copy.sizeBytes)
    return { row, tableCount: count, sizeBytes: copy.sizeBytes, sourceCleaned: false }
  } catch (error) {
    if (!frozen || publishing)
      throw new SiteDbPoolError(
        'CONFLICT',
        '冻结或切换结果未确认，已保留两端。请核对路由，勿重复迁移或直接解冻',
        409,
      )
    try {
      const current = await repo.getSiteDatabaseWithHost(siteId)
      requireState(
        current &&
          sameEndpoint(current.host, host) &&
          current.db.siteKey === key &&
          current.db.status === 'migrating',
        '源路由已变化',
      )
      await freeze(false)
      await transition('abort', db.sizeBytes)
    } catch {
      throw new SiteDbPoolError(
        'CONFLICT',
        '未能确认源库恢复，已保留现场。请核对路由与冻结状态',
        409,
      )
    }
    throw error
  }
}
