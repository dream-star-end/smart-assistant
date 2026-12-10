import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import * as bundleInstallRepo from '../marketplace/db/bundleInstallRepo.js'
import * as capabilityValidation from '../marketplace/db/capabilityValidation.js'
import * as catalogSearchAndDetailRepo from '../marketplace/db/catalogSearchAndDetailRepo.js'
import * as installedAndMyPublishRepo from '../marketplace/db/installedAndMyPublishRepo.js'
import * as publishingRepo from '../marketplace/db/publishingRepo.js'
import * as readinessRepo from '../marketplace/db/readinessRepo.js'
import * as reviewAndAiRepo from '../marketplace/db/reviewAndAiRepo.js'
import * as runtimeAgentsRepo from '../marketplace/db/runtimeAgentsRepo.js'
import * as typesAndErrors from '../marketplace/db/typesAndErrors.js'
import * as marketplaceDb from '../marketplace/marketplaceDb.js'
import type {
  AgentCapabilityReadiness,
  AgentCapabilityReadinessItem,
  AiReviewCandidate,
  AiReviewRecord,
  ApprovedSearchRow,
  ArtifactKind,
  CallerOrgId,
  InstalledAgent,
  InstalledArtifact,
  InstalledRow,
  InstallScopeMode,
  ListingDetail,
  MarketplaceBundleInstallResult,
  MyPublishRow,
  MyPublishVersionDetail,
  PendingVersionRow,
  PublishInput,
  ReviewVersionBatchResult,
} from '../marketplace/marketplaceDb.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

