import type { WebhookWithEndpoint, WebhookPublicItem } from '../webhooks.js'

export class WebhookValidationError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'WebhookValidationError'
    this.status = status
  }
}

export function maskWebhookSecret(secret?: string): string | undefined {
  if (!secret) return undefined
  const prefixLen = Math.min(secret.startsWith('whsec_') ? 10 : 6, Math.max(0, secret.length - 4))
  if (prefixLen <= 0) return '••••••••'
  return `${secret.slice(0, prefixLen)}••••`
}

export function redactWebhookSecret(w: WebhookWithEndpoint | WebhookPublicItem): WebhookPublicItem {
  const { secret, ...rest } = w as WebhookWithEndpoint
  const hasSecret =
    typeof secret === 'string' && secret.length > 0 ? true : Boolean(w.hasSecret)
  const secretPreview =
    typeof secret === 'string' && secret.length > 0
      ? maskWebhookSecret(secret)
      : w.secretPreview
  return {
    ...rest,
    hasSecret,
    ...(secretPreview ? { secretPreview } : {}),
  }
}
