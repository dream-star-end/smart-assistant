// Backwards-compatible entry for the request/response contract.
export {
  mapLocalExecutionErrorToHttp, readGatewayJsonBody, sendGatewayError,
  sendGatewayInternalError, sendGatewayJson,
} from './contracts/requestIo.js'
