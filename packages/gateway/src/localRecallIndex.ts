import { TurnSemanticIndex } from './engine/semanticIndex.js'
import { embedLocalForRecall } from './qmdEmbedLocal.js'

// Single cache per process. The index is unaware of local embedding transport.
const index = new TurnSemanticIndex(embedLocalForRecall)
export const findTurnFile: TurnSemanticIndex['find'] = index.find.bind(index)
