/**
 * check-migration-order.ts 的纯规则单测。
 *
 * 跑法: npx tsx --test scripts/__tests__/migrationOrderGate.test.ts
 *
 * 覆盖四件事:存量重号/缺口不被追溯(否则新门一上线就把无关分支变红)、新迁移的重号与
 * 未声明缺口必须红、新迁移不得占用历史编号(否则用编号就能绕过前三条)、
 * requiredMigrations 登记漂移必须红。
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readDeployV5SourceSync } from "../lib/deployV5Source.js";

import {
  type Baseline,
  LEGACY_FREEZE_FILE,
  type MigrationFile,
  checkBaselineInsertion,
  checkDuplicateNumbers,
  checkLegacyFreeze,
  checkOrderDeclarations,
  checkRequiredMigrations,
  listMigrationFiles,
  loadBaseline,
  loadLegacyFreeze,
} from "../check-migration-order.js";

import {
  MIGRATION_VERSION_RE,
  extractMigrationPrefix,
  validateMigrationCatalog,
} from "../../packages/commercial/src/db/migrationOrder.js";

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function mf(version: string): MigrationFile {
  return { version, number: extractMigrationPrefix(version), file: `${version}.sql` };
}

/** 测试用基线:0130 那对是存量重号,0170/0173 是存量缺口,最高号 0219。 */
function baselineOf(...versions: string[]): Baseline {
  return {
    versions: new Set(versions),
    maxNumber: extractMigrationPrefix(versions.sort().at(-1)!),
  };
}

const LEGACY = baselineOf(
  "0130_connectors",
  "0130_skill_usage",
  "0170_a",
  "0173_b",
  "0219_x",
);

/** 空基线:一切都是新迁移。用在只关心「新迁移」行为的用例里。 */
const FRESH: Baseline = { versions: new Set(["0219_x"]), maxNumber: "0219" };

const NO_SQL = () => "SELECT 1;\n";

describe("listMigrationFiles", () => {
  test("非 .sql 忽略;文件名不合规 → R1", () => {
    const dir = mkdtempSync(join(tmpdir(), "migorder-"));
    writeFileSync(join(dir, "0220_ok.sql"), NO_SQL());
    writeFileSync(join(dir, "README.md"), "x");
    writeFileSync(join(dir, "220_bad.sql"), NO_SQL());
    const { files, problems } = listMigrationFiles(dir);
    assert.deepEqual(
      files.map((f) => f.version),
      ["0220_ok"],
    );
    assert.equal(problems.length, 1);
    assert.equal(problems[0]!.rule, "R1");
  });
});

describe("checkDuplicateNumbers", () => {
  test("整组都是基线存量的重号不追溯", () => {
    assert.deepEqual(
      checkDuplicateNumbers([mf("0130_connectors"), mf("0130_skill_usage")], LEGACY),
      [],
    );
  });

  test("只豁免已上线双分支的精确 0246/0247 fork 组", () => {
    assert.deepEqual(
      checkDuplicateNumbers(
        [mf("0246_chat_project_board_bind"), mf("0246_ungate_cursor_opus_fable_picker")],
        LEGACY,
      ),
      [],
    );
    assert.deepEqual(
      checkDuplicateNumbers(
        [mf("0247_cursor_opus_48"), mf("0247_open_cursor_grok_opus48")],
        LEGACY,
      ),
      [],
    );
  });

  test("fork 组出现第三支仍然 R2", () => {
    const p = checkDuplicateNumbers(
      [
        mf("0247_cursor_opus_48"),
        mf("0247_open_cursor_grok_opus48"),
        mf("0247_third"),
      ],
      LEGACY,
    );
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R2");
  });

  test("新迁移之间重号 → R2", () => {
    const p = checkDuplicateNumbers([mf("0221_a"), mf("0221_b")], LEGACY);
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R2");
    assert.match(p[0]!.message, /0221_a 与 0221_b/);
  });

  test("新迁移撞上历史编号 → R2(组里只要有一支是新的就报)", () => {
    const p = checkDuplicateNumbers(
      [mf("0130_connectors"), mf("0130_skill_usage"), mf("0130_sneaked_in")],
      LEGACY,
    );
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R2");
    assert.match(p[0]!.message, /0130_sneaked_in/);
  });
});

