/** Keep model IDs and validation in the catalog. The warning callback can run
 * between the two reads; bind the source, not a snapshot of both values. */
export function imageModelInputs(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    get OC_IMAGE2_ALLOWED_MODELS() { return env.OC_IMAGE2_ALLOWED_MODELS },
    get OC_IMAGE2_EDIT_MODEL() { return env.OC_IMAGE2_EDIT_MODEL },
  }
}
