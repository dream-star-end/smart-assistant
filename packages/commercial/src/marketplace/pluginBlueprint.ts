import { marketplaceArtifactCompatibility } from '@openclaude/protocol'
import type { ConnectorPublishPrepared } from '../connectors/spec/publishConnectorPipeline.js'

/** A public confirmation snapshot, not a spread of the compiled draft or manifest. */
export function pluginPreparationView(
  prepared: ConnectorPublishPrepared,
  visibility: 'public' | 'org',
) {
  return {
    ok: true,
    ...marketplaceArtifactCompatibility('connector', 'declarative-http'),
    validationHash: prepared.validationHash,
    plugin: {
      slug: prepared.slug,
      version: prepared.version,
      name: prepared.name,
      description: prepared.description,
      category: prepared.humanMeta.category,
      useCases: prepared.humanMeta.useCases,
      outcomeExamples: prepared.humanMeta.outcomeExamples,
      tags: prepared.tags,
      visibility,
    },
    permissionSummary: prepared.permissionSummary,
    riskFlags: prepared.riskFlags,
  }
}
