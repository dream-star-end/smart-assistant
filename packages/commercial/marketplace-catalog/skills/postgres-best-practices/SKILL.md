---
name: postgres-best-practices
description: "通用 PostgreSQL 架构设计、索引优化、连接池治理、RLS 行级安全、并发锁控与慢查询诊断最佳实践指南（覆盖 8 大类 31 条分级规则），适用于自建及任意云托管 PostgreSQL 数据库。"
version: 1.0.0
---

# PostgreSQL 性能与架构最佳实践（PostgreSQL Best Practices）

> **中文定位与适用场景**：本技能面向所有 PostgreSQL 环境（自建实例、Docker 容器、RDS/CloudSQL/Aurora/Neon/Supabase 等），覆盖表结构与迁移设计、复合/部分/覆盖索引、连接池与长连接治理、行级安全（RLS）与最小权限、锁与死锁防护、N+1 消除与游标分页、以及 `EXPLAIN ANALYZE` / `pg_stat_statements` / `VACUUM` 诊断。
>
> **OpenClaude 使用指引**：编写或评审任何 SQL、DDL 迁移、ORM 查询、索引变更与慢查询排障前，先从下表按优先级（CRITICAL → LOW）定位主题，再按需读取 `references/01-*.md` 至 `references/08-*.md` 中的反例/正例 SQL 与执行计划分析。

## When to Apply

Reference these guidelines before writing or changing anything that lives in PostgreSQL:
- Designing tables, columns, primary keys, foreign keys, constraints, or partitioning
- Creating migrations, indexes, triggers, or stored functions
- Diagnosing slow queries, high CPU, statement timeouts, or reading `EXPLAIN (ANALYZE, BUFFERS)` plans
- Configuring connection pooling (`PgBouncer`, transaction vs. session mode), connection limits, and idle timeouts
- Designing multi-tenant Row-Level Security (RLS) policies and least-privilege roles
- Resolving lock contention, deadlocks, table bloat, or N+1 query patterns
- Implementing full-text search (`tsvector`/GIN) or JSONB indexing

## Rule Categories by Priority & Reference Index

| Priority | Category | Impact | Prefix | Reference File |
|----------|----------|--------|--------|----------------|
| 1 | Query Performance | CRITICAL | `query-` | [references/01-query-performance.md](references/01-query-performance.md) |
| 2 | Connection Management | CRITICAL | `conn-` | [references/02-connection-management.md](references/02-connection-management.md) |
| 3 | Security & RLS | CRITICAL | `security-` | [references/03-security-rls.md](references/03-security-rls.md) |
| 4 | Schema Design | HIGH | `schema-` | [references/04-schema-design.md](references/04-schema-design.md) |
| 5 | Concurrency & Locking | MEDIUM-HIGH | `lock-` | [references/05-concurrency-locking.md](references/05-concurrency-locking.md) |
| 6 | Data Access Patterns | MEDIUM | `data-` | [references/06-data-access-patterns.md](references/06-data-access-patterns.md) |
| 7 | Monitoring & Diagnostics | LOW-MEDIUM | `monitor-` | [references/07-monitoring-diagnostics.md](references/07-monitoring-diagnostics.md) |
| 8 | Advanced Features | LOW | `advanced-` | [references/08-advanced-features.md](references/08-advanced-features.md) |

## Quick Reference (All 31 Rules)

### 1. Query Performance (CRITICAL) — `references/01-query-performance.md`
- `query-missing-indexes` — Add indexes on columns used in `WHERE`, `JOIN`, and `ORDER BY`
- `query-composite-indexes` — Order composite index columns properly (equality first, range/sort next)
- `query-covering-indexes` — Use `INCLUDE` covering indexes for Index-Only Scans
- `query-partial-indexes` — Index filtered subsets of rows to keep indexes small and fast
- `query-index-types` — Choose the right index type (B-tree, GIN, GiST, BRIN, Hash)

### 2. Connection Management (CRITICAL) — `references/02-connection-management.md`
- `conn-pooling` — Use connection pooling (e.g., PgBouncer) for high-concurrency and serverless workloads
- `conn-limits` — Size `max_connections` and pool limits based on RAM and CPU cores
- `conn-idle-timeout` — Configure `idle_in_transaction_session_timeout` and idle timeouts
- `conn-prepared-statements` — Handle prepared statements properly under transaction pooling mode

