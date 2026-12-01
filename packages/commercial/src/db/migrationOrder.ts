// migrationOrder.ts — 迁移「顺序依赖」声明的单一权威解析与校验。
//
// 为什么需要它(2026-08-15 并行开发审计):
//   仓库同时挂着 80+ worktree,迁移是"每人新建一个文件"的形态 —— git 永远不报冲突,
//   但 migrate.ts 的 out-of-order 完整性门要求「任何未应用版本严格 > max(applied)」。
//   两支分支各占 0218 / 0219 时,**让号消除不了顺序依赖**:完整性门要的就是严格递增,
//   小号那支永远必须先 apply。让号只是把约束翻个面,而不是解决它。
//
//   更糟的是失败点落在无辜的一方:先 apply 了 0219,后来者的 0218 会被判 out-of-order,
//   于是**整个迁移运行 fail-closed**,卡死的是那支什么都没做错的分支的部署。
//
// 既然消除不了,就让它可声明、可断言、可被 CI 检查。迁移文件头部注释块里写:
//
//   -- order-dependency: 0218_public_zai_glm53
//   -- order-dependency: none   (0218 由 feat/x 保留;若该分支放弃,本支可独立 apply)
//
// 设计取舍:
//   * 声明落在**各自的 .sql 文件头**,不引入新的全局单例清单 —— 那种清单本身就是
//     并行会话的冲突源(release-metadata.json 已经是一个)。
//   * 解析只看第一条非注释非空行之前的头部块。既有的 `-- no-transaction` 标记用
//     `/^--\s*no-transaction\b/im` 扫全文,本模块**故意更严**:埋在 SQL 中段的声明
//     容易在后续编辑里被连带删掉而无人察觉,而这条声明一旦丢失就会静默失去保护。
//   * 本模块是纯函数、无 IO、无 pg 依赖,两个消费者共用,禁止各自再实现一份:
//       - packages/commercial/src/db/migrate.ts —— apply 前 fail-closed 断言
//       - scripts/check-migration-order.ts      —— PR 期编号/声明漂移门

/**
 * 合法 version(= 文件名去 `.sql`)。
 * - 历史冻结格式: 4 位数字前缀 + 小写 snake_case (`0001..0356`)
 * - 0357+ 时间戳格式: 14 位 UTC `YYYYMMDDHHMMSS` (`20\d{12}`) + 小写 snake_case
 *
 * ASCII 字典序下 `'0' < '2'`,历史 4 位号永久严格早于 `20\d{12}_*`。
 */
export const MIGRATION_VERSION_RE = /^(?:\d{4}|20\d{12})_[a-z0-9][a-z0-9_]*$/;

const TIMESTAMP_MIGRATION_VERSION_RE = /^20\d{12}_[a-z0-9][a-z0-9_]*$/;
const LEGACY_MIGRATION_VERSION_RE = /^\d{4}_[a-z0-9][a-z0-9_]*$/;
const MIGRATION_PREFIX_CAPTURE_RE = /^(\d{4}|20\d{12})_[a-z0-9][a-z0-9_]*$/;

/** 判断 version 是否为 14 位 UTC 时间戳迁移 (`20\d{12}_<slug>`)。 */
export function isTimestampMigrationVersion(version: string): boolean {
  return TIMESTAMP_MIGRATION_VERSION_RE.test(version);
}

/** 判断 version 是否为历史 4 位顺序号迁移 (`NNNN_<slug>`)。 */
export function isLegacyMigrationVersion(version: string): boolean {
  return LEGACY_MIGRATION_VERSION_RE.test(version);
}

/**
 * 提取合法迁移 version 的数字前缀(4 位历史号或 14 位 UTC 时间戳)。
 * 非法 version 直接抛错,避免调用方用 `slice(0, 4)` 静默截断。
 */
export function extractMigrationPrefix(version: string): string {
  const m = MIGRATION_PREFIX_CAPTURE_RE.exec(version);
  if (!m) {
    throw new Error(
      `invalid migration version \`${version}\` (expected NNNN_snake_case or 20YYYYMMDDHHMMSS_snake_case)`,
    );
  }
  return m[1]!;
}

