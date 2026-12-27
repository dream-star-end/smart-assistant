/** Deployment switches only: runner selection still consults the catalog, and
 * the egress owns all host, account, directory validation and write actions. */
import { dirname, isAbsolute, join, normalize } from "node:path";

export const BOX_INTERACTIVE_MASTER_ENV = "OC_BOX_INTERACTIVE_MASTER";

export function boxInteractiveMasterSettings(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { [BOX_INTERACTIVE_MASTER_ENV]: env[BOX_INTERACTIVE_MASTER_ENV] };
}

/** The interactive-route endpoints are served only where OC_BOX_INTERACTIVE_MASTER is exactly "1". */
export function boxInteractiveMasterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[BOX_INTERACTIVE_MASTER_ENV] === "1";
}

/** The interactive runner (box-claude-*: interactive Claude Code on the Box) is a separate approval
 * per installation: the egress loads its host only with OC_BOX_INTERACTIVE_RUNNER=1. Without it every
 * interactive model is refused (BOX_INTERACTIVE_HOST_UNAVAILABLE) whatever the catalog says, and no
 * `claude -p` model is affected. */
export function boxInteractiveRunnerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_BOX_INTERACTIVE_RUNNER === "1";
}

export function preferInteractiveBoxRunner(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_BOX_API_RUNNER === "interactive" && boxInteractiveRunnerEnabled(env);
}

/** The compaction is a billed model call the user did not type, so an installation turns it on
 * explicitly (OC_BOX_SWITCH_COMPACTION=1 on the egress). Unset: a chat that has to move continues
 * with its full context, exactly as before this feature. */
export function boxSwitchCompactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_BOX_SWITCH_COMPACTION === "1";
}

/** One selfhost rollout decision for Box native resume and both stage batches.
 * The commercial instance stays on the previous path unless explicitly opted
 * in. OC_BOX_FAST_NATIVE=0 is the single emergency rollback switch. */
export function boxFastPathEnabled(): boolean {
  const setting = process.env.OC_BOX_FAST_NATIVE;
  if (setting === "0") return false;
  return process.env.OC_INSTANCE_ID === "v5-selfhost-sg" || setting === "1";
}

export function boxUnboundEgressSetting(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_BOX_UNBOUND_EGRESS;
}

export function preferDefaultBoxLogin(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_BOX_LOGIN_DEFAULT_FIRST === "1";
}

export function boxReplayDirectory(platformRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.OC_BOX_REPLAY_DIR;
  if (explicit !== undefined && explicit !== "") {
    return isAbsolute(explicit) && normalize(explicit) === explicit && !explicit.endsWith("/")
      ? explicit : null;
  }
  return platformRoot && isAbsolute(platformRoot)
    ? join(dirname(normalize(platformRoot)), "box-replay-messages") : null;
}

export function cursorSandLifecycleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_CURSOR_SAND_LIFECYCLE === "1" && Boolean(env.OC_V5_CURSOR_AUTH_DIR?.startsWith("/"));
}

export function boxModelApiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_BOX_MODEL_API === "1";
}

export function boxToolBridgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return boxModelApiEnabled(env) && env.OC_BOX_TOOL_BRIDGE === "1";
}
