import { snapshotPeekProjection as snapshot } from '../../session/turnGeneration.js'
import { peekProjection } from '../peekProjection.js'

// Route-only fixtures do not construct a SessionManager. Supply the same
// resident projection while retaining the production generation selection.
export const snapshotPeekProjection = () => snapshot(peekProjection)
