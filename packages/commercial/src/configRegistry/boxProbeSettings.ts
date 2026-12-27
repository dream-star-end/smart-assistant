/** Only synthetic box transport proofs opt into this environment. No startup
 * side effects: the harness owns the restoration token for this scope. */
export function installBoxProbeSettings(env: NodeJS.ProcessEnv = process.env): () => void {
  const api = env.OC_BOX_MODEL_API;
  const health = env.OC_PROVIDER_HEALTH_ENFORCE;
  env.OC_BOX_MODEL_API = "1";
  env.OC_PROVIDER_HEALTH_ENFORCE = "0"; // no live health DB in a synthetic catalog
  return () => {
    if (api === undefined) Reflect.deleteProperty(env, "OC_BOX_MODEL_API");
    else env.OC_BOX_MODEL_API = api;
    if (health === undefined) Reflect.deleteProperty(env, "OC_PROVIDER_HEALTH_ENFORCE");
    else env.OC_PROVIDER_HEALTH_ENFORCE = health;
  };
}