/** 头部声明行:`-- order-dependency: <value>`。 */
const ORDER_DEPENDENCY_LINE_RE = /^--\s*order-dependency\s*:\s*(.*)$/i;

export class OrderDependencySyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderDependencySyntaxError";
  }
}

export interface OrderDependencyDeclaration {
  /** 是否出现过 `-- order-dependency:` 行。未声明与声明 none 是两种状态,不能混。 */
  declared: boolean;
  /** 必须先于本迁移 apply 的 version 列表。显式 `none` → 空数组。 */
  dependsOn: string[];
  /** 声明行号(1-based),仅用于报错定位。 */
  lines: number[];
}

/**
 * 解析一支迁移 SQL 的头部顺序依赖声明。
 *
 * 只扫描头部注释块:从第一行开始,遇到第一条既非空行也非 `--` 注释的行即停止。
 * 这样声明不可能被埋在 SQL 中段(那种位置的注释容易被后续编辑连带删掉而无人察觉)。
 *
 * @throws OrderDependencySyntaxError 值非法、或把 `none` 与具体 version 混写。
 */
export function parseOrderDependency(sql: string): OrderDependencyDeclaration {
  const out: OrderDependencyDeclaration = { declared: false, dependsOn: [], lines: [] };
  let sawNone = false;

  const lines = sql.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    if (!trimmed.startsWith("--")) break; // 头部注释块结束

    const m = ORDER_DEPENDENCY_LINE_RE.exec(trimmed);
    if (!m) continue;

    const lineNo = i + 1;
    out.declared = true;
    out.lines.push(lineNo);

    // 值形如 `0218_public_zai_glm53` 或 `none`,允许后面跟自由文本理由:
    //   `-- order-dependency: none  (0218 由 feat/x 保留)`
    const value = (m[1] ?? "").trim();
    const token = value.split(/[\s,(#]/, 1)[0] ?? "";

    if (token === "") {
      throw new OrderDependencySyntaxError(
        `line ${lineNo}: order-dependency 声明为空;写具体 version 或 \`none <理由>\``,
      );
    }
    if (token.toLowerCase() === "none") {
      sawNone = true;
      continue;
    }
    if (!MIGRATION_VERSION_RE.test(token)) {
      throw new OrderDependencySyntaxError(
        `line ${lineNo}: order-dependency 值 \`${token}\` 不是合法 version(应形如 0218_public_zai_glm53、20261202010203_new_feat 或 none)`,
      );
    }
    out.dependsOn.push(token);
  }

  if (sawNone && out.dependsOn.length > 0) {
    throw new OrderDependencySyntaxError(
      `line ${out.lines.join(", ")}: order-dependency 同时声明了 none 与具体依赖,语义矛盾`,
    );
  }
  return out;
}

export interface PendingMigrationSource {
  /** 文件名去 `.sql`。 */
  version: string;
  /** 文件全文。只需头部,但调用方通常已有全文。 */
  sql: string;
}

/**
 * 校验待应用迁移的顺序依赖。纯函数,返回违规描述列表(空 = 通过)。
 *
 * @param pending      本次将要 apply 的迁移(已 applied 的不再校验:它们的依赖在
 *                     当时已被满足,事后重放校验只会把历史噪声变成新的 fail-closed)。
 * @param knownVersions 已 applied ∪ 迁移目录内存在的全部 version。目录内但未 applied
 *                     的依赖不算违规 —— 它排序在前,同一次运行里会先被 apply。
 */
export function verifyOrderDependencies(
  pending: ReadonlyArray<PendingMigrationSource>,
  knownVersions: ReadonlySet<string>,
): string[] {
  const violations: string[] = [];
  for (const { version, sql } of pending) {
    let decl: OrderDependencyDeclaration;
    try {
      decl = parseOrderDependency(sql);
    } catch (err) {
      violations.push(`${version}: ${(err as Error).message}`);
      continue;
    }
    for (const dep of decl.dependsOn) {
      if (dep >= version) {
        violations.push(
          `${version}: 声明依赖 ${dep},但依赖必须是更小的编号(顺序门只保证「小号先 apply」)`,
        );
        continue;
      }
      if (!knownVersions.has(dep)) {
        violations.push(
          `${version}: 声明必须先 apply ${dep},但它既不在 schema_migrations 也不在迁移目录 —— ` +
            `占号的那支分支尚未合并。先合并并 apply ${dep},或在本支分支放弃时改写声明为 none。`,
        );
      }
    }
  }
  return violations;
}

/**
 * 历史遗留同号对冻结名单(0102/0103/0130/0134/0135):已 apply 至生产且不可改写。
 * 只允许存量两个精确文件共存,不允许新增任何同号迁移。
 */
export const GRANDFATHERED_DUPLICATE_PREFIXES: ReadonlySet<string> = new Set([
  "0102",
  "0103",
  "0130",
  "0134",
  "0135",
]);

/**
 * 2026-08-26 双向同步前,两套已上线数据库各自占用了 0246/0247 的精确双文件组。
 * 只豁免这四个精确 version 组成的两组冲突;不豁免编号区间,也不允许第三支。
 */
export const FROZEN_APPLIED_FORK_DUPLICATES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "0246",
    new Set([
      "0246_chat_project_board_bind",
      "0246_ungate_cursor_opus_fable_picker",
    ]),
  ],
  [
    "0247",
    new Set([
      "0247_cursor_opus_48",
      "0247_open_cursor_grok_opus48",
    ]),
  ],
]);

