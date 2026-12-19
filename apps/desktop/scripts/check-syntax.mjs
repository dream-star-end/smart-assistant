#!/usr/bin/env node
/**
 * Recursively syntax-check all desktop source, script, and test fixture modules
 * (`src/**`, `scripts/**`, `test/fixtures/**`) via `node --check`.
 *
 * Replaces the brittle hardcoded `node --check ...` chain in `package.json` so
 * new modules (such as `src/pilot/**`, `src/host/**`, `src/tunnel/**`, `src/shell/**`)
 * are automatically covered on every desktop CI and local check run.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = path.resolve(HERE, '..')

const SCAN_ROOTS = [
  'src',
  'scripts',
  path.join('test', 'fixtures'),
]

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'release',
  '.git',
])

const SYNTAX_EXT_RE = /\.(?:mjs|cjs|js)$/

async function collectFiles(absDir, relBase, out) {
  let entries
  try {
    entries = await fs.readdir(absDir, { withFileTypes: true })
  } catch (err) {
    if (err && err.code === 'ENOENT') return
    throw err
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const absPath = path.join(absDir, entry.name)
    const relPath = path.posix.join(relBase, entry.name)
    if (entry.isDirectory()) {
      await collectFiles(absPath, relPath, out)
    } else if (entry.isFile() && SYNTAX_EXT_RE.test(entry.name)) {
      out.push({ absPath, relPath })
    }
  }
}

function checkFileSyntax(absPath) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--check', absPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const chunks = []
    child.stdout.on('data', (buf) => chunks.push(buf))
    child.stderr.on('data', (buf) => chunks.push(buf))
    child.on('error', (err) => {
      resolve({ ok: false, output: err?.stack || String(err) })
    })
    child.on('close', (code) => {
      resolve({
        ok: code === 0,
        output: Buffer.concat(chunks).toString('utf8').trim(),
      })
    })
  })
}

async function main() {
  const files = []
  for (const root of SCAN_ROOTS) {
    const absRoot = path.join(DESKTOP_ROOT, root)
    const relBase = root.split(path.sep).join('/')
    await collectFiles(absRoot, relBase, files)
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath))

  if (files.length === 0) {
    console.error('[check-syntax] no JavaScript modules found under', SCAN_ROOTS.join(', '))
    process.exit(1)
  }

  const concurrency = 8
  const failures = []
  let cursor = 0

  async function worker() {
    while (cursor < files.length) {
      const target = files[cursor]
      cursor += 1
      const res = await checkFileSyntax(target.absPath)
      if (!res.ok) {
        failures.push({ relPath: target.relPath, output: res.output })
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, files.length) }, () => worker()),
  )

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`[check-syntax] FAIL ${failure.relPath}`)
      if (failure.output) console.error(failure.output)
    }
    console.error(`[check-syntax] ${failures.length}/${files.length} files failed syntax check`)
    process.exit(1)
  }

  console.log(`[check-syntax] verified ${files.length} files (0 errors)`)
}

main().catch((err) => {
  console.error('[check-syntax] fatal error:', err?.stack || err)
  process.exit(1)
})
