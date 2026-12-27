/**
 * CCB can publish a parser-owned placeholder before its hook. Managed Codex
 * has durable hold counts and a private late-evidence channel. Other receipts
 * support neither. This is an observation policy, never a launch grant.
 */
export function nativeReceiptMode(engine: string): 'parsed-placeholder' | 'managed-evidence' | 'observed' {
  if (engine === 'ccb') return 'parsed-placeholder'
  if (engine === 'codex') return 'managed-evidence'
  return 'observed'
}