export function isFrozenAppliedForkDuplicate(
  prefix: string,
  versions: readonly string[],
): boolean {
  const expected = FROZEN_APPLIED_FORK_DUPLICATES.get(prefix);
  if (expected === undefined || expected.size !== versions.length) return false;
  return versions.every((v) => expected.has(v));
}

export interface MigrationCatalogViolation {
  code:
    | "INVALID_NAME"
    | "UNFROZEN_LEGACY_4DIGIT"
    | "MISSING_FROZEN_LEGACY_4DIGIT"
    | "DUPLICATE_PREFIX";
  version?: string;
  prefix?: string;
  versions?: string[];
  message: string;
}

/**
 * 解析并校验 `scripts/migration-legacy-freeze.json` 内容(纯函数,fail-closed)。
 */
export function parseLegacyFreezeManifest(
  raw: unknown,
  source = "scripts/migration-legacy-freeze.json",
): ReadonlySet<string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${source}: invalid freeze manifest (expected JSON object)`);
  }
  const obj = raw as { schema?: unknown; versions?: unknown };
  if (obj.schema !== 1) {
    throw new Error(`${source}: unsupported schema ${JSON.stringify(obj.schema)} (expected 1)`);
  }
  if (!Array.isArray(obj.versions) || obj.versions.length === 0) {
    throw new Error(`${source}: versions must be a non-empty string array`);
  }
  const set = new Set<string>();
  for (const item of obj.versions) {
    if (typeof item !== "string" || !isLegacyMigrationVersion(item)) {
      throw new Error(`${source}: invalid legacy 4-digit version entry ${JSON.stringify(item)}`);
    }
    set.add(item);
  }
  return set;
}

/**
 * 商业迁移目录单一权威静态准入校验(由 CI `check-migration-order.ts` 与运行期
 * `migrate.ts` 共同调用,保证新库与升级库、CI 与 runner 对同一制品得出完全一致的结论):
 *   1. 文件名(去 `.sql`)必须严格匹配 `MIGRATION_VERSION_RE`(含 slug 首字符禁下划线);
 *   2. 开启 `enforceLegacyFreeze` 时,任何不在 `legacyFreezeVersions` 内的 4 位迁移
 *      一律硬拒绝(无论库里是否已 apply 过时间戳迁移);
 *   3. 14 位时间戳完整数字前缀全局唯一(同秒不同 slug 硬拒绝);4 位历史前缀除冻结清单/
 *      精确 fork 例外外一律禁止重号。
 */
function checkLegacyFreezeViolations(
  validVersions: ReadonlyArray<string>,
  opts: {
    legacyFreezeVersions?: ReadonlySet<string>;
    enforceLegacyFreeze: boolean;
    requireExactLegacyFreezeSet?: boolean;
  },
): MigrationCatalogViolation[] {
  if (!opts.enforceLegacyFreeze) return [];
  const freeze = opts.legacyFreezeVersions;
  if (!freeze || freeze.size === 0) {
    throw new Error("enforceLegacyFreeze=true requires a non-empty legacyFreezeVersions set");
  }
  const violations: MigrationCatalogViolation[] = [];
  const validSet = new Set(validVersions);
  for (const version of validVersions) {
    if (isLegacyMigrationVersion(version) && !freeze.has(version)) {
      violations.push({
        code: "UNFROZEN_LEGACY_4DIGIT",
        version,
        message: `${version}.sql: 商业历史 4 位号已冻结(见 scripts/migration-legacy-freeze.json),禁止新增 4 位迁移;请改用 14 位 UTC 时间戳(20YYYYMMDDHHMMSS_<slug>.sql)`,
      });
    }
  }
  if (opts.requireExactLegacyFreezeSet) {
    for (const frozenVersion of freeze) {
      if (!validSet.has(frozenVersion)) {
        violations.push({
          code: "MISSING_FROZEN_LEGACY_4DIGIT",
          version: frozenVersion,
          message: `${frozenVersion}.sql: 商业冻结历史迁移在目录中缺失(与 scripts/migration-legacy-freeze.json 双向集合不一致)`,
        });
      }
    }
  }
  return violations;
}

function isAllowedLegacyDuplicateGroup(
  prefix: string,
  group: ReadonlyArray<string>,
  opts: {
    legacyFreezeVersions?: ReadonlySet<string>;
    baselineVersions?: ReadonlySet<string>;
  },
): boolean {
  if (prefix.length !== 4) return false;
  if (isFrozenAppliedForkDuplicate(prefix, group)) return true;
  if (
    opts.legacyFreezeVersions &&
    group.every((v) => opts.legacyFreezeVersions!.has(v)) &&
    (GRANDFATHERED_DUPLICATE_PREFIXES.has(prefix) || group.length === 2)
  ) {
    return true;
  }
  return Boolean(
    !opts.legacyFreezeVersions &&
      opts.baselineVersions &&
      group.every((v) => opts.baselineVersions!.has(v)),
  );
}

function checkDuplicatePrefixViolations(
  validVersions: ReadonlyArray<string>,
  opts: {
    legacyFreezeVersions?: ReadonlySet<string>;
    baselineVersions?: ReadonlySet<string>;
  },
): MigrationCatalogViolation[] {
  const byPrefix = new Map<string, string[]>();
  for (const version of validVersions) {
    const prefix = extractMigrationPrefix(version);
    const list = byPrefix.get(prefix) ?? [];
    list.push(version);
    byPrefix.set(prefix, list);
  }
  const violations: MigrationCatalogViolation[] = [];
  for (const [prefix, group] of byPrefix) {
    if (group.length < 2 || isAllowedLegacyDuplicateGroup(prefix, group, opts)) continue;
    const sorted = [...group].sort();
    violations.push({
      code: "DUPLICATE_PREFIX",
      prefix,
      versions: sorted,
      message: `前缀 ${prefix} 被 ${sorted.join(" 与 ")} 同时占用;同前缀迁移禁止共存(请重新申领唯一 14 位 UTC 时间戳)`,
    });
  }
  return violations;
}

export function validateMigrationCatalog(
  versions: ReadonlyArray<string>,
  opts: {
    legacyFreezeVersions?: ReadonlySet<string>;
    enforceLegacyFreeze: boolean;
    /** 双向集合一致性校验(F4):除拒绝新增 4 位号外,也拒绝缺失冻结清单中的历史 4 位文件。 */
    requireExactLegacyFreezeSet?: boolean;
    baselineVersions?: ReadonlySet<string>;
  },
): MigrationCatalogViolation[] {
  const violations: MigrationCatalogViolation[] = [];
  const validVersions: string[] = [];

  for (const version of versions) {
    if (!MIGRATION_VERSION_RE.test(version)) {
      violations.push({
        code: "INVALID_NAME",
        version,
        message: `${version}.sql: 文件名不符合 NNNN_snake_case.sql 或 20YYYYMMDDHHMMSS_snake_case.sql(slug 首字符必须为小写字母或数字)`,
      });
      continue;
    }
    validVersions.push(version);
  }

  return [
    ...violations,
    ...checkLegacyFreezeViolations(validVersions, opts),
    ...checkDuplicatePrefixViolations(validVersions, opts),
  ];
}