describe("checkBaselineInsertion", () => {
  test("基线内的文件不报", () => {
    assert.deepEqual(checkBaselineInsertion([mf("0170_a"), mf("0219_x")], LEGACY), []);
  });

  test("新迁移高于基线最高号 → 通过", () => {
    assert.deepEqual(checkBaselineInsertion([mf("0220_new")], LEGACY), []);
  });

  test("新迁移填历史空洞 → R8(R2/R3 都看不见这一类)", () => {
    const files = [mf("0170_a"), mf("0171_filler"), mf("0173_b")];
    assert.deepEqual(checkDuplicateNumbers(files, LEGACY), []);
    const p = checkBaselineInsertion(files, LEGACY);
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R8");
    assert.match(p[0]!.message, /0171_filler/);
  });

  test("新迁移取基线最高号以下的号 → R8(这正是编号阈值豁免留下的绕过口)", () => {
    const p = checkBaselineInsertion([mf("0219_second_taker")], LEGACY);
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R8");
  });
});

describe("checkOrderDeclarations", () => {
  test("连号 → 无需声明", () => {
    assert.deepEqual(checkOrderDeclarations([mf("0219_x"), mf("0220_y")], NO_SQL, LEGACY), []);
  });

  test("缺口且未声明 → R3", () => {
    const p = checkOrderDeclarations([mf("0219_x"), mf("0221_y")], NO_SQL, LEGACY);
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R3");
    assert.match(p[0]!.message, /order-dependency/);
  });

  test("缺口但已声明 → 通过", () => {
    const p = checkOrderDeclarations(
      [mf("0219_x"), mf("0221_y")],
      (f) => (f === "0221_y.sql" ? "-- order-dependency: 0220_other\nSELECT 1;\n" : NO_SQL()),
      LEGACY,
    );
    assert.deepEqual(p, []);
  });

  test("缺口声明 none 也算显式表态 → 通过", () => {
    const p = checkOrderDeclarations(
      [mf("0219_x"), mf("0221_y")],
      (f) =>
        f === "0221_y.sql" ? "-- order-dependency: none (0220 已放弃)\nSELECT 1;\n" : NO_SQL(),
      LEGACY,
    );
    assert.deepEqual(p, []);
  });

  test("基线里的历史缺口不追溯", () => {
    assert.deepEqual(checkOrderDeclarations([mf("0170_a"), mf("0173_b")], NO_SQL, LEGACY), []);
  });

  test("重号不额外报 R3(由 R2 单独负责,免得一个错出两种说法)", () => {
    assert.deepEqual(checkOrderDeclarations([mf("0221_a"), mf("0221_b")], NO_SQL, LEGACY), []);
  });

  test("声明语法错 → R4", () => {
    const p = checkOrderDeclarations(
      [mf("0220_x")],
      () => "-- order-dependency: 220!\nSELECT 1;\n",
      FRESH,
    );
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R4");
  });

  test("依赖编号大于自身 → R4(不能等到部署期才被 migrate.ts 拒)", () => {
    const p = checkOrderDeclarations(
      [mf("0220_x")],
      () => "-- order-dependency: 9999_future\nSELECT 1;\n",
      FRESH,
    );
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R4");
    assert.match(p[0]!.message, /9999_future/);
  });

  test("依赖等于自身 → R4", () => {
    const p = checkOrderDeclarations(
      [mf("0220_x")],
      () => "-- order-dependency: 0220_x\nS;\n",
      FRESH,
    );
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R4");
  });

  test("基线存量的坏声明也要报 R4 —— 写坏的依赖不会因为年代久远就能被满足", () => {
    const p = checkOrderDeclarations(
      [mf("0170_a")],
      () => "-- order-dependency: 9999_future\nS;\n",
      LEGACY,
    );
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R4");
  });

  test("依赖尚未合并(不在目录里)不算违规 —— 那正是这条声明存在的理由", () => {
    const p = checkOrderDeclarations(
      [mf("0219_x"), mf("0221_y")],
      (f) => (f === "0221_y.sql" ? "-- order-dependency: 0220_elsewhere\nS;\n" : NO_SQL()),
      LEGACY,
    );
    assert.deepEqual(p, []);
  });
});

/**
 * 真实仓库状态断言 —— 这一条才是 CI 里的实际门。
 *
 * `npm run lint:migration-order` 目前没挂进 lint job:改 `.github/workflows/*` 需要
 * `workflow` scope,当前 token 没有。把同一套规则对真实仓库跑一遍放在这里,由已经在
 * CI 里的 `test:v5:ops` 执行,强制力等价(报错落在 v5-ops job 而不是 lint job)。
 * 后续拿到 workflow scope,可以把 npm 脚本直接加进 lint job 与 `check:v5`(两处必须
 * 同时加,否则 check:ci-parity 红),这条断言可以保留作为快速回归。
 */
