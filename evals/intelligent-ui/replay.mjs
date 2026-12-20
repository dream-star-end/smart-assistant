// Manual, offline benchmark. No model, credentials or network service is needed.
import { realpathSync, appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { answers, classify } from './score.mjs'
import { evaluatePanel } from './evaluate-panel.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const web = realpathSync(join(root, 'packages/web-react/browser-tests'))
const { chromium } = createRequire(join(root, 'package.json'))('playwright-core')
const { buildHarnessPage, serveHarnessPage } = await import(pathToFileURL(join(web, 'harness-page.mjs')))
const { resolveBrowserExecutable } = await import(pathToFileURL(join(root, 'scripts/lib/resolve-browser.mjs')))
const [samples, report] = process.argv.slice(2)
if (!samples || !report) throw new Error('node evals/intelligent-ui/replay.mjs samples.json report.json')
const rows = JSON.parse(readFileSync(samples, 'utf8'))
if (!Array.isArray(rows) || !rows.length || rows.some(r => !r.variant || !r.model || typeof r.raw !== 'string')) throw new Error('invalid samples')

async function checkTable(page, spec) {
  await page.evaluate(() => window.setAnswer('', false))
  await page.evaluate(s => window.setTable(s), spec)
  const table = page.locator('table')
  if (!await table.count()) return false
  const sort = table.getByRole('button', { name: /排序/ }).nth(1)
  await sort.click()
  const cells = await table.locator('tbody tr').evaluateAll(rows =>
    rows.map(row => [...row.querySelectorAll('th,td')].map(td => td.innerText.trim())))
  const sorted = cells.map(([k, n]) => k + ':' + parseInt(n, 10)).join('|')
  if (sorted !== '红茶:8|乌龙:16|青茶:24') return false
  const download = page.getByRole('button', { name: /下载.*CSV/ })
  if (await download.count() !== 1) return false
  const [csv] = await Promise.all([
    page.waitForEvent('download', { timeout: 3500 }),
    download.click(),
  ])
  const path = await csv.path()
  if (!path) return false
  const lines = readFileSync(path, 'utf8').replaceAll('"', '').trim().split(/\r?\n/).slice(1)
  return lines.join('|') === '红茶,8|乌龙,16|青茶,24'
}

const dir = mkdtempSync(join(tmpdir(), 'iui-probe-'))
let browser, server
try {
  await buildHarnessPage({
    harness: relative(web, join(here, 'probe.tsx')), assetDir: dir,
    plugins: [{ name: 'component-styles', setup(api) {
      api.onLoad({ filter: /[\\/](?:styles[\\/]prose|components[\\/]iui[\\/].+)\.css$/ }, ({ path }) => ({
        contents: readFileSync(path, 'utf8'), loader: 'css',
      }))
    } }],
  })
  appendFileSync(join(dir, 'styles.css'), readFileSync(join(dir, 'app.css')))
  server = await serveHarnessPage(dir)
  browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true })
  const page = await browser.newPage({ viewport: { width: 360, height: 844 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(3500)
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(server.url).origin
    ? route.continue() : route.abort())
  await page.goto(server.url)
  await page.waitForFunction(() => typeof window.setAnswer === 'function')
  const results = []
  const faults = []
  page.on('pageerror', error => faults.push(error.message.slice(0, 160)))
  for (const { variant, model, raw } of rows) {
    for (const [id, text] of Object.entries(answers(raw))) {
      const { spec, program, ...score } = classify(id, text)
      const out = { variant, model, id, ...score }
      faults.length = 0
      try {
        if (score.route && spec) {
          out.correct = await checkTable(page, spec)
          out.fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)
        }
        if (score.route && program) {
          await page.evaluate(() => window.setAnswer('', false))
          Object.assign(out, await evaluatePanel(page, id, program))
        }
      } catch (error) { out.error = error.message.slice(0, 160) }
      if (faults.length) out.error = faults.join('; ')
      results.push(out)
      console.log(variant, model, id, JSON.stringify(out))
    }
  }
  writeFileSync(report, JSON.stringify(results, null, 2) + '\n')
} finally {
  await browser?.close()
  await server?.close()
  rmSync(dir, { recursive: true, force: true })
}
