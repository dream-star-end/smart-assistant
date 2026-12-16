#!/usr/bin/env node
/**
 * Bundle `@openclaude/client-core` pendingDecisions controller into a zero-dependency
 * pure ESM module loadable directly by native Node 20 and packaged Electron (no `tsx`).
 *
 * Output: `apps/desktop/src/vendor/pendingDecisionsCore.mjs` (packed under `apps/desktop/src` by electron-builder).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '../..')
const ENTRY = path.join(REPO_ROOT, 'packages', 'client-core', 'src', 'pendingDecisions', 'index.ts')
const OUT_FILE = path.join(DESKTOP_ROOT, 'src', 'vendor', 'pendingDecisionsCore.mjs')

const esbuildPath = path.join(REPO_ROOT, 'node_modules', 'esbuild', 'lib', 'main.js')
const esbuild = await import(pathToFileURL(esbuildPath).href)

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true })

await esbuild.build({
  entryPoints: [ENTRY],
  outfile: OUT_FILE,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: ['es2022'],
  mainFields: ['module', 'main'],
  banner: {
    js: '// AUTO-GENERATED from packages/client-core/src/pendingDecisions/index.ts via apps/desktop/scripts/build-client-core.mjs — do not edit by hand.',
  },
  logLevel: 'silent',
})

console.log(`[desktop-client-core] built ${path.relative(REPO_ROOT, OUT_FILE)}`)
