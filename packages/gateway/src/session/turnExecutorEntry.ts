/** Hot entry only. The boot runner and its listeners stay attached. */
import { CcbMessageParser } from '../ccbMessageParser.js'
import { codexTurnProgram } from '../engine/codexTurnProgram.js'
import { withTurnStream } from '../engine/turnStreamOwner.js'
import { _runOneTurn as execute } from '../sessionTurnRunner.js'

// The existing session pin chooses this function, including on a retry.
// Use the exact session object the runner will pass as sessionTotals, not
// the reusable peer id or whichever version is current after an await.
export function _runOneTurn(this: ThisParameterType<typeof execute>, ...args: Parameters<typeof execute>) {
  return withTurnStream(args[0], CcbMessageParser, () => execute.apply(this, args), codexTurnProgram)
}
