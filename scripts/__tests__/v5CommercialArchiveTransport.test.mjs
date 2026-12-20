import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const transport = read('lib/deploy-v5/01-cli-and-transport.sh')
const wrappers = ['_deploy_ssh_args_disables_mux', 'ssh'].map(name => {
  const start = transport.indexOf('\n' + name + '() {')
  const end = transport.indexOf('\n}', start)
  assert.ok(start >= 0 && end > start)
  return transport.slice(start, end + 2)
}).join('\n')

for (const file of ['deploy-v5.sh', 'lib/deploy-v5/07-activation-and-runtime.sh']) {
  test(file + ': compress only the dedicated archive connection and propagate failures', () => {
    const line = read(file).split('\n').find(s => s.includes('archive --format=tar "$full_sha" | ssh '))
    assert.ok(line)
    const opts = line.split('| ssh ')[1].split(' "$KL_HOST"')[0].split(' ')
    // No executable lookup or SSH connection. Exercise the real mux selection
    // and observe the argv that the shell would pass to the SSH client.
    const result = spawnSync('/bin/bash', ['-euc', `
      ${wrappers}
      DEPLOY_SSH_MUX_ACTIVE=1
      DEPLOY_SSH_MUX_PATH=/unused/ctl
      command() { printf '%s\\n' "$*"; return 255; }
      ssh archive.test health || [[ "$?" == 255 ]]
      ssh "$@" archive.test extract
    `, '--', ...opts], { encoding: 'utf8', env: { PATH: '' } })
    assert.equal(result.status, 255, result.stderr)
    const [control, archive] = result.stdout.trim().split('\n')
    assert.match(control, /^ssh -o ControlMaster=auto .* -o ControlPath=\/unused\/ctl archive\.test health$/)
    assert.equal(archive, 'ssh -C -o ControlMaster=no -o ControlPath=none archive.test extract')
  })
}
