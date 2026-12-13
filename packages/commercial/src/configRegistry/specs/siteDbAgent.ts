import type { ConfigKeySpec } from '../types.js'
import { l0AnchorSpec, l0SecretSpec } from './helpers.js'

// ─── OCV5-1205: Site DB Pool Agent (per-node PostgreSQL gateway) Config Specs ─

export const SITE_DB_AGENT_SPECS: readonly ConfigKeySpec<any>[] = [
  l0SecretSpec(
    'OC_SITEDB_AGENT_SECRET',
    'Auth/Security/Secrets',
    'sites',
    'Site DB Pool node agent HMAC-SHA256 signing and role vault encryption secret',
  ),
  l0SecretSpec(
    'OC_SITEDB_PG_ADMIN_PASSWORD',
    'Auth/Security/Secrets',
    'sites',
    'Site DB Pool local PostgreSQL admin role password',
  ),
  l0SecretSpec(
    'OC_SITEDB_TLS_KEY',
    'Auth/Security/Secrets',
    'sites',
    'Site DB Pool node agent TLS private key path',
  ),
  l0AnchorSpec(
    'OC_SITEDB_TLS_CERT',
    'Infra/Pool',
    'sites',
    'Site DB Pool node agent TLS certificate path',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_AGENT_BIND',
    'Infra/Pool',
    'sites',
    'Site DB Pool node agent bind address',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_AGENT_PORT',
    'Infra/Pool',
    'sites',
    'Site DB Pool node agent listen port',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_DATA_DIR',
    'Infra/Pool',
    'sites',
    'Site DB Pool node agent local data directory',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_NODE_NAME',
    'Infra/Pool',
    'sites',
    'Site DB Pool logical node identifier',
    'T1',
  ),
  l0AnchorSpec('OC_SITEDB_REGION', 'Infra/Pool', 'sites', 'Site DB Pool node region tag', 'T1'),
  l0AnchorSpec(
    'OC_SITEDB_PG_HOST',
    'Infra/Pool',
    'sites',
    'Site DB Pool local PostgreSQL host',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_PG_PORT',
    'Infra/Pool',
    'sites',
    'Site DB Pool local PostgreSQL port',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_PG_ADMIN_USER',
    'Infra/Pool',
    'sites',
    'Site DB Pool local PostgreSQL admin username',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_PGBOUNCER_HOST',
    'Infra/Pool',
    'sites',
    'Site DB Pool local PgBouncer host',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_PGBOUNCER_PORT',
    'Infra/Pool',
    'sites',
    'Site DB Pool local PgBouncer port',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_BACKUP_SCRIPT',
    'Infra/Pool',
    'sites',
    'Site DB Pool per-node backup script path',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITEDB_BACKUP_STATUS',
    'Infra/Pool',
    'sites',
    'Site DB Pool backup status JSON path',
    'T1',
  ),
  l0AnchorSpec(
    'OC_SITE_DB_AGENT_SITE_POOL_MAX',
    'Infra/Pool',
    'sites',
    'Site DB Pool node agent max connections per site pool',
    'T1',
  ),
]
