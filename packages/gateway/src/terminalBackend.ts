// Existing engine callers and the package root share one process adapter.
export {
  localBackendSpawnOptions, createBackend, type TerminalBackendConfig, type SpawnOpts, type TerminalBackend,
  LocalBackend, DockerBackend,
} from './transport/terminalProcess.js'
