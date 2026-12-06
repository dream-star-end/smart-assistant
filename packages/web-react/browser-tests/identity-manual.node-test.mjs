import { test } from 'node:test'

// MemoryPanel / IdentityManual / lib/identityCompat were retired after OCV5-1103
// replaced MemoryPanel with MemoryWorkspaceView and deleted the unreachable legacy files.
test.skip('identity-manual browser test retired with MemoryPanel/IdentityManual cleanup', () => {})
