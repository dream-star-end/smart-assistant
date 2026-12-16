// V6.2 Track 5: unit tests for runtime/entrypoint.sh syntax, direct node/tsx execution,
// precompiled JS priority, corrupt JS fail-open, and lossless npx fallback.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const ENTRYPOINT_SH = path.join(
  REPO_ROOT,
  'packages/commercial/agent-sandbox/runtime/entrypoint.sh',
)

function runExecEntrypoint(ep: string, ocRoot: string, extraPath?: string): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: extraPath ? `${extraPath}:${process.env.PATH ?? '/usr/bin:/bin'}` : process.env.PATH,
  }
  return execFileSync(
    'bash',
    ['-c', 'source "$1" && exec_entrypoint "$2" "$3"', 'bash', ENTRYPOINT_SH, ep, ocRoot],
    { encoding: 'utf8', env, timeout: 15_000 },
  )
}

describe('entrypoint.sh direct exec without npx wrapper overhead', () => {
  test('passes bash -n syntax validation and preserves 3-tier selection + npx fallback invariants', async () => {
    execFileSync('bash', ['-n', ENTRYPOINT_SH], { encoding: 'utf8' })
    const sh = await readFile(ENTRYPOINT_SH, 'utf8')
    assert.match(sh, /REV="\$\{OC_PLATFORM_BUNDLE_REV:-\}"/)
    assert.match(sh, /\[\[ "\$REV" =~ \^\[0-9a-f\]\{12\}\$ \]\]/)
    assert.match(sh, /EP="\/run\/oc\/platform\/bundles\/\$REV\/entrypoint\/entrypoint\.ts"/)
    assert.match(sh, /EP=\/run\/oc\/platform\/current\/entrypoint\/entrypoint\.ts/)
    assert.match(sh, /\[ -f "\$EP" \] \|\| EP=\/usr\/local\/lib\/openclaude\/entrypoint\.ts/)
    assert.match(sh, /exec node "\$EP_JS"/)
    assert.match(sh, /exec node --import tsx "\$EP"/)
    assert.match(sh, /exec npx --no tsx "\$EP"/)
  })

  test('branch 1: prefers precompiled JS sibling via direct exec node without touching tsx or npx', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ep-direct-js-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const fakeBin = path.join(dir, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const poisonedNpx = path.join(fakeBin, 'npx')
    await writeFile(poisonedNpx, '#!/usr/bin/env bash\necho "UNEXPECTED_NPX" >&2\nexit 99\n')
    await chmod(poisonedNpx, 0o755)

    const epTs = path.join(dir, 'entrypoint.ts')
    const epJs = path.join(dir, 'entrypoint.js')
    await writeFile(epTs, 'const mode: string = "TS_BRANCH"; console.log(mode);\n')
    await writeFile(epJs, 'console.log("PRECOMPILED_JS_OK");\n')

    const out = runExecEntrypoint(epTs, REPO_ROOT, fakeBin)
    assert.equal(out.trim(), 'PRECOMPILED_JS_OK')
  })

  test('branch 1 fail-open: corrupt precompiled JS falls through safely to node --import tsx', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ep-corrupt-js-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const fakeBin = path.join(dir, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const poisonedNpx = path.join(fakeBin, 'npx')
    await writeFile(poisonedNpx, '#!/usr/bin/env bash\necho "UNEXPECTED_NPX" >&2\nexit 99\n')
    await chmod(poisonedNpx, 0o755)

    const epTs = path.join(dir, 'entrypoint.ts')
    const epJs = path.join(dir, 'entrypoint.js')
    await writeFile(epTs, 'const mode: string = "TSX_AFTER_CORRUPT_JS"; console.log(mode);\n')
    await writeFile(epJs, 'function broken( {\n')

    const out = runExecEntrypoint(epTs, REPO_ROOT, fakeBin)
    assert.equal(out.trim(), 'TSX_AFTER_CORRUPT_JS')
  })

  test('branch 2: without precompiled JS, runs TypeScript directly via node --import tsx (bypassing npx)', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ep-direct-tsx-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const fakeBin = path.join(dir, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const poisonedNpx = path.join(fakeBin, 'npx')
    await writeFile(poisonedNpx, '#!/usr/bin/env bash\necho "UNEXPECTED_NPX" >&2\nexit 99\n')
    await chmod(poisonedNpx, 0o755)

    const epTs = path.join(dir, 'entrypoint.ts')
    await writeFile(
      epTs,
      'interface Boot { tag: string }\nconst b: Boot = { tag: "DIRECT_NODE_IMPORT_TSX_OK" }\nconsole.log(b.tag)\n',
    )

    const out = runExecEntrypoint(epTs, REPO_ROOT, fakeBin)
    assert.equal(out.trim(), 'DIRECT_NODE_IMPORT_TSX_OK')
  })

  test('branch 3: old Node (<20.6) falls back to local node_modules/.bin/tsx directly without npx', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ep-bin-tsx-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const fakeBin = path.join(dir, 'bin')
    const fakeRoot = path.join(dir, 'oc-root')
    await mkdir(fakeBin, { recursive: true })
    await mkdir(path.join(fakeRoot, 'node_modules/tsx/dist'), { recursive: true })
    await mkdir(path.join(fakeRoot, 'node_modules/.bin'), { recursive: true })
    await writeFile(path.join(fakeRoot, 'node_modules/tsx/package.json'), '{"name":"tsx"}\n')
    await writeFile(path.join(fakeRoot, 'node_modules/tsx/dist/loader.mjs'), 'export {}\n')

    // Stub node reporting v18.19.0 so node_supports_import_flag returns false.
    const fakeNode = path.join(fakeBin, 'node')
    await writeFile(fakeNode, '#!/usr/bin/env bash\nif [ "${1:-}" = "-v" ]; then echo "v18.19.0"; exit 0; fi\nexit 1\n')
    await chmod(fakeNode, 0o755)

    const poisonedNpx = path.join(fakeBin, 'npx')
    await writeFile(poisonedNpx, '#!/usr/bin/env bash\necho "UNEXPECTED_NPX" >&2\nexit 99\n')
    await chmod(poisonedNpx, 0o755)

    const localTsx = path.join(fakeRoot, 'node_modules/.bin/tsx')
    await writeFile(localTsx, '#!/usr/bin/env bash\nprintf "LOCAL_BIN_TSX:%s\\n" "$1"\n')
    await chmod(localTsx, 0o755)

    const epTs = path.join(dir, 'entrypoint.ts')
    await writeFile(epTs, 'console.log("stub")\n')

    const out = runExecEntrypoint(epTs, fakeRoot, fakeBin)
    assert.equal(out.trim(), `LOCAL_BIN_TSX:${epTs}`)
  })

  test('branch 4: missing local tsx falls back losslessly to exec npx --no tsx "$EP"', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ep-fallback-npx-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const fakeBin = path.join(dir, 'bin')
    const emptyRoot = path.join(dir, 'empty-oc-root')
    await mkdir(fakeBin, { recursive: true })
    await mkdir(emptyRoot, { recursive: true })

    const stubNpx = path.join(fakeBin, 'npx')
    await writeFile(stubNpx, '#!/usr/bin/env bash\nprintf "NPX_FALLBACK:%s\\n" "$*"\n')
    await chmod(stubNpx, 0o755)

    const epTs = path.join(dir, 'entrypoint.ts')
    await writeFile(epTs, 'console.log("stub")\n')

    const out = runExecEntrypoint(epTs, emptyRoot, fakeBin)
    assert.equal(out.trim(), `NPX_FALLBACK:--no tsx ${epTs}`)
  })
})
