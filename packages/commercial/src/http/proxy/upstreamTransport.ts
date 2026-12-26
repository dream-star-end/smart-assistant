import { request } from 'undici'

export type ProviderRequest = typeof request

// The transport is selected once per driver. Caller-supplied dispatchers,
// deadlines and abort signals are forwarded untouched. No retry or body
// inspection here: replay eligibility belongs to poolHandoff.
export function providerTransport(injected?: ProviderRequest): ProviderRequest {
  return injected ?? request
}
