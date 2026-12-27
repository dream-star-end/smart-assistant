/** Public Core memory contracts. Keep this module type-only. */
import type { MemoryAceStatus } from './memoryFrontmatter.js'

// 单条记忆的四类语义:user(用户画像,一般走 user.md)/ feedback(纠偏)/
// project(项目/工作笔记)/ reference(参考资料)。type 只是提示,解析容错时兜底为 project。
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference'

export interface MemoryFileMeta {
  file: string // 文件名(含 .md),= 相对 memory/ 目录
  name: string // frontmatter.name,缺失兜底为去后缀文件名
  description: string // frontmatter.description,缺失兜底为正文首个非空行
  type: string // frontmatter.type,缺失兜底为 'project'
  expires?: string // frontmatter.expires,缺省表示永不过期
  source?: string // frontmatter.source,auto 写入会盖 source: auto
  helpfulCount?: number; harmfulCount?: number; lastUsedAt?: string; status?: MemoryAceStatus; supersededBy?: string
  mtimeMs: number
  size: number
}

export type MemoryAutoAddResult =
  | { ok: true; created: string[] }
  | { ok: false; error: string; reason: 'exists' | 'forbidden' | 'index_mutated' | 'invalid' }

export interface MemoryWriteOptions {
  allowOversized?: boolean
}

export type WriteResult =
  | { ok: true; version: string; warning?: string }
  | { ok: false; conflict: { current: string; version: string } }
  | { ok: false; error: string; reason?: 'paused' }

export type RemoveIfVersionResult =
  | { ok: true; removed: boolean }
  | { ok: false; conflict: { current: string; version: string } }
  | { ok: false; error: string }

export interface MemoryBatchUpsert {
  file: string
  content: string
  /** null means create-only; a string requires an exact content version. */
  expectedVersion: string | null
}

export interface MemoryBatchDelete {
  file: string
  expectedVersion: string
}

export type MemoryBatchResult =
  | { ok: true }
  | { ok: false; conflict: { file: string; current: string; version: string } }
  | { ok: false; error: string }

export interface MemorySharedBarrierOptions {
  /** Complete wait budget across every flock contention attempt. */
  totalBudgetMs?: number
  /** Maximum wait delegated to one flock child before retrying. */
  perAttemptMs?: number
  /** Small bounded pause between contention retries. */
  retryDelayMs?: number
}

export interface ExclusiveMemoryLockOptions {
  timeoutMs?: number
  /** Extra directories under the trusted agent root (e.g. `memory-archive`) that must also be non-symlink and contained if present. */
  checkDirs?: readonly string[]
  /** When true, skip lazy legacy §-blob migration inside the lock (used by read-then-CAS maintenance such as index compaction). */
  skipMigrate?: boolean
}

export interface CompactMemoryIndexOptions {
  maxBytes?: number
  maxLineChars?: number
  expectedIndexSha256?: string
  dryRun?: boolean
}

export interface CompactMemoryIndexResult {
  needed: boolean
  compacted: boolean
  conflict?: boolean
  beforeBytes: number
  afterBytes: number
  bytesSaved: number
  brokenLinksRemoved: number
  oversizedLinesCompacted: number
}
