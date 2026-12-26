import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { bundleWorkerRuntimeSource, loadBundledWorkerRuntimeSources } from './workerBundler.js'

test('standalone worker assembly rejects missing leaf sources, including compiled JS imports', () => {
  for (const name of ['workerBrokerProxy', 'weiboBrowserApi']) {
    const src = `import { adapter } from './${name}.js';\nadapter()`
    assert.throws(() => bundleWorkerRuntimeSource('', src), /Missing standalone worker source/)
  }
})

test('typed workers retain their distinct entrypoints, broker, and browser adapter without local imports', async () => {
  const { weiboSource, zhihuSource, weiboSha256, zhihuSha256 } =
    await loadBundledWorkerRuntimeSources()
  // A semicolon-less import type previously consumed the rest of both runtimes.
  assert.notEqual(weiboSha256, zhihuSha256)
  assert.match(weiboSource, /weibo-worker-v1/)
  assert.match(zhihuSource, /zhihu-worker-v1/)
  assert.match(weiboSource, /async function publishComposerViaCookieApi\(/)
  assert.doesNotMatch(zhihuSource, /publishComposerViaCookieApi/)
  for (const source of [weiboSource, zhihuSource]) {
    assert.doesNotMatch(source, /from\s+['"]\.\//)
    assert.match(source, /async function openBrokerProxy\(/)
    assert.match(source, /await openBrokerProxy\(/)
    assert.match(source, /await runAction\(/)
    assert.match(source, /await runLogin\(/)
    // Parse only; the workers must not start Chromium, open sockets or consume stdin here.
    const check = spawnSync(process.execPath, ['--input-type=module', '--check'], {
      input: source,
      encoding: 'utf8',
    })
    assert.equal(check.status, 0, check.error?.message ?? check.stderr)
  }
})
