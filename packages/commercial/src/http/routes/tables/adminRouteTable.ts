/**
 * Admin control-plane route table (`/api/admin/*`).
 *
 * Route ordering is prefix-priority sensitive and byte-pinned by
 * `admin-route-inventory.test.ts` (`router-admin-baseline.json`).
 * All `/api/admin/*` routes (except `GET /api/admin/metrics`) are guarded by
 * the router-level `requireAdminVerifyDb` gate in `http/router.ts`.
 */
import {
  handleAdminSystemEvalBaseline,
  handleAdminSystemEvalOverview,
} from '../../admin/systemEval.js'
import {
  handleAdminCreateAccountGroup,
  handleAdminCreateRelayCredential,
  handleAdminDeleteAccountGroup,
  handleAdminDeleteRelayCredential,
  handleAdminGetAccountGroup,
  handleAdminListAccountGroups,
  handleAdminPatchAccountGroup,
  handleAdminPatchRelayCredential,
  handleAdminPutAccountGroupModels,
} from '../../admin/accountGroups.js'
import {
  handleAdminAccountsStats,
  handleAdminCreateAccount,
  handleAdminCursorSessionCancel,
  handleAdminCursorSessionStart,
  handleAdminCursorSessionStatus,
  handleAdminDeleteAccount,
  handleAdminGetAccount,
  handleAdminGrokDeviceCancel,
  handleAdminGrokDeviceStart,
  handleAdminGrokDeviceStatus,
  handleAdminListAccounts,
  handleAdminListRefreshEvents,
  handleAdminOAuthExchange,
  handleAdminOAuthStart,
  handleAdminPatchAccount,
  handleAdminResetAccountCooldown,
} from '../../admin/accounts.js'
import {
  handleAdminAntigravityAccountPatch,
  handleAdminAntigravityAccountsList,
  handleAdminAntigravityAuthComplete,
  handleAdminAntigravityAuthStart,
} from '../../admin/antigravityAccounts.js'
import {
  handleAdminListAudit,
  handleAdminListHostAudit,
  handleAdminListSecurityEvents,
  handleAdminProductFriction,
  handleAdminTraceLookup,
} from '../../admin/audit.js'
import {
  handleAdminListAutoDreamFindings,
  handleAdminUpdateAutoDreamFinding,
} from '../../admin/autoDreamFindings.js'
import {
  handleAdminBoxClaudeProfilesDiscover,
  handleAdminBoxClaudeProfilesList,
  handleAdminBoxClaudeProfilesSelect,
} from '../../admin/boxClaudeProfiles.js'
import { handleCodexCommissioning } from '../../admin/codexCommissioning.js'
import { handleAdminListConfigRegistry } from '../../admin/configRegistry.js'
import {
  handleAdminDeletePlatformOauthApp,
  handleAdminListPlatformOauthApps,
  handleAdminPutPlatformOauthApp,
} from '../../admin/connectorPlatformOauth.js'
import {
  handleAdminAgentContainerAction,
  handleAdminContainerLogs,
  handleAdminContainersStats,
  handleAdminListAgentContainers,
} from '../../admin/containers.js'
import {
  handleAdminDecideContentAppeal,
  handleAdminListContentAppeals,
  handleAdminListContentReviews,
  handleAdminNotifyContentReview,
} from '../../admin/contentReviews.js'
import {
  handleAdminCreateEgressProxy,
  handleAdminDeleteEgressProxy,
  handleAdminGetEgressProxy,
  handleAdminListEgressProxies,
  handleAdminPatchEgressProxy,
} from '../../admin/egressProxies.js'
import {
  handleAdminExportLedgerCsv,
  handleAdminExportOrdersCsv,
  handleAdminExportUsersCsv,
} from '../../admin/export.js'
import { handleAdminFeedbackPost, handleAdminListFeedback } from '../../admin/feedback.js'
import { handleAdminGovernance } from '../../admin/governance.js'
import {
  handleAdminCreateInbox,
  handleAdminDeleteInbox,
  handleAdminGetInboxEmailConfig,
  handleAdminInboxStats,
  handleAdminListInbox,
  handleAdminPreviewInbox,
} from '../../admin/inbox.js'
import { handleAdminListLedger } from '../../admin/ledger.js'
import {
  handleAdminGetLiterature,
  handleAdminPatchLiterature,
  handleAdminTestLiterature,
} from '../../admin/literature.js'
import { handleAdminMetrics } from '../../admin/metrics.js'
import {
  handleAdminCreateModelCatalogEntry,
  handleAdminListModelCatalog,
  handleAdminModelCatalogAction,
} from '../../admin/modelCatalog.js'
import { handleAdminRemoveUserModelGrant } from '../../admin/modelGrants.js'
import {
  handleAdminModelOpsOverview,
  handleAdminModelOpsStats,
  handleAdminPutProviderOps,
} from '../../admin/modelOps.js'
import {
  handleAdminModelPoolBindingPut,
  handleAdminModelPoolBindingsList,
  handleAdminModelPoolBindingsSync,
} from '../../admin/modelPoolBindings.js'
import { handleAdminOpsOverview } from '../../admin/opsOverview.js'
import {
  handleAdminGetOrder,
  handleAdminListOrders,
  handleAdminOrdersKpi,
} from '../../admin/orders.js'
import { handleAdminListOrgInvoices, handleAdminPatchOrgInvoice } from '../../admin/orgInvoices.js'
import {
  handleAdminAdjustOrgCredits,
  handleAdminCreateOrg,
  handleAdminListOrgs,
  handleAdminPatchOrg,
} from '../../admin/orgs.js'
import { handleAdminListPlans, handleAdminPatchPlan } from '../../admin/plans.js'
import {
  handleAdminPoolKeyCreate,
  handleAdminPoolKeyPatch,
  handleAdminFlowPoolPatch,
  handleAdminPoolsList,
} from '../../admin/pools.js'
import { handleAdminListPricing, handleAdminPatchPricing } from '../../admin/pricing.js'
import { handleAdminRemoteDriverV4 } from '../../admin/remoteDriverV4.js'
import {
  handleAdminRemotePoolBindingRevoke,
  handleAdminRemotePoolGet,
  handleAdminRemotePoolNodeAction,
  handleAdminRemotePoolNodeCreate,
  handleAdminRemotePoolOffersPublish,
  handleAdminRemotePoolProfilePatch,
} from '../../admin/remotePool.js'
import { handleAdminResponseRatings } from '../../admin/responseRatings.js'
import {
  handleAdminClearReleaseFuse,
  handleAdminGetIncident,
  handleAdminGetReleaseFuse,
  handleAdminGetReleaseRequest,
  handleAdminGetSelfhealUserNotices,
  handleAdminListIncidents,
  handleAdminListSelfhealConditions,
  handleAdminReleaseRepair,
  handleAdminResolveIncident,
  handleAdminUnsuppressCondition,
} from '../../admin/selfheal.js'
import { handleAdminGetSession, handleAdminSignSessionMedia } from '../../admin/sessions.js'
import {
  handleAdminGetSetting,
  handleAdminListSettings,
  handleAdminPostSettingAction,
  handleAdminPutSetting,
} from '../../admin/settings.js'
import {
  handleAdminAddSiteDbHost,
  handleAdminListSiteDbHosts,
  handleAdminMigrateSiteDb,
  handleAdminSiteDbHostAction,
  handleAdminSiteDbHostGetSubresource,
} from '../../admin/siteDbHosts.js'
import {
  handleAdminSitePayAlertAction,
  handleAdminSitePayApplicationAction,
  handleAdminSitePayListAlerts,
  handleAdminSitePayListApplications,
  handleAdminSitePayListPayouts,
  handleAdminSitePayListRefunds,
  handleAdminSitePayOrderAction,
  handleAdminSitePayPayoutAction,
  handleAdminSitePayRefundAction,
  handleAdminSitePaySiteAction,
} from '../../admin/sitePay.js'
import {
  handleAdminAdjustCredits,
  handleAdminGetUser,
  handleAdminListUsers,
  handleAdminPatchUser,
  handleAdminUsersStats,
} from '../../admin/users.js'
import {
  handleAdminAlertsAckRule,
  handleAdminAlertsCreateSilence,
  handleAdminAlertsCreateTelegramChannel,
  handleAdminAlertsCreateWecomAibotChannel,
  handleAdminAlertsCreateWecomChannel,
  handleAdminAlertsDeleteChannel,
  handleAdminAlertsDeleteSilence,
  handleAdminAlertsIlinkPoll,
  handleAdminAlertsIlinkQrcode,
  handleAdminAlertsListChannels,
  handleAdminAlertsListEvents,
  handleAdminAlertsListOutbox,
  handleAdminAlertsListRuleStates,
  handleAdminAlertsListSilences,
  handleAdminAlertsPatchChannel,
  handleAdminAlertsRetryOutbox,
  handleAdminAlertsTestChannel,
  handleListEventCoverage,
} from '../../adminAlerts.js'
import { handleAdminAgentAudit, handleAdminAgentAuditStats } from '../../adminAudit.js'
import {
  handleAdminAddComputeHost,
  handleAdminBaselineVersion,
  handleAdminComputeHostAction,
  handleAdminComputeHostGetSubresource,
  handleAdminDistributeImageToAllHosts,
  handleAdminListComputeHosts,
} from '../../adminComputeHosts.js'
import {
  handleAdminDiagnostics,
  handleAdminStatsAccountPool,
  handleAdminStatsAlertEvents7d,
  handleAdminStatsAlertsSummary,
  handleAdminStatsDau,
  handleAdminStatsFunnel,
  handleAdminStatsHostsUtilization,
  handleAdminStatsLifetime,
  handleAdminStatsRequestSeries,
  handleAdminStatsRevenueByDay,
  handleAdminStatsSignupsByDay,
} from '../../adminStats.js'
import type { Route } from '../shared.js'

