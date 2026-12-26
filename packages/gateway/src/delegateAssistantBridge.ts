import type { IncomingHttpHeaders } from 'node:http'
import type { OriginWebchatSession } from './contracts/originWebchatSession.js'
import { cancelSingleDelegateJob } from './delegateCancel.js'
import {
  DELEGATE_CONTEXT_HEADER,
  issueDelegateContextToken,
  readDelegateContextHeader,
  verifyDelegateContextToken,
} from './delegateContext.js'

export const assistantDelegation = Object.freeze({
  readCaller(headers: IncomingHttpHeaders) {
    const raw = readDelegateContextHeader(headers)
    return { present: raw !== undefined, signed: verifyDelegateContextToken(raw) }
  },
  contextHeader(headers: IncomingHttpHeaders, origin: OriginWebchatSession) {
    const context = readDelegateContextHeader(headers) ??
      issueDelegateContextToken({ agentId: origin.agentId, sessionKey: origin.sessionKey, depth: 0 })
    return { [DELEGATE_CONTEXT_HEADER]: context }
  },
  cancelSingleDelegateJob,
})
