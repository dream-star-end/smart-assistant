import { TurnSemanticIndex } from './engine/semanticIndex.js'
import { embedLocalForRecall } from './qmdEmbedLocal.js'
import { PersonalRecall } from './personalRecall.js'

const primary = new PersonalRecall()
const index = new TurnSemanticIndex(embedLocalForRecall, primary.rank.bind(primary))
export const findTurnFile: TurnSemanticIndex['find'] = index.find.bind(index)
