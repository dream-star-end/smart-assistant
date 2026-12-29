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

async function text(path: string, predecessor?: string): Promise<string> {
  try {
    if (!await managedFile(path, 65536)) return ''
    return await readFile(path, 'utf8')
  } catch (error) {
    // The former standalone guide is valid only when the chapter is absent.
    // Unsafe files, wrong permissions and other read errors stay closed.
    if (predecessor && (error as NodeJS.ErrnoException).code === 'ENOENT') return text(predecessor)
    return ''
  }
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

// Keep the project path out of the excerpt budget. Guide edits or a lengthy
// inspect line must not hide this command or substitute a fixed demo receipt.
const projectCommands = () => [
  '托管项目预览：先用 python3 -I -B "$K/native_preview.py" --capabilities 查看对应平台的 builder、relay 配置，不代表已分配设备。',
  '两项就绪后，对本次选定的干净源码（不含密钥、签名材料）执行 python3 -I -B "$K/native_preview.py" --platform android --root "$PROJECT"；鸿蒙改为 --platform harmony。双端分别执行。不在会话跑项目脚本。',
  '新建时优先兼容离线构建：Android 用无 Gradle 依赖的原生 Java（AndroidManifest.xml、src/、res/，API 29 x86）；鸿蒙用完整 ArkTS/ArkUI 手机工程（显式 targetSdkVersion="6.0.0(20)"、compatibleSdkVersion="5.0.0(12)"、entry/EntryAbility、ohos.want.action.home、无外部依赖，未签名 HAP 仅供隔离模拟器）。已有工程不换栈。',
  '只对成功端把本次工具首行原样放在最终回复开头，每端独占一行，不加格式：【设备预览：Android#<摘要>】或【设备预览：鸿蒙#<摘要>】。摘要须是工具返回的 64 位小写十六进制包摘要；禁止手写、复用或省略摘要。',
  '构建失败时会返回脱敏后的编译报错摘要，应直接据错定位并做最小修复后重试；每次改码重编成功后在回复首行输出最新【设备预览：Android#<摘要>】或【设备预览：鸿蒙#<摘要>】。',
].join('\n')

async function app(local: boolean, projectPreview: boolean, dir: string | undefined) {
  const kit = dir && join(dir, 'scripts/appkit')
  const [guide, main, checks, native] = await Promise.all([
    dir ? text(join(dir, 'references/app-development.md')) : '',
    local && kit && managedFile(join(kit, '__main__.py')).catch(() => false),
    local && kit && managedFile(join(kit, 'checkloop/__main__.py')).catch(() => false),
    projectPreview && kit && managedFile(join(kit, 'native_preview.py')).catch(() => false),
  ])
  const excerpt = projectPreview ? /^- (?!.*【设备预览：)(?:用 python3 .* inspect |--isolated )/
    : /^- (?:用 python3 .* inspect |新建 iOS|鸿蒙：|python3 .* build |--isolated )/
  const build = projectPreview ? '' : '按需在隔离节点调用 inspect → prepare（仅需要时）→ build；--isolated 不会提供隔离。'
  const devices = projectPreview ? '' : '原生预览按手册 §05，仅授权设备。'
  return [
    skill('coding-suite / references/app-development.md', skillLines(guide, excerpt, 1320)),
    main ? `固定本轮工具 K="${kit}"，目标与路径据实设置，每个输出为工程外新路径。${build}`
      : local ? '未探测到受信 AppKit，禁止用同名项目文件替代。' : '',
    projectPreview && (main && native ? projectCommands() : '当前受信快照缺少托管项目预览入口；报告阻塞，禁止使用同名项目文件或其他版本。'),
    main && checks ? `自动测试修复：先读 "$K/checkloop/README.md"，用 python3 -B "$K/checkloop" start 建基线，超时或环境异常先查基础设施，不改业务；只有稳定复现且获准修改时才用 retry 验证最小补丁。${devices}` : '',
  ].filter(Boolean).join('\n')
}

export async function loadBuildModeSkills(mode: BuildMode, local: boolean, projectPreview = false): Promise<string> {
  const fallback = mode === 'app' ? 'coding-suite / references/app-development.md' : 'site-design-craft、site-publishing'
  let timer: ReturnType<typeof setTimeout> | undefined
  const missing = [skill(`${fallback}、testing`, ''), projectPreview && '受信快照未就绪，不得从项目加载预览入口。'].filter(Boolean).join('\n')
  try {
    // Pin both excerpts to the same trusted coding-suite for this turn.
    const suite = suiteRoot()
    return await Promise.race([
      Promise.all([
        mode === 'app' ? suite.then(dir => app(local, local && projectPreview, dir)) : website(local),
        suite.then(dir => dir ? text(join(dir, 'references/testing/SKILL.md'), join(baseline, 'testing/SKILL.md')) : ''),
        local ? cli('oc-browser') : '',
      ]).then(([pack, tests, browser]) => [
        pack,
        skill('testing', skillLines(tests, /^(?:(?:[123]\.|-) \*\*(?:红|绿|重构)|- 每次改完跑|-[ ]+既要让目标)/, 320)),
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
