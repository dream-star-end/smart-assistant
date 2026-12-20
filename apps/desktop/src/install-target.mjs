import { PINNED_APP_ORIGIN } from './security-policy.mjs'

// Replaced in the CI checkout before packaging, inside app.asar. Never take
// an install target from a URL handler, argv, environment or remote renderer.
export const installTarget = Object.freeze({ edition: 'commercial', origin: PINNED_APP_ORIGIN })
