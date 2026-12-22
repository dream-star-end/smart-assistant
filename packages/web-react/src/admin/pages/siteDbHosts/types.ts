export type SiteDbHostStatus = "bootstrapping" | "ready" | "draining" | "offline";
export type SiteDatabaseStatus = "active" | "migrating" | "readonly";

export interface SiteDbHostRow {
  id: string;
  name: string;
  region: string;
  agentUrl: string;
  hasTlsCert: boolean;
  sshHost: string | null;
  sshPort: number;
  status: SiteDbHostStatus;
  maxDatabases: number;
  activeDatabases: number;
  totalSiteDbBytes: number;
  diskTotalBytes: number | null;
  diskUsedBytes: number | null;
  diskAvailBytes: number | null;
  pgVersion: string | null;
  pgOk: boolean;
  pgbouncerOk: boolean;
  lastHealthAt: string | null;
  lastHealthError: string | null;
  lastBackupAt: string | null;
  lastBackupOk: boolean | null;
  backupRemoteConfigured: boolean;
  expiresAt: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SiteDatabaseRow {
  siteId: string;
  siteSlug?: string;
  siteTitle?: string;
  hostId: string;
  hostName: string;
  hostRegion: string;
  siteKey: string;
  dbName: string;
  roleName: string;
  maxBytes: number;
  sizeBytes: number;
  status: SiteDatabaseStatus;
  createdAt: string;
  updatedAt: string;
}

export function formatBytesCompact(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function hostStatusTone(
  status: SiteDbHostStatus,
): "success" | "warning" | "danger" | "neutral" {
  if (status === "ready") return "success";
  if (status === "draining" || status === "bootstrapping") return "warning";
  return "danger";
}

export function hostStatusLabel(status: SiteDbHostStatus): string {
  if (status === "ready") return "在线接流";
  if (status === "draining") return "排水中";
  if (status === "bootstrapping") return "初始化中";
  return "已下线";
}

export function siteDatabaseStatusLabel(status: SiteDatabaseStatus): string {
  if (status === "active") return "运行中";
  if (status === "migrating") return "迁移中";
  return "只读";
}
