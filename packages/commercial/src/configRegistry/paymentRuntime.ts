/** Main checkout and site-pay apply the same production URL and key requirements.
 * An explicit override (including an empty string) takes precedence over the process.
 */
export function paymentRuntime(override?: string) {
  const nodeEnv = override ?? process.env.NODE_ENV
  return { nodeEnv, isProduction: (nodeEnv ?? '').trim().toLowerCase() === 'production' }
}
