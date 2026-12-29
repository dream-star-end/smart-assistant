import { lstat, readFile, statfs } from 'node:fs/promises'

type Sample = {
  disabled?: boolean
  disk?: { blocks: bigint; bfree: bigint; bavail: bigint }
  meminfo?: string
  cpu?: string
  io?: string
  memory?: string
}

type Decision = { eligible: boolean; reason: string; usedPct: number }

const STOP_FILE = '/etc/openclaude/generated-cold.disabled'
const PRESSURE_RULES = [
  { name: 'cpu', metric: 'some', limit: 30 },
  { name: 'io', metric: 'full', limit: 15 },
  { name: 'memory', metric: 'full', limit: 5 },
] as const

// Select a single, well-formed kernel PSI line. Use `full` for io/memory
// (avoiding normal background `some` jitter) and `some` for cpu.
function readMetric(text: string | undefined, prefix: string, pattern: RegExp): number {
  const lines = text?.split('\n').filter((line) => line.startsWith(prefix))
  if (lines?.length !== 1) return NaN
  return Number(pattern.exec(lines[0])?.[1])
}

export function assessGeneratedTierGate(sample: Sample): Decision {
  const { disk } = sample
  let usedPct = 0
  const deny = (reason: string): Decision => ({ eligible: false, reason, usedPct })
  if (
    !disk ||
    disk.blocks <= 0n ||
    disk.bfree < 0n ||
    disk.bfree > disk.blocks ||
    disk.bavail < 0n ||
    disk.bavail > disk.bfree
  )
    return deny('disk_unavailable')

  const used = disk.blocks - disk.bfree
  const total = used + disk.bavail
  if (total === 0n) return deny('disk_unavailable')
  usedPct = Number(100n * used) / Number(total)
  if (sample.disabled !== false) return deny(sample.disabled ? 'disabled' : 'switch_unavailable')
  // Compare exact counts, not the rounded percentage shown by df. This gate
  // is only for bounded generated-file batches, not backup staging.
  if (100n * used < 75n * total) return deny('below_watermark')

  const availableKiB = readMetric(
    sample.meminfo,
    'MemAvailable:',
    /^MemAvailable:[ \t]+(\d+)[ \t]+kB[ \t]*$/,
  )
  if (!Number.isSafeInteger(availableKiB)) return deny('meminfo_unavailable')
  if (availableKiB < 2 * 1024 * 1024) return deny('low_memory')
  for (const { name, metric, limit } of PRESSURE_RULES) {
    const pattern = new RegExp(`^${metric}[ \\t]+avg10=(\\d+(?:\\.\\d+)?)(?:[ \\t]|$)`)
    const avg10 = readMetric(sample[name], metric, pattern)
    if (!Number.isFinite(avg10) || avg10 > 100) return deny(`psi_${name}_unavailable`)
    if (avg10 >= limit) return deny(`psi_${name}`)
  }
  return { eligible: true, reason: 'ok', usedPct }
}

async function stopped(): Promise<boolean | undefined> {
  try {
    await lstat(STOP_FILE) // A dangling symlink also counts as a stop request.
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? false : undefined
  }
}

export async function generatedTierGate(volumePath: string): Promise<Decision> {
  const read = (name: string) => readFile(name, 'utf8').catch(() => undefined)
  const [disk, meminfo, cpu, io, memory, disabled] = await Promise.all([
    statfs(volumePath, { bigint: true }).catch(() => undefined),
    read('/proc/meminfo'),
    read('/proc/pressure/cpu'),
    read('/proc/pressure/io'),
    read('/proc/pressure/memory'),
    stopped(),
  ])
  return assessGeneratedTierGate({ disk, meminfo, cpu, io, memory, disabled })
}