describe("真实仓库状态", () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const migrationsDir = join(repoRoot, "packages/commercial/src/db/migrations");
  const metadataPath = join(repoRoot, "deploy/v5/release-metadata.json");
  const baselinePath = join(repoRoot, "scripts/migration-order-baseline.json");

  test("迁移编号 / order-dependency 声明 / requiredMigrations 登记全部合规", () => {
    const { files, problems } = listMigrationFiles(migrationsDir);
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as {
      minimumRequiredMigration: string;
      requiredMigrations: string[];
    };
    const baseline = loadBaseline(baselinePath);
    const legacyFreeze = loadLegacyFreeze(LEGACY_FREEZE_FILE);
    const all = [
      ...problems,
      ...checkDuplicateNumbers(files, baseline),
      ...checkLegacyFreeze(files, legacyFreeze),
      ...checkOrderDeclarations(
        files,
        (f) => readFileSync(join(migrationsDir, f), "utf8"),
        baseline,
      ),
      ...checkBaselineInsertion(files, baseline),
      ...checkRequiredMigrations(files, metadata),
    ];
    assert.deepEqual(
      all.map((p) => `[${p.rule}] ${p.message}`),
      [],
      "本仓迁移违反编号/声明/登记规则;细节见 npm run lint:migration-order",
    );
    assert.ok(files.length > 200, "迁移目录看起来没扫到(路径漂了?)");
  });

  test("B3: 商业 4 位历史冻结清单与磁盘 4 位文件严格一致,新增 0353_audit_fixture 必被 R9 拦截", () => {
    const legacyFreeze = loadLegacyFreeze(LEGACY_FREEZE_FILE);
    const { files } = listMigrationFiles(migrationsDir);
    const onDiskLegacy = files.filter((f) => f.number.length === 4).map((f) => f.version).sort();
    assert.deepEqual(onDiskLegacy, [...legacyFreeze].sort());

    const with0353 = [...files, mf("0353_audit_fixture")];
    const frozenViolations = checkLegacyFreeze(with0353, legacyFreeze);
    assert.equal(frozenViolations.length, 1);
    assert.equal(frozenViolations[0]!.rule, "R9");
    assert.match(frozenViolations[0]!.message, /0353_audit_fixture/);
  });

  test("W1: migrationOrder.ts / migrate.ts / deploy-v5.sh 三层正则对正反例 100% 同构", () => {
    const deployScript = readDeployV5SourceSync(repoRoot);
    const deployRegexMatches = [
      ...deployScript.matchAll(/\^\(\[0-9\]\{4\}\|20\[0-9\]\{12\}\)_\[a-z0-9\]\[a-z0-9_\]\*\$/g),
    ];
    assert.equal(
      deployRegexMatches.length,
      7,
      "deploy-v5.sh 全部 7 处迁移 ID 校验必须使用统一严格正则",
    );
    const deployRe = new RegExp(deployRegexMatches[0]![0]);

    const cases: Array<[string, boolean]> = [
      ["0001_init_users_auth", true],
      ["0352_commercial_sites_overhaul_p0_p2", true],
      ["20261202010203_new_feat", true],
      ["20261202010203_0_numeric_slug", true],
      ["20261202010203__leading_underscore", false],
      ["0353__leading_underscore", false],
      ["2026120201020_thirteen_digits", false],
      ["19991231235959_old_century", false],
      ["20261202010203_Upper", false],
      ["20261202010203_bad-dash", false],
      ["352_three_digits", false],
    ];
    for (const [candidate, expected] of cases) {
      assert.equal(MIGRATION_VERSION_RE.test(candidate), expected, `migrationOrder.ts: ${candidate}`);
      assert.equal(deployRe.test(candidate), expected, `deploy-v5.sh: ${candidate}`);
      const catalogViolations = validateMigrationCatalog([candidate], {
        enforceLegacyFreeze: false,
      });
      assert.equal(catalogViolations.length === 0, expected, `migrate.ts catalog: ${candidate}`);
    }
  });

  test("基线快照仍与磁盘对得上 —— 名单里的文件不能凭空消失", () => {
    const baseline = loadBaseline(baselinePath);
    const { files } = listMigrationFiles(migrationsDir);
    const onDisk = new Set(files.map((f) => f.version));
    const missing = [...baseline.versions].filter((v) => !onDisk.has(v));
    assert.deepEqual(
      missing,
      [],
      "基线登记的迁移在磁盘上不存在:要么迁移被改名/删除,要么有人在改基线快照",
    );
  });
});

