// Runtime consumers and launch directives share the same read-only discovery algorithm.
export {
  discoverLatestSwarmDirectory,
  hasValidCoordinatorMemberStructure,
  isClonedCoordinatorMismatch,
  isForkedWorkerGhostSwarm,
  listValidSwarmDirectories,
  resolveCoordinatorSwarmIdInBrain,
  type DiscoveredSwarmDirectory,
} from './engine/swarmRosterDiscovery.js'
