import type { FlavorSignals } from "../flavor/assertFlavor.js";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseLegacyFreezeManifest,
  isTimestampMigrationVersion,
  validateMigrationCatalog,
  verifyOrderDependencies,
} from "./migrationOrder.js";
import {
  MigrationIntegrityError,
  parseMigrationDirectives,
  assertNoExplicitTransactionControl,
  MigrationDirectiveError,
} from "./migrateDirectives.js";

export type TestCatalogMode = "legacy-subset" | "synthetic";

export interface MigrationsOptions {
  /**
   * 迁移文件目录。默认指向 packages/commercial/src/db/migrations/
   * (相对于 migrate.ts 自己位置,而非 cwd)。
   */
  dir?: string;
  /**
   * 可选:每应用一个迁移的回调(用于日志/测试观察)。
   */
  onApply?: (version: string) => void;
  /**
   * Flavor identity signals for tests. Production reads the artifact
   * manifest + process env. Guard runs before any DDL.
   */
  flavor?: FlavorSignals;
  /**
   * 强制要求有效的 flavor.manifest.json 身份证明(生产 CLI 与受控人工入口默认开启)。
   * 为 true 时,无 manifest 一律 fail-closed 拒跑任何 DDL。
   */
  requireManagedIdentity?: boolean;
  /**
   * 仅限测试显式放行无 manifest 的 `_test` 数据库(必须同时通过实查 `current_database()` 匹配 `/_test$/`)。
   */
  allowUnmanagedForTest?: boolean;
  /**
   * 显式传入冻结的 4 位历史迁移集合(B3/F4)。生产与正式入口始终加载
   * `scripts/migration-legacy-freeze.json` 并做双向集合一致性校验。
   */
  legacyFreezeVersions?: ReadonlySet<string>;
  /**
   * 仅测试可用的目录回放策略(F4,禁止用于非 `_test` 库):
   * - `"legacy-subset"`: 历史子集目录回放(仍用冻结清单拒新 4 位号并识别既有合法重号,不要求 330 全齐)
   * - `"synthetic"`: 临时目录合成测试夹具(仍强验文件名正则与 14 位时间戳前缀唯一)
   */
  testCatalogMode?: TestCatalogMode;
  /**
   * 可选:在执行迁移前通过 `SET [LOCAL] ROLE <ownerRole>` 切换对象 owner(例如
   * 生产手工以 postgres 连库但要求新表/序列归属 `openclaude`)。
   */
  ownerRole?: string;
}

export interface MigrationResult {
  /** 本次新应用的 version 列表(按应用顺序)。 */
  applied: string[];
  /** 本次跳过的(已在 schema_migrations 中)version 列表。 */
  skipped: string[];
}

/**
 * 扫描目录,返回按文件名排序的 `{version, file}` 列表。
 * 只接受 `*.sql`,其他文件忽略(README / .bak / 隐藏文件等)。
 */
export async function listMigrations(
  dir: string,
): Promise<Array<{ version: string; file: string }>> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((file) => ({
      version: file.slice(0, -".sql".length),
      file,
    }));
}

export function defaultLegacyFreezePath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../../scripts/migration-legacy-freeze.json");
}

export async function loadDefaultLegacyFreezeVersions(
  freezePath = defaultLegacyFreezePath(),
): Promise<ReadonlySet<string>> {
  const raw = JSON.parse(await readFile(freezePath, "utf8")) as unknown;
  return parseLegacyFreezeManifest(raw, freezePath);
}

/**
 * F3: 单文件受控手工迁移顺序守卫(纯函数):
 *   1. 先执行 `verifyIntegrity(files, alreadyApplied)`;
 *   2. 在全部冻结 4 位历史迁移跑齐前,严禁提前执行首个 `20\d{12}_*` 时间戳迁移
 *      (否则后续 runner 会因残留未应用 4 位号永久锁死升级);
 *   3. 执行 4 位历史迁移时,必须按序执行下一支未应用历史迁移,禁止跳过中间历史号。
 */
export function verifyManualApplyOrder(
  files: ReadonlyArray<{ version: string; file: string }>,
  alreadyApplied: ReadonlySet<string>,
  targetVersion: string,
): void {
  verifyIntegrity(files, alreadyApplied);
  const unappliedLegacy = files
    .filter((f) => !isTimestampMigrationVersion(f.version) && !alreadyApplied.has(f.version))
    .sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));

  if (isTimestampMigrationVersion(targetVersion)) {
    if (unappliedLegacy.length > 0) {
      throw new MigrationIntegrityError(
        `cannot apply timestamp migration ${targetVersion} while ${unappliedLegacy.length} frozen 4-digit legacy migration(s) remain unapplied (next required: ${unappliedLegacy[0]!.version})`,
      );
    }
    return;
  }

  if (unappliedLegacy.length > 0 && unappliedLegacy[0]!.version !== targetVersion) {
    throw new MigrationIntegrityError(
      `cannot skip frozen legacy migration(s): next required migration is ${unappliedLegacy[0]!.version}, got ${targetVersion}`,
    );
  }
}

/**
 * 完整性校验:
 *   (a) schema_migrations 里的 version 必须每条都能在 dir 中找到对应 .sql,
 *       否则抛(防止历史文件被删)
 *   (b) 对历史 4 位号迁移:任何 unapplied 版本必须严格 > max(applied),且一旦库里
 *       已应用过 14 位时间戳迁移,不再允许新增任何 4 位迁移(fail-closed);
 *       对 14 位时间戳迁移(`20\d{12}_*`):允许同代不同分支并发产生的时间戳迁移按
 *       未应用集合顺序执行(仍受 schema_migrations 去重与 `-- order-dependency:` 保护)。
 */
