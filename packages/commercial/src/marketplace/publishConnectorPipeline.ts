import type { ConnectorPublishPrepared } from '../connectors/spec/publishConnectorPipeline.js'
import type { PublishInput } from './marketplacePublishTypes.js'

/**
 * Web and agent publishing must persist the same approved-for-review fields.
 * Caller identity and visibility are resolved by the calling route, never by
 * the draft. The validation receipt itself is not part of a stored manifest.
 */
export function connectorPublishInput(
  prepared: ConnectorPublishPrepared,
  userId: number,
  orgId: string | null,
): PublishInput {
  return {
    slug: prepared.slug,
    ownerUserId: userId,
    version: prepared.version,
    name: prepared.name,
    description: prepared.description,
    tags: prepared.tags,
    rawSkillMd: null,
    rawArtifact: prepared.rawArtifact,
    manifest: {
      connector: true,
      proposedSecurityDecision: prepared.proposedSecurityDecision,
    },
    kind: 'connector',
    pluginType: 'declarative-http',
    artifactHash: prepared.artifactHash,
    embeddingHash: prepared.embeddingHash,
    riskFlags: prepared.riskFlags,
    policyVersion: prepared.policyVersion,
    submittedBy: userId,
    orgId,
    category: prepared.humanMeta.category,
    useCases: prepared.humanMeta.useCases,
    outcomeExamples: prepared.humanMeta.outcomeExamples,
    humanMd: prepared.humanMeta.humanMd,
  }
}
