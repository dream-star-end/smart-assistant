// Engines and relay listeners share one binding registry across their lifecycles.
export {
  bindRouteTrace,
  routeRelayTrace,
  routeRelayBinding,
  bindCodexThreadTrace,
  adoptCodexTurnTrace,
  codexRelayTrace,
  withCodexTurnTrace,
  _resetRelayTraceForTests,
} from './telemetry/relayBindings.js'
