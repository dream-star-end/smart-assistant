import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PoolClient } from 'pg'
import {
  apiKeyPoolHasMembers,
  apiKeyPoolShouldQuery,
  installApiKeyPoolSnapshotForTests,
  resetApiKeyPoolSnapshotForTests,
} from '../account-pool/apiKeyPool.js'
import { withActiveGrokVisionToken } from '../account-pool/grokOAuth.js'
import { RefreshError, shouldRefresh } from '../account-pool/refresh.js'
import { installMasterProviderOperations } from '../bootstrap/providerOperations.js'
import { selectGeminiPlatformKey } from '../gemini/geminiPlatformKey.js'
import { miniMaxWallet } from '../minimax/mediaBilling.js'
import { selectOpenAiPlatformKey } from '../openai/openAiPlatformKey.js'
import { RefreshError as WireRefreshError, shouldRefresh as wireShouldRefresh } from '../types/accountRefresh.js'
import { requireApiKeySelection } from '../types/platformApiKeys.js'
import { officialReaderCatalog, reviewVisionAccount } from '../types/providerUse.js'

test('an isolated key-pool snapshot retains disabled ownership without installing master operations', async () => {
  installApiKeyPoolSnapshotForTests([
    { service: 'platform-openai', status: 'disabled', id: 'off' },
    { service: 'platform-gemini', status: 'disabled', id: 'gem-off' },
  ])
  try {
    const selection = requireApiKeySelection()
    assert.equal(selection.shouldQuery, apiKeyPoolShouldQuery)
    assert.equal(selection.hasMembers, apiKeyPoolHasMembers)
    assert.equal(await selectOpenAiPlatformKey('disabled-isolated', {
      env: { OPENAI_API_KEY: 'unused-test-fallback' },
    }), null)
    assert.equal(await selectGeminiPlatformKey('disabled-isolated', {
      env: { GEMINI_API_KEY: 'unused-test-fallback' },
    }), null)
    assert.throws(() => miniMaxWallet.get(), /MINIMAX_MEDIA_WALLET_UNCONFIGURED/)
    assert.throws(() => reviewVisionAccount.get(), /REVIEW_VISION_ACCOUNT_UNCONFIGURED/)
    assert.throws(() => officialReaderCatalog.get(), /OFFICIAL_READER_CATALOG_UNCONFIGURED/)
  } finally {
    resetApiKeyPoolSnapshotForTests()
  }
})

test('master installs stable narrow operations and uses the same OAuth failure identity as the wire', async () => {
  installMasterProviderOperations()
  const wallet = miniMaxWallet.get()
  const vision = reviewVisionAccount.get()
  const reader = officialReaderCatalog.get()
  installMasterProviderOperations()
  assert.equal(miniMaxWallet.get(), wallet)
  assert.equal(reviewVisionAccount.get(), vision)
  assert.equal(officialReaderCatalog.get(), reader)
  assert.deepEqual(Object.keys(wallet), ['prepare'])
  assert.deepEqual(Object.keys(vision), ['withActiveToken'])
  assert.deepEqual(Object.keys(reader), ['readFresh'])
  assert.throws(() => miniMaxWallet.install({ ...wallet }), /MINIMAX_MEDIA_WALLET_ALREADY_BOUND/)
  assert.equal(RefreshError, WireRefreshError)
  assert.equal(shouldRefresh, wireShouldRefresh)
  const sql: string[] = []
  const tx = {
    async query(statement: string) {
      sql.push(statement)
      return { rows: [] }
    },
  } as unknown as PoolClient
  assert.equal(await wallet.prepare(tx, 7n, 0n), null)
  assert.equal(sql.length, 1)
  assert.match(sql[0]!, /FROM org_memberships/)
})

test('vision requests never use an absent account and zero their token on success and rejection', async () => {
  const unused = async () => { throw new Error('unexpected account use') }
  assert.equal(await withActiveGrokVisionToken(unused, unused, async () => undefined), null)
  for (const reject of [true, false]) {
    const token = Buffer.from('unit-fixture')
    const pending = withActiveGrokVisionToken(async (actual) => {
      assert.equal(actual, token)
      await Promise.resolve()
      assert.equal(actual.toString(), 'unit-fixture')
      if (reject) throw new Error('review failed')
      return 'done'
    }, async (accountId) => {
      assert.equal(accountId, 17n)
      return token
    }, async () => '17')
    if (reject) await assert.rejects(pending, /review failed/)
    else assert.equal(await pending, 'done')
    assert.ok(token.every((value) => value === 0))
  }
})
