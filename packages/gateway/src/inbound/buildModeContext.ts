import { buildProbeSettings } from '../gatewayRuntimeSettings.js'
import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, parse, resolve, sep } from 'node:path'
import type { BuildMode as Mode } from '@openclaude/protocol'

// All emitted tokens come from these lists. No glob, directory enumeration,
// project code execution or file contents (including package.json scripts).
const common = ['package.json', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'bun.lock',
  'tests/', 'test/', 'playwright.config.ts', 'vitest.config.ts']
const markers: Record<Mode, string[]> = {
  website: ['vite.config.ts', 'vite.config.js', 'next.config.js', 'next.config.mjs', 'next.config.ts',
    'astro.config.mjs', 'public/', 'web/', 'api/', 'server.js'],
  app: ['pubspec.yaml', 'app.json', 'app.config.ts', 'settings.gradle', 'settings.gradle.kts',
    'gradlew', 'hvigorw', 'build-profile.json5', 'Package.swift', 'Podfile', 'CMakeLists.txt',
    'android/', 'ios/', 'harmony/', 'src-tauri/', 'mobile/', 'desktop/'],
}
const bins = ['node', 'npm', 'pnpm', 'bun', 'python3']
const appBins = ['java', 'gradle', 'adb', 'sdkmanager', 'hdc', 'hvigorw', 'flutter', 'xcodebuild', 'cargo', 'dotnet']

// The input must be the server's *effective* cwd (including any ready repo),
// never a path parsed from the message. No fallback to the gateway's cwd.
function allowed(cwd: string, sessionId: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (!isAbsolute(cwd) || cwd !== resolve(cwd) || cwd === parse(cwd).root) return false
  const home = env.OPENCLAUDE_HOME || join(homedir(), '.openclaude')
  const repos = join(home, 'repos')
  if (cwd.startsWith(repos + sep)) {
    const [owner, version] = cwd.slice(repos.length + 1).split(sep)
    return !!sessionId && owner === sessionId && /^\d+$/.test(version ?? '')
  }
  const root = join(home, 'workspace')
  const base = cwd === root || cwd.startsWith(root + sep) ? root : env.OPENCLAUDE_DEFAULT_WORKSPACE?.trim()
  if (!base || !isAbsolute(base) || base === parse(base).root ||
    (cwd !== base && !cwd.startsWith(base + sep))) return false
  const [kind, owner] = cwd.slice(base.length + 1).split(sep)
  return kind !== 'sessions' || (!!sessionId && owner === sessionId)
}

async function has(root: string, name: string) {
  // A trailing slash would make lstat follow a directory symlink.
  const entry = await lstat(join(root, name.replace(/\/$/, ''))).catch(() => null)
  return name.endsWith('/') ? entry?.isDirectory() : entry?.isFile()
}

async function project(mode: Mode, env: NodeJS.ProcessEnv, cwd?: string, sessionId?: string): Promise<string> {
  if (!cwd || !allowed(cwd, sessionId, env) || await realpath(cwd).catch(() => null) !== cwd ||
    !(await lstat(cwd).catch(() => null))?.isDirectory()) return '项目未探测'
  const files = [...common, ...markers[mode]]
  const [found, preview] = await Promise.all([
    Promise.all(files.map(async f => await has(cwd, f) ? f : null)),
    Promise.all(['', 'dist', 'out', 'build', 'web'].map(async dir => {
      if (dir && !(await has(cwd, dir + '/'))) return null
      const name = dir ? dir + '/index.html' : 'index.html'
      return await has(cwd, name) ? name : null
    })),
  ])
  return [
    '当前工程标记：' + (found.filter(Boolean).join('、') || '未命中常用入口'),
    preview.some(Boolean) ? '网页预览候选：' + preview.filter(Boolean).join('、') : '',
  ].filter(Boolean).join('；')
}

async function tools(mode: Mode, env: NodeJS.ProcessEnv): Promise<string> {
  // Ignore relative, user-project and node_modules PATH entries. These are
  // presence hints, not authorization to execute or evidence of a working SDK.
  const path = new Set((env.PATH ?? '').split(delimiter))
  const dirs = ['/usr/local/bin', '/usr/bin', '/opt/homebrew/bin'].filter(dir => path.has(dir))
  const names = mode === 'app' ? [...bins, ...appBins] : bins
  const found = await Promise.all(names.map(async name => {
    for (const dir of dirs) {
      const file = join(dir, name)
      try {
        if (!(await stat(file)).isFile()) continue
        await access(file, constants.X_OK)
        return name
      } catch { /* try the next fixed system directory */ }
    }
    return null
  }))
  const sdk = mode === 'app'
    ? ['ANDROID_HOME', 'ANDROID_SDK_ROOT', 'HARMONYOS_SDK_HOME', 'DEVECO_SDK_HOME', 'OHOS_SDK_HOME']
      .filter(key => !!env[key])
    : []
  return [
    '系统工具候选：' + (found.filter(Boolean).join('、') || '未确认'),
    sdk.length ? '已设变量：' + sdk.join('、') : '',
  ].filter(Boolean).join('；')
}

/** Bounded, best-effort hints for this turn only; never persist or reuse across sessions. */
export async function buildModeContext(
  mode: Mode, workspaceCwd?: string, sessionId?: string, env: NodeJS.ProcessEnv = buildProbeSettings(),
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const fallback = '本轮环境未探测，按需核实。'
  try {
    return await Promise.race([
      Promise.all([project(mode, env, workspaceCwd, sessionId), tools(mode, env)])
        .then(parts => parts.join('；') + '。仅只读探测，运行前核实入口、依赖和版本。'),
      new Promise<string>(resolve => { timer = setTimeout(() => resolve(fallback), 100) }),
    ])
  } catch {
    return fallback
  } finally {
    clearTimeout(timer)
  }
}
