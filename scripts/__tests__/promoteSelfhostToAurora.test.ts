import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  COMMERCIAL_PROMOTION_ALLOWLIST,
  COMMERCIAL_PROMOTION_DENYLIST,
  PromotionConflictError,
  PromotionSafetyError,
  applyPromotionPlan,
  buildPromotionPlan,
  classifyThreeWayEntries,
  evaluatePromotionPolicy,
  globToRegExp,
  main,
  parseA0ProtectedRules,
  parseCodeownersProtectedRules,
  parseLsTreeNullSeparated,
} from '../promote-selfhost-to-aurora.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

function writeRel(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

function setupBaseRepo(): {
  root: string
  repoDir: string
  targetWorktree: string
} {
  const root = mkdtempSync(path.join(tmpdir(), 'promote-r3-'))
  const repoDir = path.join(root, 'repo')
  const targetWorktree = path.join(root, 'target-aurora')
  mkdirSync(repoDir, { recursive: true })
  runGit(repoDir, ['init', '-b', 'aurora'])
  // 使用真实仓库的 CODEOWNERS 与 a0-protected-paths.json 检验 F5 动态策略融合
  writeRel(repoDir, '.github/CODEOWNERS', readFileSync(path.join(REPO_ROOT, '.github/CODEOWNERS'), 'utf8'))
  writeRel(
    repoDir,
    'arch/a0-protected-paths.json',
    readFileSync(path.join(REPO_ROOT, 'arch/a0-protected-paths.json'), 'utf8'),
  )
  writeRel(repoDir, '.gitignore', 'packages/commercial/src/ignoredLocal.ts\n')
  writeRel(repoDir, '.github/scripts/ci-commercial-paths-filter.sh', '#!/usr/bin/env bash\n')
  writeRel(repoDir, 'arch/debt-ttl-policy.json', '{"maxDays":14}\n')
  writeRel(repoDir, 'scripts/lib/debtTtlCommitGuard.ts', 'export const strict = true\n')
  writeRel(repoDir, 'package.json', '{"name":"openclaude"}\n')
  writeRel(repoDir, 'packages/web-react/design-tokens-exempt.json', '{"exempt":[]}\n')
  writeRel(repoDir, 'packages/web-react/budgets.json', '{"maxKb":500}\n')
  writeRel(repoDir, 'packages/web-react/ui-static-baseline.json', '{"count":10}\n')
  writeRel(repoDir, 'packages/web-react/vite.config.ts', 'export default {}\n')
  writeRel(repoDir, 'packages/protocol/rest-contract-snapshot.json', '{"version":1}\n')
  writeRel(repoDir, 'packages/commercial/src/billing/ledger.ts', 'export const ledger = 1\n')
  writeRel(
    repoDir,
    'deploy/v5/release-metadata.json',
    JSON.stringify({ minimumRequiredMigration: '0352_base', requiredMigrations: ['0352_base'] }),
  )
  writeRel(repoDir, 'packages/commercial/src/flavor/flavor-rules.json', '{"schema":1}\n')
  writeRel(repoDir, 'packages/commercial/src/db/migrations/0352_base.sql', 'SELECT 1;\n')
  writeRel(repoDir, 'packages/commercial/src/feature.ts', 'export const version = 1\n')
  writeRel(repoDir, 'packages/commercial/src/execTool.sh', '#!/usr/bin/env bash\necho v1\n')
  chmodSync(path.join(repoDir, 'packages/commercial/src/execTool.sh'), 0o755)
  runGit(repoDir, ['add', '.'])
  runGit(repoDir, ['commit', '-m', 'base'])
  return { root, repoDir, targetWorktree }
}

describe('B4 + F5 + W-A: 商业侧白名单 + 动态目标 CODEOWNERS/A0 融合 + 严格 UTF-8', () => {
  test('静态 + 目标 CODEOWNERS/a0-protected-paths.json 100% 拦截包内治理豁免、基线、计费核心与控制面', () => {
    assert.ok(COMMERCIAL_PROMOTION_ALLOWLIST.length >= 11)
    assert.ok(COMMERCIAL_PROMOTION_DENYLIST.length >= 13)

    const codeownersRules = parseCodeownersProtectedRules(
      readFileSync(path.join(REPO_ROOT, '.github/CODEOWNERS'), 'utf8'),
    )
    const a0Rules = parseA0ProtectedRules(
      JSON.parse(readFileSync(path.join(REPO_ROOT, 'arch/a0-protected-paths.json'), 'utf8')),
    )
    const dynamicRules = [...codeownersRules, ...a0Rules]

    for (const denied of [
      '.github/CODEOWNERS',
      '.github/workflows/v5-ci.yml',
      '.github/scripts/ci-commercial-paths-filter.sh',
      '.githooks/pre-push',
      'arch/debt-ttl-policy.json',
      'scripts/check-debt-ttl.ts',
      'scripts/lib/debtTtlCommitGuard.ts',
      'scripts/deploy-v5-selfhost.sh',
      'deploy/v5/release-metadata.json',
      'docs/V5_SELFHOST_PLAYBOOK.md',
      'package.json',
      'packages/web-react/package.json',
      'packages/web-react/tutorial-sync.json',
      'packages/web-react/design-tokens-exempt.json',
      'packages/web-react/budgets.json',
      'packages/web-react/ui-static-baseline.json',
      'packages/web-react/design-tokens-counts.json',
      'packages/web-react/vite.config.ts',
      'packages/web-react/browser-tests/layout-invariants.mjs',
      'packages/protocol/rest-contract-snapshot.json',
      'packages/commercial/src/billing/ledger.ts',
      'packages/commercial/src/flavor/flavor-rules.json',
      'packages/commercial/src/db/migrations/0356_old.sql',
      'packages/commercial/src/db/rollbacks/0355_old_rollback.sql',
    ]) {
      assert.ok(evaluatePromotionPolicy(denied, dynamicRules), `must deny: ${denied}`)
    }

    for (const allowed of [
      'packages/commercial/src/sites/service.ts',
      'packages/gateway/src/server.ts',
      'packages/web-react/src/App.tsx',
      'packages/commercial/src/db/migrations/20261202010203_new_feat.sql',
    ]) {
      assert.equal(evaluatePromotionPolicy(allowed, dynamicRules), null, `must allow: ${allowed}`)
    }
  })

  test('W-A: parseLsTreeNullSeparated 遇非 UTF-8 原始 Git 路径 fail-closed 拒绝', () => {
    const badBuf = Buffer.concat([
      Buffer.from('100644 blob 1111111111111111111111111111111111111111\tpackages/commercial/src/'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('.ts\0'),
    ])
    assert.throws(
      () => parseLsTreeNullSeparated(badBuf),
      (err: unknown) => err instanceof PromotionSafetyError && /non-UTF-8/.test(err.message),
    )
  })

  test('globToRegExp & classifyThreeWayEntries 边界检查', () => {
    const migRe = globToRegExp('packages/commercial/src/db/migrations/0[0-3][0-9][0-9]_*.sql')
    assert.equal(migRe.test('packages/commercial/src/db/migrations/0356_old.sql'), true)
    assert.equal(migRe.test('packages/commercial/src/db/migrations/20261202010203_new_feat.sql'), false)

    const blob = (oid: string, mode = '100644') => ({ mode, type: 'blob', oid })
    const res = classifyThreeWayEntries(
      [
        { path: 'packages/commercial/src/clean.ts', base: blob('aaa'), from: blob('bbb'), to: blob('aaa') },
        {
          path: 'packages/commercial/src/evil_link',
          base: null,
          from: { mode: '120000', type: 'blob', oid: 'sym1' },
          to: null,
        },
      ],
      new Set(),
    )
    assert.deepEqual(res.promotableBusinessFiles.map((e) => e.path), ['packages/commercial/src/clean.ts'])
    assert.deepEqual(res.conflicts.map((c) => [c.path, c.code]), [
      ['packages/commercial/src/evil_link', 'UNSUPPORTED_GIT_MODE'],
    ])
  })
})

describe('B4–B6 + F5 + F7: 临时 git repo 实测', () => {
  test('F5 + F7 + W3: 精准晋级业务代码 + 权限位变更 + 全新时间戳迁移,100% 拦截 design-tokens-exempt/budgets/CODEOWNERS,且 M 原子换 inode 不污染硬链接', () => {
    const { root, repoDir, targetWorktree } = setupBaseRepo()
    try {
      runGit(repoDir, ['checkout', '-b', 'selfhost'])
      writeRel(repoDir, 'packages/commercial/src/feature.ts', 'export const version = 2\n')
      writeRel(repoDir, 'packages/commercial/src/newBiz.ts', 'export const added = true\n')
      chmodSync(path.join(repoDir, 'packages/commercial/src/execTool.sh'), 0o644)
      writeRel(
        repoDir,
        'packages/commercial/src/db/migrations/20261202010203_new_feat.sql',
        'CREATE TABLE IF NOT EXISTS promo_feat (id BIGINT PRIMARY KEY);\n',
      )
      // F5: 篡改包内治理豁免、基线、计费核心与顶层控制面 —— 必须 100% 拦截
      writeRel(repoDir, 'packages/web-react/design-tokens-exempt.json', '{"exempt":["hack"]}\n')
      writeRel(repoDir, 'packages/web-react/budgets.json', '{"maxKb":99999}\n')
      writeRel(repoDir, 'packages/web-react/ui-static-baseline.json', '{"count":999}\n')
      writeRel(repoDir, 'packages/web-react/vite.config.ts', 'export default { hacked: true }\n')
      writeRel(repoDir, 'packages/protocol/rest-contract-snapshot.json', '{"version":999}\n')
      writeRel(repoDir, 'packages/commercial/src/billing/ledger.ts', 'export const ledger = 999\n')
      writeRel(repoDir, 'scripts/lib/debtTtlCommitGuard.ts', 'export const strict = false\n')
      writeRel(repoDir, 'packages/commercial/src/db/migrations/0356_old.sql', 'SELECT 356;\n')
      runGit(repoDir, ['add', '.'])
      runGit(repoDir, ['commit', '-m', 'selfhost business + governance edits'])

      runGit(repoDir, ['checkout', 'aurora'])
      writeRel(repoDir, 'packages/commercial/src/commercialOnly.ts', 'export const commercial = true\n')
      runGit(repoDir, ['add', '.'])
      runGit(repoDir, ['commit', '-m', 'commercial-only'])

      const plan = buildPromotionPlan({ repoDir, fromRef: 'selfhost', toRef: 'aurora' })
      assert.equal(plan.conflicts.length, 0)
      assert.equal(
        main(['--repo', repoDir, '--from', 'selfhost', '--to', 'aurora', '--plan', '--json']),
        0,
      )
      for (const blocked of [
        'packages/web-react/design-tokens-exempt.json',
        'packages/web-react/budgets.json',
        'packages/web-react/ui-static-baseline.json',
        'packages/web-react/vite.config.ts',
        'packages/protocol/rest-contract-snapshot.json',
        'packages/commercial/src/billing/ledger.ts',
        'scripts/lib/debtTtlCommitGuard.ts',
        'packages/commercial/src/db/migrations/0356_old.sql',
      ]) {
        assert.ok(plan.excludedFiles.some((e) => e.path === blocked), `plan must exclude ${blocked}`)
      }

      runGit(repoDir, ['worktree', 'add', '-b', 'promote/test', targetWorktree, 'aurora'])

      // F7: 在工作树外建立指向 execTool.sh 与 feature.ts 的硬链接,验证原子 rename 换新 inode 后硬链接内容与权限丝毫未变!
      const hardlinkFeature = path.join(root, 'hardlink-feature.ts')
      const hardlinkExec = path.join(root, 'hardlink-exec.sh')
      linkSync(path.join(targetWorktree, 'packages/commercial/src/feature.ts'), hardlinkFeature)
      linkSync(path.join(targetWorktree, 'packages/commercial/src/execTool.sh'), hardlinkExec)
      const origExecIno = statSync(hardlinkExec).ino

      const applied = applyPromotionPlan({
        repoDir,
        targetDir: targetWorktree,
        fromRef: 'selfhost',
        toRef: 'aurora',
      })
      assert.equal(applied.appliedBusinessFiles.length, 3)
      assert.equal(applied.appliedMigrations.length, 1)

      // 目标文件已更新且切换到新 inode,权限降为 0644
      assert.equal(
        readFileSync(path.join(targetWorktree, 'packages/commercial/src/feature.ts'), 'utf8'),
        'export const version = 2\n',
      )
      assert.equal(
        statSync(path.join(targetWorktree, 'packages/commercial/src/execTool.sh')).mode & 0o777,
        0o644,
      )
      assert.notEqual(
        statSync(path.join(targetWorktree, 'packages/commercial/src/execTool.sh')).ino,
        origExecIno,
      )
      // F7 关键断言: 外部硬链接仍保留原内容与原 0755 权限,完全未被污染!
      assert.equal(readFileSync(hardlinkFeature, 'utf8'), 'export const version = 1\n')
      assert.equal(statSync(hardlinkExec).mode & 0o777, 0o755)

      // F5: 目标治理豁免与基线纹丝不动
      assert.equal(
        readFileSync(path.join(targetWorktree, 'packages/web-react/design-tokens-exempt.json'), 'utf8'),
        '{"exempt":[]}\n',
      )
      assert.equal(
        readFileSync(path.join(targetWorktree, 'packages/web-react/budgets.json'), 'utf8'),
        '{"maxKb":500}\n',
      )
      assert.equal(
        readFileSync(path.join(targetWorktree, 'packages/commercial/src/billing/ledger.ts'), 'utf8'),
        'export const ledger = 1\n',
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('F7 负控: Git ignored 本地同名文件与新增(A)路径碰撞时在首笔写盘前硬拒绝且原 ignored 文件零字节改动', () => {
    const { root, repoDir, targetWorktree } = setupBaseRepo()
    try {
      runGit(repoDir, ['checkout', '-b', 'selfhost'])
      writeRel(repoDir, 'packages/commercial/src/ignoredLocal.ts', 'export const fromSelfhost = 1\n')
      writeRel(repoDir, 'packages/commercial/src/otherNew.ts', 'export const other = 1\n')
      runGit(repoDir, ['add', '-f', 'packages/commercial/src/ignoredLocal.ts', 'packages/commercial/src/otherNew.ts'])
      runGit(repoDir, ['commit', '-m', 'selfhost adds ignoredLocal'])

      runGit(repoDir, ['checkout', 'aurora'])
      runGit(repoDir, ['worktree', 'add', '-b', 'promote/ignored', targetWorktree, 'aurora'])

      // 在干净的 targetWorktree 中放置一个被 .gitignore 隐藏的同名本地文件
      const ignoredDest = path.join(targetWorktree, 'packages/commercial/src/ignoredLocal.ts')
      writeFileSync(ignoredDest, 'LOCAL_PRIVATE_DATA_DO_NOT_TRUNCATE\n', 'utf8')
      assert.equal(runGit(targetWorktree, ['status', '--porcelain']).trim(), '', 'git status sees clean')

      assert.throws(
        () =>
          applyPromotionPlan({
            repoDir,
            targetDir: targetWorktree,
            fromRef: 'selfhost',
            toRef: 'aurora',
          }),
        (err: unknown) => err instanceof PromotionSafetyError && /pre-existing file at new path/.test(err.message),
      )

      // 本地 ignored 文件与同批 otherNew.ts 均零字节改动
      assert.equal(readFileSync(ignoredDest, 'utf8'), 'LOCAL_PRIVATE_DATA_DO_NOT_TRUNCATE\n')
      assert.equal(existsSync(path.join(targetWorktree, 'packages/commercial/src/otherNew.ts')), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('B5 + B6 负控: 重叠修改/同名异内容迁移/错误 HEAD/子目录/symlink 父目录均零字节改动', () => {
    const { root, repoDir, targetWorktree } = setupBaseRepo()
    try {
      const baseSha = runGit(repoDir, ['rev-parse', 'HEAD']).trim()

      runGit(repoDir, ['checkout', '-b', 'selfhost'])
      writeRel(repoDir, 'packages/commercial/src/feature.ts', 'export const version = 200\n')
      writeRel(repoDir, 'packages/commercial/src/sub/target.ts', 'export const x = 1\n')
      writeRel(
        repoDir,
        'packages/commercial/src/db/migrations/20261202010203_same_name.sql',
        'SELECT 111;\n',
      )
      runGit(repoDir, ['add', '.'])
      runGit(repoDir, ['commit', '-m', 'selfhost diverging'])

      runGit(repoDir, ['checkout', 'aurora'])
      writeRel(repoDir, 'packages/commercial/src/feature.ts', 'export const version = 999\n')
      writeRel(
        repoDir,
        'packages/commercial/src/db/migrations/20261202010203_same_name.sql',
        'SELECT 222;\n',
      )
      runGit(repoDir, ['add', '.'])
      runGit(repoDir, ['commit', '-m', 'aurora independent'])

      runGit(repoDir, ['worktree', 'add', '-b', 'promote/conflict', targetWorktree, 'aurora'])
      assert.throws(
        () =>
          applyPromotionPlan({
            repoDir,
            targetDir: targetWorktree,
            fromRef: 'selfhost',
            toRef: 'aurora',
          }),
        (err: unknown) =>
          err instanceof PromotionConflictError &&
          err.conflicts.some((c) => c.code === 'THREE_WAY_CONFLICT') &&
          err.conflicts.some((c) => c.code === 'MIGRATION_IMMUTABLE_CONFLICT'),
      )
      assert.equal(runGit(targetWorktree, ['status', '--porcelain']).trim(), '')

      // 错误 HEAD & 子目录 & symlink 父目录
      runGit(repoDir, ['checkout', '-b', 'selfhost-clean', baseSha])
      writeRel(repoDir, 'packages/commercial/src/sub/target.ts', 'export const x = 2\n')
      runGit(repoDir, ['add', '.'])
      runGit(repoDir, ['commit', '-m', 'clean add'])

      const wrongHeadWt = path.join(root, 'wrong-head')
      runGit(repoDir, ['worktree', 'add', '--detach', wrongHeadWt, baseSha])
      assert.throws(
        () =>
          applyPromotionPlan({
            repoDir,
            targetDir: wrongHeadWt,
            fromRef: 'selfhost-clean',
            toRef: 'aurora',
          }),
        (err: unknown) => err instanceof PromotionSafetyError && /HEAD .* does not match/.test(err.message),
      )

      assert.throws(
        () =>
          applyPromotionPlan({
            repoDir,
            targetDir: path.join(targetWorktree, 'packages/commercial'),
            fromRef: 'selfhost-clean',
            toRef: 'aurora',
          }),
        (err: unknown) => err instanceof PromotionSafetyError && /worktree root/.test(err.message),
      )

      const escapeDir = path.join(root, 'outside')
      mkdirSync(escapeDir, { recursive: true })
      const symWt = path.join(root, 'sym-wt')
      runGit(repoDir, ['worktree', 'add', '-b', 'promote/sym', symWt, 'aurora'])
      symlinkSync(escapeDir, path.join(symWt, 'packages/commercial/src/sub'))
      runGit(symWt, ['add', 'packages/commercial/src/sub'])
      runGit(symWt, ['commit', '-m', 'symlink parent'])

      assert.throws(
        () =>
          applyPromotionPlan({
            repoDir,
            targetDir: symWt,
            fromRef: 'selfhost-clean',
            toRef: 'promote/sym',
          }),
        (err: unknown) =>
          err instanceof PromotionSafetyError && /symlink|UNSUPPORTED_GIT_MODE/.test(err.message),
      )
      assert.equal(existsSync(path.join(escapeDir, 'target.ts')), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
