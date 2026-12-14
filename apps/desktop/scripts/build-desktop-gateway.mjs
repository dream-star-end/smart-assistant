#!/usr/bin/env node
/**
 * Bundle the embedded Clarvy Desktop Local Gateway into a standalone ESM entry:
 *   apps/desktop/dist/desktop-gateway/index.mjs
 *
 * - Bundles `packages/gateway`, `packages/storage`, `packages/protocol`,
 *   `packages/kernel`, `packages/plugin-sdk`, and `desktopGatewayProfile.mjs`.
 * - Replaces `better-sqlite3` with `sqlite-node-shim.mjs` (uses Node 22+ built-in
 *   `node:sqlite` in Electron 43, falling back to native `better-sqlite3` on Node 20).
 * - Replaces optional native-heavy packages not needed by local desktop gateway
 *   (`sharp`, `sqlite-vec`, `onnxruntime-node`, `canvas`) with lazy-error stubs.
 * - Zero `tsx` or monorepo runtime dependencies in the packaged output.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { builtinModules } from 'node:module'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '../..')
const OUT_DIR = path.join(DESKTOP_ROOT, 'dist', 'desktop-gateway')
const OUT_FILE = path.join(OUT_DIR, 'index.mjs')
const SQLITE_SHIM = path.join(HERE, 'sqlite-node-shim.mjs')

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m : `node:${m}`)),
  'node:sqlite',
  'sqlite',
])

const OPTIONAL_NATIVE_STUBS = {
  sharp: `
export default function sharpStub() {
  const err = new Error('sharp is not bundled in Clarvy desktop local gateway');
  err.code = 'DESKTOP_OPTIONAL_NATIVE_UNAVAILABLE';
  throw err;
}
`,
  'sqlite-vec': `
export function load() {
  const err = new Error('sqlite-vec is not bundled in Clarvy desktop local gateway');
  err.code = 'DESKTOP_OPTIONAL_NATIVE_UNAVAILABLE';
  throw err;
}
export function getLoadablePath() {
  const err = new Error('sqlite-vec is not bundled in Clarvy desktop local gateway');
  err.code = 'DESKTOP_OPTIONAL_NATIVE_UNAVAILABLE';
  throw err;
}
export default { load, getLoadablePath };
`,
  'onnxruntime-node': `
export const InferenceSession = {
  async create() {
    const err = new Error('onnxruntime-node is not bundled in Clarvy desktop local gateway');
    err.code = 'DESKTOP_OPTIONAL_NATIVE_UNAVAILABLE';
    throw err;
  },
};
export default { InferenceSession };
`,
  canvas: `
export function createCanvas() {
  const err = new Error('canvas is not bundled in Clarvy desktop local gateway');
  err.code = 'DESKTOP_OPTIONAL_NATIVE_UNAVAILABLE';
  throw err;
}
export default { createCanvas };
`,
  'node-pty': `
export function spawn() {
  const err = new Error('node-pty is not bundled in Clarvy desktop local gateway');
  err.code = 'DESKTOP_OPTIONAL_NATIVE_UNAVAILABLE';
  throw err;
}
export default { spawn };
`,
}

async function loadEsbuild() {
  const candidates = [
    path.join(REPO_ROOT, 'node_modules', 'esbuild', 'lib', 'main.js'),
    path.join(DESKTOP_ROOT, 'node_modules', 'esbuild', 'lib', 'main.js'),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href)
      return mod.default || mod
    }
  }
  const mod = await import('esbuild')
  return mod.default || mod
}

function desktopGatewayEntrySource() {
  const profilePath = JSON.stringify(path.join(DESKTOP_ROOT, 'src', 'host', 'desktopGatewayProfile.mjs'))
  const gatewayIndex = JSON.stringify(path.join(REPO_ROOT, 'packages', 'gateway', 'src', 'index.ts'))
  const storageIndex = JSON.stringify(path.join(REPO_ROOT, 'packages', 'storage', 'src', 'index.ts'))
  return `
import {
  DESKTOP_EXEC_ENV_ENGINES,
  buildDesktopGatewayConfig,
  resolveGatewayProfileDir,
  writeDesktopGatewayProfile,
} from ${profilePath}
import { createGateway } from ${gatewayIndex}
import { writeConfig } from ${storageIndex}

async function main() {
  const profileDir = resolveGatewayProfileDir({ env: process.env })
  const gatewayPort = Number(process.env.OPENCLAUDE_GATEWAY_PORT) || 18789
  const config = buildDesktopGatewayConfig({
    gatewayPort,
    claudeCodePath: process.env.OPENCLAUDE_CLAUDE_CODE_PATH || '',
    claudeCodeEntry: process.env.OPENCLAUDE_CLAUDE_CODE_ENTRY || '',
    claudeCodeRuntime: process.env.OPENCLAUDE_CLAUDE_CODE_RUNTIME || 'node',
    accessToken: process.env.OPENCLAUDE_GATEWAY_TOKEN || undefined,
  })
  writeDesktopGatewayProfile(profileDir, config)
  process.env.OPENCLAUDE_HOME = profileDir
  process.env.OPENCLAUDE_DESKTOP_EXEC_ENV = process.env.OPENCLAUDE_DESKTOP_EXEC_ENV || '1'
  process.env.OPENCLAUDE_ENGINES = process.env.OPENCLAUDE_ENGINES || DESKTOP_EXEC_ENV_ENGINES
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_TRUST_BRIDGE_IP')
  Reflect.deleteProperty(process.env, 'OC_CONTAINER_ID')
  Reflect.deleteProperty(process.env, 'OC_BRIDGE_NONCE')
  Reflect.deleteProperty(process.env, 'COMMERCIAL_ENABLED')

  if (typeof writeConfig === 'function') {
    await writeConfig(config)
  }
  const gw = await createGateway()
  await gw.start()

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      await gw.shutdown?.(false)
    } catch {
      /* ignore shutdown errors */
    }
    process.exit(0)
  }

  process.on('SIGTERM', () => { void shutdown() })
  process.on('SIGINT', () => { void shutdown() })
  if (process.parentPort && typeof process.parentPort.on === 'function') {
    process.parentPort.on('close', () => { void shutdown() })
  }
}

