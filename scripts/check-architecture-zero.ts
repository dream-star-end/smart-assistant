// Required CI gate. Use the production scanner directly: a frozen violation is still a violation.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  check,
  FILE_CYCLES_BASELINE_REL,
  formatGateRemediation,
  ModuleMap,
  SUBDOMAIN_BASELINE_REL,
  tally,
  tallyFileCycles,
} from './check-architecture.ts'

export function checkArchitectureZero(root: string) {
  const read = (file: string) => JSON.parse(readFileSync(path.join(root, file), 'utf8'))
  for (const file of [
    'arch/violations-baseline.json',
    SUBDOMAIN_BASELINE_REL,
    FILE_CYCLES_BASELINE_REL,
  ]) {
    const baseline = read(file)
    const entries = baseline?.entries
    if (baseline?.schema !== 1 || !entries || typeof entries !== 'object' || Array.isArray(entries))
      throw new Error(`invalid ${file}: expected schema 1 and an entries object`)
    if (Object.keys(entries).length !== 0)
      throw new Error(`${file} must remain empty; fix the dependency instead of freezing it`)
  }

  const result = check(root, new ModuleMap(read('arch/modules.json')))
  if (!Number.isSafeInteger(result.files) || result.files < 1)
    throw new Error('no production files scanned')

  const findings = {
    ...tally([...result.violations, ...result.subdomainViolations]),
    ...tallyFileCycles(result.fileCycles),
  }
  const failures = Object.entries(findings).map(([key, now]) => ({ key, now, baseline: 0 }))
  if (failures.length) {
    throw new Error([
      `${failures.length} nonzero architecture identities across ${result.files} files:`,
      ...failures.slice(0, 25).map(({ key, now }) => `  ${key} (${now})`),
      ...formatGateRemediation(failures, 'NEW/GROWN'),
    ].join('\n'))
  }
  return result
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = checkArchitectureZero(fileURLToPath(new URL('../', import.meta.url)))
    console.log(`[architecture:zero] PASS: ${result.files} files, 0 violations, 0 file cycles, 0 baseline entries`)
  } catch (error) {
    console.error('[architecture:zero] FAIL:', error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
