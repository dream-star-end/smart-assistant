import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CONTAINER_REPO_ROOT,
  HOST_SELFHOST_REPO_ROOT,
  resolveContainerHostRepoPath,
  resolveHostRepoRoot,
} from '../containerPathGuard.js'

describe('resolveHostRepoRoot (HOST_REPO_ROOT parameterization)', () => {
  it('defaults to the legacy selfhost tree when HOST_REPO_ROOT is unset/blank/relative', () => {
    assert.equal(resolveHostRepoRoot({}), HOST_SELFHOST_REPO_ROOT)
    assert.equal(resolveHostRepoRoot({ HOST_REPO_ROOT: '   ' }), HOST_SELFHOST_REPO_ROOT)
    assert.equal(resolveHostRepoRoot({ HOST_REPO_ROOT: 'relative/path' }), HOST_SELFHOST_REPO_ROOT)
  })

  it('falls back to the registered OC_V5_SELFHOST_REPO_ROOT; HOST_REPO_ROOT wins over it', () => {
    assert.equal(resolveHostRepoRoot({ OC_V5_SELFHOST_REPO_ROOT: '/srv/a' }), '/srv/a')
    assert.equal(resolveHostRepoRoot({ HOST_REPO_ROOT: '/srv/b', OC_V5_SELFHOST_REPO_ROOT: '/srv/a' }), '/srv/b')
  })

  it('honours an absolute HOST_REPO_ROOT override', () => {
    assert.equal(resolveHostRepoRoot({ HOST_REPO_ROOT: ' /opt/openclaude/openclaude-v5 ' }), '/opt/openclaude/openclaude-v5')
  })
})

describe('resolveContainerHostRepoPath host root source', () => {
  const exists = (present: string[]) => async (p: string) => present.includes(p)

  it('explicit opts.hostRoot wins; legacy default still remaps', async () => {
    const legacy = await resolveContainerHostRepoPath(`${HOST_SELFHOST_REPO_ROOT}/packages/x`, {
      pathExists: exists([CONTAINER_REPO_ROOT, `${CONTAINER_REPO_ROOT}/packages/x`]),
      resolveRealpath: async (p) => p,
    })
    assert.equal(legacy.kind, 'remapped')
    const custom = await resolveContainerHostRepoPath('/srv/host-repo/packages/x', {
      hostRoot: '/srv/host-repo',
      pathExists: exists([CONTAINER_REPO_ROOT, `${CONTAINER_REPO_ROOT}/packages/x`]),
      resolveRealpath: async (p) => p,
    })
    assert.equal(custom.kind, 'remapped')
    assert.equal(custom.kind === 'remapped' ? custom.path : '', `${CONTAINER_REPO_ROOT}/packages/x`)
  })
})