describe("checkRequiredMigrations", () => {
  const files = [mf("0122_old"), mf("0123_base"), mf("0124_next")];

  test("登记完整且有序 → 通过;低于 minimum 的不要求登记", () => {
    const p = checkRequiredMigrations(files, {
      minimumRequiredMigration: "0123_base",
      requiredMigrations: ["0123_base", "0124_next"],
    });
    assert.deepEqual(p, []);
  });

  test("漏登记 → R5", () => {
    const p = checkRequiredMigrations(files, {
      minimumRequiredMigration: "0123_base",
      requiredMigrations: ["0123_base"],
    });
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R5");
    assert.match(p[0]!.message, /0124_next/);
  });

  test("登记了磁盘上不存在的迁移 → R6", () => {
    const p = checkRequiredMigrations(files, {
      minimumRequiredMigration: "0123_base",
      requiredMigrations: ["0123_base", "0124_next", "0125_ghost"],
    });
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R6");
    assert.match(p[0]!.message, /0125_ghost/);
  });

  test("乱序 → R7", () => {
    const p = checkRequiredMigrations(files, {
      minimumRequiredMigration: "0123_base",
      requiredMigrations: ["0124_next", "0123_base"],
    });
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R7");
  });
});

describe("14 位 UTC 时间戳迁移规则", () => {
  test("listMigrationFiles 接受合法 14 位时间戳并拒绝 13 位/非 20 开头", () => {
    const dir = mkdtempSync(join(tmpdir(), "migorder-ts-"));
    writeFileSync(join(dir, "0356_legacy.sql"), NO_SQL());
    writeFileSync(join(dir, "20261202010203_valid_ts.sql"), NO_SQL());
    writeFileSync(join(dir, "2026120201020_bad13.sql"), NO_SQL());
    writeFileSync(join(dir, "19991231235959_bad19.sql"), NO_SQL());
    const { files, problems } = listMigrationFiles(dir);
    assert.deepEqual(
      files.map((f) => [f.version, f.number]),
      [
        ["0356_legacy", "0356"],
        ["20261202010203_valid_ts", "20261202010203"],
      ],
    );
    assert.equal(problems.length, 2);
    assert.equal(problems[0]!.rule, "R1");
    assert.equal(problems[1]!.rule, "R1");
  });

  test("R2 拦截同秒 14 位时间戳重号", () => {
    const p = checkDuplicateNumbers(
      [mf("20261202010203_branch_a"), mf("20261202010203_branch_b")],
      LEGACY,
    );
    assert.equal(p.length, 1);
    assert.equal(p[0]!.rule, "R2");
    assert.match(p[0]!.message, /20261202010203/);
  });

  test("R3 跳过 14 位时间戳缺口校验,但 R4 仍校验声明依赖的存在性与偏序", () => {
    // 0219 -> 20261202010203 -> 20261202050000 均有天然缺口,无需 order-dependency
    assert.deepEqual(
      checkOrderDeclarations(
        [mf("0219_x"), mf("20261202010203_a"), mf("20261202050000_b")],
        NO_SQL,
        LEGACY,
      ),
      [],
    );
    // 声明存在的依赖 → 通过
    assert.deepEqual(
      checkOrderDeclarations(
        [mf("0219_x"), mf("20261202010203_a"), mf("20261202050000_b")],
        (f) =>
          f === "20261202050000_b.sql"
            ? "-- order-dependency: 20261202010203_a\nSELECT 1;\n"
            : NO_SQL(),
        LEGACY,
      ),
      [],
    );
    // 时间戳迁移声明了目录中不存在的依赖 → R4
    const missing = checkOrderDeclarations(
      [mf("0219_x"), mf("20261202050000_b")],
      (f) =>
        f === "20261202050000_b.sql"
          ? "-- order-dependency: 20261202010203_missing\nSELECT 1;\n"
          : NO_SQL(),
      LEGACY,
    );
    assert.equal(missing.length, 1);
    assert.equal(missing[0]!.rule, "R4");
    assert.match(missing[0]!.message, /20261202010203_missing/);
  });

  test("R5/R7/R8 完整兼容 14 位时间戳迁移排在 4 位历史号之后", () => {
    const files = [mf("0219_x"), mf("20261202010203_new_feat")];
    assert.deepEqual(checkBaselineInsertion(files, LEGACY), []);
    assert.deepEqual(
      checkRequiredMigrations(files, {
        minimumRequiredMigration: "0219_x",
        requiredMigrations: ["0219_x", "20261202010203_new_feat"],
      }),
      [],
    );
    const unregistered = checkRequiredMigrations(files, {
      minimumRequiredMigration: "0219_x",
      requiredMigrations: ["0219_x"],
    });
    assert.equal(unregistered.length, 1);
    assert.equal(unregistered[0]!.rule, "R5");
  });
});
