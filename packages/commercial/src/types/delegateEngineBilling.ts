export const DELEGATE_ENGINE_BILLING_ADMIT_PATH = '/internal/v3/delegate/engine-billing/admit'
export const DELEGATE_ENGINE_BILLING_SETTLE_PATH = '/internal/v3/delegate/engine-billing/settle'
export const DELEGATE_ENGINE_BILLING_ABANDON_PATH = '/internal/v3/delegate/engine-billing/abandon'

export interface DelegateEngineBillingIdentity {
  userId: number
  containerId: number
}

export interface DelegateEngineBillingRuntime {
  handle(input: {
    path: string
    identity: DelegateEngineBillingIdentity
    body: Record<string, unknown>
  }): Promise<Record<string, unknown>>
}