### 3. Security & RLS (CRITICAL) — `references/03-security-rls.md`
- `security-privileges` — Apply least-privilege database roles and revoke unnecessary `PUBLIC` grants
- `security-rls-basics` — Enable Row-Level Security for multi-tenant isolation (using standard `current_setting('app.current_user_id', true)` or your auth helper)
- `security-rls-performance` — Wrap session/auth lookups in scalar subqueries `(select ...)` and index RLS filter columns

### 4. Schema Design (HIGH) — `references/04-schema-design.md`
- `schema-primary-keys` — Choose appropriate primary key strategies (`bigint generated always as identity`, UUIDv7)
- `schema-data-types` — Pick compact, exact PostgreSQL types (`bigint`, `text`, `timestamptz`, `numeric`)
- `schema-foreign-key-indexes` — Always index foreign key columns to avoid slow deletes and lock escalation
- `schema-constraints` — Enforce invariants in the database (`NOT NULL`, `CHECK`, `UNIQUE`, `EXCLUDE`)
- `schema-lowercase-identifiers` — Use unquoted lowercase `snake_case` identifiers
- `schema-partitioning` — Partition very large time-series or append-heavy tables cleanly

### 5. Concurrency & Locking (MEDIUM-HIGH) — `references/05-concurrency-locking.md`
- `lock-short-transactions` — Keep transactions short and never hold locks across external network I/O
- `lock-deadlock-prevention` — Acquire row locks in a consistent deterministic order
- `lock-skip-locked` — Use `FOR UPDATE SKIP LOCKED` for high-throughput job queues
- `lock-advisory` — Use advisory locks sparingly for cross-process application coordination

### 6. Data Access Patterns (MEDIUM) — `references/06-data-access-patterns.md`
- `data-n-plus-one` — Eliminate N+1 queries with `JOIN`s, `ANY($1)`, or batched lookups
- `data-batch-inserts` — Batch multi-row `INSERT` or `COPY` instead of row-by-row round trips
- `data-pagination` — Prefer keyset (cursor) pagination over deep `OFFSET`
- `data-upsert` — Use `INSERT ... ON CONFLICT DO UPDATE` for atomic upserts

### 7. Monitoring & Diagnostics (LOW-MEDIUM) — `references/07-monitoring-diagnostics.md`
- `monitor-explain-analyze` — Inspect real plans with `EXPLAIN (ANALYZE, BUFFERS)`
- `monitor-pg-stat-statements` — Track top total-time and mean-time queries via `pg_stat_statements`
- `monitor-vacuum-analyze` — Tune autovacuum and monitor dead tuples / table bloat

### 8. Advanced Features (LOW) — `references/08-advanced-features.md`
- `advanced-full-text-search` — Use generated `tsvector` columns + GIN indexes for full-text search
- `advanced-jsonb-indexing` — Choose `jsonb_path_ops` or targeted expression indexes for JSONB queries

## How to Use

1. Identify the highest-impact category for the current database task or incident.
2. Read the corresponding category file under `references/` to compare incorrect vs. correct SQL patterns and `EXPLAIN` characteristics.
3. For production migrations, favor non-blocking operations (`CREATE INDEX CONCURRENTLY`, adding nullable columns or `NOT VALID` constraints before validating) and verify query plans on representative data volumes.

## References

- PostgreSQL Official Documentation: https://www.postgresql.org/docs/current/
- PostgreSQL Performance Optimization Wiki: https://wiki.postgresql.org/wiki/Performance_Optimization

---

## 上游开源来源与致谢

- 上游仓库：[supabase/agent-skills](https://github.com/supabase/agent-skills)（`skills/supabase-postgres-best-practices`）
- 开源协议：MIT License（完整协议文本见同目录 `LICENSE`）
- OpenClaude 平台适配：补充中文定位与索引导览，将 31 条规则按 8 个优先级主题合并至 `references/01-*.md` ~ `08-*.md`，并将 RLS 示例泛化为标准 PostgreSQL 通用写法（不强绑定特定托管商）。
