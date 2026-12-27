// Compatibility names; the engine owns this part of process launch.
export {
  guardStdinErrors,
  _isOfficialClaudeAbortResult,
  extractNewlineDelimitedLines,
  writeTurnStdinLineOrDestroy,
  isLiveInlinePushProcess,
  writeInlineDelegateUserMessage,
  writeControlPermissionResponse,
  writeControlInterruptRequest,
} from '../engine/runner/stdioLineFraming.js'
