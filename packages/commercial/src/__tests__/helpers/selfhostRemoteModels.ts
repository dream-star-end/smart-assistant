import { initializeModelAvailability } from '../../configRegistry/modelAvailability.js'

// These suites exercise the personal-edition remote pool without starting a master.
// Match master boot instead of treating a missing deployment identity as trusted.
initializeModelAvailability({
  status: 'ok',
  flavor: 'selfhost',
  manifestPath: '/fixture/flavor.manifest.json',
  manifest: {
    schema: 1, flavor: 'selfhost', builder: 'deploy-v5-selfhost.sh', sourceCommit: 'a'.repeat(40),
    expectedHosts: [], expectedRoots: [], expectedDbNames: [], guardGeneration: 1,
  },
}, () => true)