export function buildAdminRoutes(): Route[] {
  return [
    // Agent audit
    { method: 'GET', path: '/api/admin/agent-audit/stats', handler: handleAdminAgentAuditStats },
    { method: 'GET', path: '/api/admin/agent-audit', handler: handleAdminAgentAudit },
    // User management
    { method: 'GET', path: '/api/admin/users', handler: handleAdminListUsers },
    { method: 'GET', path: '/api/admin/users/stats', handler: handleAdminUsersStats },
    { method: 'POST', pathPrefix: '/api/admin/users/', handler: handleAdminAdjustCredits },
    { method: 'GET', pathPrefix: '/api/admin/users/', handler: handleAdminGetUser },
    { method: 'PATCH', pathPrefix: '/api/admin/users/', handler: handleAdminPatchUser },
    { method: 'DELETE', pathPrefix: '/api/admin/users/', handler: handleAdminRemoveUserModelGrant },
    // Enterprise org ops & invoices
    { method: 'GET', path: '/api/admin/orgs', handler: handleAdminListOrgs },
    { method: 'POST', path: '/api/admin/orgs', handler: handleAdminCreateOrg },
    { method: 'PATCH', pathPrefix: '/api/admin/orgs/', handler: handleAdminPatchOrg },
    { method: 'POST', pathPrefix: '/api/admin/orgs/', handler: handleAdminAdjustOrgCredits },
    { method: 'GET', path: '/api/admin/org-invoices', handler: handleAdminListOrgInvoices },
    {
      method: 'PATCH',
      pathPrefix: '/api/admin/org-invoices/',
      handler: handleAdminPatchOrgInvoice,
    },
    // Audit, security events, content reviews/appeals, ops overview & trace lookup
    { method: 'GET', path: '/api/admin/audit', handler: handleAdminListAudit },
    { method: 'GET', path: '/api/admin/security-events', handler: handleAdminListSecurityEvents },
    { method: 'GET', path: '/api/admin/content-reviews', handler: handleAdminListContentReviews },
    {
      method: 'POST',
      pathPrefix: '/api/admin/content-reviews/',
      handler: handleAdminNotifyContentReview,
    },
    { method: 'GET', path: '/api/admin/content-appeals', handler: handleAdminListContentAppeals },
    {
      method: 'POST',
      pathPrefix: '/api/admin/content-appeals/',
      handler: handleAdminDecideContentAppeal,
    },
    { method: 'GET', path: '/api/admin/host-audit', handler: handleAdminListHostAudit },
    { method: 'GET', path: '/api/admin/product-friction', handler: handleAdminProductFriction },
    { method: 'GET', path: '/api/admin/ops-overview', handler: handleAdminOpsOverview },
    { method: 'GET', pathPrefix: '/api/admin/trace/', handler: handleAdminTraceLookup },
    // Selfheal incidents, conditions, repairs & release fuse
    { method: 'GET', path: '/api/admin/selfheal/incidents', handler: handleAdminListIncidents },
    {
      method: 'GET',
      path: '/api/admin/selfheal/user-notices',
      handler: handleAdminGetSelfhealUserNotices,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/selfheal/incidents/',
      handler: handleAdminGetIncident,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/selfheal/incidents/',
      handler: handleAdminResolveIncident,
    },
    {
      method: 'GET',
      path: '/api/admin/selfheal/conditions',
      handler: handleAdminListSelfhealConditions,
    },
    {
      method: 'POST',
      path: '/api/admin/selfheal/conditions/unsuppress',
      handler: handleAdminUnsuppressCondition,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/selfheal/repairs/',
      handler: handleAdminReleaseRepair,
    },
    {
      method: 'GET',
      path: '/api/admin/selfheal/release-fuse',
      handler: handleAdminGetReleaseFuse,
    },
    {
      method: 'POST',
      path: '/api/admin/selfheal/release-fuse/clear',
      handler: handleAdminClearReleaseFuse,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/selfheal/release-requests/',
      handler: handleAdminGetReleaseRequest,
    },
    // Pricing, model ops, model catalog, connector OAuth apps, literature & plans
    { method: 'GET', path: '/api/admin/pricing', handler: handleAdminListPricing },
    { method: 'PATCH', pathPrefix: '/api/admin/pricing/', handler: handleAdminPatchPricing },
    { method: 'GET', path: '/api/admin/model-ops', handler: handleAdminModelOpsOverview },
    { method: 'GET', path: '/api/admin/model-ops/stats', handler: handleAdminModelOpsStats },
    { method: 'PUT', pathPrefix: '/api/admin/providers/', handler: handleAdminPutProviderOps },
    { method: 'GET', path: '/api/admin/model-catalog', handler: handleAdminListModelCatalog },
    {
      method: 'POST',
      path: '/api/admin/model-catalog',
      handler: handleAdminCreateModelCatalogEntry,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/model-catalog/',
      handler: handleAdminModelCatalogAction,
    },
    {
      method: 'GET',
      path: '/api/admin/connectors/platform-oauth-apps',
      handler: handleAdminListPlatformOauthApps,
    },
    {
      method: 'PUT',
      pathPrefix: '/api/admin/connectors/platform-oauth-apps/',
      handler: handleAdminPutPlatformOauthApp,
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/admin/connectors/platform-oauth-apps/',
      handler: handleAdminDeletePlatformOauthApp,
    },
    { method: 'GET', path: '/api/admin/literature', handler: handleAdminGetLiterature },
    { method: 'PATCH', path: '/api/admin/literature', handler: handleAdminPatchLiterature },
    { method: 'POST', path: '/api/admin/literature/test', handler: handleAdminTestLiterature },
    { method: 'GET', path: '/api/admin/plans', handler: handleAdminListPlans },
    { method: 'PATCH', pathPrefix: '/api/admin/plans/', handler: handleAdminPatchPlan },
    // Account pools (incl. OAuth, Grok device, Cursor session, Antigravity, Box profiles, Pools & Remote Pool)
    { method: 'GET', path: '/api/admin/accounts', handler: handleAdminListAccounts },
    { method: 'POST', path: '/api/admin/accounts', handler: handleAdminCreateAccount },
    { method: 'GET', path: '/api/admin/accounts/stats', handler: handleAdminAccountsStats },
    {
      method: 'GET',
      path: '/api/admin/accounts/refresh-events',
      handler: handleAdminListRefreshEvents,
    },
    { method: 'POST', path: '/api/admin/accounts/oauth/start', handler: handleAdminOAuthStart },
    {
      method: 'POST',
      path: '/api/admin/accounts/oauth/exchange',
      handler: handleAdminOAuthExchange,
    },
    {
      method: 'POST',
      path: '/api/admin/accounts/grok-device/start',
      handler: handleAdminGrokDeviceStart,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/accounts/grok-device/',
      handler: handleAdminGrokDeviceStatus,
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/admin/accounts/grok-device/',
      handler: handleAdminGrokDeviceCancel,
    },
    {
      method: 'POST',
      path: '/api/admin/accounts/cursor-session/start',
      handler: handleAdminCursorSessionStart,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/accounts/cursor-session/',
      handler: handleAdminCursorSessionStatus,
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/admin/accounts/cursor-session/',
      handler: handleAdminCursorSessionCancel,
    },
    {
      method: 'POST',
      path: '/api/admin/antigravity-accounts/auth/start',
      handler: handleAdminAntigravityAuthStart,
    },
    {
      method: 'POST',
      path: '/api/admin/antigravity-accounts/auth/complete',
      handler: handleAdminAntigravityAuthComplete,
    },
    {
      method: 'GET',
      path: '/api/admin/antigravity-accounts',
      handler: handleAdminAntigravityAccountsList,
    },
    {
      method: 'PATCH',
      pathPrefix: '/api/admin/antigravity-accounts/',
      handler: handleAdminAntigravityAccountPatch,
    },
    {
      method: 'GET',
      path: '/api/admin/box-claude-profiles',
      handler: handleAdminBoxClaudeProfilesList,
    },
    {
      method: 'POST',
      path: '/api/admin/box-claude-profiles/discover',
      handler: handleAdminBoxClaudeProfilesDiscover,
    },
    {
      method: 'PUT',
      path: '/api/admin/box-claude-profiles',
      handler: handleAdminBoxClaudeProfilesSelect,
    },
    { method: 'GET', path: '/api/admin/pools', handler: handleAdminPoolsList },
    { method: 'PATCH', path: '/api/admin/pools/google-flow', handler: handleAdminFlowPoolPatch },
    { method: 'POST', path: '/api/admin/pools/keys', handler: handleAdminPoolKeyCreate },
    { method: 'PATCH', pathPrefix: '/api/admin/pools/keys/', handler: handleAdminPoolKeyPatch },
    {
      method: 'GET',
      path: '/api/admin/pools/model-bindings',
      handler: handleAdminModelPoolBindingsList,
    },
    {
      method: 'POST',
      path: '/api/admin/pools/model-bindings/sync',
      handler: handleAdminModelPoolBindingsSync,
    },
    {
      method: 'PUT',
      path: '/api/admin/pools/model-bindings',
      handler: handleAdminModelPoolBindingPut,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/remote-pool/codex-commissioning',
      handler: handleCodexCommissioning,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/remote-pool/codex-commissioning',
      handler: handleCodexCommissioning,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/remote-pool/driver-v4',
      handler: handleAdminRemoteDriverV4,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/remote-pool/driver-v4',
      handler: handleAdminRemoteDriverV4,
    },
    { method: 'GET', pathPrefix: '/api/admin/governance', handler: handleAdminGovernance },
    { method: 'POST', pathPrefix: '/api/admin/governance', handler: handleAdminGovernance },
    { method: 'GET', path: '/api/admin/remote-pool', handler: handleAdminRemotePoolGet },
    {
      method: 'POST',
      path: '/api/admin/remote-pool/nodes',
      handler: handleAdminRemotePoolNodeCreate,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/remote-pool/nodes/',
      handler: handleAdminRemotePoolNodeAction,
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/admin/remote-pool/nodes/',
      handler: handleAdminRemotePoolNodeAction,
    },
    {
      method: 'POST',
      path: '/api/admin/remote-pool/offers',
      handler: handleAdminRemotePoolOffersPublish,
    },
    {
      method: 'PATCH',
      pathPrefix: '/api/admin/remote-pool/profiles/',
      handler: handleAdminRemotePoolProfilePatch,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/remote-pool/bindings/',
      handler: handleAdminRemotePoolBindingRevoke,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/accounts/',
      handler: handleAdminResetAccountCooldown,
    },
    { method: 'GET', pathPrefix: '/api/admin/accounts/', handler: handleAdminGetAccount },
    { method: 'PATCH', pathPrefix: '/api/admin/accounts/', handler: handleAdminPatchAccount },
    { method: 'DELETE', pathPrefix: '/api/admin/accounts/', handler: handleAdminDeleteAccount },
    // Account groups & relay credentials (relay-credentials prefix before generic group prefix)
    { method: 'GET', path: '/api/admin/account-groups', handler: handleAdminListAccountGroups },
    { method: 'POST', path: '/api/admin/account-groups', handler: handleAdminCreateAccountGroup },
    {
      method: 'PATCH',
      pathPrefix: '/api/admin/account-groups/relay-credentials/',
      handler: handleAdminPatchRelayCredential,
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/admin/account-groups/relay-credentials/',
      handler: handleAdminDeleteRelayCredential,
    },
    {
      method: 'PUT',
      pathPrefix: '/api/admin/account-groups/',
      handler: handleAdminPutAccountGroupModels,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/account-groups/',
      handler: handleAdminCreateRelayCredential,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/account-groups/',
      handler: handleAdminGetAccountGroup,
    },
    {
      method: 'PATCH',
      pathPrefix: '/api/admin/account-groups/',
      handler: handleAdminPatchAccountGroup,
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/admin/account-groups/',
      handler: handleAdminDeleteAccountGroup,
    },
    // Egress proxy pool
    { method: 'GET', path: '/api/admin/egress-proxies', handler: handleAdminListEgressProxies },
    { method: 'POST', path: '/api/admin/egress-proxies', handler: handleAdminCreateEgressProxy },
    { method: 'GET', pathPrefix: '/api/admin/egress-proxies/', handler: handleAdminGetEgressProxy },
    {
      method: 'PATCH',
      pathPrefix: '/api/admin/egress-proxies/',
      handler: handleAdminPatchEgressProxy,
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/admin/egress-proxies/',
      handler: handleAdminDeleteEgressProxy,
    },
    // Agent containers
    { method: 'GET', path: '/api/admin/agent-containers', handler: handleAdminListAgentContainers },
    {
      method: 'GET',
      path: '/api/admin/agent-containers/stats',
      handler: handleAdminContainersStats,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/agent-containers/',
      handler: handleAdminContainerLogs,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/agent-containers/',
      handler: handleAdminAgentContainerAction,
    },
    // Ledger, CSV exports, diagnostics & metrics
    { method: 'GET', path: '/api/admin/ledger.csv', handler: handleAdminExportLedgerCsv },
    { method: 'GET', path: '/api/admin/ledger', handler: handleAdminListLedger },
    { method: 'GET', path: '/api/admin/users.csv', handler: handleAdminExportUsersCsv },
    { method: 'GET', path: '/api/admin/orders.csv', handler: handleAdminExportOrdersCsv },
    { method: 'GET', path: '/api/admin/diagnostics', handler: handleAdminDiagnostics },
    { method: 'GET', path: '/api/admin/metrics', handler: handleAdminMetrics },
    // Dashboard stats
    { method: 'GET', path: '/api/admin/stats/dau', handler: handleAdminStatsDau },
    {
      method: 'GET',
      path: '/api/admin/stats/revenue-by-day',
      handler: handleAdminStatsRevenueByDay,
    },
    {
      method: 'GET',
      path: '/api/admin/stats/signups-by-day',
      handler: handleAdminStatsSignupsByDay,
    },
    { method: 'GET', path: '/api/admin/stats/funnel', handler: handleAdminStatsFunnel },
    {
      method: 'GET',
      path: '/api/admin/stats/request-series',
      handler: handleAdminStatsRequestSeries,
    },
    {
      method: 'GET',
      path: '/api/admin/stats/alerts-summary',
      handler: handleAdminStatsAlertsSummary,
    },
    { method: 'GET', path: '/api/admin/stats/account-pool', handler: handleAdminStatsAccountPool },
    {
      method: 'GET',
      path: '/api/admin/stats/hosts-utilization',
      handler: handleAdminStatsHostsUtilization,
    },
    {
      method: 'GET',
      path: '/api/admin/stats/alert-events-7d',
      handler: handleAdminStatsAlertEvents7d,
    },
    { method: 'GET', path: '/api/admin/stats/lifetime', handler: handleAdminStatsLifetime },
    // Runtime settings & config registry catalog
    { method: 'GET', path: '/api/admin/config-registry', handler: handleAdminListConfigRegistry },
    { method: 'GET', path: '/api/admin/settings', handler: handleAdminListSettings },
    { method: 'GET', pathPrefix: '/api/admin/settings/', handler: handleAdminGetSetting },
    { method: 'PUT', pathPrefix: '/api/admin/settings/', handler: handleAdminPutSetting },
    { method: 'POST', pathPrefix: '/api/admin/settings/', handler: handleAdminPostSettingAction },
    // Alerts & notification channels
    { method: 'GET', path: '/api/admin/alerts/events', handler: handleAdminAlertsListEvents },
    { method: 'GET', path: '/api/admin/alerts/events/coverage', handler: handleListEventCoverage },
    { method: 'GET', path: '/api/admin/alerts/channels', handler: handleAdminAlertsListChannels },
    {
      method: 'POST',
      path: '/api/admin/alerts/ilink/qrcode',
      handler: handleAdminAlertsIlinkQrcode,
    },
    { method: 'POST', path: '/api/admin/alerts/ilink/poll', handler: handleAdminAlertsIlinkPoll },
    { method: 'GET', path: '/api/admin/alerts/outbox', handler: handleAdminAlertsListOutbox },
    { method: 'GET', path: '/api/admin/alerts/silences', handler: handleAdminAlertsListSilences },
    { method: 'POST', path: '/api/admin/alerts/silences', handler: handleAdminAlertsCreateSilence },
    {
      method: 'GET',
      path: '/api/admin/alerts/rule-states',
      handler: handleAdminAlertsListRuleStates,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/alerts/outbox/',
      handler: handleAdminAlertsRetryOutbox,
    },
    { method: 'POST', pathPrefix: '/api/admin/alerts/rules/', handler: handleAdminAlertsAckRule },
    {
      method: 'POST',
      path: '/api/admin/alerts/channels/telegram',
      handler: handleAdminAlertsCreateTelegramChannel,
    },
    {
      method: 'POST',
      path: '/api/admin/alerts/channels/wecom',
      handler: handleAdminAlertsCreateWecomChannel,
    },
    {
      method: 'POST',
      path: '/api/admin/alerts/channels/wecom-aibot',
      handler: handleAdminAlertsCreateWecomAibotChannel,
    },
    {
      method: 'PATCH',
      pathPrefix: '/api/admin/alerts/channels/',
      handler: handleAdminAlertsPatchChannel,
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/admin/alerts/channels/',
      handler: handleAdminAlertsDeleteChannel,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/alerts/channels/',
      handler: handleAdminAlertsTestChannel,
    },
    {
      method: 'DELETE',
      pathPrefix: '/api/admin/alerts/silences/',
      handler: handleAdminAlertsDeleteSilence,
    },
    // Multi-host v3 compute hosts
    { method: 'GET', path: '/api/admin/v3/compute-hosts', handler: handleAdminListComputeHosts },
    { method: 'POST', path: '/api/admin/v3/compute-hosts/add', handler: handleAdminAddComputeHost },
    { method: 'GET', path: '/api/admin/v3/baseline-version', handler: handleAdminBaselineVersion },
    {
      method: 'POST',
      path: '/api/admin/v3/distribute-image',
      handler: handleAdminDistributeImageToAllHosts,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/v3/compute-hosts/',
      handler: handleAdminComputeHostGetSubresource,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/v3/compute-hosts/',
      handler: handleAdminComputeHostAction,
    },
    // Multi-host v3 site DB pool hosts (OCV5-1207)
    { method: 'GET', path: '/api/admin/v3/site-db-hosts', handler: handleAdminListSiteDbHosts },
    { method: 'POST', path: '/api/admin/v3/site-db-hosts/add', handler: handleAdminAddSiteDbHost },
    {
      method: 'POST',
      path: '/api/admin/v3/site-db-hosts/migrate-site',
      handler: handleAdminMigrateSiteDb,
    },
    {
      method: 'GET',
      pathPrefix: '/api/admin/v3/site-db-hosts/',
      handler: handleAdminSiteDbHostGetSubresource,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/v3/site-db-hosts/',
      handler: handleAdminSiteDbHostAction,
    },
    // Orders, feedback, auto-dream findings & response ratings
    { method: 'GET', path: '/api/admin/orders', handler: handleAdminListOrders },
    { method: 'GET', path: '/api/admin/orders/kpi', handler: handleAdminOrdersKpi },
    { method: 'GET', pathPrefix: '/api/admin/orders/', handler: handleAdminGetOrder },
    { method: 'GET', path: '/api/admin/feedback', handler: handleAdminListFeedback },
    { method: 'POST', pathPrefix: '/api/admin/feedback/', handler: handleAdminFeedbackPost },
    {
      method: 'GET',
      path: '/api/admin/auto-dream-findings',
      handler: handleAdminListAutoDreamFindings,
    },
    {
      method: 'PATCH',
      path: '/api/admin/auto-dream-findings/batch',
      handler: handleAdminUpdateAutoDreamFinding,
    },
    {
      method: 'PATCH',
      pathPrefix: '/api/admin/auto-dream-findings/',
      handler: handleAdminUpdateAutoDreamFinding,
    },
    { method: 'GET', path: '/api/admin/response-ratings', handler: handleAdminResponseRatings },
    // Admin inbox & sessions inspection
    { method: 'GET', path: '/api/admin/messages', handler: handleAdminListInbox },
    { method: 'POST', path: '/api/admin/messages/preview', handler: handleAdminPreviewInbox },
    { method: 'GET', path: '/api/admin/messages/stats', handler: handleAdminInboxStats },
    {
      method: 'GET',
      path: '/api/admin/messages/email-config',
      handler: handleAdminGetInboxEmailConfig,
    },
    { method: 'POST', path: '/api/admin/messages', handler: handleAdminCreateInbox },
    { method: 'DELETE', pathPrefix: '/api/admin/messages/', handler: handleAdminDeleteInbox },
    { method: 'GET', pathPrefix: '/api/admin/sessions/', handler: handleAdminGetSession },
    { method: 'HEAD', pathPrefix: '/api/admin/sessions/', handler: handleAdminGetSession },
    { method: 'POST', pathPrefix: '/api/admin/sessions/', handler: handleAdminSignSessionMedia },
    // Site Pay Plan B approvals, payouts & patrol alerts
    {
      method: 'GET',
      path: '/api/admin/site-pay/applications',
      handler: handleAdminSitePayListApplications,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/site-pay/applications/',
      handler: handleAdminSitePayApplicationAction,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/site-pay/sites/',
      handler: handleAdminSitePaySiteAction,
    },
    {
      method: 'GET',
      path: '/api/admin/site-pay/payouts',
      handler: handleAdminSitePayListPayouts,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/site-pay/payouts/',
      handler: handleAdminSitePayPayoutAction,
    },
    {
      method: 'GET',
      path: '/api/admin/site-pay/alerts',
      handler: handleAdminSitePayListAlerts,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/site-pay/alerts/',
      handler: handleAdminSitePayAlertAction,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/site-pay/orders/',
      handler: handleAdminSitePayOrderAction,
    },
    {
      method: 'GET',
      path: '/api/admin/site-pay/refunds',
      handler: handleAdminSitePayListRefunds,
    },
    {
      method: 'POST',
      pathPrefix: '/api/admin/site-pay/refunds/',
      handler: handleAdminSitePayRefundAction,
    },
    {
      method: 'GET',
      path: '/api/admin/system-eval/overview',
      handler: handleAdminSystemEvalOverview,
    },
    {
      method: 'GET',
      path: '/api/admin/system-eval/baseline',
      handler: handleAdminSystemEvalBaseline,
    },
  ]
}