describe('P2-1C marketplaceDb vertical split export parity', () => {
  it('re-exports 100% of marketplaceDb public runtime symbols and types', () => {
    const expectedExports = [
      'DEFAULT_INSTALL_AGENT_IDS',
      'FEATURED_RANK_MAX',
      'FEATURED_RANK_MIN',
      'MarketplaceError',
      'RATING_MIN_SAMPLE',
      'RetryableInstallConflictError',
      'approvePlatformVersion',
      'claimNextAiReview',
      'finishAiReviewEscalate',
      'getAgentCapabilityReadiness',
      'getAgentCapabilityReadinessMany',
      'getApprovedSkillVersions',
      'getInstallableVersionTarget',
      'getListingDetail',
      'getMarketplaceCatalogRevision',
      'getMyPublishVersionDetail',
      'installApprovedVersion',
      'installMarketplaceBundle',
      'listActiveInstalledAgents',
      'listActiveInstalledArtifacts',
      'listApprovedForSearch',
      'listInstalled',
      'listMyPublishes',
      'listPendingVersions',
      'listPlatformPresetAgents',
      'listRecentAiReviews',
      'listRuntimeReadyAgentSets',
      'listRuntimeReadyInstalledAgents',
      'listRuntimeReadyPlatformPresetAgents',
      'loadMarketplaceRuntimeSnapshot',
      'markAiReviewSkipped',
      'marketplaceAgentsEnabled',
      'marketplaceConnectorsEnabled',
      'normalizeInstallAgentIds',
      'ownerUnlistListing',
      'publishOfficialBiliAccountVersion',
      'publishOfficialDouyinVersion',
      'publishOfficialKnowledgePlanetVersion',
      'publishOfficialLiteratureVersion',
      'publishOfficialMarketConnectorVersion',
      'publishOfficialWeiboVersion',
      'publishOfficialZhihuVersion',
      'publishSkillVersion',
      'recordUninstall',
      'recoverStaleAiReviews',
      'resolveCallerOrgId',
      'reviewVersion',
      'reviewVersions',
      'revokeListing',
      'setListingFeaturedRank',
      'skipQueuedAiReviews',
      'updateInstalledAgentScope',
      'withdrawPublishVersion',
    ].sort()

    assert.deepEqual(Object.keys(marketplaceDb).sort(), expectedExports)

    // Type-level compile check for all 18 exported types/interfaces
    const typeCheck: {
      artifactKind?: ArtifactKind
      publishInput?: PublishInput
      scopeMode?: InstallScopeMode
      callerOrgId?: CallerOrgId
      pending?: PendingVersionRow
      batchRes?: ReviewVersionBatchResult
      aiCandidate?: AiReviewCandidate
      aiRecord?: AiReviewRecord
      searchRow?: ApprovedSearchRow
      detail?: ListingDetail
      bundleRes?: MarketplaceBundleInstallResult
      readinessItem?: AgentCapabilityReadinessItem
      readiness?: AgentCapabilityReadiness
      installedRow?: InstalledRow
      myPub?: MyPublishRow
      myPubDetail?: MyPublishVersionDetail
      installedArt?: InstalledArtifact
      installedAgent?: InstalledAgent
    } = {}
    assert.ok(typeCheck)

    // Sub-repository modules expose expected cohesive functions
    assert.equal(typeof typesAndErrors.normalizeInstallAgentIds, 'function')
    assert.equal(typeof capabilityValidation.capabilityRequirementsFromManifest, 'function')
    assert.equal(typeof publishingRepo.publishSkillVersion, 'function')
    assert.equal(typeof reviewAndAiRepo.reviewVersion, 'function')
    assert.equal(typeof catalogSearchAndDetailRepo.listApprovedForSearch, 'function')
    assert.equal(typeof bundleInstallRepo.installMarketplaceBundle, 'function')
    assert.equal(typeof readinessRepo.getAgentCapabilityReadiness, 'function')
    assert.equal(typeof installedAndMyPublishRepo.listInstalled, 'function')
    assert.equal(typeof runtimeAgentsRepo.loadMarketplaceRuntimeSnapshot, 'function')
  })

  it('preserves pure helper, error, and manifest capability validation behavior', () => {
    assert.deepEqual(marketplaceDb.DEFAULT_INSTALL_AGENT_IDS, ['main'])
    assert.equal(marketplaceDb.RATING_MIN_SAMPLE, 5)
    assert.equal(marketplaceDb.FEATURED_RANK_MIN, 1)
    assert.equal(marketplaceDb.FEATURED_RANK_MAX, 9999)

    const err = new marketplaceDb.RetryableInstallConflictError('transient drift')
    assert.ok(err instanceof marketplaceDb.MarketplaceError)
    assert.equal(err.code, 'INSTALL_CONFLICT')
    assert.equal(err.retryable, true)

    assert.equal(marketplaceDb.marketplaceAgentsEnabled('v5'), true)
    assert.equal(marketplaceDb.marketplaceAgentsEnabled('v3'), false)
    assert.equal(marketplaceDb.marketplaceConnectorsEnabled('v5'), true)
    assert.equal(marketplaceDb.marketplaceConnectorsEnabled('v3'), false)

    assert.deepEqual(
      marketplaceDb.normalizeInstallAgentIds(['research', ' bad id ', 'research', 'main']),
      ['research', 'main'],
    )
    assert.deepEqual(marketplaceDb.normalizeInstallAgentIds([]), ['main'])

    assert.equal(typesAndErrors.toRating(2, 2), null)
    assert.deepEqual(typesAndErrors.toRating(3, 2), { up: 3, down: 2 })
    assert.equal(typesAndErrors.orgCanSee(null, null), true)
    assert.equal(typesAndErrors.orgCanSee('42', '42'), true)
    assert.equal(typesAndErrors.orgCanSee('42', '99'), false)
    assert.equal(typesAndErrors.orgCanSee('42', null), false)

    assert.equal(typesAndErrors.marketplacePluginType('skill', null), null)
    assert.equal(
      typesAndErrors.marketplacePluginType('connector', 'declarative-http'),
      'declarative-http',
    )
    assert.throws(
      () => typesAndErrors.marketplacePluginType('connector', null),
      (e: unknown) => e instanceof marketplaceDb.MarketplaceError && e.code === 'KIND_MISMATCH',
    )

    const reqs = capabilityValidation.capabilityRequirementsFromManifest(
      {
        capabilities: [
          { kind: 'skill', slug: 'paper-reader', optional: false },
          { kind: 'plugin', slug: 'weibo-plugin', optional: true },
        ],
      },
      'research-agent',
    )
    assert.deepEqual(reqs, [
      { slug: 'paper-reader', kind: 'skill', required: true },
      { slug: 'weibo-plugin', kind: 'connector', required: false },
    ])

    assert.throws(
      () =>
        capabilityValidation.capabilityRequirementsFromManifest(
          { skillDeps: ['research-agent'] },
          'research-agent',
        ),
      (e: unknown) =>
        e instanceof marketplaceDb.MarketplaceError && e.code === 'INVALID_CAPABILITY',
    )

    assert.equal(readinessRepo.agentCapabilityReadinessKey('alpha', true), 'preset:alpha')
    assert.equal(readinessRepo.agentCapabilityReadinessKey('alpha', false), 'installed:alpha')
  })

  it('keeps marketplaceDb.ts facade under 250 lines', async () => {
    const facadePath = join(__dirname, '..', 'marketplace', 'marketplaceDb.ts')
    const raw = await readFile(facadePath, 'utf8')
    const lineCount = raw.split('\n').length
    assert.ok(lineCount < 250, `expected marketplaceDb.ts < 250 lines, got ${lineCount}`)
  })
})
