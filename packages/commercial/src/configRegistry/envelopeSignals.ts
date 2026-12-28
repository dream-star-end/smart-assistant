/** Wire compatibility settings shared by master and egress before bootstrap.
 * The envelope owns parsing, fallback strings and time zone validation. */
export function envelopeCliVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OPENCLAUDE_CC_VERSION_FOR_OAUTH
}

export function envelopeUserTimeZone(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_USER_TZ
}
