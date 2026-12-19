import type { BuildMode } from '@openclaude/protocol'
import { constants } from 'node:fs'
import { access, lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'

// No home-directory, PATH, env, marketplace or project lookup: these are
// platform files, not arbitrary skills sharing a display name.
const baseline = '/run/oc/claude-config/skills'
const snapshots = '/run/oc/platform/appkit-skills'
const bin = '/run/oc/platform/current/bin'

async function suiteRoot(): Promise<string | undefined> {
  try {
    const resolved = await realpath(join(snapshots, 'current'))
    const rev = resolved.slice(snapshots.length + 1)
    if (!/^[0-9a-f]{64}$/.test(rev) || resolved !== join(snapshots, rev)) return
    return join(resolved, 'coding-suite')
  } catch {
    // No overlay on standard installations. Never mix two releases.
    if (await lstat(join(snapshots, 'current')).catch(() => null)) return
    return join(baseline, 'coding-suite')
  }
}

async function managedFile(path: string, maxBytes?: number) {
  const info = await lstat(path)
  return info.isFile() && info.uid === 0 && !(info.mode & 0o022) &&
    (maxBytes === undefined || info.size <= maxBytes) && await realpath(path) === path
}

async function text(path: string): Promise<string> {
  try {
    if (!await managedFile(path, 65536)) return ''
    return await readFile(path, 'utf8')
  } catch { return '' }
}

async function cli(name: 'oc-browser' | 'oc-site'): Promise<string> {
  try {
    const file = await realpath(join(bin, name))
    if (!/^\/run\/oc\/platform\/bundles\/[a-f0-9]+\/bin\/(?:oc-site|oc-browser)$/.test(file) ||
        !file.endsWith('/' + name) || !await managedFile(file)) return ''
    await access(file, constants.X_OK)
    return file
  } catch { return '' }
}

// Load the relevant, complete lines of trusted skill files, not entire manuals
// (which also contain unrelated actions such as public deployment and billing).
function skillLines(body: string, match: RegExp, budget: number): string {
  const lines: string[] = []
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || !match.test(line) || /oc-site\s+publish/.test(line) || line.length + 1 > budget) continue
    lines.push(line)
    budget -= line.length + 1
  }
  return lines.join('\n')
}

function skill(name: string, content: string) {
  return content ? '【' + name + ' · 本轮已载入节选】\n' + content
    : '未能载入 ' + name + '，先通过 skill_view 读取平台对应技能，不能假定工具可用。'
}

async function website(local: boolean) {
  const design = join(baseline, 'site-design-craft')
  const qa = join(design, 'scripts/site_visual_qa.py')
  const [craft, publishing, site, visual] = await Promise.all([
    text(join(design, 'SKILL.md')), text(join(baseline, 'site-publishing/SKILL.md')),
    local ? cli('oc-site') : '', local && managedFile(qa).catch(() => false),
  ])
  return [
    skill('site-design-craft', skillLines(craft,
      /^(?:- \*\*(?:Lite|完整五步工艺)|- \*\*(?:单页内部|既有站点)|### Step [1-4]：|1\. \*\*.*离线静态预检)/, 810)),
    skill('site-publishing', skillLines(publishing,
      /^(?:\| \*\*打包上限|oc-site scaffold (?:new|inspect) |oc-site (?:dev|audit) )/, 590)),
    site ? '使用平台 ' + site + '（简称 oc-site），示例参数按实际工程替换，已有工程先 inspect；仅受信后端才运行 dev。' : local ? '未探测到受信 oc-site，优先使用已有项目工具，不自动安装。' : '',
    visual ? '本地测试站：python3 -B "' + qa + '" --url "$URL" --slug "$SLUG"；检查报告及截图，浏览器回退不算交互通过。' : '',
  ].filter(Boolean).join('\n')
}

async function app(local: boolean) {
  const dir = await suiteRoot()
  const kit = dir && join(dir, 'scripts/appkit')
  const [guide, main, checks] = await Promise.all([
    dir ? text(join(dir, 'references/app-development.md')) : '',
    local && kit && managedFile(join(kit, '__main__.py')).catch(() => false),
    local && kit && managedFile(join(kit, 'checkloop/__main__.py')).catch(() => false),
  ])
  return [
    skill('coding-suite / references/app-development.md', skillLines(guide,
      /^- (?:用 python3 .* inspect |新建 iOS|鸿蒙：|python3 .* build |--isolated )/, 1320)),
    main ? '固定本轮工具 K="' + kit + '"，目标与路径据实设置，每个输出为工程外新路径。按需在隔离节点调用 inspect → prepare（仅需要时）→ build；--isolated 不会提供隔离。' : local ? '未探测到受信 AppKit，禁止用同名项目文件替代。' : '',
    main && checks ? '自动测试修复：先读 "$K/checkloop/README.md"，用 python3 -B "$K/checkloop" start 建基线，超时或环境异常先查基础设施，不改业务；只有稳定复现且获准修改时才用 retry 验证最小补丁。原生预览按手册 §05，仅授权设备。' : '',
  ].filter(Boolean).join('\n')
}

export async function loadBuildModeSkills(mode: BuildMode, local: boolean): Promise<string> {
  const fallback = mode === 'app' ? 'coding-suite / references/app-development.md' : 'site-design-craft、site-publishing'
  let timer: ReturnType<typeof setTimeout> | undefined
  const missing = skill(fallback + '、testing', '')
  try {
    return await Promise.race([
      Promise.all([
        mode === 'app' ? app(local) : website(local),
        text(join(baseline, 'testing/SKILL.md')),
        local ? cli('oc-browser') : '',
      ]).then(([pack, tests, browser]) => [
        pack,
        skill('testing', skillLines(tests, /^(?:[123]\. \*\*(?:红|绿|重构)|- 每次改完跑|-[ ]+既要让目标)/, 320)),
        browser ? '浏览器工具 ' + browser + '，用 snapshot 核对实际页面，不操作其他标签页。' : '',
      ].filter(Boolean).join('\n')),
      new Promise<string>(resolve => { timer = setTimeout(() => resolve(missing), 250) }),
    ])
  } catch {
    return missing
  } finally {
    clearTimeout(timer)
  }
}
