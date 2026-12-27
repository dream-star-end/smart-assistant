/** One existing selfhost state root, no replay feature-flag maze.
 * OCV5-316: the commercial egress and master have no platform state root in
 * their environment. OC_BOX_REPLAY_DIR names the directory itself there; when
 * it is set, it alone decides, and a value that is not a clean absolute path
 * counts as no directory. */
import { inspectHostStateDirectory } from "../../bridgeSecret.js";
import { boxReplayDirectory } from "../../configRegistry/boxSettings.js";
import { writeBoxReplayMessage, type BoxReplayMessageWriter } from "./boxReplayMessageFile.js";

export function checkedBoxReplayWriter(directory: string): BoxReplayMessageWriter {
  const info = inspectHostStateDirectory(directory);
  if (info.kind !== "directory" || typeof process.getuid !== "function"
    || info.owner !== process.getuid() || info.permissions !== 0o700) {
    throw new Error("BOX_REPLAY_STATE_DIR_INVALID");
  }
  return (identity, message) => writeBoxReplayMessage(directory, identity, message);
}

/** A flag-off recovery worker has no permission to provision a replay store.
 * Use one lstat instead of a separate existence check and directory creation. */
export function createBoxReplayRecoveryWriter(platformRoot: string | undefined,
  env?: NodeJS.ProcessEnv): BoxReplayMessageWriter | undefined {
  const directory = boxReplayDirectory(platformRoot, env);
  if (!directory) return undefined;
  try {
    return checkedBoxReplayWriter(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
