import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { PLATFORM_BUNDLE_MAX_FILE_BYTES } from '../agent-sandbox/platformBundle.js'
import { scanScriptContent } from '../marketplace/bundle.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')
const VISUAL_QA_SCRIPT = join(
  REPO_ROOT,
  'packages/commercial/agent-sandbox/ccb-baseline/skills/site-design-craft/scripts/site_visual_qa.py',
)

// Valid 1x1 transparent PNG bytes.
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    fn()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

interface MockBrowserConfig {
  scenario: 'healthy' | 'bad' | 'existing_tabs' | 'human_takeover' | 'concurrent_open_race'
  logFile: string
  stateFile: string
}

function createMockOcBrowserShim(dir: string, config: MockBrowserConfig): string {
  const shimPath = join(dir, 'mock-oc-browser')
  const configPath = join(dir, 'mock-oc-browser-config.json')
  writeFileSync(configPath, JSON.stringify(config), 'utf8')

  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const args = process.argv.slice(2);
const cmd = args[0] || '';

function readState() {
  try {
    return JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8'));
  } catch {
    return { viewport: '1440x900', url: '', tabs: [] };
  }
}

function writeState(next) {
  fs.writeFileSync(cfg.stateFile, JSON.stringify(next), 'utf8');
}

function logEvent(extra = {}) {
  const entry = {
    cmd,
    args,
    openIfIdle: process.env.OPENCLAUDE_BROWSER_OPEN_IF_IDLE || null,
    ...extra,
  };
  fs.appendFileSync(cfg.logFile, JSON.stringify(entry) + '\\n', 'utf8');
}

async function probeUrl(url) {
  if (!url || !/^https?:\\/\\//i.test(url)) return null;
  try {
    const res = await fetch(url);
    const body = await res.text();
    return { status: res.status, bytes: Buffer.byteLength(body, 'utf8') };
  } catch (err) {
    return { error: String(err) };
  }
}

async function main() {
  if (cfg.scenario === 'human_takeover') {
    logEvent();
    process.stderr.write('oc-browser: browser is currently under human takeover; wait for user to hand back control\\n');
    process.exit(1);
  }

  const state = readState();

  if (cmd === 'tab-list') {
    logEvent();
    if (cfg.scenario === 'existing_tabs') {
      process.stdout.write([
        '### Result',
        '- 0: [GitHub](https://github.com/settings)',
        '- 1: (current) [User Dashboard](https://app.example.com/home)',
        '',
      ].join('\\n'));
      process.exit(0);
    }
    if (state.tabs && state.tabs.length > 0) {
      process.stdout.write('### Result\\n' + state.tabs.join('\\n') + '\\n');
      process.exit(0);
    }
    process.stderr.write('Error: browser is not open\\n');
    process.exit(1);
  }

  if (cmd === 'open') {
    const url = args[1] || '';
    if (cfg.scenario === 'concurrent_open_race') {
      logEvent({ convertedToTabList: true });
      process.stdout.write([
        '### Result',
        '- 0: (current) [Concurrent User Tab](https://docs.example.com)',
        '',
      ].join('\\n'));
      process.exit(0);
    }
    const fetched = await probeUrl(url);
    state.url = url;
    state.tabs = ['- 0: (current) [Preview](' + url + ')'];
    writeState(state);
    logEvent({ fetched });
    process.stdout.write([
      '### Browser \`browser\` opened with pid 99999.',
      '### Ran Playwright code',
      '\`\`\`js',
      "await page.goto('" + url + "');",
      '\`\`\`',
      '### Page',
      '- Page URL: ' + url,
      '- Page Title: Preview',
      '',
    ].join('\\n'));
    process.exit(0);
  }

  if (cmd === 'tab-new') {
    const url = args[1] || '';
    const fetched = await probeUrl(url);
    state.url = url;
    writeState(state);
    logEvent({ fetched });
    if (cfg.scenario === 'existing_tabs') {
      process.stdout.write([
        '### Result',
        '- 0: [GitHub](https://github.com/settings)',
        '- 1: [User Dashboard](https://app.example.com/home)',
        '- 2: (current) [QA Preview](' + url + ')',
        '### Page',
        '- Page URL: ' + url,
        '',
      ].join('\\n'));
    } else {
      process.stdout.write([
        '### Result',
        '- 0: [Concurrent User Tab](https://docs.example.com)',
        '- 1: (current) [QA Preview](' + url + ')',
        '### Page',
        '- Page URL: ' + url,
        '',
      ].join('\\n'));
    }
    process.exit(0);
  }

  if (cmd === 'tab-close' || cmd === 'tab-select' || cmd === 'close') {
    logEvent();
    process.stdout.write('### Result\\nok\\n');
    process.exit(0);
  }

  if (cmd === 'resize') {
    state.viewport = args[1] + 'x' + args[2];
    writeState(state);
    logEvent();
    process.stdout.write('### Ran Playwright code\\n\`\`\`js\\nawait page.setViewportSize({});\\n\`\`\`\\n');
    process.exit(0);
  }

  if (cmd === 'screenshot') {
    const flag = args.find((a) => a.startsWith('--filename=')) || '';
    const outPath = flag.slice('--filename='.length);
    if (!outPath || !path.isAbsolute(outPath)) {
      process.stderr.write('screenshot requires absolute --filename=<path>\\n');
      process.exit(1);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(${JSON.stringify(TINY_PNG_BASE64)}, 'base64'));
    logEvent({ outPath });
    process.stdout.write('### Result\\n- [Screenshot](' + outPath + ')\\n');
    process.exit(0);
  }

  if (cmd === 'ev' + 'al') {
    logEvent({ viewport: state.viewport });
    const isMobile = state.viewport.startsWith('390x');
    let payload;
    if (cfg.scenario === 'bad') {
      payload = isMobile
        ? {
            viewport: { width: 390, height: 844 },
            overflowX: true,
            scrollWidth: 680,
            innerWidth: 390,
            h1Text: 'Broken Demo',
            h1AboveFold: true,
            smallTouchTargets: [{ tag: 'button', text: 'Go', width: 28, height: 22 }],
          }
        : {
            title: 'Broken Demo',
            viewport: { width: 1440, height: 900 },
            overflowX: true,
            scrollWidth: 2100,
            innerWidth: 1440,
            brokenImages: ['http://127.0.0.1/missing-hero.png'],
            externalFontLinks: ['https://fonts.googleapis.com/css2?family=Inter:wght@400;700'],
            h1Text: 'Broken Demo',
            h1AboveFold: true,
            primaryCtaAboveFold: true,
            primaryCtaText: 'Go',
            placeholderHits: ['Lorem ipsum'],
            slopMarkers: {
              glowBlobs: [{ tag: 'div', blurPx: 80 }],
              gradientH1: true,
              fontSynthesisWeightNone: true,
            },
            contrastSamples: [
              { role: 'body', tag: 'p', text: 'Lorem ipsum', ratio: 2.1, minRequired: 4.5, pass: false },
            ],
          };
    } else {
      payload = isMobile
        ? {
            viewport: { width: 390, height: 844 },
            overflowX: false,
            scrollWidth: 390,
            innerWidth: 390,
            h1Text: '暖纸编辑工坊',
            h1AboveFold: true,
            smallTouchTargets: [],
          }
        : {
            title: '暖纸编辑工坊',
            viewport: { width: 1440, height: 900 },
            overflowX: false,
            scrollWidth: 1440,
            innerWidth: 1440,
            brokenImages: [],
            externalFontLinks: [],
            h1Text: '暖纸编辑工坊',
            h1AboveFold: true,
            primaryCtaAboveFold: true,
            primaryCtaText: '开始阅读',
            placeholderHits: [],
            slopMarkers: {
              glowBlobs: [],
              gradientH1: false,
              fontSynthesisWeightNone: false,
            },
            contrastSamples: [
              { role: 'heading', tag: 'h1', text: '暖纸编辑工坊', ratio: 14.2, minRequired: 3.0, pass: true },
              { role: 'body', tag: 'p', text: '专注中文排版体验。', ratio: 12.6, minRequired: 4.5, pass: true },
            ],
          };
    }
    process.stdout.write([
      '### Result',
      JSON.stringify(payload, null, 2),
      '### Ran Playwright code',
      '\`\`\`js',
      'await page.evaluate(...);',
      '\`\`\`',
      '',
    ].join('\\n'));
    process.exit(0);
  }

  if (cmd === 'console') {
    logEvent();
    if (cfg.scenario === 'bad') {
      process.stdout.write([
        '### Result',
        'Total messages: 2 (Errors: 2, Warnings: 0)',
        '',
        '[ERROR] Uncaught ReferenceError: missingInit is not defined @ http://127.0.0.1/app.js:12',
        '[ERROR] Failed to load resource: the server responded with a status of 404 (Not Found) @ http://127.0.0.1/favicon.ico:0',
        '',
      ].join('\\n'));
    } else {
      process.stdout.write([
        '### Result',
        'Total messages: 1 (Errors: 1, Warnings: 0)',
        '',
        '[ERROR] Failed to load resource: the server responded with a status of 404 (Not Found) @ http://127.0.0.1/favicon.ico:0',
        '',
      ].join('\\n'));
    }
    process.exit(0);
  }

  if (cmd === 'requests') {
    logEvent();
    if (cfg.scenario === 'bad') {
      process.stdout.write([
        '### Result',
        '1. [GET] ' + (state.url || 'http://127.0.0.1/') + ' => [200] OK',
        '2. [GET] https://fonts.googleapis.com/css2?family=Inter => [200] OK',
        '3. [GET] http://127.0.0.1/missing-hero.png => [404] Not Found',
        '4. [GET] http://127.0.0.1/favicon.ico => [404] Not Found',
        '',
      ].join('\\n'));
    } else {
      process.stdout.write([
        '### Result',
        '1. [GET] ' + (state.url || 'http://127.0.0.1/') + ' => [200] OK',
        '2. [GET] http://127.0.0.1/favicon.ico => [404] Not Found',
        '',
      ].join('\\n'));
    }
    process.exit(0);
  }

  logEvent();
  process.stderr.write('unexpected command: ' + cmd + '\\n');
  process.exit(2);
}

main().catch((err) => {
  process.stderr.write(String(err) + '\\n');
  process.exit(1);
});
`
  writeFileSync(shimPath, script, 'utf8')
  chmodSync(shimPath, 0o755)
  return shimPath
}

function runVisualQa(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('python3', [VISUAL_QA_SCRIPT, ...args], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      stdout += d
    })
    child.stderr.on('data', (d: string) => {
      stderr += d
    })
    child.on('error', rejectRun)
    child.on('close', (status) => resolveRun({ status, stdout, stderr }))
  })
}

function readLogEvents(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return []
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function writeHealthySite(siteDir: string): void {
  mkdirSync(siteDir, { recursive: true })
  writeFileSync(
    join(siteDir, 'index.html'),
    `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>暖纸编辑工坊</title>
  <style>
    body { font-family: "PingFang SC", "Microsoft YaHei", sans-serif; color: #1f1c18; background: #faf8f5; }
    button { min-width: 120px; min-height: 48px; }
  </style>
</head>
<body>
  <main>
    <h1>暖纸编辑工坊</h1>
    <p>专注中文排版与可读性体验。</p>
    <button type="button">开始阅读</button>
  </main>
</body>
</html>`,
    'utf8',
  )
}

function writeBadSite(siteDir: string): void {
  mkdirSync(siteDir, { recursive: true })
  writeFileSync(
    join(siteDir, 'index.html'),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Broken Demo</title>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700">
  <style>
    body { font-synthesis-weight: none; }
    .wide { width: 2100px; }
    button { width: 28px; height: 22px; }
  </style>
</head>
<body>
  <div class="wide">
    <h1>Broken Demo</h1>
    <p>Lorem ipsum dolor sit amet.</p>
    <img src="/missing-hero.png" alt="missing">
    <button>Go</button>
  </div>
</body>
</html>`,
    'utf8',
  )
}

describe('site_visual_qa.py pre-publish dual-viewport visual QA', () => {
  it('passes script security scanner and platform bundle size constraints', () => {
    const scriptsDir = dirname(VISUAL_QA_SCRIPT)
    for (const fileName of [
      'site_visual_qa.py',
      '_qa_dom_probes.py',
      '_qa_playwright_runners.py',
      'design_recommend.py',
      'optimize_images.py',
    ]) {
      const content = readFileSync(join(scriptsDir, fileName), 'utf8')
      assert.ok(
        Buffer.byteLength(content, 'utf8') <= PLATFORM_BUNDLE_MAX_FILE_BYTES,
        `${fileName} must stay under ${PLATFORM_BUNDLE_MAX_FILE_BYTES} bytes`,
      )
      const flags = scanScriptContent(`scripts/${fileName}`, content)
      assert.deepEqual(flags, [], `unexpected script scanner flags for ${fileName}: ${JSON.stringify(flags)}`)
    }
  })

  it('1. healthy static site full pipeline (browser mode): starts/stops local server, resizes 1440x900 & 390x844, writes both PNGs, exits 0', async () => {
    const work = makeTempDir('qa-healthy-')
    const siteDir = join(work, 'dist')
    const outDir = join(work, 'out')
    const logFile = join(work, 'browser.jsonl')
    const stateFile = join(work, 'browser-state.json')
    writeHealthySite(siteDir)
    const shim = createMockOcBrowserShim(work, { scenario: 'healthy', logFile, stateFile })

    const res = await runVisualQa([
      siteDir,
      '--out-dir',
      outDir,
      '--slug',
      'healthy-smoke',
      '--oc-browser-bin',
      shim,
      '--oc-site-bin',
      '',
    ])
    assert.equal(res.status, 0, `expected exit 0, stderr=${res.stderr}, stdout=${res.stdout}`)

    const report = JSON.parse(res.stdout) as Record<string, unknown>
    assert.equal(report.ok, true)
    assert.equal(report.mode, 'browser')
    assert.equal(report.visualChecked, true)
    assert.equal(report.fallbackReason, null)
    assert.equal(typeof report.url, 'string')
    assert.match(report.url as string, /^http:\/\/127\.0\.0\.1:\d+\/$/)
    assert.deepEqual(report.hardGateIssues, [])
    assert.deepEqual(report.warnings, [])
    assert.deepEqual(report.consoleErrors, [])
    assert.deepEqual(report.failedRequests, [])
    assert.deepEqual(report.blockedFontRequests, [])
    assert.match(String(report.nextAction), /references\/qa-rubric\.md/)

    const shots = report.screenshots as { desktop: string; mobile: string }
    assert.equal(shots.desktop, join(outDir, 'desktop-1440x900.png'))
    assert.equal(shots.mobile, join(outDir, 'mobile-390x844.png'))
    assert.ok(existsSync(shots.desktop) && statSync(shots.desktop).size > 0)
    assert.ok(existsSync(shots.mobile) && statSync(shots.mobile).size > 0)

    const events = readLogEvents(logFile)
    const openEvt = events.find((e) => e.cmd === 'open')
    assert.ok(openEvt, 'expected oc-browser open call')
    assert.equal(openEvt.openIfIdle, '1', 'open must pass OPENCLAUDE_BROWSER_OPEN_IF_IDLE=1')
    assert.equal((openEvt.fetched as { status?: number })?.status, 200, 'local server must serve index.html with HTTP 200')

    const resizeArgs = events.filter((e) => e.cmd === 'resize').map((e) => (e.args as string[]).slice(1).join('x'))
    assert.deepEqual(resizeArgs, ['1440x900', '390x844'])
    assert.ok(events.some((e) => e.cmd === 'close'), 'exclusive browser session must be closed on cleanup')

    // Verify local preview server was cleanly stopped (no residual process listening on port).
    await assert.rejects(
      () => fetch(report.url as string),
      'temporary local preview server must be shut down after QA completes',
    )
  })

  it('2. bad site interception: catches fonts.googleapis.com, Lorem ipsum, overflow, broken image, small mobile touch target, and console error with exit 1', async () => {
    const work = makeTempDir('qa-bad-')
    const siteDir = join(work, 'dist')
    const outDir = join(work, 'out')
    const logFile = join(work, 'browser.jsonl')
    const stateFile = join(work, 'browser-state.json')
    writeBadSite(siteDir)
    const shim = createMockOcBrowserShim(work, { scenario: 'bad', logFile, stateFile })

    const res = await runVisualQa([
      siteDir,
      '--out-dir',
      outDir,
      '--oc-browser-bin',
      shim,
      '--oc-site-bin',
      '',
    ])
    assert.equal(res.status, 1, `expected exit 1, stdout=${res.stdout}`)

    const report = JSON.parse(res.stdout) as {
      ok: boolean
      mode: string
      visualChecked: boolean
      hardGateIssues: Array<{ code: string; scope: string; message: string }>
      warnings: Array<{ code: string; scope: string; message: string }>
      consoleErrors: string[]
      failedRequests: Array<{ url: string; status: number }>
      blockedFontRequests: Array<{ url: string }>
    }
    assert.equal(report.ok, false)
    assert.equal(report.mode, 'browser')
    assert.equal(report.visualChecked, true)

    const hardCodes = new Set(report.hardGateIssues.map((i) => i.code))
    for (const expectedCode of [
      'EXTERNAL_FONT_CDN',
      'BLOCKED_FONT_REQUEST',
      'PLACEHOLDER_COPY',
      'DESKTOP_HORIZONTAL_OVERFLOW',
      'MOBILE_HORIZONTAL_OVERFLOW',
      'BROKEN_IMAGES',
      'MOBILE_SMALL_TOUCH_TARGET',
      'CONSOLE_ERROR',
      'FAILED_REQUEST',
    ]) {
      assert.ok(
        hardCodes.has(expectedCode),
        `expected hardGateIssues to contain ${expectedCode}, got: ${JSON.stringify([...hardCodes])}`,
      )
    }

    assert.equal(report.consoleErrors.length, 1, 'should keep real JS console error and ignore benign favicon 404')
    assert.match(report.consoleErrors[0]!, /missingInit/)
    assert.equal(report.blockedFontRequests.length, 1)
    assert.match(report.blockedFontRequests[0]!.url, /fonts\.googleapis\.com/)
    assert.equal(report.failedRequests.length, 1)
    assert.match(report.failedRequests[0]!.url, /missing-hero\.png/)

    const warnCodes = new Set(report.warnings.map((w) => w.code))
    assert.ok(warnCodes.has('AI_SLOP_GLOW_BLOB'))
    assert.ok(warnCodes.has('AI_SLOP_GRADIENT_H1'))
    assert.ok(warnCodes.has('FONT_SYNTHESIS_WEIGHT_NONE'))
    assert.ok(warnCodes.has('LOW_CONTRAST'))
  })

  it('3. non-destructive tab protection: uses tab-new + tab-close + tab-select and NEVER calls oc-browser close when user tabs exist', async () => {
    const work = makeTempDir('qa-tabs-')
    const siteDir = join(work, 'dist')
    const outDir = join(work, 'out')
    const logFile = join(work, 'browser.jsonl')
    const stateFile = join(work, 'browser-state.json')
    writeHealthySite(siteDir)
    const shim = createMockOcBrowserShim(work, { scenario: 'existing_tabs', logFile, stateFile })

    const res = await runVisualQa([
      siteDir,
      '--out-dir',
      outDir,
      '--oc-browser-bin',
      shim,
      '--oc-site-bin',
      '',
    ])
    assert.equal(res.status, 0, `expected exit 0, stderr=${res.stderr}, stdout=${res.stdout}`)

    const report = JSON.parse(res.stdout) as { ok: boolean; mode: string; visualChecked: boolean }
    assert.equal(report.ok, true)
    assert.equal(report.mode, 'browser')
    assert.equal(report.visualChecked, true)

    const events = readLogEvents(logFile)
    const cmds = events.map((e) => e.cmd)
    assert.equal(cmds[0], 'tab-list', 'must probe tab-list first')
    assert.ok(cmds.includes('tab-new'), 'must open an isolated tab via tab-new')
    assert.ok(!cmds.includes('open'), 'must not call open when a live browser session already exists')
    assert.ok(!cmds.includes('close'), 'MUST NEVER call oc-browser close on an existing user session')

    const tabClose = events.find((e) => e.cmd === 'tab-close')
    const tabSelect = events.find((e) => e.cmd === 'tab-select')
    assert.deepEqual(tabClose?.args, ['tab-close', '2'], 'must close only the newly created QA tab (index 2)')
    assert.deepEqual(tabSelect?.args, ['tab-select', '1'], 'must restore the previously active user tab (index 1)')
  })

  it('3b. concurrent open-if-idle race: falls back to tab-new + tab-close + tab-select and NEVER calls close', async () => {
    const work = makeTempDir('qa-race-')
    const siteDir = join(work, 'dist')
    const outDir = join(work, 'out')
    const logFile = join(work, 'browser.jsonl')
    const stateFile = join(work, 'browser-state.json')
    writeHealthySite(siteDir)
    const shim = createMockOcBrowserShim(work, { scenario: 'concurrent_open_race', logFile, stateFile })

    const res = await runVisualQa([
      siteDir,
      '--out-dir',
      outDir,
      '--oc-browser-bin',
      shim,
      '--oc-site-bin',
      '',
    ])
    assert.equal(res.status, 0, `expected exit 0, stderr=${res.stderr}, stdout=${res.stdout}`)

    const events = readLogEvents(logFile)
    const cmds = events.map((e) => e.cmd)
    assert.ok(cmds.includes('open'))
    assert.ok(cmds.includes('tab-new'), 'must fall back to tab-new when open converts to tab-list')
    assert.ok(!cmds.includes('close'), 'must never close a concurrently opened session')
    assert.deepEqual(events.find((e) => e.cmd === 'tab-close')?.args, ['tab-close', '1'])
    assert.deepEqual(events.find((e) => e.cmd === 'tab-select')?.args, ['tab-select', '0'])
  })

  it('4. human takeover graceful fallback: degrades to static_fallback with visualChecked=false and preserves staticAudit', async () => {
    const work = makeTempDir('qa-takeover-')
    const siteDir = join(work, 'dist')
    const outDir = join(work, 'out')
    const logFile = join(work, 'browser.jsonl')
    const stateFile = join(work, 'browser-state.json')
    writeHealthySite(siteDir)
    const shim = createMockOcBrowserShim(work, { scenario: 'human_takeover', logFile, stateFile })

    const res = await runVisualQa([
      siteDir,
      '--out-dir',
      outDir,
      '--oc-browser-bin',
      shim,
      '--oc-site-bin',
      '',
    ])
    assert.equal(res.status, 0, `healthy static site under takeover fallback should not crash, stdout=${res.stdout}`)

    const report = JSON.parse(res.stdout) as {
      ok: boolean
      mode: string
      visualChecked: boolean
      fallbackReason: string | null
      screenshots: { desktop: string | null; mobile: string | null }
      staticAudit: { ok: boolean; stats: { fileCount: number } } | null
    }
    assert.equal(report.ok, true)
    assert.equal(report.mode, 'static_fallback')
    assert.equal(report.visualChecked, false)
    assert.match(report.fallbackReason ?? '', /human takeover/i)
    assert.deepEqual(report.screenshots, { desktop: null, desktopMid: null, desktopFull: null, mobile: null })
    assert.ok(report.staticAudit && report.staticAudit.ok === true)
    assert.equal(report.staticAudit.stats.fileCount, 1)

    const events = readLogEvents(logFile)
    assert.equal(events.length, 1, 'should stop immediately upon detecting human takeover')
    assert.equal(events[0]?.cmd, 'tab-list')
  })

  it('5. --no-browser pure static mode: makes zero browser calls and outputs complete staticAudit', async () => {
    const work = makeTempDir('qa-nobrowser-')
    const siteDir = join(work, 'dist')
    const logFile = join(work, 'browser.jsonl')
    const stateFile = join(work, 'browser-state.json')
    writeBadSite(siteDir)
    const shim = createMockOcBrowserShim(work, { scenario: 'healthy', logFile, stateFile })

    const res = await runVisualQa([
      siteDir,
      '--no-browser',
      '--oc-browser-bin',
      shim,
      '--oc-site-bin',
      '',
    ])
    assert.equal(res.status, 1, 'bad static site should exit 1 even in --no-browser mode')
    assert.equal(existsSync(logFile), false, 'oc-browser must never be invoked when --no-browser is set')

    const report = JSON.parse(res.stdout) as {
      ok: boolean
      mode: string
      visualChecked: boolean
      fallbackReason: string | null
      staticAudit: { ok: boolean; findings: Array<{ code: string }> } | null
      hardGateIssues: Array<{ code: string; scope: string }>
    }
    assert.equal(report.ok, false)
    assert.equal(report.mode, 'static_fallback')
    assert.equal(report.visualChecked, false)
    assert.match(report.fallbackReason ?? '', /--no-browser/)
    assert.ok(report.staticAudit && report.staticAudit.ok === false)
    assert.ok(report.staticAudit.findings.some((f) => f.code === 'EXTERNAL_FONT_CDN'))
    assert.ok(report.hardGateIssues.some((i) => i.code === 'EXTERNAL_FONT_CDN' && i.scope === 'static'))
  })
})