export function verifyIntegrity(
  files: ReadonlyArray<{ version: string; file: string }>,
  applied: ReadonlySet<string>,
): void {
  const fileVersions = new Set(files.map((f) => f.version));
  // (a) 已 applied 的文件是否还在
  const missing: string[] = [];
  for (const v of applied) {
    if (!fileVersions.has(v)) missing.push(v);
  }
  if (missing.length > 0) {
    throw new MigrationIntegrityError(
      `applied migration(s) missing from dir: ${missing.sort().join(", ")}`,
    );
  }

  // (b) 4 位历史号保留严格递增门;14 位时间戳迁移允许同代并行分支乱序合并后按序补跑
  if (applied.size === 0) return;
  let maxApplied = "";
  let hasAppliedTimestamp = false;
  for (const v of applied) {
    if (v > maxApplied) maxApplied = v;
    if (isTimestampMigrationVersion(v)) hasAppliedTimestamp = true;
  }

  const outOfOrder: string[] = [];
  const legacyAfterTimestamp: string[] = [];
  for (const { version } of files) {
    if (applied.has(version)) continue;
    if (isTimestampMigrationVersion(version)) continue;
    if (hasAppliedTimestamp) {
      legacyAfterTimestamp.push(version);
    } else if (version < maxApplied) {
      outOfOrder.push(version);
    }
  }
  if (legacyAfterTimestamp.length > 0) {
    throw new MigrationIntegrityError(
      `legacy 4-digit migration(s) ${legacyAfterTimestamp.sort().join(", ")} cannot be added after timestamp migration (${maxApplied}); use a 14-digit UTC timestamp migration prefix (YYYYMMDDHHMMSS_<slug>.sql)`,
    );
  }
  if (outOfOrder.length > 0) {
    throw new MigrationIntegrityError(
      `out-of-order migration(s) ${outOfOrder.sort().join(", ")} are older than latest applied (${maxApplied}); bump their version so they sort after the latest applied migration`,
    );
  }
}

/**
 * 顺序依赖前置断言(完整性校验 c)。
 *
 * 多分支并行时,占大号的一支必须等占小号的那支先合并并 apply —— 这条依赖靠 (b) 是
 * 检测不到的:(b) 只会在**小号那支**部署时才发现自己 out-of-order,于是整个迁移运行
 * fail-closed,炸在没做错任何事的一方身上,排查成本极高。
 *
 * 这里让占大号的一方在 apply 之前就自检:声明了 `-- order-dependency: X` 而 X 既未
 * applied、也不在本次目录里(即不会在同一次运行中先被应用)→ 立刻 fail-closed,
 * 且错误信息直接说明该先合并哪一支。
 *
 * 只检查**待应用**的迁移:已 applied 的那些,依赖在当时已被满足,重放校验只会把
 * 历史噪声变成新的部署阻塞。未声明的迁移零行为变化(存量迁移全部无声明)。
 */
export async function assertCatalogValid(
  files: ReadonlyArray<{ version: string; file: string }>,
  opts: {
    explicitFreezeVersions?: ReadonlySet<string>;
    testCatalogMode?: TestCatalogMode;
    managedProduction: boolean;
  },
): Promise<void> {
  // F4: 正式与测试路径均始终加载商业冻结清单 scripts/migration-legacy-freeze.json,
  // 从而在子集回放时也能识别 0102/0103/0130/0134/0135/0246/0247 合法重号且永不因目录换名漏检。
  const legacyFreezeVersions =
    opts.explicitFreezeVersions ?? (await loadDefaultLegacyFreezeVersions());
  const enforceLegacyFreeze =
    opts.managedProduction ||
    opts.explicitFreezeVersions !== undefined ||
    opts.testCatalogMode !== "synthetic";
  const requireExactLegacyFreezeSet =
    opts.managedProduction && opts.testCatalogMode === undefined;

  const violations = validateMigrationCatalog(
    files.map((f) => f.version),
    {
      legacyFreezeVersions,
      enforceLegacyFreeze,
      requireExactLegacyFreezeSet,
    },
  );
  if (violations.length > 0) {
    throw new MigrationIntegrityError(
      `migration catalog violation(s):\n  - ${violations.map((v) => `[${v.code}] ${v.message}`).join("\n  - ")}`,
    );
  }
}

export async function assertOrderDependencies(
  files: ReadonlyArray<{ version: string; file: string }>,
  applied: ReadonlySet<string>,
  dir: string,
): Promise<void> {
  const pendingFiles = files.filter((f) => !applied.has(f.version));
  if (pendingFiles.length === 0) return;

  const known = new Set<string>(applied);
  for (const f of files) known.add(f.version);

  const pending = await Promise.all(
    pendingFiles.map(async (f) => ({
      version: f.version,
      sql: await readFile(path.join(dir, f.file), "utf8"),
    })),
  );

  const violations = verifyOrderDependencies(pending, known);
  if (violations.length > 0) {
    throw new MigrationIntegrityError(
      `order-dependency violation(s):\n  - ${violations.join("\n  - ")}`,
    );
  }

  for (const { version, sql } of pending) {
    try {
      const directives = parseMigrationDirectives(sql);
      if (!directives.noTransaction && isTimestampMigrationVersion(version)) {
        assertNoExplicitTransactionControl(sql, version);
      }
    } catch (err) {
      if (err instanceof MigrationDirectiveError) {
        throw new MigrationDirectiveError(`${version}: ${err.message}`);
      }
      throw err;
    }
  }
}
