// Stable compiler entry used by connector drivers and SDK callers. The plugin
// publisher consumes this same compiler without loading the connector engine.
export {
  AUTH_CONTRACT_VERSION, COMPILER_VERSION, compileSpec, type CompiledContract,
} from '../../plugins/contracts/connectorCompiler.js'
