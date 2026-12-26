// Standalone site-db-agent startup. This module deliberately has no platform imports.
export function siteDbAgentSecret(env: NodeJS.ProcessEnv = process.env): string {
  return (env.OC_SITEDB_AGENT_SECRET || '').trim()
}

export function siteDbAgentSettings(defaultPort: number, env: NodeJS.ProcessEnv = process.env) {
  const bind = (env.OC_SITEDB_AGENT_BIND || '0.0.0.0').trim()
  const port = Number.parseInt(env.OC_SITEDB_AGENT_PORT || String(defaultPort), 10)
  const dataDir = (env.OC_SITEDB_DATA_DIR || '/var/lib/openclaude-site-db').trim()
  return {
    nodeName: env.OC_SITEDB_NODE_NAME?.trim() || undefined,
    region: env.OC_SITEDB_REGION?.trim() || undefined,
    bind,
    port,
    dataDir,
    adminPgHost: (env.OC_SITEDB_PG_HOST || '127.0.0.1').trim(),
    adminPgPort: Number.parseInt(env.OC_SITEDB_PG_PORT || '5432', 10),
    adminPgUser: (env.OC_SITEDB_PG_ADMIN_USER || 'oc_sitedb_admin').trim(),
    adminPgPassword: (env.OC_SITEDB_PG_ADMIN_PASSWORD || '').trim(),
    pgbouncerHost: (env.OC_SITEDB_PGBOUNCER_HOST || '127.0.0.1').trim(),
    pgbouncerPort: Number.parseInt(env.OC_SITEDB_PGBOUNCER_PORT || '6432', 10),
    backupScriptPath: env.OC_SITEDB_BACKUP_SCRIPT?.trim() || undefined,
    backupStatusPath: env.OC_SITEDB_BACKUP_STATUS?.trim() || undefined,
  }
}

export function siteDbTlsSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    tlsCertPath: env.OC_SITEDB_TLS_CERT?.trim() || undefined,
    tlsKeyPath: env.OC_SITEDB_TLS_KEY?.trim() || undefined,
  }
}

export function siteDbDisplayLabels(env: NodeJS.ProcessEnv = process.env) {
  return { node: env.OC_SITEDB_NODE_NAME || 'auto', region: env.OC_SITEDB_REGION || 'default' }
}

export function siteDbPoolLimitSetting(env: NodeJS.ProcessEnv = process.env) {
  return env.OC_SITE_DB_AGENT_SITE_POOL_MAX
}
