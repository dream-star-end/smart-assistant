// Keep existing callers on the canonical implementation.
export {
  type WechatStartOutcome, type WechatInboundCompensatePayload, type WechatInboundCompensateValidation,
  COMPENSATE_SESSION_ID_RE, COMPENSATE_BINDING_USER_ID_RE, COMPENSATE_TRACE_ID_MAX_LEN,
  validateWechatInboundCompensateBody,
} from './contracts/wechatCompensation.js'
