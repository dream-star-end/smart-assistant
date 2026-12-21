// OCV5-1453. No CLI option for a revision range, alternative migration or policy.
// The supervisor supplies the exact queue pin; only a direct protected release
// child of BASE can be the bridge. The next release cannot inherit this proof.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const BASE = '3eef9bfaaa0da9c75afa1c398a2e3f7fc3c34f0d'
const PREVIOUS = '0652508cb096eeea317772e0eba8df1127a7af39'
const CONTRACT = '20261215095530_desktop_fleet_contract'
const PROFILE = 'deploy/v5/desktop-fleet-bridge.json'
const METADATA = 'deploy/v5/release-metadata.json'
const DIR = 'packages/commercial/src/db/migrations'
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
const hash = value => createHash('sha256').update(value).digest('hex')
const [pin, csv] = process.argv.slice(2)
assert.match(pin, /^[0-9a-f]{40}$/)
assert.equal(git('show', '-s', '--format=%P', pin).trim(), BASE, 'not the reviewed direct child')
const profile = JSON.parse(git('show', pin + ':' + PROFILE))
assert.equal(profile.ticket, 'OCV5-1453')
assert.equal(profile.base, BASE)
assert.equal(profile.previous, PREVIOUS)
assert.equal(profile.requiresAbsent, CONTRACT)
// Bind every path, object and mode except the self-referential manifest.
// The complete manifest itself remains covered by the real queue pin and CI.
const tree = git('-c', 'core.quotePath=true', 'ls-tree', '-r', '--full-tree', pin)
  .split('\n').filter(row => !row.endsWith('\t' + PROFILE)).join('\n')
assert.equal(hash(tree), profile.sourceTreeSha256, 'unsealed or different release tree')
assert.equal(git('rev-parse', pin + ':' + DIR).trim(), 'fdc5282d2af922bdabb9689ab0ed73286cc6aa3f')
assert.equal(git('rev-parse', pin + ':' + METADATA).trim(), '28174cfa43f11e7dc477cdc10c75561b19273212')
const full = JSON.parse(git('show', pin + ':' + METADATA)).requiredMigrations
assert.equal(csv, full.join(','), 'full metadata must match the pin')
const previous = JSON.parse(git('show', PREVIOUS + ':' + METADATA)).requiredMigrations
const required = [...previous, ...profile.requiredAfterPrevious]
assert.equal(previous.length, 247)
assert.equal(required.length, 267)
assert.deepEqual(required, full.filter(name => name !== CONTRACT))
const ledger = git('ls-tree', '-r', '--name-only', pin + ':' + DIR).trim().split('\n')
  .filter(name => name.endsWith('.sql')).map(name => name.slice(0, -4)).filter(name => name !== CONTRACT).sort()
assert.equal(ledger.length, 389)
assert.deepEqual(ledger.slice(-required.length), required)
assert.equal(hash(ledger.join(',')), profile.ledgerSha256)
process.stdout.write(ledger.join(','))