main().catch((err) => {
  console.error('[clarvy-desktop-gateway] fatal startup error:', err?.stack || err)
  process.exit(1)
})
`
}

export async function buildDesktopGateway({ outFile = OUT_FILE, minify = false } = {}) {
  const esbuild = await loadEsbuild()
  fs.mkdirSync(path.dirname(outFile), { recursive: true })

  const desktopPlugin = {
    name: 'clarvy-desktop-gateway',
    setup(build) {
      build.onResolve({ filter: /^better-sqlite3$/ }, () => ({
        path: SQLITE_SHIM,
      }))

      for (const pkgName of Object.keys(OPTIONAL_NATIVE_STUBS)) {
        const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        build.onResolve({ filter: new RegExp(`^${escaped}(?:$|/)`) }, () => ({
          path: pkgName,
          namespace: 'clarvy-native-stub',
        }))
      }

      build.onLoad({ filter: /.*/, namespace: 'clarvy-native-stub' }, (args) => ({
        contents: OPTIONAL_NATIVE_STUBS[args.path] || 'export default {};',
        loader: 'js',
      }))

      // Inline runtime createRequire('./driverContract.json') so the bundled
      // single-file desktop gateway has zero external relative JSON assets.
      build.onLoad({ filter: /remotePool[\\/]driverContract\.ts$/ }, (args) => {
        const src = fs.readFileSync(args.path, 'utf8')
        const jsonPath = path.join(path.dirname(args.path), 'driverContract.json')
        if (!fs.existsSync(jsonPath)) return null
        const jsonLiteral = fs.readFileSync(jsonPath, 'utf8')
        const patched = src.replace(
          /requireJson\(['"]\.\/driverContract\.json['"]\)/g,
          `(${jsonLiteral})`,
        )
        return {
          contents: patched,
          loader: 'ts',
          resolveDir: path.dirname(args.path),
        }
      })
    },
  }

  const banner = [
    "import { createRequire as __ocCreateRequire } from 'node:module';",
    "import { fileURLToPath as __ocFileURLToPath } from 'node:url';",
    "import { dirname as __ocDirname } from 'node:path';",
    'const require = __ocCreateRequire(import.meta.url);',
    'const __filename = __ocFileURLToPath(import.meta.url);',
    'const __dirname = __ocDirname(__filename);',
  ].join('\n')

  const result = await esbuild.build({
    stdin: {
      contents: desktopGatewayEntrySource(),
      resolveDir: REPO_ROOT,
      sourcefile: 'desktop-gateway-virtual-entry.mjs',
      loader: 'js',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: outFile,
    minify,
    sourcemap: false,
    metafile: true,
    nodePaths: [path.join(REPO_ROOT, 'node_modules')],
    external: [...NODE_BUILTINS],
    banner: { js: banner },
    plugins: [desktopPlugin],
    logLevel: 'warning',
  })

  const stat = fs.statSync(outFile)
  return {
    outFile,
    bytes: stat.size,
    inputs: Object.keys(result.metafile?.inputs || {}).length,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  buildDesktopGateway()
    .then(({ outFile, bytes, inputs }) => {
      const mb = (bytes / (1024 * 1024)).toFixed(2)
      console.log(`[build-desktop-gateway] built ${outFile} (${mb} MiB, ${inputs} modules)`)
    })
    .catch((err) => {
      console.error('[build-desktop-gateway] build failed:', err?.stack || err)
      process.exit(1)
    })
}
