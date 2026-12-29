// Required CI gate: hard bottom-line boundaries only (cross-package deps, front/back isolation,
// L0 protocol node:* ban, file-level value cycles, billing SQL boundary, test-code/unmapped guards).
// Non-critical micro-rules (R3-special-case, intra-package R3-env/R3-net, same-package micro-module edges)
// are reported as non-blocking advisory warnings.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  check,
  FILE_CYCLES_BASELINE_REL,
  formatGateRemediation,
  ModuleMap,
  partitionArchitectureViolations,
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

  const { hard, advisory } = partitionArchitectureViolations([
    ...result.violations,
    ...result.subdomainViolations,
  ])
  const findings = {
    ...tally(hard),
    ...tallyFileCycles(result.fileCycles),
  }
  const advisoryFindings = tally(advisory)
  const failures = Object.entries(findings).map(([key, now]) => ({ key, now, baseline: 0 }))
  if (failures.length) {
    throw new Error([
      `${failures.length} nonzero hard architecture identities across ${result.files} files:`,
      ...failures.slice(0, 25).map(({ key, now }) => `  ${key} (${now})`),
      ...formatGateRemediation(failures, 'NEW/GROWN'),
    ].join('\n'))
  }
  return {
    ...result,
    hardViolations: hard,
    advisoryViolations: advisory,
    advisoryFindings,
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = checkArchitectureZero(fileURLToPath(new URL('../', import.meta.url)))
    const advisoryEntries = Object.entries(result.advisoryFindings)
    if (advisoryEntries.length) {
      console.warn(
        [
          `[architecture:zero] ADVISORY (non-blocking): ${advisoryEntries.length} identities (${result.advisoryViolations.length} findings):`,
          ...advisoryEntries.slice(0, 25).map(([key, now]) => `  ${key} (${now})`),
        ].join('\n'),
      )
    }
    console.log(
      `[architecture:zero] PASS: ${result.files} files, 0 hard violations, 0 file cycles, 0 baseline entries (${result.advisoryViolations.length} advisory warnings)`,
    )
  } catch (error) {
    console.error('[architecture:zero] FAIL:', error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
