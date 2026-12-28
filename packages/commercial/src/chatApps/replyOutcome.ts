// No request was written. Rechecking the binding before one plain reply is safe.
export class ReplyDisconnected extends Error {}

// A request was handed to the socket but delivery wasn't confirmed. Never
// resend a terminal message on this error: the provider may have accepted it.
export class ReplyOutcomeUnknown extends Error {
  constructor(readonly reason: 'timeout' | 'disconnected' | 'unknown') {
    super(reason)
  }
}
