export const SIGNAL_TRAFFIC_CLASSES = [
  'production_user',
  'internal_admin',
  'synthetic_canary',
  'e2e',
] as const

export type SignalTrafficClass = (typeof SIGNAL_TRAFFIC_CLASSES)[number]
export type SignalTrafficFilter = SignalTrafficClass | 'all'

export function isSignalTrafficFilter(value: string): value is SignalTrafficFilter {
  return value === 'all' || (SIGNAL_TRAFFIC_CLASSES as readonly string[]).includes(value)
}

export function signalTrafficFilterValue(value: SignalTrafficFilter): SignalTrafficClass | null {
  return value === 'all' ? null : value
}
